// Claude 21.10 (Алексей): «говорить с лошадью» в открытом мире. Админы (Алексей, Дрон, Олег) жмут 🐴 в игре и говорят —
// голос + снимок экрана + где стоит герой уходят задачей в автопилот (как голосовое в бот). Ответы автопилота этому админу
// игра забирает лентой /horse/feed и показывает репликой лошади. Секреты не трогаем: проверка initData — та же, что у /api/.
import fs from 'node:fs';
import path from 'node:path';

export function makeHorse({ tasksDir, adminIds, checkInitData, openaiKey }) {
  const ADMINS = adminIds.map(String);
  const TASKS_FILE = path.join(tasksDir, 'admin-tasks.jsonl');
  const FEED_FILE = path.join(tasksDir, 'horse-feed.jsonl');
  let seq = 0;
  try { const lines = fs.readFileSync(FEED_FILE, 'utf8').trim().split('\n'); seq = JSON.parse(lines[lines.length - 1]).id || 0; } catch (e) { /* пусто */ }

  function save(buf, name) { const p = 'media-' + Date.now() + '-' + name; fs.writeFileSync(path.join(tasksDir, p), buf); return p; }
  async function transcribe(buf, mime, name) {
    if (!openaiKey) return '';
    const form = new FormData(); form.append('file', new Blob([buf], { type: mime }), name); form.append('model', 'whisper-1'); form.append('language', 'ru');
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + openaiKey }, body: form });
    return String((await r.json()).text || '').trim();
  }
  /** Каждое сообщение автопилота админу дублируется в ленту лошади (вызывается из flushOutbox). */
  function tee(chatId, text) {
    if (!ADMINS.includes(String(chatId))) return;
    if (/^Автопилот «Новые Земли», задача от /.test(String(text))) return;   // копии чужих задач в игру не несём
    try { fs.appendFileSync(FEED_FILE, JSON.stringify({ id: ++seq, ts: Date.now(), to: String(chatId), text: String(text).slice(0, 4000) }) + '\n'); } catch (e) { /* */ }
  }
  // Живой патч без перезагрузки: автопилот кладёт bot-tasks/horse-live/<кому|all>-<что>.js — игра админа выполняет его сразу.
  const LIVE_DIR = path.join(tasksDir, 'horse-live');
  function scanLive() {
    let files = []; try { files = fs.readdirSync(LIVE_DIR).filter((f) => f.endsWith('.js')).sort(); } catch (e) { return; }
    for (const f of files) {
      const fp = path.join(LIVE_DIR, f);
      try { const js = fs.readFileSync(fp, 'utf8').slice(0, 200000); const who = f.split('-')[0];
        fs.appendFileSync(FEED_FILE, JSON.stringify({ id: ++seq, ts: Date.now(), to: ADMINS.includes(who) ? who : '*', js, name: f }) + '\n');
        fs.renameSync(fp, fp + '.sent'); } catch (e) { console.error('[horse] live', f, e.message); }
    }
  }
  function feed(to, since) {
    scanLive();
    let out = [];
    try { out = fs.readFileSync(FEED_FILE, 'utf8').trim().split('\n').slice(-300).map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((r) => r && r.id > since && (r.to === to || r.to === '*')); } catch (e) { /* */ }
    return out.slice(-20);
  }

  /** true — запрос наш (ответ отправлен). */
  async function handle(req, res, url) {
    if (!url.pathname.startsWith('/horse/')) return false;
    const J = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
    if (req.method !== 'POST') { J({ error: 'method' }, 405); return true; }
    let size = 0; const chunks = [];
    for await (const c of req) { size += c.length; if (size > 6e6) { J({ error: 'big' }, 413); return true; } chunks.push(c); }
    let j; try { j = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch (e) { J({ error: 'json' }, 400); return true; }
    const au = checkInitData(j.initData);
    if (!au || !ADMINS.includes(au.id)) { J({ error: 'auth' }, 401); return true; }
    if (url.pathname === '/horse/feed') { J({ ok: true, items: feed(au.id, Number(j.since) || 0), last: seq }); return true; }
    if (url.pathname !== '/horse/voice') { J({ error: 'path' }, 404); return true; }

    fs.mkdirSync(tasksDir, { recursive: true });
    let text = String(j.text || '').trim().slice(0, 4000), audio = null, shot = null;
    try {
      if (j.audio) {
        const mime = String(j.mime || 'audio/webm').split(';')[0];
        const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : 'webm';
        const buf = Buffer.from(String(j.audio), 'base64'); audio = save(buf, 'horse.' + ext);
        const tr = await transcribe(buf, mime, 'voice.' + ext); if (tr) text = (text ? text + '\n' : '') + tr;
      }
      if (j.shot) shot = save(Buffer.from(String(j.shot).replace(/^data:image\/\w+;base64,/, ''), 'base64'), 'horse-screen.jpg');
    } catch (e) { console.error('[horse] media', e.message); }
    if (!text) { J({ ok: false, error: 'empty', say: 'Не расслышала. Скажи ещё раз?' }); return true; }
    const ctx = j.ctx && typeof j.ctx === 'object' ? JSON.stringify(j.ctx).slice(0, 1500) : '';
    const name = [au.first_name].filter(Boolean).join(' ') || au.username || au.id;
    const body = '🐴 Голосом из игры (бета «Новые Земли», открытый мир), говорит с лошадью:\n' + text
      + (ctx ? '\n\nГде герой и что вокруг (снято игрой в момент команды): ' + ctx : '')
      + (shot ? '\nНа приложенном снимке — экран игрока в этот момент.' : '')
      + (audio ? '\nЗапись голоса: ' + path.join(tasksDir, audio) : '')
      + '\n\nОтвечай коротко и по-русски от лица лошади, в женском роде («сделала», «поправила»). Если правка в клиенте беты — после выкладки игра сама подхватит новую версию (у админа она перезагрузится без закрытия мини-аппа); для мелких живых правок можно положить JS-патч — см. CLAUDE.md, раздел «Лошадь».';
    fs.appendFileSync(TASKS_FILE, JSON.stringify({ ts: new Date().toISOString(), fromId: Number(au.id), fromName: name, kind: 'voice', text: body, media: shot, forwarded: '', src: 'horse' }) + '\n');
    J({ ok: true, heard: text, say: 'Услышала: «' + text.slice(0, 300) + '». Берусь!' });
    return true;
  }
  return { handle, tee };
}
