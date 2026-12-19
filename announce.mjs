// Оповещение о покупке пака Новых Земель в чаты Crownville (владелец 08.10.2026).
// Пишет тот же бот, что уже сообщает в чат о пополнениях и покупках основной игры: его токен и список чатов берём
// из работающего контейнера игры, своих копий не держим. Вид как у поста о пополнении: картинка с суммой и подпись.
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const run = (cmd, args) => new Promise((res) => execFile(cmd, args, { timeout: 20000 }, (e, out) => res(e ? '' : String(out).trim())));
// активная кнопка под постом: открывает бота пресейла (владелец 08.10.2026: с кнопкой лучше)
const BUTTON = { inline_keyboard: [[{ text: '🏰 Open the presale', url: 'https://t.me/NewCrownLandsBot' }]] };
const FOOTER = '\n\n📢 <a href="https://t.me/hificrownville">Channel</a>  |  💬 <a href="https://t.me/chathificrownville">Chat</a>  |  🏰 <a href="https://t.me/NewCrownLandsBot">Presale</a>';

// Картинка: общий фон оповещения (public/announce-bg.jpg, если его положили), иначе картинка самого пака; поверх сумма.
async function picture(packId, label) {
  const bg = [path.join(DIR, 'public', 'announce-bg.jpg'), path.join(DIR, 'public', 'packs', packId + '.jpg')].find((f) => fs.existsSync(f));
  if (!bg) return null;
  const out = '/tmp/crownlands-announce-' + packId + '.jpg';
  await run('convert', [bg, '-resize', '1280x', '-gravity', 'south', '-font', 'Helvetica-Bold', '-pointsize', '104',
    '-stroke', '#1a0e00', '-strokewidth', '14', '-annotate', '+0+70', label,
    '-stroke', 'none', '-fill', '#FFD700', '-annotate', '+0+70', label, '-quality', '90', out]);
  try { return fs.readFileSync(fs.existsSync(out) ? out : bg); } catch (e) { return null; }
}

// Каким ботом писать в чат. Бот статистики игры в Crownville Chat ограничен в правах, и первое настоящее оповещение
// (Король, 08.10.2026) из чата пропало сразу после отправки. Member Rewards Bot там администратор, поэтому пишем им
// (владелец просил именно его); его токен берём из тех же настроек игры. Если его нет, пишем ботом статистики.
let adminBot = null;
async function chatBotToken() {
  if (adminBot) return adminBot;
  const extra = (await run('docker', ['exec', 'crownville-prod', 'printenv', 'EXTRA_STATS_BOTS'])).split(';').map((e) => e.split('|')[0].trim()).filter(Boolean);
  for (const t of extra) {
    try { const me = await fetch(`https://api.telegram.org/bot${t}/getMe`, { signal: AbortSignal.timeout(10000) }).then((x) => x.json()); if (me.ok && me.result.username === 'MemberRewardsBot') { adminBot = t; return t; } } catch (e) {}
  }
  return run('docker', ['exec', 'crownville-prod', 'printenv', 'STATS_BOT_TOKEN']);
}

// onlyChat: отправить только туда (образец владельцу), иначе во все чаты бота игры.
export async function announcePack({ packId, packName, who, amount, kind, left, supply, onlyChat, sample, botToken }) {
  const token = botToken || await chatBotToken();
  const chats = onlyChat ? [String(onlyChat)] : (await run('docker', ['exec', 'crownville-prod', 'printenv', 'STATS_CHAT_IDS'])).split(',').map((s) => s.trim()).filter(Boolean);
  if (!token || !chats.length) return { ok: false, why: 'нет токена или чатов бота игры' };
  const few = left > 0 && left <= Math.max(3, supply * 0.1);
  const caption = [
    '🏰 <b>New Lands presale!</b>',
    '',
    `🎉 <b>${who}</b> purchased the <b>"${packName}"</b> pack`,
    `💰 Price: <b>${amount} ${kind}</b>`,
    `📦 Left: <b>${left}</b> of ${supply}${few ? ' — last ones!' : ''}`,
  ].join('\n') + (sample ? '\n\n<i>Sample post, no real purchase.</i>' : '') + FOOTER;
  const img = await picture(packId, `${amount} ${kind}`);
  const res = [];
  for (const chat of chats) {
    let r = null;
    try {
      if (img) {
        const form = new FormData();
        form.append('chat_id', chat); form.append('caption', caption); form.append('parse_mode', 'HTML'); form.append('reply_markup', JSON.stringify(BUTTON));
        form.append('photo', new Blob([img], { type: 'image/jpeg' }), 'pack.jpg');
        r = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: 'POST', body: form, signal: AbortSignal.timeout(30000) }).then((x) => x.json());
      }
      if (!r || !r.ok) r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chat, text: caption, parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: BUTTON }), signal: AbortSignal.timeout(20000) }).then((x) => x.json());
    } catch (e) { r = { ok: false, description: e.message }; }
    if (r && !r.ok && /chat not found/i.test(r.description || '')) continue;   // старый чат из настроек игры, которого уже нет
    res.push({ chat, ok: !!(r && r.ok), id: r && r.ok ? r.result.message_id : 0, why: r && r.ok ? '' : String(r && r.description || '').slice(0, 80) });
  }
  return { ok: res.length > 0 && res.every((x) => x.ok), res };
}
