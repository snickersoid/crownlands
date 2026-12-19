// Олег 09.11: земля в магазине игры «Новые Земли» — внутренний API для сервера игры (136).
// Единый список владельцев — lands.db здесь (PRIMARY KEY по владению + UNIQUE по игроку), игра — витрина и касса.
// Доступ: заголовок X-Land-Secret = LAND_GAME_SECRET и адрес из LAND_GAME_IPS (за nginx — X-Real-IP). Нет секрета — API закрыт.
//   GET  /internal/land/list[?tgid=]       владения: цена голда/TON/CROWN, свободно/бронь/продано, владелец (tg), замок
//   GET  /internal/land/me?tgid=           моё владение / бронь
//   POST /internal/land/buy-gold           {tgid, domain, name?}    голда Crownville 1.0 через мост (как в боте, transferId детерминированный)
//   POST /internal/land/castle-gold        {tgid}                   замок за голду — только владельцу земли
//   POST /internal/land/order              {tgid, kind, domain?, wallet?, connect?}  счёт TON (orders, pack land|castle, target), оплата сверяется по блокчейну здесь
//   POST /internal/land/order-status       {tgid, id}
//   POST /internal/land/reserve            {tgid, kind, domain?, op}  CROWN с игрового счёта: бронь на LAND_GAME_HOLD_MIN минут
//   POST /internal/land/commit             {tgid, hold, spent}      игра уже списала CROWN → владение/замок продано
//   POST /internal/land/release            {tgid, hold}             снять бронь (игра не смогла списать / игрок передумал)
// После каждой продажи — POST на LAND_GAME_HOOK (полный список владельцев, тот же секрет) + прежний data/land-owners.json.
import crypto from 'crypto';

export function makeLandGame({ db, ENV, LAND, log, maskName, rate, fresh, crownPrice, payOk, blocked, txFor, payComment, wallet, parseWallet }) {
  const SECRET = ENV.LAND_GAME_SECRET || '';
  const IPS = String(ENV.LAND_GAME_IPS ?? '<SERVER_IP>,127.0.0.1,::1,::ffff:127.0.0.1').split(',').map((s) => s.trim()).filter(Boolean);
  const HOOK = ENV.LAND_GAME_HOOK || '';
  const HOLD = Math.max(1, +(ENV.LAND_GAME_HOLD_MIN || 5)) * 60000;
  const REF_BOT = ENV.LAND_GAME_REF_BOT === '1';   // 0 (по умолчанию): рефералку за CROWN с игрового счёта платит сама игра (nlSpend → refPay), бот не платит второй раз
  const I = LAND._in;
  const now = () => Date.now();
  const TG = /^\d{3,20}$/;
  const err = (error, more) => ({ ok: false, error, ...(more || {}) });

  db.exec(`CREATE TABLE IF NOT EXISTS land_holds (id TEXT PRIMARY KEY, op TEXT UNIQUE, tgid TEXT, kind TEXT, domain INTEGER, gold INTEGER, gram REAL, crown INTEGER, rate REAL,
    status TEXT, created_at INTEGER, expires_at INTEGER, done_at INTEGER, spent REAL, order_id INTEGER)`);
  const holdOf = (id) => db.prepare('SELECT * FROM land_holds WHERE id=?').get(String(id || ''));
  const view = (h) => ({ id: h.id, kind: h.kind, domain: h.domain, gold: h.gold, ton: h.gram, crown: h.crown, rate: h.rate, status: h.status, expires_at: h.expires_at });

  function userOf(j) {
    const tgid = String(j.tgid || '');
    if (!TG.test(tgid)) return null;
    const u = db.prepare('SELECT * FROM users WHERE tgid=?').get(tgid);
    return u || { tgid, username: '', first_name: String(j.name || 'player').slice(0, 40), ref_by: null };
  }

  // снять бронь: строка в lands (земля) или castle_transfer (замок)
  function drop(h, st) {
    db.prepare('UPDATE land_holds SET status=?, done_at=? WHERE id=? AND status=?').run(st, now(), h.id, 'held');
    if (h.kind === 'castle') db.prepare('UPDATE lands SET castle_transfer=NULL, castle_try=NULL WHERE domain=? AND castle_transfer=?').run(h.domain, 'hold:' + h.id);
    else db.prepare("DELETE FROM lands WHERE domain=? AND status='pending' AND transfer=?").run(h.domain, 'hold:' + h.id);
  }
  function expire() { for (const h of db.prepare("SELECT * FROM land_holds WHERE status='held' AND expires_at<?").all(now())) drop(h, 'expired'); }
  setInterval(() => { try { expire(); } catch (e) { log('земля в игре: снятие броней', e.message); } }, 30000);

  function me(tgid) {
    const r = db.prepare('SELECT * FROM lands WHERE tgid=?').get(tgid);
    if (!r) return { domain: 0 };
    const h = r.status === 'pending' && r.via === 'crown-game' ? holdOf(String(r.transfer).slice(5)) : null;
    const ct = r.castle_transfer || '';
    return { domain: r.domain, status: r.status === 'paid' ? 'sold' : 'held', via: r.via || 'gold',
      title: r.title || '', castle: !!r.castle_at, castlePending: !!(ct && !r.castle_at), hold: h && h.status === 'held' ? view(h) : null,
      order: r.status !== 'paid' && r.order_id ? r.order_id : (ct.startsWith('order:') && !r.castle_at ? +ct.slice(6) : 0) };
  }

  function list(tgid) {
    I.cleanup(); expire();
    const fr = fresh() && rate() > 0;
    const rows = new Map(db.prepare('SELECT domain, tgid, status, title, castle_at, via FROM lands').all().map((x) => [x.domain, x]));
    const domains = [...I.DOM].map(([id, d]) => {
      const x = rows.get(id), ton = I.gramOf(d.price), sold = !!x && x.status === 'paid';
      return { id, name: d.name, gold: d.price, ton, crown: fr ? crownPrice(ton) : 0, status: !x ? 'free' : sold ? 'sold' : 'held',
        owner: sold ? x.tgid : '', title: (x && x.title) || '', castle: !!(x && x.castle_at), via: sold ? (x.via || 'gold') : '', mine: !!(x && tgid && x.tgid === tgid) };
    });
    const cg = I.gramOf(I.CASTLE);
    return { ok: true, open: !I.OFF, botSale: !I.BOT_OFF, goldOk: I.SECRET, tonOk: payOk(), rate: fr ? rate() : 0, gramPerM: I.GRAM_PER_M, holdMin: HOLD / 60000,
      castle: { gold: I.CASTLE, ton: cg, crown: fr ? crownPrice(cg) : 0 }, domains, me: tgid && TG.test(tgid) ? me(tgid) : null };
  }

  async function buyGold(j) {
    const user = userOf(j); if (!user) return err('bad_tgid');
    const r = await LAND.buy(user, +j.domain, { game: true });
    if (r.error === 'insufficient_gold' && !r.have) { const g = await I.goldOf(user.tgid); if (g) r.have = g.gold; }
    return r;
  }
  async function castleGold(j) {
    const user = userOf(j); if (!user) return err('bad_tgid');
    const r = await LAND.castle(user, { game: true });
    if (r.error === 'insufficient_gold' && !r.have) { const g = await I.goldOf(user.tgid); if (g) r.have = g.gold; }
    return r;
  }

  // Счёт TON (= GRAM пресейла), как у бота: orders(pack land|castle, target), бронь в lands, приём — сверка по блокчейну (server.mjs settle → LAND.onPaid)
  async function order(j) {
    const user = userOf(j); if (!user) return err('bad_tgid');
    const kind = j.kind === 'castle' ? 'castle' : 'land';
    const cur = String(j.cur || 'TON').toUpperCase();
    if (cur !== 'TON' && cur !== 'GRAM') return err('bad_cur');   // CROWN — только с игрового счёта (reserve/commit)
    let w = '';
    if (j.wallet) { try { w = parseWallet(String(j.wallet)); } catch (e) { return err('bad_wallet'); } }
    const r = LAND.order(user, { kind, domain: +j.domain, cur: 'GRAM', game: true });
    if (r.error) return err(r.error);
    let o = r.order;
    if (w && w !== o.wallet) { db.prepare('UPDATE orders SET wallet=? WHERE id=?').run(w, o.id); o = { ...o, wallet: w }; }
    let tx = null;
    if (j.connect) { tx = await txFor(o); if (tx && tx.error) return err(tx.error); }
    return { ok: true, order: { id: o.id, code: o.code, kind: o.pack, domain: o.target, amount: o.amount, cur: 'TON', expires_at: o.expires_at, comment: payComment(o) }, wallet: wallet(), tx };
  }
  function orderStatus(j) {
    const user = userOf(j); if (!user) return err('bad_tgid');
    I.cleanup();
    const o = db.prepare("SELECT id, pack, status, code, amount, cur, expires_at, target FROM orders WHERE id=? AND tgid=? AND pack IN ('land','castle')").get(+j.id || 0, user.tgid);
    return o ? { ok: true, order: { id: o.id, kind: o.pack, domain: o.target, status: o.status, code: o.code, amount: o.amount, cur: o.cur === 'GRAM' ? 'TON' : o.cur, expires_at: o.expires_at } } : err('not_found');
  }

  // CROWN с игрового счёта: бронь → игра списывает (ключ операции = 'land:' + hold.id) → commit; не вышло — release (игра возвращает CROWN)
  function reserve(j) {
    const user = userOf(j); if (!user) return err('bad_tgid');
    if (I.OFF) return err('land_closed');
    if (!fresh() || !(rate() > 0)) return err('no_rate');
    if (blocked(user.tgid)) return err('closed');
    const op = String(j.op || '').slice(0, 80); if (!op) return err('bad_op');
    I.cleanup(); expire();
    const old = db.prepare('SELECT * FROM land_holds WHERE op=?').get(op);
    if (old) return old.tgid !== user.tgid ? err('bad_op') : old.status === 'held' ? { ok: true, hold: view(old), again: true } : err('hold_' + old.status, { hold: view(old) });
    const kind = j.kind === 'castle' ? 'castle' : 'land';
    const id = 'H' + crypto.randomBytes(6).toString('hex'), t = now();
    const tx = db.transaction(() => {
      let gold, domain;
      if (kind === 'castle') {
        const row = I.ownLand(user.tgid);
        if (!row) return err('castle_no');
        if (row.castle_at) return err('castle_have');
        const ct = row.castle_transfer || '';
        if (ct.startsWith('hold:')) { const h = holdOf(ct.slice(5)); return h && h.status === 'held' ? { ok: true, hold: view(h), again: true } : err('land_busy'); }
        if (ct.startsWith('order:')) {   // был открыт счёт TON на замок — платит CROWN: счёт гасим
          db.prepare("UPDATE orders SET status='expired' WHERE id=? AND status='pending'").run(+ct.slice(6));
          db.prepare('UPDATE lands SET castle_transfer=NULL, castle_try=NULL WHERE domain=? AND castle_transfer=?').run(row.domain, ct);
        } else if (ct) return err('land_busy');   // идёт оплата голдой
        if (!db.prepare('UPDATE lands SET castle_transfer=?, castle_try=? WHERE domain=? AND castle_transfer IS NULL AND castle_at IS NULL').run('hold:' + id, t, row.domain).changes) return err('land_busy');
        gold = I.CASTLE; domain = row.domain;
      } else {
        const d = I.DOM.get(+j.domain); if (!d) return err('land_bad');
        const mine = db.prepare('SELECT * FROM lands WHERE tgid=?').get(user.tgid);
        if (mine && mine.status === 'paid') return err('land_have');
        const other = db.prepare('SELECT tgid FROM lands WHERE domain=?').get(d.id);
        if (other && other.tgid !== user.tgid) return err('land_taken');
        if (mine) {
          if (mine.via === 'crown-game') {
            const h = holdOf(String(mine.transfer).slice(5));
            if (h && h.status === 'held' && mine.domain === d.id) return { ok: true, hold: view(h), again: true };
            if (h && h.status === 'held') drop(h, 'released');
            else db.prepare("DELETE FROM lands WHERE domain=? AND status='pending' AND transfer=?").run(mine.domain, mine.transfer);
          } else if (mine.status === 'pending' && (mine.via === 'GRAM' || mine.via === 'CROWN')) {   // был открыт счёт — передумал и платит CROWN из игры
            if (mine.order_id) db.prepare("UPDATE orders SET status='expired' WHERE id=? AND status='pending'").run(mine.order_id);
            db.prepare("DELETE FROM lands WHERE domain=? AND status='pending' AND tgid=?").run(mine.domain, user.tgid);
          } else return err('land_busy');   // идёт оплата голдой (или зависла — разбирает Олег)
        }
        db.prepare("INSERT INTO lands(domain, tgid, name, price, status, transfer, created_at, via) VALUES(?,?,?,?, 'pending', ?, ?, 'crown-game')").run(d.id, user.tgid, maskName(user), d.price, 'hold:' + id, t);
        gold = d.price; domain = d.id;
      }
      const gram = I.gramOf(gold), crown = crownPrice(gram);
      db.prepare("INSERT INTO land_holds(id, op, tgid, kind, domain, gold, gram, crown, rate, status, created_at, expires_at) VALUES(?,?,?,?,?,?,?,?,?, 'held', ?, ?)")
        .run(id, op, user.tgid, kind, domain, gold, gram, crown, rate(), t, t + HOLD);
      return { ok: true, hold: view(holdOf(id)) };
    });
    try { return tx.immediate(); } catch (e) { if (/UNIQUE|PRIMARY/i.test(e.message)) return err('land_taken'); throw e; }
  }

  function commit(j) {
    const user = userOf(j); if (!user) return err('bad_tgid');
    const h0 = holdOf(j.hold);
    if (!h0 || h0.tgid !== user.tgid) return err('hold_bad');
    if (h0.status === 'committed') return { ok: true, again: true, kind: h0.kind, domain: h0.domain, order: h0.order_id };
    if (h0.status === 'held' && h0.expires_at < now()) drop(h0, 'expired');
    const h = holdOf(h0.id);
    if (h.status !== 'held') return err('hold_' + h.status, { refund: true });
    const spent = Number(j.spent);
    if (!(spent >= h.crown - 1e-6)) return err('underpaid', { need: h.crown, refund: true });
    const t = now(), u = db.prepare('SELECT ref_by FROM users WHERE tgid=?').get(h.tgid) || {};
    let oid;
    try {
      oid = db.transaction(() => {
        const id = db.prepare('INSERT INTO orders(tgid, pack, cur, amount, crown, rate, status, wallet, ref_by, created_at, expires_at, paid_at, disc_pct, target, tx) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(h.tgid, h.kind, 'CROWN-GAME', spent, h.crown, h.rate, 'paid', '', REF_BOT ? (u.ref_by || null) : null, h.created_at, h.expires_at, t, 0, h.domain, 'game:' + h.id).lastInsertRowid;
        db.prepare('UPDATE orders SET code=? WHERE id=?').run('CG' + id + crypto.randomBytes(2).toString('hex').toUpperCase(), id);   // CG — не совпадает с кодами счетов CL, сверка по блокчейну их не трогает
        const ch = h.kind === 'castle'
          ? db.prepare('UPDATE lands SET castle_at=?, castle_transfer=? WHERE domain=? AND tgid=? AND castle_transfer=? AND castle_at IS NULL').run(t, 'order:' + id, h.domain, h.tgid, 'hold:' + h.id).changes
          : db.prepare("UPDATE lands SET status='paid', paid_at=?, order_id=?, transfer=? WHERE domain=? AND tgid=? AND status='pending' AND transfer=?").run(t, id, 'order:' + id, h.domain, h.tgid, 'hold:' + h.id).changes;
        if (ch !== 1) throw new Error('hold_lost');
        db.prepare("UPDATE land_holds SET status='committed', done_at=?, spent=?, order_id=? WHERE id=? AND status='held'").run(t, spent, id, h.id);
        return id;
      }).immediate();
    } catch (e) {
      if (e.message === 'hold_lost') { drop(h, 'expired'); return err('hold_expired', { refund: true }); }
      throw e;
    }
    I.dumpOwners();
    const d = I.DOM.get(h.domain) || {}, nm = maskName(userOf({ tgid: h.tgid }));
    I.tell(h.kind === 'castle'
      ? `🏰 <b>Новые Земли: куплен замок (в игре)</b>\n${nm} (<code>${h.tgid}</code>) на владении «${d.name || h.domain}» за ${spent} CROWN с игрового счёта.`
      : `🌍 <b>Новые Земли: продано владение «${d.name || h.domain}» (в игре)</b>\n${nm} (<code>${h.tgid}</code>) за ${spent} CROWN с игрового счёта.\nПродано владений: ${db.prepare("SELECT COUNT(*) c FROM lands WHERE status='paid'").get().c} из ${I.DOM.size}`);
    log('земля в игре: продано за CROWN', h.kind, h.domain, h.tgid, spent, 'бронь', h.id, 'счёт', oid);
    return { ok: true, kind: h.kind, domain: h.domain, order: oid };
  }

  function release(j) {
    const user = userOf(j); if (!user) return err('bad_tgid');
    const h = holdOf(j.hold);
    if (!h || h.tgid !== user.tgid) return err('hold_bad');
    if (h.status === 'committed') return err('hold_committed');
    if (h.status === 'held') drop(h, 'released');
    return { ok: true, status: holdOf(h.id).status };
  }

  // ── Весть игре: полный список владельцев после каждой продажи (идёт вслед за land-owners.json) ──
  let hookT = null, seq = 0;
  const owners = () => db.prepare("SELECT domain, tgid, title, castle_at, paid_at, via FROM lands WHERE status='paid' ORDER BY domain").all()
    .map((r) => ({ ...r, via: r.via || 'gold', domainName: (I.DOM.get(r.domain) || {}).name || '' }));
  async function push(tries) {
    if (!HOOK || !SECRET) return;
    try {
      const r = await fetch(HOOK, { method: 'POST', headers: { 'content-type': 'application/json', 'x-land-secret': SECRET },
        body: JSON.stringify({ event: 'owners', at: now(), seq: ++seq, owners: owners() }), signal: AbortSignal.timeout(8000) });
      if (!r.ok) throw new Error('HTTP ' + r.status);
    } catch (e) {
      if (tries < 4) setTimeout(() => push(tries + 1), [5, 30, 120, 600][tries] * 1000);
      else log('земля в игре: игра не приняла список владельцев', e.message);
    }
  }
  LAND.onOwners(() => { clearTimeout(hookT); hookT = setTimeout(() => push(0), 300); });

  let badAt = 0;
  async function handle(req, res, url, J) {
    const ip = String(req.headers['x-real-ip'] || req.socket.remoteAddress || '');
    const sec = String(req.headers['x-land-secret'] || '');
    const ok = SECRET && (!IPS.length || IPS.includes(ip)) && sec.length === SECRET.length && crypto.timingSafeEqual(Buffer.from(sec), Buffer.from(SECRET));
    if (!ok) { if (now() - badAt > 60000) { badAt = now(); log('земля в игре: отказ', ip, SECRET ? '' : '(нет LAND_GAME_SECRET)'); } return J({ ok: false, error: SECRET ? 'forbidden' : 'off' }, 403); }
    const p = url.pathname.slice('/internal/land/'.length);
    let j = {};
    if (req.method === 'GET') j = Object.fromEntries(url.searchParams);
    else if (req.method === 'POST') {
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 8000) return J({ ok: false, error: 'big' }, 413); }
      try { j = JSON.parse(raw || '{}'); } catch (e) { return J({ ok: false, error: 'json' }, 400); }
    } else return J({ ok: false, error: 'method' }, 405);
    const GET = { list: () => list(String(j.tgid || '')), me: () => { const u = userOf(j); return u ? { ok: true, me: me(u.tgid) } : err('bad_tgid'); } };
    const POST = { 'buy-gold': buyGold, 'castle-gold': castleGold, order, 'order-status': orderStatus, reserve, commit, release };
    const f = req.method === 'GET' ? GET[p] : POST[p];
    if (!f) return J({ ok: false, error: 'not_found' }, 404);
    try { return J(await f(j)); } catch (e) { log('земля в игре:', p, e.message); return J({ ok: false, error: 'server' }, 500); }
  }

  log('земля в игре:', SECRET ? 'API открыт' : 'нет LAND_GAME_SECRET — API закрыт', '| весть игре', HOOK ? 'да' : 'нет', '| бронь CROWN', HOLD / 60000, 'мин', '| продажа в боте', I.BOT_OFF ? 'закрыта' : 'открыта');
  return { handle, list, reserve, commit, release, expire, _push: push };
}
