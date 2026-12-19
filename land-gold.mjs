// Олег 26.10: покупка владений Новых Земель за голду Crownville 1.0.
// Голда списывается с основного баланса Crownville через мост /api/internal/cs/debit-gold (тот же, что у Survivors),
// идемпотентно по transferId. Владение сначала бронируется строкой в таблице lands (одно владение — один хозяин,
// у игрока одно владение), потом списание; не хватило голды — бронь снимается. Сеть упала — бронь висит и
// списание с тем же transferId повторяется в фоне (повтор безопасен: мост второй раз не спишет).
// Очередь: Короли с LAND_KING_AT, Основатели с LAND_FOUNDER_AT, все с LAND_ALL_AT (пусто = ещё закрыто).
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export function makeLandSale({ db, ENV, DIR, notifyOwner, maskName, log, tg, BASE_URL, pay }) {
  const at = (k, d) => { const v = ENV[k] || d; const t = v ? Date.parse(v) : 0; return t > 0 ? t : 0; };
  const KING_AT = at('LAND_KING_AT', '2026-10-27T20:00:00+03:00');
  const FOUNDER_AT = at('LAND_FOUNDER_AT', '');
  const ALL_AT = at('LAND_ALL_AT', '');
  const API = (ENV.CV_GOLD_API || 'http://127.0.0.1:3050/api/internal/cs').replace(/\/+$/, '');
  const SECRET = ENV.CV_GOLD_SECRET || '';
  // 12.12.2026 «Новый мир»: голда во вкладах К1.0 стала «копилкой на землю» — земля и замок платятся «на руках» + копилкой.
  const SCOPE0 = ['main', 'nonbank', 'all', 'land'].includes(ENV.CV_GOLD_SCOPE) ? ENV.CV_GOLD_SCOPE : 'main';
  const SCOPE = SCOPE0 === 'main' ? 'land' : SCOPE0;   // main = на руках (банк не в счёт), nonbank = + хранилище добычи, all = + банк
  const OFF = ENV.LAND_SALE === '0';
  const BOT_OFF = ENV.LAND_SALE_BOT === '0';   // Олег 09.11: земля продаётся в магазине игры — в боте покупка владения закрыта (замок и имя остаются)
  let onOwners = null;   // Олег 09.11: весть игре после каждой продажи (land-game.mjs)
  const J = JSON.parse(fs.readFileSync(path.join(DIR, 'public', 'lands.json'), 'utf8'));
  const DOM = new Map(J.domains.filter((d) => !d.dep && d.price > 0).map((d) => [d.id, d]));
  const OWNERS_FILE = path.join(DIR, 'data', 'land-owners.json');   // для переноса в игру при открытии Новых Земель

  db.exec(`CREATE TABLE IF NOT EXISTS lands (domain INTEGER PRIMARY KEY, tgid TEXT UNIQUE, name TEXT, price INTEGER, status TEXT, transfer TEXT, created_at INTEGER, paid_at INTEGER, note TEXT);`);
  // Олег 26.10 (3): Королю с купленной землёй — замок за голду (один) и своё имя владения раз в 30 дней
  for (const c of ['title TEXT', 'renamed_at INTEGER', 'castle_at INTEGER', 'castle_transfer TEXT', 'castle_try INTEGER']) { try { db.exec('ALTER TABLE lands ADD COLUMN ' + c); } catch (e) {} }
  // Олег 26.10 (5): землю и замок можно оплатить и в GRAM / CROWN — счётом, как паки (0,5 GRAM за 1 млн голды; CROWN по курсу пресейла;
  // сжигание и рефералка — как с паков, это делает server.mjs по таблице orders). via: gold | GRAM | CROWN; order_id — счёт в orders.
  for (const c of ['via TEXT', 'order_id INTEGER']) { try { db.exec('ALTER TABLE lands ADD COLUMN ' + c); } catch (e) {} }
  try { db.exec('ALTER TABLE orders ADD COLUMN target INTEGER'); } catch (e) {}
  const GRAM_PER_M = +(ENV.LAND_GRAM_PER_M || 0.5);
  const gramOf = (gold) => Math.round(gold / 1e6 * GRAM_PER_M * 100) / 100;
  const HOLD = Math.max(5, +((pay && pay.HOLD_MIN) || 30)) * 60000;
  const CASTLE = Math.max(1, +(ENV.LAND_CASTLE_PRICE || 1e8));
  const RENAME_MS = 30 * 86400000;
  const now = () => Date.now();
  const hasPack = (tgid, pack) => !!db.prepare("SELECT 1 FROM orders WHERE tgid=? AND pack=? AND status='paid'").get(tgid, pack);
  // Олег 26.10 (2): Короли выбирают по очереди — в порядке оплаты пака «Король». Пока ход у одного, остальные ждут.
  // Ход длится TURN; не успел — ход переходит дальше, а опоздавший может купить в любой момент после своего хода.
  const TURN = Math.max(1, +(ENV.LAND_TURN_MIN || 30)) * 60000;
  function queue() {
    const kings = db.prepare("SELECT tgid, MIN(COALESCE(paid_at, created_at, 0)) t, MIN(id) id FROM orders WHERE pack='king' AND status='paid' GROUP BY tgid ORDER BY t, id").all();
    const paid = new Map(db.prepare("SELECT tgid, paid_at FROM lands WHERE status='paid'").all().map((r) => [r.tgid, r.paid_at]));
    const pend = new Set(db.prepare("SELECT tgid FROM lands WHERE status='pending'").all().map((r) => r.tgid));
    const t = now(), q = []; let cur = KING_AT, head = -1;
    for (const k of kings) {
      if (head >= 0) { q.push({ tgid: k.tgid, st: 'wait' }); continue; }
      const pa = paid.get(k.tgid);
      if (pa && pa <= cur + TURN) { q.push({ tgid: k.tgid, st: 'done', start: cur }); cur = Math.max(cur, pa); continue; }
      // идёт оплата — ход не отнимаем
      if (t < cur + TURN || (pend.has(k.tgid) && t < cur + TURN + HOLD + 5 * 60000)) { head = q.length; q.push({ tgid: k.tgid, st: 'now', start: cur, until: cur + TURN }); continue; }
      q.push({ tgid: k.tgid, st: pa ? 'late' : 'missed', start: cur }); cur += TURN;
    }
    return { q, head, end: head < 0 ? cur : 0 };
  }
  const phase = (tgid, Q = queue(), game = false) => {
    const t = now();
    if (OFF) return { can: false, why: 'land_closed' };
    if (game) return { can: true };   // Олег 09.11: в игре покупают все, очередь Королей давно прошла
    if (BOT_OFF) return { can: false, why: 'land_closed' };
    if (!KING_AT || t < KING_AT) return { can: false, why: 'land_soon' };
    const qdone = Q.head < 0;
    if (ALL_AT && t >= ALL_AT && qdone) return { can: true };
    if (FOUNDER_AT && t >= FOUNDER_AT && qdone && hasPack(tgid, 'founder')) return { can: true };
    const me = Q.q.find((x) => x.tgid === tgid);
    if (me && (qdone || me.st === 'now' || me.st === 'missed')) return { can: true };
    return { can: false, why: me ? 'land_queue' : 'land_wait' };
  };
  const nameOf = (tgid) => { const u = db.prepare('SELECT * FROM users WHERE tgid=?').get(tgid); return u ? maskName(u) : '***'; };
  // «Ваша очередь» — Королю в бот, один раз на ход
  async function notifyTurn() {
    if (OFF || !KING_AT || now() < KING_AT || !SECRET) return;
    const Q = queue(); if (Q.head < 0) return;
    const h = Q.q[Q.head], key = 'land_turn_' + h.tgid;
    if (db.prepare('SELECT 1 FROM meta WHERE k=?').get(key)) return;
    db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO NOTHING').run(key, String(now()));
    const u = db.prepare('SELECT lang FROM users WHERE tgid=?').get(h.tgid) || {}, ru = /^(ru|uk|be|kk)/i.test(u.lang || '');
    const till = new Date(h.until).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow', hour: '2-digit', minute: '2-digit' });
    const text = ru ? `👑 Ваша очередь выбирать землю в Новых Землях!\n\nВы ${Q.head + 1}-й из ${Q.q.length} Королей. Выберите владение до ${till} по Москве: откройте пресейл и нажмите «Купить землю». Цена спишется с голды в Crownville 1.0.\n\nНе успеете — очередь перейдёт к следующему, а вы сможете купить позже из того, что останется.`
      : `👑 It's your turn to pick land in the New Lands!\n\nYou are King #${Q.head + 1} of ${Q.q.length}. Pick a domain before ${till} Moscow time: open the presale and tap “Buy land”. The price is charged from your Crownville 1.0 Gold.\n\nIf you miss it, the turn passes on and you can buy later from what is left.`;
    const r = await tg('sendMessage', { chat_id: h.tgid, text, reply_markup: { inline_keyboard: [[{ text: ru ? '🌍 Купить землю' : '🌍 Buy land', web_app: { url: BASE_URL } }]] } });
    log('земля: очередь у', h.tgid, '(' + (Q.head + 1) + '/' + Q.q.length + ')', r && r.ok ? 'весть ушла' : 'весть не ушла');
  }
  setInterval(() => { notifyTurn().catch((e) => log('земля: весть об очереди', e.message)); }, 20000);

  async function cv(p, body) {
    const r = await fetch(API + p, { method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'X-Event-Secret': SECRET }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(8000) });
    const j = await r.json().catch(() => ({}));
    return { status: r.status, j };
  }
  async function goldOf(tgid) {
    if (!SECRET) return null;
    try {
      const { status, j } = await cv('/gold/' + encodeURIComponent(tgid));
      if (status === 404 || (j.player && j.player.exists === false) || j.exists === false) return { exists: false, gold: 0 };
      if (status !== 200 || j.ok === false) return null;
      const p = j.player || j;
      const g = SCOPE === 'land' ? (Number(p.mainGold) || 0) + (Number(p.landGold) || 0) : SCOPE === 'all' ? (p.totalGold ?? p.mainGold) : SCOPE === 'nonbank' ? (p.nonBankGold ?? p.mainGold) : p.mainGold;
      return { exists: true, gold: Math.max(0, Math.floor(Number(g) || 0)) };
    } catch (e) { return null; }
  }
  // { ok } | { ok:false, error:'insufficient_gold'|'player_not_found'|'network'|..., have }
  async function debit(row, reason) {
    try {
      const { status, j } = await cv('/debit-gold', { telegramId: row.tgid, amount: row.price, transferId: row.transfer, source: SCOPE, reason: reason || 'new_lands_domain_' + row.domain });
      if (status === 409 || j.error === 'insufficient_gold') return { ok: false, error: 'insufficient_gold', have: Math.floor(Number(j.have) || 0), final: true };
      if (status === 404 || j.error === 'player_not_found') return { ok: false, error: 'player_not_found', final: true };
      if (status === 400 || status === 403) return { ok: false, error: 'land_off', final: true, why: j.error || status };
      if (status !== 200 || j.ok === false) return { ok: false, error: 'network' };
      return { ok: true, gold: j.gold };
    } catch (e) { return { ok: false, error: 'network' }; }
  }
  const dumpOwners = () => {
    const rows = db.prepare("SELECT domain, tgid, name, price, paid_at, title, castle_at FROM lands WHERE status='paid' ORDER BY domain").all();
    try { fs.writeFileSync(OWNERS_FILE + '.tmp', JSON.stringify(rows.map((r) => ({ ...r, domainName: (DOM.get(r.domain) || {}).name || '' })), null, 1)); fs.renameSync(OWNERS_FILE + '.tmp', OWNERS_FILE); } catch (e) { log('земля: не записал land-owners.json', e.message); }
    if (onOwners) { try { onOwners(); } catch (e) { log('земля: весть игре', e.message); } }
  };
  function settle(row, r) {
    if (r.ok) {
      db.prepare("UPDATE lands SET status='paid', paid_at=? WHERE domain=? AND status='pending'").run(now(), row.domain);
      dumpOwners();
      const d = DOM.get(row.domain) || {};
      log('земля: продано владение', row.domain, d.name, 'игроку', row.tgid, 'за', row.price, 'голды');
      tell(`🌍 <b>Новые Земли: продано владение «${d.name || row.domain}»</b>\n${row.name} (<code>${row.tgid}</code>) за ${row.price.toLocaleString('ru-RU')} голды Crownville 1.0.\nПродано владений: ${db.prepare("SELECT COUNT(*) c FROM lands WHERE status='paid'").get().c} из ${DOM.size}`);
      return { ok: true, domain: row.domain, gold: r.gold };
    }
    if (r.final) { db.prepare("DELETE FROM lands WHERE domain=? AND status='pending' AND transfer=?").run(row.domain, row.transfer); if (r.error === 'land_off') log('земля: мост отказал', r.why); }
    return { ok: false, error: r.error, have: r.have };
  }
  async function buy(user, domId, opt = {}) {
    const d = DOM.get(domId);
    if (!d) return { ok: false, error: 'land_bad' };
    cleanup();
    let mine = db.prepare('SELECT * FROM lands WHERE tgid=?').get(user.tgid);
    if (mine && mine.status === 'paid') return { ok: false, error: 'land_have' };
    const ph = phase(user.tgid, undefined, !!opt.game); if (!ph.can) return { ok: false, error: ph.why };
    if (!SECRET) return { ok: false, error: 'land_off' };
    if (mine && mine.via === 'crown-game') return { ok: false, error: 'land_busy' };   // идёт оплата CROWN из игры (бронь)
    if (mine && mine.via && mine.via !== 'gold') {   // был открыт счёт в GRAM/CROWN — передумал и платит голдой: счёт гасим
      if (mine.order_id) db.prepare("UPDATE orders SET status='expired' WHERE id=? AND status='pending'").run(mine.order_id);
      db.prepare("DELETE FROM lands WHERE domain=? AND status='pending'").run(mine.domain); mine = null;
    }
    if (mine && mine.domain !== domId) {
      if (now() - mine.created_at < 10 * 60000) return { ok: false, error: 'land_busy' };
      db.prepare("DELETE FROM lands WHERE domain=? AND status='pending'").run(mine.domain);   // зависшая бронь другого владения
    }
    let row = db.prepare('SELECT * FROM lands WHERE domain=?').get(domId);
    if (row && row.tgid !== user.tgid) return { ok: false, error: 'land_taken' };
    if (!row) {
      const t = now();
      row = { domain: domId, tgid: user.tgid, name: maskName(user), price: d.price, status: 'pending', transfer: `cl-land:${domId}:${user.tgid}:${t}`, created_at: t };
      try { db.prepare("INSERT INTO lands(domain, tgid, name, price, status, transfer, created_at, via) VALUES(?,?,?,?,?,?,?,'gold')").run(row.domain, row.tgid, row.name, row.price, row.status, row.transfer, row.created_at); }
      catch (e) { return { ok: false, error: 'land_taken' }; }
    }
    return settle(row, await debit(row));
  }
  // ── Замок (Король + своё владение, один на владение) ──
  const ownLand = (tgid) => db.prepare("SELECT * FROM lands WHERE tgid=? AND status='paid'").get(tgid) || null;   // Олег 09.11: в игре замок — любому владельцу земли
  const kingLand = (tgid) => { const r = db.prepare("SELECT * FROM lands WHERE tgid=? AND status='paid'").get(tgid); return r && hasPack(tgid, 'king') ? r : null; };
  async function castleSettle(row) {
    const r = await debit({ tgid: row.tgid, price: CASTLE, transfer: row.castle_transfer, domain: row.domain }, 'new_lands_castle_' + row.domain);
    if (r.ok) {
      db.prepare('UPDATE lands SET castle_at=? WHERE domain=? AND castle_transfer=?').run(now(), row.domain, row.castle_transfer);
      dumpOwners();
      const d = DOM.get(row.domain) || {};
      log('земля: замок на владении', row.domain, 'игрок', row.tgid);
      tell(`🏰 <b>Новые Земли: куплен замок</b>\n${row.name} (<code>${row.tgid}</code>) на владении «${row.title || d.name || row.domain}» за ${CASTLE.toLocaleString('ru-RU')} голды Crownville 1.0.`);
      return { ok: true };
    }
    if (r.final) db.prepare('UPDATE lands SET castle_transfer=NULL, castle_try=NULL WHERE domain=? AND castle_transfer=?').run(row.domain, row.castle_transfer);
    return { ok: false, error: r.error, have: r.have };
  }
  async function castle(user, opt = {}) {
    if (OFF) return { ok: false, error: 'land_closed' };
    if (!SECRET) return { ok: false, error: 'land_off' };
    let row = opt.game ? ownLand(user.tgid) : kingLand(user.tgid);
    if (!row) return { ok: false, error: 'castle_no' };
    if (row.castle_at) return { ok: false, error: 'castle_have' };
    if (row.castle_transfer && row.castle_transfer.startsWith('hold:')) return { ok: false, error: 'land_busy' };   // идёт оплата CROWN из игры
    if (row.castle_transfer && row.castle_transfer.startsWith('order:')) {   // был открыт счёт в GRAM/CROWN — платит голдой: счёт гасим
      db.prepare("UPDATE orders SET status='expired' WHERE id=? AND status='pending'").run(+row.castle_transfer.slice(6));
      db.prepare('UPDATE lands SET castle_transfer=NULL, castle_try=NULL WHERE domain=?').run(row.domain);
      row = db.prepare('SELECT * FROM lands WHERE domain=?').get(row.domain);
    }
    if (!row.castle_transfer) {
      const tr = `cl-castle:${row.domain}:${user.tgid}:${now()}`;
      if (!db.prepare('UPDATE lands SET castle_transfer=?, castle_try=? WHERE domain=? AND castle_transfer IS NULL AND castle_at IS NULL').run(tr, now(), row.domain).changes) return { ok: false, error: 'land_busy' };
      row = db.prepare('SELECT * FROM lands WHERE domain=?').get(row.domain);
    }
    return castleSettle(row);   // уже начатую покупку повторяем тем же transferId — дважды не спишется
  }
  // ── Своё имя владения (Король, раз в 30 дней, бесплатно) ──
  // Олег 26.10 (4): брань — отказ сразу; подозрительное — Олегу в бот с кнопками «Одобрить / Отклонить», до решения остаётся старое имя.
  db.exec('CREATE TABLE IF NOT EXISTS land_names (id INTEGER PRIMARY KEY AUTOINCREMENT, domain INTEGER, tgid TEXT, name TEXT, why TEXT, status TEXT, at INTEGER, by TEXT, done_at INTEGER)');
  const MOD = String(ENV.LAND_MOD_TG || '<ADMIN_TG_ID>');   // Олег
  const tell = (text) => { notifyOwner(text); if (MOD !== String(ENV.OWNER_TG || '')) tg('sendMessage', { chat_id: MOD, text, parse_mode: 'HTML', disable_web_page_preview: true }).catch(() => {}); };
  const HARD = /(^|[^а-я])(х[уy][йеёяюи]|хул[иь]|п[иеё]зд|бл[яе][дть]|бля($|[^а-я])|([зн]а|по|у|вы|от|до|раз|об|под|при|съ|въ)?[её]б(а|у|ы|л|н|т|и|ок|ош)|[её]бл|сук[аи]($|[^а-я])|сучк|муд[ао]к|мудил|п[иеё]д[ао]р|педик|г[ао]нд[ао]н|залуп|манд[аыуе]|шлюх|др[ао]ч|уеб|хер($|[^а-я]))/;
  const HARD_EN = /(fuck|shit|bitch|cunt|dick|cock|pussy|nigg|fag|whore|slut|porn|asshole)/;
  const SOFT = /(жоп|говн|сра[кнт]|сс[аы]|член|секс|порн|нацис|фашис|гитлер|наркот|п[уо]тин|хох[ол]|жид|чурк|негр|даун|дебил|идиот|урод|чмо|лох|гей|sex|nazi|hitler|gay|drug|ass|hell|kill|хуе|хуя|еба|бля|пох)/;
  const LOOK = { a: 'а', e: 'е', o: 'о', p: 'р', c: 'с', x: 'х', y: 'у', k: 'к', m: 'м', t: 'т', h: 'н', b: 'в', u: 'и', n: 'п', i: 'и', '3': 'з', '0': 'о', '6': 'б', '4': 'ч', '@': 'а', '$': 'с' };
  function nameCheck(name) {
    const low = name.toLowerCase().replace(/ё/g, 'е');
    if (HARD.test(low.replace(/[^а-я]+/g, ' ')) || HARD_EN.test(low.replace(/[^a-z]+/g, ''))) return 'bad';   // явная брань
    const glued = [...low].map((ch) => LOOK[ch] || ch).join('').replace(/[^а-яa-z]+/g, '');
    const why = [];
    if (HARD.test(glued) || HARD_EN.test(low.replace(/[^a-z0-9@$]+/g, ''))) why.push('похоже на брань, если склеить буквы');
    if (SOFT.test(glued) || SOFT.test(low.replace(/[^a-z]+/g, ''))) why.push('сомнительное слово');
    if (/[a-z]/.test(low) && /[а-я]/.test(low)) why.push('латиница вперемешку с кириллицей');
    if (/\p{L}\d|\d\p{L}/u.test(low)) why.push('цифры внутри слова');
    if (/(\p{L})\1\1/u.test(low)) why.push('повторы букв');
    if (/(^|\s)(\p{L}[ .,'-]){2,}\p{L}/u.test(low)) why.push('буквы через разделители');
    return why.length ? why.join(', ') : '';
  }
  function applyName(row, name) {
    db.prepare('UPDATE lands SET title=?, renamed_at=? WHERE domain=?').run(name, now(), row.domain);
    dumpOwners();
  }
  function rename(user, raw) {
    if (OFF) return { ok: false, error: 'land_closed' };
    const row = kingLand(user.tgid);
    if (!row) return { ok: false, error: 'rename_no' };
    if (row.renamed_at && now() - row.renamed_at < RENAME_MS) return { ok: false, error: 'rename_wait', next: row.renamed_at + RENAME_MS };
    if (db.prepare("SELECT 1 FROM land_names WHERE domain=? AND status='pending'").get(row.domain)) return { ok: false, error: 'rename_pending' };
    const name = String(raw || '').replace(/\s+/g, ' ').trim();
    if ([...name].length < 2 || [...name].length > 24) return { ok: false, error: 'rename_len' };
    if (!/^[\p{L}\p{N} '’«»".,!-]+$/u.test(name) || /https?:|www\.|t\.me|@|\.(com|ru|me|io|org|net)\b/i.test(name)) return { ok: false, error: 'rename_bad' };
    const clash = J.domains.some((d) => d.name.toLowerCase() === name.toLowerCase() && d.id !== row.domain) || db.prepare('SELECT 1 FROM lands WHERE lower(title)=lower(?) AND domain<>?').get(name, row.domain);
    if (clash) return { ok: false, error: 'rename_taken' };
    const chk = nameCheck(name);
    const d = DOM.get(row.domain) || {}, old = row.title || d.name;
    if (chk === 'bad') { log('земля: брань в названии отклонена', row.tgid); return { ok: false, error: 'rename_bad_word' }; }
    if (chk) {
      const id = db.prepare("INSERT INTO land_names(domain, tgid, name, why, status, at) VALUES(?,?,?,?, 'pending', ?)").run(row.domain, row.tgid, name, chk, now()).lastInsertRowid;
      tg('sendMessage', { chat_id: MOD, parse_mode: 'HTML', text: `🔎 <b>Новые Земли: название на проверку</b>\n«${escH(old)}» → «<b>${escH(name)}</b>»\n${escH(row.name)} (<code>${row.tgid}</code>)\nПочему на проверке: ${chk}.\n\nПока вы не решили, у владения остаётся старое имя.`,
        reply_markup: { inline_keyboard: [[{ text: '✅ Одобрить', callback_data: 'lnm:ok:' + id }, { text: '❌ Отклонить', callback_data: 'lnm:no:' + id }]] } }).catch(() => {});
      return { ok: true, pending: true };
    }
    applyName(row, name);
    tell(`✏️ <b>Новые Земли: владение переименовано</b>\n«${escH(old)}» → «${escH(name)}», ${escH(row.name)} (<code>${row.tgid}</code>). Следующее переименование — через 30 дней.`);
    return { ok: true, title: name, next: now() + RENAME_MS };
  }
  const escH = (s) => String(s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
  // Кнопки Олега под названием на проверке. true — нажатие наше.
  async function onCallback(cq) {
    const m = /^lnm:(ok|no):(\d+)$/.exec(String(cq.data || '')); if (!m) return false;
    const who = String(cq.from && cq.from.id);
    if (who !== MOD && who !== String(ENV.OWNER_TG || '')) { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Нет прав' }); return true; }
    const n = db.prepare('SELECT * FROM land_names WHERE id=?').get(+m[2]);
    if (!n || n.status !== 'pending') { await tg('answerCallbackQuery', { callback_query_id: cq.id, text: 'Уже решено' }); return true; }
    const okk = m[1] === 'ok', row = db.prepare("SELECT * FROM lands WHERE domain=? AND tgid=? AND status='paid'").get(n.domain, n.tgid);
    db.prepare('UPDATE land_names SET status=?, by=?, done_at=? WHERE id=?').run(okk ? 'ok' : 'no', who, now(), n.id);
    if (okk && row) applyName(row, n.name);
    const u = db.prepare('SELECT lang FROM users WHERE tgid=?').get(n.tgid) || {}, ru = /^(ru|uk|be|kk)/i.test(u.lang || '');
    tg('sendMessage', { chat_id: n.tgid, text: okk ? (ru ? `✏️ Название «${n.name}» одобрено, оно уже на карте Новых Земель. Следующее переименование — через 30 дней.` : `✏️ The name “${n.name}” is approved and already on the New Lands map. Next rename in 30 days.`)
      : (ru ? `✏️ Название «${n.name}» не одобрено. Можно предложить другое в пресейле.` : `✏️ The name “${n.name}” was not approved. You can suggest another one in the presale.`) }).catch(() => {});
    await tg('answerCallbackQuery', { callback_query_id: cq.id, text: okk ? 'Одобрено' : 'Отклонено' });
    if (cq.message) tg('editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, parse_mode: 'HTML', text: (cq.message.text ? escH(cq.message.text) : '') + `\n\n${okk ? '✅ Одобрено' : '❌ Отклонено'}` }).catch(() => {});
    if (okk && row && MOD !== String(ENV.OWNER_TG || '')) notifyOwner(`✏️ <b>Новые Земли: владение переименовано</b> (одобрил ${who})\n«${escH(row.title || (DOM.get(row.domain) || {}).name)}» → «${escH(n.name)}», ${escH(row.name)}.`);
    log('земля: название', n.id, okk ? 'одобрено' : 'отклонено', who);
    return true;
  }
  // ── Оплата в GRAM / CROWN: счёт в orders (pack = land | castle, target = владение), бронь в lands, приём — settle() в server.mjs ──
  const orderOf = (id) => db.prepare('SELECT * FROM orders WHERE id=?').get(id);
  // снять брони, чьи счета истекли (оплата после срока решается в payable/onPaid)
  function cleanup() {
    db.prepare("UPDATE orders SET status='expired' WHERE status='pending' AND expires_at<? AND pack IN ('land','castle')").run(now());
    for (const r of db.prepare("SELECT domain, order_id FROM lands WHERE status='pending' AND via IN ('GRAM','CROWN')").all()) {
      const o = r.order_id ? orderOf(r.order_id) : null;
      if (!o || o.status === 'expired') db.prepare("DELETE FROM lands WHERE domain=? AND status='pending' AND order_id IS ?").run(r.domain, r.order_id);
    }
    for (const r of db.prepare("SELECT domain, castle_transfer FROM lands WHERE castle_transfer LIKE 'order:%' AND castle_at IS NULL").all()) {
      const o = orderOf(+r.castle_transfer.slice(6));
      if (!o || o.status === 'expired') db.prepare('UPDATE lands SET castle_transfer=NULL, castle_try=NULL WHERE domain=? AND castle_transfer=?').run(r.domain, r.castle_transfer);
    }
  }
  function newOrder(user, kind, target, gold, cur) {
    const gram = gramOf(gold), due = pay.crownPrice(gram), amount = cur === 'CROWN' ? due : gram, t = now();
    const id = db.prepare('INSERT INTO orders(tgid, pack, cur, amount, crown, rate, status, wallet, ref_by, created_at, expires_at, disc_pct, target) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(user.tgid, kind, cur, amount, due, pay.rate() || 0, 'pending', '', user.ref_by || null, t, t + HOLD, 0, target).lastInsertRowid;
    db.prepare('UPDATE orders SET code=? WHERE id=?').run('CL' + id + crypto.randomBytes(2).toString('hex').toUpperCase(), id);
    const o = orderOf(id);
    log('счёт', o.code, user.tgid, kind, target, amount, cur);
    return o;
  }
  // { order } | { error }. Повторный запрос той же покупки в той же валюте отдаёт тот же счёт.
  function order(user, { kind, domain, cur, game }) {
    if (OFF) return { error: 'land_closed' };
    if (cur !== 'GRAM' && cur !== 'CROWN') return { error: 'bad_cur' };
    if (!pay || !pay.ok()) return { error: 'land_off' };
    if (cur === 'CROWN' && !pay.fresh()) return { error: 'no_rate' };
    if (pay.blocked(user.tgid)) return { error: 'closed' };
    cleanup();
    if (kind === 'castle') {
      const row = game ? ownLand(user.tgid) : kingLand(user.tgid);
      if (!row) return { error: 'castle_no' };
      if (row.castle_at) return { error: 'castle_have' };
      if (row.castle_transfer && !row.castle_transfer.startsWith('order:')) return { error: 'land_busy' };   // идёт оплата голдой
      if (row.castle_transfer) {
        const o = orderOf(+row.castle_transfer.slice(6));
        if (o && o.status === 'pending' && o.cur === cur) return { order: o };
        if (o && o.status === 'pending') db.prepare("UPDATE orders SET status='expired' WHERE id=?").run(o.id);
      }
      const o = newOrder(user, 'castle', row.domain, CASTLE, cur);
      db.prepare('UPDATE lands SET castle_transfer=?, castle_try=? WHERE domain=?').run('order:' + o.id, now(), row.domain);
      return { order: o };
    }
    const d = DOM.get(domain);
    if (!d) return { error: 'land_bad' };
    let mine = db.prepare('SELECT * FROM lands WHERE tgid=?').get(user.tgid);
    if (mine && mine.status === 'paid') return { error: 'land_have' };
    const ph = phase(user.tgid, undefined, !!game); if (!ph.can) return { error: ph.why };
    if (mine && mine.status === 'pending') {
      if (!mine.via || mine.via === 'gold' || mine.via === 'crown-game') return { error: 'land_busy' };   // идёт оплата голдой
      const o = mine.order_id ? orderOf(mine.order_id) : null;
      if (mine.domain === domain && o && o.status === 'pending' && o.cur === cur) return { order: o };
      if (o && o.status === 'pending') db.prepare("UPDATE orders SET status='expired' WHERE id=?").run(o.id);
      db.prepare("DELETE FROM lands WHERE domain=? AND status='pending'").run(mine.domain); mine = null;
    }
    if (db.prepare('SELECT 1 FROM lands WHERE domain=?').get(domain)) return { error: 'land_taken' };
    const o = newOrder(user, 'land', domain, d.price, cur);
    try { db.prepare("INSERT INTO lands(domain, tgid, name, price, status, transfer, created_at, via, order_id) VALUES(?,?,?,?, 'pending', ?, ?, ?, ?)").run(domain, user.tgid, maskName(user), d.price, 'order:' + o.id, now(), cur, o.id); }
    catch (e) { db.prepare("UPDATE orders SET status='expired' WHERE id=?").run(o.id); return { error: 'land_taken' }; }
    return { order: o };
  }
  // Можно ли засчитать оплату этого счёта (в т.ч. пришедшую после срока): земля не занята другим, у игрока ещё нет земли / замка.
  function payable(o) {
    if (o.pack === 'castle') { const r = db.prepare("SELECT * FROM lands WHERE domain=? AND tgid=? AND status='paid'").get(o.target, o.tgid); return !!r && !r.castle_at; }
    if (o.pack !== 'land' || !DOM.has(o.target)) return false;
    if (db.prepare("SELECT 1 FROM lands WHERE tgid=? AND status='paid'").get(o.tgid)) return false;
    const r = db.prepare('SELECT * FROM lands WHERE domain=?').get(o.target);
    return !r || (r.tgid === o.tgid && r.status !== 'paid');
  }
  const titleOf = (domain) => { const r = db.prepare('SELECT title FROM lands WHERE domain=?').get(domain); return (r && r.title) || (DOM.get(domain) || {}).name || String(domain); };
  const orderName = (o) => o.pack === 'castle' ? { ru: `Замок на владении «${titleOf(o.target)}»`, en: `Castle on “${titleOf(o.target)}”` } : { ru: `Владение «${titleOf(o.target)}»`, en: `Domain “${(DOM.get(o.target) || {}).name || o.target}”` };
  const comment = (o) => `Crownville New Lands: ${o.pack === 'castle' ? 'castle' : 'land'} #${o.target}, order ${o.code}`;
  // Оплата засчитана (orders уже paid): отдаём владение / замок, пишем игроку и нам.
  function onPaid(o, t) {
    const u = db.prepare('SELECT * FROM users WHERE tgid=?').get(o.tgid) || {}, ru = /^(ru|uk|be|kk)/i.test(u.lang || ''), nm = maskName(u.tgid ? u : { tgid: o.tgid, username: '' });
    let text;
    if (o.pack === 'castle') {
      db.prepare('UPDATE lands SET castle_at=?, castle_transfer=? WHERE domain=? AND tgid=?').run(now(), 'order:' + o.id, o.target, o.tgid);
      text = ru ? `🏰 Оплата получена! Замок на владении «${titleOf(o.target)}» ваш. В игре он встанет на вашей земле.` : `🏰 Payment received! The castle on “${titleOf(o.target)}” is yours. In the game it will stand on your land.`;
      tell(`🏰 <b>Новые Земли: куплен замок</b>\n${escH(nm)} (<code>${o.tgid}</code>) на владении «${escH(titleOf(o.target))}» за ${t.amount} ${t.kind}.`);
    } else {
      const d = DOM.get(o.target) || {};
      const r = db.prepare('SELECT * FROM lands WHERE domain=?').get(o.target);
      if (r) db.prepare("UPDATE lands SET status='paid', paid_at=?, via=?, order_id=?, transfer=? WHERE domain=? AND tgid=?").run(now(), o.cur, o.id, 'order:' + o.id, o.target, o.tgid);
      else db.prepare("INSERT INTO lands(domain, tgid, name, price, status, transfer, created_at, paid_at, via, order_id) VALUES(?,?,?,?, 'paid', ?, ?, ?, ?, ?)").run(o.target, o.tgid, nm, d.price || 0, 'order:' + o.id, now(), now(), o.cur, o.id);
      text = ru ? `🌍 Оплата получена! Владение «${d.name}» ваше. Оно будет вашим в игре, когда откроются Новые Земли.` : `🌍 Payment received! The domain “${d.name}” is yours. It will be yours in the game when the New Lands open.`;
      tell(`🌍 <b>Новые Земли: продано владение «${escH(d.name || o.target)}»</b>\n${escH(nm)} (<code>${o.tgid}</code>) за ${t.amount} ${t.kind}.\nПродано владений: ${db.prepare("SELECT COUNT(*) c FROM lands WHERE status='paid'").get().c} из ${DOM.size}`);
    }
    dumpOwners();
    tg('sendMessage', { chat_id: o.tgid, text, reply_markup: { inline_keyboard: [[{ text: ru ? '🌍 Открыть пресейл' : '🌍 Open the presale', web_app: { url: BASE_URL } }]] } }).catch(() => {});
    log('земля: оплачено', o.pack, o.target, o.tgid, t.amount, t.kind);
  }
  // Фоновый повтор зависших (сеть) броней: тем же transferId; через 30 минут без ответа моста — снять и сообщить.
  let busy = false;
  setInterval(async () => {
    if (busy || !SECRET) return; busy = true;
    try {
      for (const row of db.prepare("SELECT * FROM lands WHERE castle_transfer IS NOT NULL AND castle_transfer NOT LIKE 'order:%' AND castle_transfer NOT LIKE 'hold:%' AND castle_at IS NULL AND castle_try < ?").all(now() - 60000)) {
        const r = await castleSettle(row);
        if (!r.ok && r.error === 'network' && now() - row.castle_try > 30 * 60000) {
          db.prepare('UPDATE lands SET castle_try=? WHERE domain=?').run(now() + 365 * 86400000, row.domain);   // больше не повторять сам
          tell(`⚠️ <b>Новые Земли: покупка замка не подтвердилась</b>\nВладение ${row.domain}, игрок <code>${row.tgid}</code>, transfer <code>${row.castle_transfer}</code>. Проверьте вручную, списалась ли голда.`);
        }
      }
      cleanup();
      for (const row of db.prepare("SELECT * FROM lands WHERE status='pending' AND (via IS NULL OR via='gold') AND created_at < ?").all(now() - 60000)) {
        const r = settle(row, await debit(row));
        if (!r.ok && r.error === 'network' && now() - row.created_at > 30 * 60000) {
          db.prepare("UPDATE lands SET status='stuck' WHERE domain=? AND status='pending'").run(row.domain);
          tell(`⚠️ <b>Новые Земли: покупка владения не подтвердилась</b>\nВладение ${row.domain}, игрок <code>${row.tgid}</code>, ${row.price} голды, transfer <code>${row.transfer}</code>. Мост Crownville 30 минут не отвечает — проверьте вручную, списалась ли голда.`);
        }
      }
    } finally { busy = false; }
  }, 60000);

  function state(user) {
    cleanup();
    const taken = {};
    for (const r of db.prepare("SELECT domain, name, tgid, status, title, castle_at FROM lands WHERE status IN ('paid','pending','stuck')").all()) taken[r.domain] = { n: r.status === 'paid' ? r.name : '', me: !!user && r.tgid === user.tgid, paid: r.status === 'paid', title: r.title || '', castle: !!r.castle_at };
    const kl = user ? kingLand(user.tgid) : null;
    const np = kl ? db.prepare("SELECT name FROM land_names WHERE domain=? AND status='pending'").get(kl.domain) : null;
    const mine = kl ? { domain: kl.domain, king: true, castle: !!kl.castle_at, castlePending: !!(kl.castle_transfer && !kl.castle_transfer.startsWith('order:') && !kl.castle_at), renameAt: kl.renamed_at ? kl.renamed_at + RENAME_MS : 0, namePending: np ? np.name : '' } : null;
    const Q = queue();
    const ph = user ? phase(user.tgid, Q) : { can: false, why: 'auth' };
    // очередь Королей: всего, кто выбирает сейчас и до какого времени, моё место и самое позднее начало моего хода
    const h = Q.head >= 0 ? Q.q[Q.head] : null, mi = user ? Q.q.findIndex((x) => x.tgid === user.tgid) : -1;
    const qs = { n: Q.q.length, turnMin: TURN / 60000, done: Q.head < 0 && now() >= KING_AT,
      cur: h ? { pos: Q.head + 1, name: nameOf(h.tgid), until: h.until } : null,
      me: mi >= 0 ? { pos: mi + 1, st: Q.q[mi].st, until: Q.q[mi].until || 0, eta: Q.q[mi].st === 'wait' && h ? h.until + (mi - Q.head - 1) * TURN : now() < KING_AT ? KING_AT + mi * TURN : 0 } : null };
    return { inGame: BOT_OFF, kingAt: KING_AT, founderAt: FOUNDER_AT, allAt: ALL_AT, can: ph.can && !!SECRET, why: ph.can ? (SECRET ? '' : 'land_off') : ph.why, taken, queue: qs, mine, castlePrice: CASTLE, gramPerM: GRAM_PER_M, cryptoOk: !!(pay && pay.ok()), prices: Object.fromEntries([...DOM].map(([k, v]) => [k, v.price])) };
  }
  async function api(p, user, j) {
    if (p === '/api/land/gold') { const g = await goldOf(user.tgid); return g ? { ok: true, exists: g.exists, gold: g.gold } : { ok: false, error: 'network' }; }
    if (p === '/api/land/buy') {
      const r = await buy(user, +j.domain);
      if (r.error === 'insufficient_gold' && !r.have) { const g = await goldOf(user.tgid); if (g) r.have = g.gold; }
      return r;
    }
    if (p === '/api/land/castle') {
      const r = await castle(user);
      if (r.error === 'insufficient_gold' && !r.have) { const g = await goldOf(user.tgid); if (g) r.have = g.gold; }
      return r;
    }
    if (p === '/api/land/rename') return rename(user, j.name);
    return { ok: false, error: 'not_found' };
  }
  log('земля за голду:', OFF ? 'выключена' : BOT_OFF ? 'в боте закрыта (продаёт игра)' : 'Короли с ' + new Date(KING_AT).toISOString(), '| мост', SECRET ? API : 'без секрета (покупка закрыта)', '| баланс', SCOPE);
  return { state, api, onCallback, order, payable, onPaid, orderName, comment, _nameCheck: nameCheck,
    buy, castle, onOwners: (f) => { onOwners = f; },   // Олег 09.11: для land-game.mjs
    _in: { DOM, CASTLE, GRAM_PER_M, gramOf, cleanup, orderOf, dumpOwners, tell, ownLand, goldOf, OFF, BOT_OFF, SECRET: !!SECRET } };
}
