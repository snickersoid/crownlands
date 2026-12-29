// Crownville: Новые Земли — пресейл стартер-паков открытого мира. Бот @NewCrownLandsBot + мини-приложение + приём оплаты.
// Служба ключей кошелька не знает: только адрес приёма. Оплата сверяется по блокчейну (tonapi) по коду в комментарии.
import http from 'http';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import Database from 'better-sqlite3';
import { announcePack } from './announce.mjs';
import { burn, sendCrown, queue, gramWallet } from './burn.mjs';
import { makeBB25 } from './bb25.mjs';
import { makeIntake } from './autopilot-intake.mjs';
import { makeLandGame } from './land-game.mjs';   // Олег 09.11: земля в магазине игры — внутренний API для сервера игры
import { makeLandSale } from './land-gold.mjs';   // Олег 26.10: владения за голду Crownville 1.0
import { makeHorse } from './horse-voice.mjs';   // Claude 21.10: голосовая лошадь в открытом мире → автопилот   // автопилот: задачи владельца, Олега и Дрона через бота пресейла
import { Address, beginCell, toNano } from '@ton/core';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ENV = {};
try { for (const l of fs.readFileSync(path.join(DIR, '.env'), 'utf8').split('\n')) { const i = l.indexOf('='); if (i > 0 && !l.trim().startsWith('#')) ENV[l.slice(0, i).trim()] = l.slice(i + 1).trim(); } } catch (e) {}
const BOT_TOKEN = ENV.BOT_TOKEN || '';
const BOT_NAME = ENV.BOT_NAME || 'NewCrownLandsBot';
const PORT = +(ENV.PORT || 3230);
const BASE_URL = ENV.BASE_URL || 'https://test.crownville.online/lands/';
// Олег 08.11: кнопки бота открывают пресейл с меткой ?from=bot; без метки (кнопка «Открыть» в списке чатов, главное мини-приложение из BotFather) страница уводит в игру
const PRESALE_URL = BASE_URL + (BASE_URL.includes('?') ? '&' : '?') + 'from=bot';
const OWNER_TG = ENV.OWNER_TG || '';
const JETTON = ENV.JETTON || 'EQAU00W6spteZHUV6UijgGkUXLT1ZP6E5NcDCYiUsGjtLzBs';
const RATE_URL = ENV.RATE_URL || 'https://test.crownville.online/cmapi/api/crownpay/rate';
const TONAPI_HDR = ENV.TONAPI_KEY ? { Authorization: 'Bearer ' + ENV.TONAPI_KEY } : {};
const REF_PCT = +(ENV.REF_PCT || 0);           // доля рефереру в CROWN от покупки друга; 0 = награда ещё не объявлена
// Амбассадоры: у них награда рефереру удвоена. Список Telegram id в data/ambassadors.json, читается на лету (не чаще раза в 30 с).
let ambCache = { at: 0, set: new Set() };
function ambassadors() { if (Date.now() - ambCache.at > 30000) { let a = []; try { a = JSON.parse(fs.readFileSync(path.join(DIR, 'data', 'ambassadors.json'), 'utf8')); } catch (er) {} ambCache = { at: Date.now(), set: new Set((Array.isArray(a) ? a : []).map(String)) }; } return ambCache.set; }
const isAmbassador = (tgid) => ambassadors().has(String(tgid));
const refPct = (tgid) => REF_PCT * (isAmbassador(tgid) ? 2 : 1);
const BURN_PCT = +(ENV.BURN_PCT || 50);
const SALE_OPEN = ENV.SALE_OPEN !== '0';       // 0 = витрина без покупки
const HOLD_MIN = +(ENV.HOLD_MIN || 30);        // сколько минут пак держится за игроком после нажатия «Купить»
const SALE_END = ENV.SALE_END ? Date.parse(ENV.SALE_END) : 0;   // после этой даты продажа закрывается сама
const saleOn = () => SALE_OPEN && !!PAY && (!SALE_END || Date.now() < SALE_END);
const BLACKLIST = new Set(['6522693092', '973357497']);   // Claude 23.11.2026: + 973357497 (угнанный аккаунт Lidiya, всё перенесено на 9194054219)
const LOST_IDS = new Set(['973357497']);   // Claude 23.11.2026 (владелец): угнанные аккаунты — бот молчит, приложение не пускает (touchUser -> null), рефссылки не работают
// Скидка держателям NFT: достаточно одного NFT коллекции, скидки складываются, потолок MAX_DISC
const NFT = { genesis: { addr: 'EQDSoIlm50Hrl3m18FtBQRMESf4Gt3DT5aD4SYf7pwSUjZwU', pct: +(ENV.GENESIS_PCT || 10) }, hydra: { addr: 'EQBANB_ReZ0yim_7Otwio7Ut6s-3tP9GBG6SadLpC9j1QHGZ', pct: +(ENV.HYDRA_PCT || 5) } };
const MAX_DISC = +(ENV.MAX_DISC || 15);
const PAY = ENV.PAY_WALLET ? Address.parse(ENV.PAY_WALLET) : null;
const PAY_RAW = PAY ? PAY.toRawString().toLowerCase() : '';
const PAY_FRIENDLY = PAY ? PAY.toString({ bounceable: false }) : '';

const PACKS = [
  { id: 'wanderer', gram: 6, supply: 1000, name: { ru: 'Путник', en: 'Wanderer' },
    rw: { ru: ['Транспорт: ишак', 'Рабочий: 1 обычный'], en: ['Mount: donkey', 'Worker: 1 basic'] } },
  { id: 'rider', gram: 12, supply: 300, name: { ru: 'Всадник', en: 'Rider' },
    rw: { ru: ['Транспорт: лошадь 1 уровня', 'Рабочий: 1 обычный', 'Скин «Работяга»'], en: ['Mount: horse, tier 1', 'Worker: 1 basic', 'Skin “Hard Worker”'] } },
  { id: 'founder', gram: 40, supply: 50, name: { ru: 'Основатель', en: 'Founder' },
    rw: { ru: ['Выбираете землю первым: за 24 часа до всех', 'Лодка: смена материка 1 раз', 'Переименование своей земли: 1 раз', 'Транспорт: лошадь 2 уровня', 'Рабочие: 1 обычный и 1 средний', 'Скин воина'],
          en: ['Pick your land first: 24 hours before everyone', 'Boat: change continent once', 'Rename your land: once', 'Mount: horse, tier 2', 'Workers: 1 basic and 1 medium', 'Warrior skin'] } },
  { id: 'king', gram: 120, supply: 26, name: { ru: 'Король', en: 'King' },
    rw: { ru: ['Бронь владения за 3 дня до всех', 'Право переименовывать Земли', 'Лодка: смена материка 1 раз', 'Переименование своей земли: раз в 30 дней', 'Транспорт: лошадь 3 уровня', 'Рабочие: обычный, средний и топовый', 'Королевский скин (только в паках)', 'Воробей-разведчик'],
          en: ['Reserve your domain 3 days before everyone', 'The right to rename the Lands', 'Boat: change continent once', 'Rename your land: once every 30 days', 'Mount: horse, tier 3', 'Workers: basic, medium and top', 'Royal skin (packs only)', 'Scout sparrow'] } },
];
const PACK = Object.fromEntries(PACKS.map(p => [p.id, p]));

fs.mkdirSync(path.join(DIR, 'data'), { recursive: true });
const db = new Database(path.join(DIR, 'data', 'lands.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users (tgid TEXT PRIMARY KEY, username TEXT, first_name TEXT, lang TEXT, ref_by TEXT, ref_src TEXT, ref_at INTEGER, wallet TEXT, created_at INTEGER, seen_at INTEGER, bot_started INTEGER DEFAULT 0, app_opened INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS orders (id INTEGER PRIMARY KEY AUTOINCREMENT, tgid TEXT, pack TEXT, cur TEXT, amount REAL, crown REAL, rate REAL, code TEXT UNIQUE, status TEXT, wallet TEXT, ref_by TEXT, created_at INTEGER, expires_at INTEGER, paid_at INTEGER, tx TEXT);
CREATE INDEX IF NOT EXISTS orders_tg ON orders(tgid);
CREATE INDEX IF NOT EXISTS orders_st ON orders(status, pack);
CREATE TABLE IF NOT EXISTS txs (id TEXT PRIMARY KEY, kind TEXT, amount REAL, comment TEXT, from_addr TEXT, at INTEGER, order_id INTEGER, note TEXT, seen_at INTEGER);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS nft_used (nft TEXT PRIMARY KEY, kind TEXT, tgid TEXT, order_id INTEGER, at INTEGER);
`);
for (const c of ['disc_pct REAL DEFAULT 0', 'nfts TEXT']) { try { db.exec('ALTER TABLE orders ADD COLUMN ' + c); } catch (e) {} }
const now = () => Date.now();
const metaGet = (k) => (db.prepare('SELECT v FROM meta WHERE k=?').get(k) || {}).v;
const metaSet = (k, v) => db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
if (!metaGet('born')) metaSet('born', now());
const BORN = +metaGet('born');
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

// ── Telegram ──
async function tg(method, body, timeout = 15000) {
  if (!BOT_TOKEN) return { ok: false };
  try {
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(timeout) });
    return await r.json();
  } catch (e) { return { ok: false, description: String(e.message || e) }; }
}
const notifyOwner = (text) => OWNER_TG ? tg('sendMessage', { chat_id: OWNER_TG, text, parse_mode: 'HTML', disable_web_page_preview: true }) : null;
const isRu = (lang) => /^(ru|uk|be|kk)/i.test(lang || '');

function checkInitData(initData) {
  try {
    const p = new URLSearchParams(initData || ''); const hash = p.get('hash'); if (!hash) return null;
    p.delete('hash');
    const str = [...p.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
    // newbot 06.11: старый @NewCrownLandsBot заморожен, принимаем подпись нового и старого токена
    const okSig = [BOT_TOKEN, ENV.BOT_TOKEN_OLD].filter(Boolean).some((tk) => {
      const secret = crypto.createHmac('sha256', 'WebAppData').update(tk).digest();
      const calc = crypto.createHmac('sha256', secret).update(str).digest('hex');
      return calc.length === hash.length && crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash));
    });
    if (!okSig) return null;
    if (now() / 1000 - +(p.get('auth_date') || 0) > 86400 * 2) return null;
    const u = JSON.parse(p.get('user') || '{}'); if (!u.id) return null;
    return { id: String(u.id), username: u.username || '', first_name: u.first_name || '', lang: u.language_code || '', start_param: p.get('start_param') || '' };
  } catch (e) { return null; }
}

// ── Игроки и рефералы ──
function parseRef(s) { const m = String(s || '').match(/^(?:ref_?|r_?)?(\d{5,15})$/i); return m ? m[1] : ''; }
function touchUser(u, src, refRaw) {
  if (LOST_IDS.has(String(u.id))) return null;   // Claude 23.11: угнанный аккаунт
  const t = now();
  db.prepare('INSERT INTO users(tgid, username, first_name, lang, created_at, seen_at) VALUES(?,?,?,?,?,?) ON CONFLICT(tgid) DO UPDATE SET username=excluded.username, first_name=excluded.first_name, lang=excluded.lang, seen_at=excluded.seen_at')
    .run(u.id, u.username || '', u.first_name || '', u.lang || '', t, t);
  db.prepare(`UPDATE users SET ${src === 'bot' ? 'bot_started' : 'app_opened'}=1 WHERE tgid=?`).run(u.id);
  const ref = parseRef(refRaw);
  if (ref && ref !== u.id && !BLACKLIST.has(ref)) {
    // привязка один раз и навсегда: кто первым привёл, тот и реферер; покупки до привязки не пересчитываются
    const r = db.prepare('UPDATE users SET ref_by=?, ref_src=?, ref_at=? WHERE tgid=? AND ref_by IS NULL').run(ref, src, t, u.id);
    if (r.changes) log('реферал', u.id, '←', ref, 'через', src);
  }
  return db.prepare('SELECT * FROM users WHERE tgid=?').get(u.id);
}
function refStats(tgid) {
  const invited = db.prepare('SELECT COUNT(*) c FROM users WHERE ref_by=?').get(tgid).c;
  const b = db.prepare("SELECT COUNT(DISTINCT tgid) buyers, COALESCE(SUM(crown),0) crown FROM orders WHERE ref_by=? AND status='paid'").get(tgid);
  return { invited, buyers: b.buyers, crown: Math.round(b.crown), pct: refPct(tgid), ambassador: isAmbassador(tgid), reward: REF_PCT ? Math.round(b.crown * refPct(tgid)) / 100 : 0 };
}

async function worldRef(id) {   // CE-REF: награда с трат приглашённых из мира (GET .../kingdoms/crown-admin-ref)
  if (!WORLD_NOTIFY_SECRET) return null;
  try {
    const r = await fetch('https://test.crownville.online/lands-mp/kingdoms/crown-admin-ref?id=' + encodeURIComponent(id), { headers: { 'x-world-secret': WORLD_NOTIFY_SECRET }, signal: AbortSignal.timeout(8000) });
    const j = await r.json(); return j && j.ok ? j : null;
  } catch (e) { return null; }
}
function maskName(u) { const s = String(u.username || u.first_name || 'player'); const m = [...s]; return (u.username ? '@' : '') + m.slice(0, 2).join('') + '***' + (m.length > 3 ? m[m.length - 1] : ''); }
function refList(tgid) {
  const paid = db.prepare("SELECT tgid, pack, crown FROM orders WHERE ref_by=? AND status='paid'").all(tgid);
  return db.prepare('SELECT tgid, username, first_name, ref_at FROM users WHERE ref_by=? ORDER BY ref_at DESC LIMIT 300').all(tgid).map(u => {
    const mine = paid.filter(o => o.tgid === u.tgid);
    return { name: maskName(u), at: u.ref_at || 0, packs: mine.map(o => o.pack), reward: Math.round(mine.reduce((a, o) => a + o.crown, 0) * refPct(tgid)) / 100 };
  });
}

const LAND = makeLandSale({ db, ENV, DIR, notifyOwner, maskName, log, tg, BASE_URL: PRESALE_URL,
  pay: { HOLD_MIN, rate: () => RATE.v, fresh: () => rateFresh(), crownPrice: (g) => crownPrice(g), ok: () => !!PAY, blocked: (id) => BLACKLIST.has(String(id)) } });
const LANDG = makeLandGame({ db, ENV, LAND, log, maskName, rate: () => RATE.v, fresh: () => rateFresh(), crownPrice: (g) => crownPrice(g), payOk: () => !!PAY,
  blocked: (id) => BLACKLIST.has(String(id)), txFor: (o) => txFor(o), payComment: (o) => payComment(o), wallet: () => PAY_FRIENDLY,
  parseWallet: (w) => Address.parse(w).toString({ bounceable: false }) });

// ── Скидка по NFT ──
const sameAddr = (a, b) => { try { return Address.parse(String(a)).toRawString() === Address.parse(String(b)).toRawString(); } catch (e) { return false; } };
const rawAddr = (x) => { try { return Address.parse(String(x)).toRawString(); } catch (e) { return ''; } };
// запасной источник: toncenter, ключ читается на лету из настроек Crownville (в коде и журналах не появляется)
function toncenterKey() { try { const l = fs.readFileSync('/root/projects/crownville/prod/.env', 'utf8').split('\n').find((x) => x.startsWith('TONCENTER_API_KEY=')); return l ? l.slice(18).trim().replace(/^["']|["']$/g, '') : ''; } catch (e) { return ''; } }
async function nftItemsToncenter(wallet, coll) {
  try {
    const k = toncenterKey();
    const r = await fetch(`https://toncenter.com/api/v3/nft/items?owner_address=${encodeURIComponent(wallet)}&collection_address=${encodeURIComponent(coll)}&limit=1000`, { headers: k ? { 'X-API-Key': k } : {}, signal: AbortSignal.timeout(10000) });
    if (!r.ok) return null;
    const d = await r.json();
    if (!Array.isArray(d.nft_items)) return null;
    return d.nft_items.map((x) => rawAddr(x.address)).filter(Boolean);
  } catch (e) { return null; }
}
async function nftItems(wallet, coll) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://tonapi.io/v2/accounts/${encodeURIComponent(wallet)}/nfts?collection=${encodeURIComponent(coll)}&limit=1000`, { headers: TONAPI_HDR, signal: AbortSignal.timeout(8000) });
      if (r.ok) { const d = await r.json(); return (d.nft_items || []).map((x) => rawAddr(x.address)).filter(Boolean); }
    } catch (e) {}
    await new Promise((x) => setTimeout(x, 700 + i * 900));
  }
  const alt = await nftItemsToncenter(wallet, coll);
  if (alt === null) console.log(new Date().toISOString().slice(0, 19), 'проверка NFT не удалась: tonapi и toncenter не ответили');
  return alt;
}
const discCache = new Map();
// Один NFT даёт скидку одному аккаунту Telegram: после оплаченной покупки он закрепляется в nft_used.
async function discountFor(tgid, wallet) {
  const none = { ok: true, pct: 0, genesis: false, hydra: false, taken: false, nfts: [], genesisPct: NFT.genesis.pct, hydraPct: NFT.hydra.pct, maxPct: MAX_DISC };
  if (!wallet) return none;
  const key = tgid + '|' + wallet, c = discCache.get(key);
  if (c && now() - c.ts < 120000) return c.v;
  const v = { ...none, nfts: [] };
  for (const kind of ['genesis', 'hydra']) {
    const items = await nftItems(wallet, NFT[kind].addr);
    if (items === null) { v.ok = false; continue; }
    const free = items.find(a => { const u = db.prepare('SELECT tgid FROM nft_used WHERE nft=?').get(a); return !u || u.tgid === tgid; });
    if (free) { v[kind] = true; v.nfts.push({ kind, nft: free }); v.pct += NFT[kind].pct; } else if (items.length) v.taken = true;
  }
  v.pct = Math.min(MAX_DISC, v.pct);
  if (v.ok) discCache.set(key, { ts: now(), v });
  return v;
}

// ── Курс и остатки ──
const RATE = { v: 0, ts: 0 };
async function refreshRate() {
  try {
    const r = await fetch(RATE_URL, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(10000) });
    const j = await r.json(); if (j && j.ok && j.crownPerGram > 0) { RATE.v = +j.crownPerGram; RATE.ts = now(); }
  } catch (e) {}
}
const rateFresh = () => RATE.v > 0 && now() - RATE.ts < 15 * 60000;
const crownPrice = (gram) => Math.ceil(gram * RATE.v);   // цена в CROWN: фиксированная цена в GRAM по текущему курсу, округление вверх до целого
function expireOld() { db.prepare("UPDATE orders SET status='expired' WHERE status='pending' AND expires_at<?").run(now()); }
function soldOf(pack) { return db.prepare("SELECT COUNT(*) c FROM orders WHERE pack=? AND status='paid'").get(pack).c; }
function heldOf(pack) { return db.prepare("SELECT COUNT(*) c FROM orders WHERE pack=? AND status='pending' AND expires_at>=?").get(pack, now()).c; }
function totals() {
  const r = db.prepare("SELECT SUM(CASE WHEN pack IN ('land','castle') THEN 0 ELSE 1 END) n, COALESCE(SUM(crown),0) crown, COUNT(DISTINCT tgid) buyers FROM orders WHERE status='paid'").get();
  return { sold: r.n, buyers: r.buyers, crown: Math.round(r.crown), burn: Math.round(r.crown * BURN_PCT / 100), burnPct: BURN_PCT };
}
function stateFor(user) {
  expireOld();
  const mine = user ? db.prepare("SELECT id, pack, cur, amount, code, status, expires_at FROM orders WHERE tgid=? AND status IN ('paid','pending') ORDER BY id").all(user.tgid) : [];
  return {
    ok: true, open: saleOn(), end: SALE_END, bot: BOT_NAME, wallet: PAY_FRIENDLY, jetton: JETTON,
    // на каких языках есть вики: русская лежит в корне, остальные в папках /en/, /es/ и т.д. (появится папка — ссылки переключатся сами)
    wikiLangs: ['ru', ...['en'].filter((l) => fs.existsSync('/var/www/wiki-crownlands/' + l + '/index.html'))],
    rate: rateFresh() ? RATE.v : 0, totals: totals(), nft: { genesisPct: NFT.genesis.pct, hydraPct: NFT.hydra.pct, maxPct: MAX_DISC },
    packs: PACKS.map(p => {
      const sold = soldOf(p.id), held = heldOf(p.id);
      const o = mine.filter(x => x.pack === p.id);
      return { id: p.id, name: p.name, rw: p.rw, gram: p.gram, crown: rateFresh() ? crownPrice(p.gram) : 0, supply: p.supply, sold, left: Math.max(0, p.supply - sold - held),
        owned: o.some(x => x.status === 'paid'), pending: o.find(x => x.status === 'pending') || null };
    }),
    land: LAND.state(user),
    me: user ? { id: user.tgid, ref_by: user.ref_by || '', link: `https://t.me/${BOT_NAME}?start=ref_${user.tgid}`, ref: refStats(user.tgid) } : null,
  };
}

// ── Заказ и данные для кошелька ──
const payComment = (o) => PACK[o.pack] ? `Crownville New Lands: ${PACK[o.pack].name.en} pack, order ${o.code}` : LAND.comment(o);   // земля и замок — свой комментарий
const commentCell = (t) => beginCell().storeUint(0, 32).storeStringTail(String(t)).endCell();
async function jettonWalletOf(owner) {
  const r = await fetch(`https://tonapi.io/v2/accounts/${encodeURIComponent(owner)}/jettons/${JETTON}`, { headers: TONAPI_HDR, signal: AbortSignal.timeout(12000) });
  if (!r.ok) return null;
  const j = await r.json();
  return j && j.wallet_address && j.wallet_address.address ? { addr: Address.parse(j.wallet_address.address), balance: Number(j.balance || 0) / 1e9 } : null;
}
async function txFor(o) {
  const validUntil = Math.floor(o.expires_at / 1000);
  if (o.cur === 'GRAM') return { validUntil, messages: [{ address: PAY.toString({ bounceable: false }), amount: toNano(o.amount.toFixed(2)).toString(), payload: commentCell(payComment(o)).toBoc().toString('base64') }] };
  const owner = Address.parse(o.wallet);
  const jw = await jettonWalletOf(o.wallet);
  if (!jw) return { error: 'no_crown' };
  if (jw.balance + 1e-6 < o.amount) return { error: 'low_crown', balance: jw.balance };
  const body = beginCell().storeUint(0xf8a7ea5, 32).storeUint(BigInt(o.id), 64).storeCoins(toNano(String(o.amount))).storeAddress(PAY).storeAddress(owner)
    .storeBit(0).storeCoins(1n).storeBit(1).storeRef(commentCell(payComment(o))).endCell();
  return { validUntil, messages: [{ address: jw.addr.toString(), amount: toNano('0.07').toString(), payload: body.toBoc().toString('base64') }] };
}
function makeOrder(user, packId, cur, wallet, disc) {
  const dpct = disc && wallet ? disc.pct || 0 : 0;
  expireOld();
  const p = PACK[packId];
  if (!p) return { error: 'bad_pack' };
  if (!saleOn()) return { error: 'closed' };
  if (BLACKLIST.has(user.tgid)) return { error: 'closed' };
  if (cur !== 'CROWN' && cur !== 'GRAM') return { error: 'bad_cur' };
  if (cur === 'CROWN' && !rateFresh()) return { error: 'no_rate' };
  if (db.prepare("SELECT 1 FROM orders WHERE tgid=? AND pack=? AND status='paid'").get(user.tgid, packId)) return { error: 'owned' };
  let o = db.prepare("SELECT * FROM orders WHERE tgid=? AND pack=? AND status='pending'").get(user.tgid, packId);
  if (o && (o.cur !== cur || (o.disc_pct || 0) !== dpct || (dpct && o.wallet !== wallet))) { db.prepare("UPDATE orders SET status='expired' WHERE id=?").run(o.id); o = null; }   // сменил валюту, кошелёк или скидку: старый счёт гасим
  if (!o) {
    if (p.supply - soldOf(packId) - heldOf(packId) <= 0) return { error: 'sold_out' };
    const dueG = Math.round(p.gram * (100 - dpct)) / 100;   // цена в GRAM с учётом скидки NFT
    const due = RATE.v ? crownPrice(dueG) : 0;                // её эквивалент в CROWN: для оплаты в CROWN, награды рефереру и счётчика сжигания
    const amount = cur === 'CROWN' ? due : dueG;
    const t = now();
    const id = db.prepare('INSERT INTO orders(tgid, pack, cur, amount, crown, rate, status, wallet, ref_by, created_at, expires_at, disc_pct, nfts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(user.tgid, packId, cur, amount, due, RATE.v || 0, 'pending', wallet || '', user.ref_by || null, t, t + HOLD_MIN * 60000, dpct, dpct ? JSON.stringify(disc.nfts) : null).lastInsertRowid;
    const code = 'CL' + id + crypto.randomBytes(2).toString('hex').toUpperCase();
    db.prepare('UPDATE orders SET code=? WHERE id=?').run(code, id);
    o = db.prepare('SELECT * FROM orders WHERE id=?').get(id);
    log('счёт', o.code, user.tgid, packId, amount, cur, dpct ? 'скидка ' + dpct + '%' : '');
  } else if (wallet && wallet !== o.wallet) { db.prepare('UPDATE orders SET wallet=? WHERE id=?').run(wallet, o.id); o.wallet = wallet; }
  return { order: o };
}

// ── Сверка оплат по блокчейну ──
function settle(t) {
  if (db.prepare('SELECT 1 FROM txs WHERE id=?').get(t.id)) return;
  expireOld();
  const code = (String(t.comment || '').toUpperCase().match(/\bCL\d+[0-9A-F]{4}\b/) || [''])[0];   // код счёта ищем внутри комментария
  const o = code ? db.prepare('SELECT * FROM orders WHERE code=?').get(code) : null;
  let note = 'paid';
  if (!o) note = /^\s*touch my heart/i.test(String(t.comment || '')) ? 'touchheart' : 'no_order';   // Олег 09.11: премиум Touch My Heart на этот же кошелёк — не наш платёж, молча. 15.11: без счёта (спам, чужие переводы) не падаем на o.cur
  else if (o.cur !== t.kind) note = 'wrong_currency';
  else if (o.status === 'paid') note = 'duplicate';
  else if (t.amount < o.amount * (t.kind === 'GRAM' ? 0.995 : 0.9999)) note = 'underpaid';
  else if (o.disc_pct > 0 && !sameAddr(t.from, o.wallet)) note = 'discount_wallet';   // скидка по NFT действует только при оплате с кошелька, где лежит NFT
  else if (!PACK[o.pack] && !LAND.payable(o)) note = 'late_no_stock';   // земля уже у другого или уже куплена — вернуть вручную
  else if (o.status !== 'pending' && PACK[o.pack]) {
    // оплата пришла после срока счёта: засчитываем, только если пак ещё есть и у игрока его нет
    const p = PACK[o.pack];
    const owns = db.prepare("SELECT 1 FROM orders WHERE tgid=? AND pack=? AND status='paid'").get(o.tgid, o.pack);
    if (owns || p.supply - soldOf(o.pack) - heldOf(o.pack) <= 0) note = 'late_no_stock';
  }
  db.transaction(() => {
    db.prepare('INSERT INTO txs(id, kind, amount, comment, from_addr, at, order_id, note, seen_at) VALUES(?,?,?,?,?,?,?,?,?)').run(t.id, t.kind, t.amount, String(t.comment || '').slice(0, 120), t.from || '', t.at || 0, o ? o.id : null, note, now());
    if (note === 'paid') {
      const u = db.prepare('SELECT ref_by FROM users WHERE tgid=?').get(o.tgid) || {};
      db.prepare("UPDATE orders SET status='paid', paid_at=?, tx=?, ref_by=COALESCE(ref_by, ?) WHERE id=?").run(now(), t.id, u.ref_by || null, o.id);
      let used = []; try { used = JSON.parse(o.nfts || '[]'); } catch (e) {}
      for (const n of used) db.prepare('INSERT OR IGNORE INTO nft_used(nft, kind, tgid, order_id, at) VALUES(?,?,?,?,?)').run(n.nft, n.kind, o.tgid, o.id, now());
    }
  })();
  const fresh = (t.at || 0) * 1000 > BORN - 3600000;
  log('платёж', t.kind, t.amount, JSON.stringify(t.comment || ''), '→', note, o ? o.code : '');
  if (note === 'paid' && !PACK[o.pack]) {   // Олег 26.10: оплачены земля или замок
    try { LAND.onPaid(o, t); } catch (er) { log('земля: оплата засчитана, выдача упала', o.code, er.message); notifyOwner(`⚠️ <b>Новые Земли: оплата ${t.amount} ${t.kind} засчитана, но выдача не прошла</b>\nСчёт ${o.code}, игрок <code>${o.tgid}</code>, ${o.pack} #${o.target}. ${er.message}. Нужно выдать вручную.`); }
    if (fresh && t.kind === 'CROWN' && !metaGet('burned_' + o.id)) {
      const part = Math.floor(t.amount * BURN_PCT / 100), nm = LAND.orderName(o).ru;
      metaSet('burned_' + o.id, 'started');
      burn(part, 'счёт ' + o.code + ', ' + nm).then((r) => {
        metaSet('burned_' + o.id, r.ok ? String(part) : 'failed');
        log('сжигание', part, 'CROWN по счёту', o.code, r.ok ? 'прошло' : 'НЕ прошло: ' + r.error);
        notifyOwner(r.ok ? `🔥 <b>Новые Земли: сожжено ${part} CROWN</b>\nДоля ${BURN_PCT}% от покупки: ${nm} (${t.amount} CROWN). На кошельке осталось ${Math.round(r.after)} CROWN.`
          : `⚠️ <b>Новые Земли: сжигание ${part} CROWN не прошло</b>\nСчёт ${o.code}. Причина: ${r.error}. Нужно сжечь вручную.`);
      }).catch((er) => { metaSet('burned_' + o.id, 'failed'); log('сжигание по счёту', o.code, 'ошибка:', er.message); notifyOwner(`⚠️ <b>Новые Земли: сжигание по счёту ${o.code} не прошло</b>\n${er.message}`); });
    }
    return;
  }
  if (note === 'paid') {
    const p = PACK[o.pack], u = db.prepare('SELECT * FROM users WHERE tgid=?').get(o.tgid) || {};
    const ru = isRu(u.lang);
    // Поздравление и вход в мир (Олег 13.10.2026; 31.10.2026 текст под открытый тест — владелец): покупателю пака бета открыта, см. WORLD_ZBT_OPEN и /world ниже.
    const zbtOpen = Date.now() >= WORLD_ZBT_OPEN;
    const howRu = zbtOpen
      ? 'Как войти: нажмите кнопку «Открыть мир» под этим сообщением или отправьте боту команду /world. Вход откроется в течение минуты после оплаты.'
      : 'Как войти: бета откроется сегодня в 19:00 по МСК. После открытия отправьте боту команду /world и нажмите кнопку «Открыть мир».';
    const howEn = zbtOpen
      ? 'How to enter: tap the “Open the world” button below or send the /world command to this bot. Access opens within a minute after payment.'
      : 'How to enter: the beta opens today at 19:00 Moscow time (16:00 UTC). After that send the /world command to this bot and tap “Open the world”.';
    tg('sendMessage', { chat_id: o.tgid,
      text: ru
        ? `👑 Поздравляем, оплата получена! Пак «${p.name.ru}» ваш и закреплён за вашим аккаунтом.\n\n🌍 Вместе с паком вам открыт вход в Новые Земли.\n\n${howRu}\n\nДержите телефон горизонтально. Вы начинаете на Острове Нубов, рабочие, транспорт и облик из пака уже с вами.\n\nВажно: идёт открытый тест игры, возможны ошибки, мы их быстро правим. Купленный пак закреплён за вами навсегда.`
        : `👑 Congratulations, payment received! The “${p.name.en}” pack is yours and tied to your account.\n\n🌍 Your pack also opens the New Lands for you.\n\n${howEn}\n\nHold your phone horizontally. You start on Noob Island with the workers, mount and skin from your pack.\n\nImportant: the game is in open testing, bugs are possible and we fix them fast. The purchased pack is tied to your account for good.`,
      ...(zbtOpen ? { reply_markup: { inline_keyboard: [[{ text: ru ? '🌍 Открыть мир' : '🌍 Open the world', web_app: { url: WORLD_URL } }]] } } : {}) });
    // оповещение в чаты Crownville через бота основной игры; старые платежи при повторном чтении истории не шлём
    if (fresh) announcePack({ packId: p.id, packName: p.name.en, who: maskName(u), amount: t.amount, kind: t.kind, left: Math.max(0, p.supply - soldOf(p.id)), supply: p.supply })
      .then((r) => { if (!r.ok) log('оповещение чатов не ушло:', JSON.stringify(r).slice(0, 200)); }).catch((er) => log('оповещение чатов:', er.message));
    // Сжигание: половина CROWN с покупки за CROWN уходит в сжигание сразу после оплаты. Один счёт сжигается один раз.
    if (fresh && t.kind === 'CROWN' && !metaGet('burned_' + o.id)) {
      const part = Math.floor(t.amount * BURN_PCT / 100);
      metaSet('burned_' + o.id, 'started');
      burn(part, 'счёт ' + o.code + ', пак ' + o.pack).then((r) => {
        metaSet('burned_' + o.id, r.ok ? String(part) : 'failed');
        log('сжигание', part, 'CROWN по счёту', o.code, r.ok ? 'прошло' : 'НЕ прошло: ' + r.error);
        notifyOwner(r.ok ? `🔥 <b>Новые Земли: сожжено ${part} CROWN</b>\nДоля ${BURN_PCT}% от покупки пака «${p.name.ru}» (${t.amount} CROWN). На кошельке осталось ${Math.round(r.after)} CROWN.`
          : `⚠️ <b>Новые Земли: сжигание ${part} CROWN не прошло</b>\nСчёт ${o.code}. Причина: ${r.error}. Нужно сжечь вручную.`);
      }).catch((er) => { metaSet('burned_' + o.id, 'failed'); log('сжигание по счёту', o.code, 'ошибка:', er.message); notifyOwner(`⚠️ <b>Новые Земли: сжигание по счёту ${o.code} не прошло</b>\n${er.message}`); });
    }
    notifyOwner(`👑 <b>Новые Земли: продан пак «${p.name.ru}»</b>\n${t.amount} ${t.kind}, игрок ${u.username ? '@' + u.username : o.tgid}${o.ref_by || u.ref_by ? ', привёл ' + (o.ref_by || u.ref_by) : ''}${o.disc_pct ? ', скидка NFT ' + o.disc_pct + '%' : ''}\nОсталось: ${p.supply - soldOf(p.id)} из ${p.supply}`);
  } else if (fresh && note !== 'touchheart' && (t.kind === 'CROWN' || t.amount >= 0.5)) {
    const why = { no_order: 'без кода счёта', wrong_currency: 'не в той валюте', duplicate: 'повторная оплата уже оплаченного счёта', underpaid: 'сумма меньше цены', discount_wallet: 'счёт со скидкой NFT оплачен с другого кошелька', late_no_stock: 'после срока, пак уже разобран или уже куплен' }[note] || note;
    notifyOwner(`⚠️ <b>Новые Земли: платёж не засчитан</b>\n${t.amount} ${t.kind}, комментарий «${String(t.comment || '').slice(0, 60)}»\nПричина: ${why}${o ? '. Счёт ' + o.code + ', игрок ' + o.tgid : ''}\nОт: <code>${t.from || '?'}</code>\nНужно решить вручную.`);
  }
}
async function scanChain() {
  if (!PAY) return;
  try {
    const r = await fetch(`https://tonapi.io/v2/accounts/${PAY_RAW}/jettons/${JETTON}/history?limit=50`, { headers: TONAPI_HDR, signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const d = await r.json();
      for (const e of (d.events || []).slice().reverse()) {
        if (!e.event_id || e.in_progress) continue;
        (e.actions || []).forEach((a, i) => {
          const j = a.type === 'JettonTransfer' && a.status === 'ok' ? a.JettonTransfer : null;
          if (!j || String((j.recipient || {}).address || '').toLowerCase() !== PAY_RAW) return;
          settle({ id: 'j:' + e.event_id + ':' + i, kind: 'CROWN', amount: Number(j.amount || 0) / 1e9, comment: j.comment || '', from: String((j.sender || {}).address || ''), at: e.timestamp || 0 });
        });
      }
    }
  } catch (e) { log('сверка CROWN:', e.message); }
  await new Promise(r => setTimeout(r, 1500));
  try {
    const r = await fetch(`https://tonapi.io/v2/blockchain/accounts/${PAY_RAW}/transactions?limit=50`, { headers: TONAPI_HDR, signal: AbortSignal.timeout(15000) });
    if (r.ok) {
      const d = await r.json();
      for (const x of (d.transactions || []).slice().reverse()) {
        const m = x.in_msg;
        if (!x.success || !m || m.msg_type !== 'int_msg' || m.bounced || !(m.value > 0)) continue;
        if (m.decoded_op_name && m.decoded_op_name !== 'text_comment') continue;   // уведомления жетонов и прочие служебные сообщения
        settle({ id: 't:' + x.hash, kind: 'GRAM', amount: Number(m.value) / 1e9, comment: (m.decoded_body && m.decoded_body.text) || '', from: String((m.source || {}).address || ''), at: x.utime || 0 });
      }
    } else {
      // 28.10: tonapi без ключа упёрся в дневной лимит и молча не видел оплаты. Запасной путь: toncenter, хэш в hex как у tonapi (без дублей).
      if (now() - (scanChain.warnAt || 0) > 600000) { scanChain.warnAt = now(); log('сверка GRAM: tonapi ответил', r.status, ', читаю toncenter'); }
      const k = toncenterKey();
      const r2 = await fetch(`https://toncenter.com/api/v3/transactions?account=${PAY_RAW}&limit=50&sort=desc`, { headers: k ? { 'X-API-Key': k } : {}, signal: AbortSignal.timeout(15000) });
      if (!r2.ok) throw new Error('toncenter ' + r2.status);
      const d = await r2.json();
      for (const x of (d.transactions || []).slice().reverse()) {
        const m = x.in_msg, ds = x.description || {};
        if (ds.aborted || !(ds.compute_ph || {}).success || !m || !m.source || m.bounced || !(Number(m.value) > 0)) continue;
        if (m.opcode && m.opcode !== '0x00000000') continue;   // только перевод с комментарием или без
        settle({ id: 't:' + Buffer.from(x.hash, 'base64').toString('hex'), kind: 'GRAM', amount: Number(m.value) / 1e9, comment: ((m.message_content || {}).decoded || {}).comment || '', from: String(m.source).toLowerCase(), at: Number(x.now) || 0 });
      }
    }
  } catch (e) { log('сверка GRAM:', e.message); }
}
let scanBusy = false, lastScan = 0;
async function scanTick(force) {
  if (scanBusy) return;
  const hot = db.prepare("SELECT 1 FROM orders WHERE created_at>? LIMIT 1").get(now() - 3 * 3600000);
  if (!force && now() - lastScan < (hot ? 12000 : 120000)) return;
  scanBusy = true; lastScan = now();
  try { await scanChain(); } finally { scanBusy = false; }
}

// ── Бот ──
// Закрытая бета открытого мира (отдельная копия на сервере 136): вход по команде /world только для троих.
const WORLD_BETA = ['<ADMIN_TG_ID>', '<ADMIN_TG_ID>', '446223925'];   // владелец, Олег, Дрон
// ЗБТ (Олег 13.10.2026): покупатели стартер-паков заходят в мир с 19:00 МСК 13.10. Покупатель = оплаченный пак в базе;
// игровой сервер (136) пускает по mp-data/zbt-players.json — туда список раз в минуту носит /root/work/zbt/zbt-sync.sh (cron).
const WORLD_ZBT_OPEN = Date.parse('2026-10-13T16:00:00Z');   // 19:00 МСК
// Олег 14.10: кроме покупателей паков на ЗБТ пускаем держателей реликтов Crownville 1.0 и NFT Genesis / Hydra (по привязанному кошельку).
const ZBT_ACCESS_FILE = '/root/work/zbt/zbt-access.json';
let zbtAccess = { at: 0, ids: {} };
const zbtListed = (id) => { const t = Date.now(); if (t - zbtAccess.at > 30000) { zbtAccess.at = t; try { zbtAccess.ids = JSON.parse(fs.readFileSync(ZBT_ACCESS_FILE, 'utf8')) || {}; } catch (e) { /* файла нет — действует прежний */ } } return !!zbtAccess.ids[String(id)]; };
// Олег 19.10: одноразовые ссылки на ЗБТ t.me/NewCrownLandsBot?start=zbt-<код>. Коды — /root/work/zbt/invites.json (делает make-invite.mjs).
// Первый перешедший получает вход (zbt-sync.sh раз в минуту добавляет его в список), Олегу — кто перешёл; повторный переход другим — отказ и тоже весть Олегу.
const ZBT_INVITES = '/root/work/zbt/invites.json';
async function zbtInvite(from, code) {
  const id = String(from.id), ru = isRu(from.language_code);
  const who = [from.first_name, from.last_name].filter(Boolean).join(' ') + (from.username ? ' @' + from.username : '') + ' (id ' + id + ')';
  let inv = {}; try { inv = JSON.parse(fs.readFileSync(ZBT_INVITES, 'utf8')) || {}; } catch (e) { /* */ }
  const it = inv[code];
  if (!it) return tg('sendMessage', { chat_id: id, text: ru ? 'Эта ссылка недействительна.' : 'This link is not valid.' });
  const tell = (t) => tg('sendMessage', { chat_id: it.notify || '<ADMIN_TG_ID>', text: t }).catch(() => {});
  if (it.multi) {   // многоразовая: пускаем каждого, весть Олегу о каждом переходе
    it.users = it.users || {}; const again = !!it.users[id];
    it.users[id] = { at: new Date().toISOString(), who, n: ((it.users[id] || {}).n || 0) + 1 };
    fs.writeFileSync(ZBT_INVITES + '.tmp', JSON.stringify(inv, null, 1)); fs.renameSync(ZBT_INVITES + '.tmp', ZBT_INVITES);
    log('ЗБТ: многоразовая ссылка', code, '→', id);
    tell(`🔑 Переход по ссылке на ЗБТ «${it.note || code}»: ${who}.` + (again ? ` Уже ${it.users[id].n}-й раз.` : ' Доступ выдан, вход откроется в течение минуты.') + ` Всего по ссылке: ${Object.keys(it.users).length} чел.`);
  } else if (it.usedBy && it.usedBy !== id) {
    await tg('sendMessage', { chat_id: id, text: ru ? 'Эта одноразовая ссылка уже использована.' : 'This one-time link has already been used.' });
    return tell(`🔒 Одноразовая ссылка на ЗБТ «${it.note || code}» уже использована (${it.who}). Снова перешёл: ${who}. Доступ не выдан.`);
  }
  if (!it.multi && !it.usedBy) {
    it.usedBy = id; it.usedAt = new Date().toISOString(); it.who = who;
    fs.writeFileSync(ZBT_INVITES + '.tmp', JSON.stringify(inv, null, 1)); fs.renameSync(ZBT_INVITES + '.tmp', ZBT_INVITES);
    log('ЗБТ: одноразовая ссылка', code, '→', id);
    tell(`🔑 По одноразовой ссылке на ЗБТ «${it.note || code}» перешёл: ${who}. Доступ выдан, вход откроется в течение минуты.`);
  }
  return tg('sendMessage', { chat_id: id, text: ru
    ? '👑 Новые Земли: вас пригласили на открытый бета-тест.\n\nДержите телефон горизонтально. Вы начинаете на Острове Нубов.\n\nВход откроется в течение минуты: если мир не пустил сразу, нажмите кнопку ещё раз чуть позже.\n\nЭто тест: возможны ошибки, прогресс после теста будет обнулён.'
    : '👑 New Lands: you are invited to the open beta test.\n\nHold your phone horizontally. You start on Noob Island.\n\nAccess opens within a minute: if the world does not let you in right away, tap the button again a bit later.\n\nThis is a test: bugs are possible, progress will be reset after the test.',
    reply_markup: { inline_keyboard: [[{ text: ru ? '🌍 Открыть мир' : '🌍 Open the world', web_app: { url: WORLD_URL } }]] } });
}
const WORLD_OPEN_ALL = true;   // релиз 31.10.2026: /world открыт всем (раньше только покупателям паков, держателям NFT и приглашённым); false вернёт закрытую бету
const worldBuyer = (id) => { try { if (db.prepare("SELECT 1 FROM orders WHERE tgid=? AND status='paid' LIMIT 1").get(String(id))) return true; } catch (e) { /* */ } return zbtListed(id); };
const WORLD_URL = 'https://test.crownville.online/lands-world/';
// Автопилот: любое сообщение админа, кроме команд, становится задачей (текст, голос, фото, файл, пересылка).
const AP_ADMINS = ['<ADMIN_TG_ID>', '<ADMIN_TG_ID>', '446223925'];   // владелец, Олег, Дрон
const AP_OPENAI = (() => { try { const l = fs.readFileSync(path.join(DIR, 'autopilot', 'autopilot.env'), 'utf8').split('\n').find((x) => x.startsWith('OPENAI_API_KEY=')); return l ? l.slice(15).trim() : ''; } catch (e) { return ''; } })();
const HORSE = makeHorse({ tasksDir: path.join(DIR, 'bot-tasks'), adminIds: AP_ADMINS, checkInitData: (d) => checkInitData(d), openaiKey: AP_OPENAI });
const AP_INTAKE = makeIntake({ tgApi: tg, botToken: BOT_TOKEN, tasksDir: path.join(DIR, 'bot-tasks'), adminIds: AP_ADMINS, openaiKey: AP_OPENAI, onOutbox: (id, t) => HORSE.tee(id, t) });
setInterval(() => { AP_INTAKE.flushOutbox().catch((e) => console.error('автопилот, отправка ответа:', e.message)); }, 3000);
// ── Группа только для держателей NFT Genesis (Олег 18.10.2026) ──
// В группе, где админ автопилота написал /genesis_on, бот выгоняет вошедших и написавших без Genesis. Это кик, а не вечный бан:
// привязал кошелёк с Genesis в пресейле — заходи снова. Админов группы, AP_ADMINS и ботов не трогает. Bot API не отдаёт список
// участников, поэтому /genesis_check сверяет с группой только тех, кто есть в базе бота. Genesis: nft-holders.json (cron раз
// в 30 мин) по тому же кошельку, иначе живая проверка привязанного кошелька; сеть не ответила — человека не трогаем.
const GEN_HOLDERS = '/root/work/zbt/nft-holders.json';
const genChats = () => { try { return JSON.parse(metaGet('genesis_chats') || '{}'); } catch (e) { return {}; } };
const genOk = new Map();   // tgid -> время подтверждённого Genesis, чтобы не ходить в сеть на каждое сообщение
async function hasGenesis(id) {
  id = String(id);
  if (genOk.has(id) && now() - genOk.get(id) < 15 * 60000) return true;
  const u = db.prepare('SELECT wallet FROM users WHERE tgid=?').get(id);
  let h = null; try { h = JSON.parse(fs.readFileSync(GEN_HOLDERS, 'utf8'))[id] || null; } catch (e) { /* */ }
  let v;
  if (h && h.genesis > 0) v = true;
  else if (!u || !u.wallet) v = false;
  else if (h && h.wallet === u.wallet) v = false;
  else { const items = await nftItems(u.wallet, NFT.genesis.addr); v = items === null ? null : items.length > 0; }
  if (v) genOk.set(id, now());
  return v;
}
async function genExempt(chatId, user) {
  if (!user || user.is_bot || AP_ADMINS.includes(String(user.id))) return true;
  const r = await tg('getChatMember', { chat_id: chatId, user_id: user.id });
  return !r.ok || ['creator', 'administrator'].includes(r.result.status);
}
async function genKick(chat, user, why) {
  const b = await tg('banChatMember', { chat_id: chat.id, user_id: user.id });
  if (!b.ok) return log('Genesis-группа: не смог выгнать', user.id, b.description || '');
  await tg('unbanChatMember', { chat_id: chat.id, user_id: user.id, only_if_banned: true });
  log('Genesis-группа: выгнан', user.id, user.username || '', why, 'из', chat.id);
  const u = db.prepare('SELECT bot_started, lang FROM users WHERE tgid=?').get(String(user.id));
  if (u && u.bot_started) {
    const ru = isRu(u.lang || user.language_code);
    tg('sendMessage', { chat_id: user.id, text: ru
      ? `👑 Группа «${chat.title || ''}» только для держателей NFT Genesis. На кошельке, привязанном в пресейле, Genesis не нашёлся.\n\nЕсли Genesis у вас есть: откройте пресейл, подключите кошелёк с ним и зайдите в группу снова.`
      : `👑 The group “${chat.title || ''}” is for NFT Genesis holders only. We found no Genesis on the wallet linked in the presale.\n\nIf you hold Genesis: open the presale, connect the wallet with it and join the group again.`,
      reply_markup: { inline_keyboard: [[{ text: ru ? '🏰 Открыть пресейл' : '🏰 Open presale', web_app: { url: PRESALE_URL } }]] } }).catch(() => {});
  }
}
async function genCheck(chat, toId, kick) {
  const users = db.prepare('SELECT tgid, username, first_name FROM users').all();
  const cnt = await tg('getChatMemberCount', { chat_id: chat.id });
  const yes = [], no = [], unk = [];
  for (const u of users) {
    const r = await tg('getChatMember', { chat_id: chat.id, user_id: +u.tgid });
    if (!r.ok || !['member', 'restricted'].includes(r.result.status) || r.result.user.is_bot || AP_ADMINS.includes(u.tgid)) continue;
    const g = await hasGenesis(u.tgid);
    (g ? yes : g === null ? unk : no).push(u);
    await new Promise((x) => setTimeout(x, 60));
  }
  const nm = (u) => u.username ? '@' + u.username : (u.first_name || u.tgid) + ' (' + u.tgid + ')';
  if (kick) for (const u of no) await genKick(chat, { id: +u.tgid, username: u.username }, 'сверка');
  const total = cnt.ok ? cnt.result : '?';
  const known = yes.length + no.length + unk.length;
  let t = `👑 «${chat.title || chat.id}»: участников ${total}, из них знакомых боту (без админов) ${known}.\nС Genesis: ${yes.length}\nБез Genesis: ${no.length}${kick ? ' — выгнаны' : ''}\nНе проверились (сеть): ${unk.length}\nНезнакомых боту: проверятся при первом сообщении.`;
  if (no.length) t += `\n\nБез Genesis:\n` + no.slice(0, 60).map(nm).join('\n') + (no.length > 60 ? `\n…и ещё ${no.length - 60}` : '');
  if (!kick && no.length) t += `\n\nВыгнать их: /genesis_kick в группе.`;
  await tg('sendMessage', { chat_id: toId, text: t });
}
// Олег 18.10: отложенная чистка. Если у группы в genesis_chats стоит kickAt, в этот момент бот сам делает то же, что /genesis_kick,
// отчёт уходит тому, кто включил проверку. Один раз: после чистки ставится kickDone.
let genTimerBusy = false;
setInterval(async () => {
  if (genTimerBusy) return;
  const c = genChats(), id = Object.keys(c).find((k) => c[k].kickAt && !c[k].kickDone && now() >= c[k].kickAt);
  if (!id) return;
  genTimerBusy = true;
  c[id].kickDone = now(); metaSet('genesis_chats', JSON.stringify(c));
  log('Genesis-группа: чистка по таймеру', id, c[id].title || '');
  try { await genCheck({ id: +id, title: c[id].title }, c[id].by, true); } catch (e) { log('Genesis-группа, чистка по таймеру:', e.message); }
  genTimerBusy = false;
}, 60000);
async function genGroup(up) {
  const chats = genChats();
  const jr = up.chat_join_request;
  if (jr) {
    if (!chats[jr.chat.id]) return;
    const g = AP_ADMINS.includes(String(jr.from.id)) ? true : await hasGenesis(jr.from.id);
    if (g === null) return;   // сеть не ответила: заявку оставляем админам
    await tg(g ? 'approveChatJoinRequest' : 'declineChatJoinRequest', { chat_id: jr.chat.id, user_id: jr.from.id });
    return log('Genesis-группа: заявка', jr.from.id, g ? 'принята' : 'отклонена');
  }
  const cm = up.chat_member;
  if (cm) {
    if (!chats[cm.chat.id] || !['member', 'restricted'].includes(cm.new_chat_member.status) || ['member', 'restricted', 'administrator', 'creator'].includes(cm.old_chat_member.status)) return;
    const user = cm.new_chat_member.user;
    if (await genExempt(cm.chat.id, user)) return;
    if (await hasGenesis(user.id) === false) await genKick(cm.chat, user, 'вход');
    return;
  }
  const m = up.message; if (!m || !m.from) return;
  const text = String(m.text || '').trim(), cmd = (text.match(/^\/(genesis_\w+?)(@\w+)?$/i) || [])[1];
  if (cmd && AP_ADMINS.includes(String(m.from.id))) {
    const c = genChats();
    if (cmd === 'genesis_on') {
      const me = await tg('getMe', {}); const bm = me.ok ? await tg('getChatMember', { chat_id: m.chat.id, user_id: me.result.id }) : { ok: false };
      if (!bm.ok || bm.result.status !== 'administrator' || !bm.result.can_restrict_members) return tg('sendMessage', { chat_id: m.chat.id, text: 'Сделайте бота админом с правом блокировать участников, затем повторите /genesis_on.' });
      c[m.chat.id] = { title: m.chat.title || '', by: String(m.from.id), at: now() }; metaSet('genesis_chats', JSON.stringify(c));
      log('Genesis-группа: включена', m.chat.id, m.chat.title || '');
      return tg('sendMessage', { chat_id: m.chat.id, text: '👑 Группа только для держателей NFT Genesis. Новых участников без Genesis бот выгоняет, остальных проверяет при сообщении.' });
    }
    if (cmd === 'genesis_off') { delete c[m.chat.id]; metaSet('genesis_chats', JSON.stringify(c)); return tg('sendMessage', { chat_id: m.chat.id, text: 'Проверка Genesis выключена.' }); }
    if (cmd === 'genesis_check' || cmd === 'genesis_kick') {
      if (cmd === 'genesis_kick' && !c[m.chat.id]) return tg('sendMessage', { chat_id: m.chat.id, text: 'Сначала включите проверку: /genesis_on' });
      tg('deleteMessage', { chat_id: m.chat.id, message_id: m.message_id }).catch(() => {});
      tg('sendMessage', { chat_id: m.from.id, text: 'Сверяю участников группы с базой, это займёт до минуты…' });
      genCheck(m.chat, m.from.id, cmd === 'genesis_kick').catch((e) => log('Genesis-группа, сверка:', e.message));
      return;
    }
    return;
  }
  if (!chats[m.chat.id] || m.sender_chat || m.new_chat_members || m.left_chat_member) return;
  if (await genExempt(m.chat.id, m.from)) return;
  if (await hasGenesis(m.from.id) === false) { await tg('deleteMessage', { chat_id: m.chat.id, message_id: m.message_id }); await genKick(m.chat, m.from, 'сообщение'); }
}
// START-ART 04.12 (Олег): /start с картинкой — подпись над ней, кнопки под ней. file_id из первой загрузки храним в meta.
async function sendStartArt(chatId, art, caption, replyMarkup) {
  if (!BOT_TOKEN) return false;
  try {
    const file = path.join(DIR, 'start-art', art + '.jpg'), st = fs.statSync(file);
    const key = 'start_art_' + art, ver = st.size + ':' + Math.round(st.mtimeMs);
    const [savedVer, savedId] = String(metaGet(key) || '').split('|');
    const fields = { chat_id: chatId, caption: caption.slice(0, 1024), parse_mode: 'HTML', show_caption_above_media: true, reply_markup: replyMarkup };
    let res;
    if (savedVer === ver && savedId) res = await tg('sendPhoto', { ...fields, photo: savedId });
    else {
      const fd = new FormData();
      for (const [k, v] of Object.entries(fields)) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      fd.append('photo', new Blob([fs.readFileSync(file)], { type: 'image/jpeg' }), art + '.jpg');
      const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendPhoto`, { method: 'POST', body: fd, signal: AbortSignal.timeout(20000) });
      res = await r.json();
    }
    if (res && res.ok) {
      const ph = res.result && res.result.photo;
      if (ph && ph.length) metaSet(key, ver + '|' + ph[ph.length - 1].file_id);
      return true;
    }
    log('start-art: sendPhoto', String(res && res.description || '').slice(0, 120));
    if (/file/i.test(res && res.description || '')) metaSet(key, '');
  } catch (e) { log('start-art:', e.message); }
  return false;
}
// TG-LINKS 29.12 (Олег): канал и чат под картинкой /start
const TG_LINKS = {"ru":["Канал","Чат"],"uk":["Канал","Чат"],"en":["Channel","Chat"],"es":["Canal","Chat"],"pt":["Canal","Chat"],"de":["Kanal","Chat"],"tr":["Kanal","Sohbet"],"id":["Kanal","Obrolan"],"vi":["Kênh","Trò chuyện"],"zh":["频道","聊天"],"ja":["チャンネル","チャット"],"ko":["채널","채팅"],"hi":["चैनल","चैट"],"ar":["القناة","الدردشة"]};
const tgLinks = (l) => { const x = TG_LINKS[l] || TG_LINKS.en; return [{ text: '📢 ' + x[0], url: 'https://t.me/hificrownville' }, { text: '💬 ' + x[1], url: 'https://t.me/chathificrownville' }]; };
// START-ART-14 04.12 (Олег): приветствие /start на 14 языках. be/kk и без кода — ru, прочие — en.
// [название, текст, главная кнопка (как на картинке)]
const START_TEXT = {
  ru: ['Crownville: Новые Земли', 'Открытый мир уже работает. Держите телефон горизонтально и жмите «Играть».', 'ИГРАТЬ / ПРОДОЛЖИТЬ'],
  en: ['Crownville: New Lands', 'The open world is live. Hold your phone horizontally and tap Play.', 'PLAY / CONTINUE'],
  uk: ['Crownville: Нові Землі', 'Відкритий світ уже працює. Тримайте телефон горизонтально та натискайте «Грати».', 'ГРАТИ / ПРОДОВЖИТИ'],
  es: ['Crownville: New Lands', 'El mundo abierto ya está en marcha. Pon el teléfono en horizontal y pulsa «Jugar».', 'JUGAR / CONTINUAR'],
  pt: ['Crownville: New Lands', 'O mundo aberto já está no ar. Segure o celular na horizontal e toque em «Jogar».', 'JOGAR / CONTINUAR'],
  de: ['Crownville: New Lands', 'Die offene Welt ist online. Halte dein Handy quer und tippe auf „Spielen“.', 'SPIELEN / WEITER'],
  tr: ['Crownville: New Lands', 'Açık dünya yayında. Telefonunu yatay tut ve “Oyna” düğmesine dokun.', 'OYNA / DEVAM ET'],
  id: ['Crownville: New Lands', 'Dunia terbuka sudah aktif. Pegang ponsel secara horizontal lalu ketuk “Main”.', 'MAIN / LANJUTKAN'],
  vi: ['Crownville: New Lands', 'Thế giới mở đã hoạt động. Hãy cầm điện thoại nằm ngang và nhấn “Chơi”.', 'CHƠI / TIẾP TỤC'],
  zh: ['Crownville: New Lands', '开放世界现已上线。请横屏握持手机，然后点击“开始”。', '开始 / 继续游戏'],
  ja: ['Crownville: New Lands', 'オープンワールドは公開中です。スマホを横向きに持って「プレイ」をタップしてください。', 'プレイ / 続ける'],
  ko: ['Crownville: New Lands', '오픈 월드가 운영 중입니다. 휴대폰을 가로로 잡고 ‘플레이’를 눌러 주세요.', '플레이 / 계속하기'],
  hi: ['Crownville: New Lands', 'ओपन वर्ल्ड चालू है। फ़ोन को आड़ा पकड़ें और “खेलें” पर टैप करें।', 'खेलें / जारी रखें'],
  ar: ['Crownville: New Lands', 'العالم المفتوح متاح الآن. أمسك هاتفك أفقيًا واضغط على «العب».', 'العب / تابع'],
};
function startLang(code) {
  const l = String(code || '').slice(0, 2).toLowerCase();
  if (!l || l === 'be' || l === 'kk') return 'ru';
  return Object.prototype.hasOwnProperty.call(START_TEXT, l) ? l : 'en';
}
async function onUpdate(up) {
  if (up.callback_query) { await LAND.onCallback(up.callback_query); return; }   // Олег 26.10: «Одобрить / Отклонить» название владения
  if (up.chat_member || up.chat_join_request || (up.message && ['group', 'supergroup'].includes(up.message.chat.type))) return genGroup(up);
  const m = up.message; if (!m || !m.from || m.chat.type !== 'private') return;
  if (LOST_IDS.has(String(m.from.id))) return;   // Claude 23.11: угнанный аккаунт — без ответа
  const text = String(m.text || '');
  if (AP_INTAKE.isAdmin(m.from.id) && (!text.startsWith('/') || /^\/status(@\w+)?\s*$/i.test(text))) { AP_INTAKE.handleAdminTask(m).catch((e) => console.error('автопилот, приём задачи:', e.message)); return; }
  const zbtM = /^\/start\s+zbt-([A-Za-z0-9_-]{6,40})$/.exec(text.trim());
  if (zbtM) return zbtInvite(m.from, zbtM[1]);
  if (/^\/world(@\w+)?$/i.test(text.trim()) && !WORLD_BETA.includes(String(m.from.id)) && (WORLD_OPEN_ALL || worldBuyer(m.from.id))) {
    if (Date.now() < WORLD_ZBT_OPEN) { await tg('sendMessage', { chat_id: m.from.id, text: '👑 Закрытый тест Новых Земель откроется сегодня в 19:00 по МСК. Напишите /world после открытия.' }); return; }
    await tg('sendMessage', { chat_id: m.from.id, text: isRu(m.from.language_code) ? '👑 Новые Земли: открытый мир.\n\nДержите телефон горизонтально. Вы начинаете на Острове Нубов. Если у вас есть стартер-пак, рабочие, транспорт и облик из пака уже с вами; реликтовый меч или щит — в снаряжении героя.\n\nПрогресс закрытого теста обнулён: все начали заново, купленные паки сохранены. Если пак куплен только что, он появится в течение минуты.' : '👑 New Lands: the open world.\n\nHold your phone horizontally. You start on Noob Island. If you have a starter pack, its workers, mount and skin are already with you; a relic sword or shield is in your hero gear.\n\nThe closed test progress was reset: everyone starts fresh, purchased packs are kept. If you just bought a pack, it appears within a minute.', reply_markup: { inline_keyboard: [[{ text: '🌍 Открыть мир', web_app: { url: WORLD_URL } }]] } });
    return;
  }
  if (/^\/world(@\w+)?$/i.test(text.trim()) && WORLD_BETA.includes(String(m.from.id))) {
    await tg('sendMessage', { chat_id: m.from.id, text: '🌍 Новые Земли: закрытая бета открытого мира.\n\nЭто отдельная копия, прогресс на стейдже Survivors с ней не связан.', reply_markup: { inline_keyboard: [[{ text: '🌍 Открыть мир', web_app: { url: WORLD_URL } }]] } });
    return;
  }
  const u = { id: String(m.from.id), username: m.from.username || '', first_name: m.from.first_name || '', lang: m.from.language_code || '' };
  const payload = text.startsWith('/start') ? text.split(/\s+/)[1] || '' : '';
  touchUser(u, 'bot', payload);
  // кнопка меню у этого человека на его языке (общая кнопка по умолчанию английская)
  tg('setChatMenuButton', { chat_id: u.id, menu_button: { type: 'web_app', text: 'Play', web_app: { url: WORLD_URL } } }).catch(() => {});
  const ru = isRu(u.lang);
  if (text.startsWith('/ref')) {   // CE-REF: ссылка, приглашённые и награда с их трат в игре
    const s = refStats(u.id), w = await worldRef(u.id), link = `https://t.me/${BOT_NAME}?start=ref_${u.id}`;
    const fm = (c) => (Math.round(Number(c) || 0) / 100).toLocaleString(ru ? 'ru-RU' : 'en-US', { maximumFractionDigits: 2 });
    const top = w && w.list && w.list.length ? w.list.slice(0, 10).map((x, i) => { const uu = db.prepare('SELECT username, first_name FROM users WHERE tgid=?').get(x.id); return `${i + 1}. ${uu ? maskName(uu) : String(x.id).slice(0, 3) + '***'}: ${fm(x.n)} CROWN`; }).join('\n') : '';
    const pct = w ? Math.round((w.pct || 0.1) * 100) : 10, cap = w ? fm(w.cap) : '2 000';
    const txt = ru
      ? `🤝 Реферальная программа Новых Земель\n\nВаша ссылка для друзей:\n${link}\n\n💰 Вы получаете ${pct}% CROWN с каждой траты друга в игре: магазин, стройки, ремонт, налоги и другие траты. Сжигание 50% при этом не уменьшается, награда берётся из оставшейся половины. Если друг тратил внесённое или добытое, награда падает на ваш склад в «добытое» (созревает 14 дней, потом выводится). Если тратил заработанное в игре, в «в игре» (не выводится). Лимит ${cap} CROWN в сутки.\n\n👥 Пришло по ссылке: ${s.invited}` + (w ? `\n🎮 Уже играют: ${w.inWorld}\n📅 Награда сегодня: ${fm(w.today)} CROWN\n📈 Награда всего: ${fm(w.tot)} CROWN` : '\n\nСтатистика из игры сейчас недоступна, попробуйте позже.') + (top ? `\n\n🏆 Кто принёс больше всего:\n${top}` : '')
      : `🤝 New Lands referral program\n\nYour invite link:\n${link}\n\n💰 You get ${pct}% CROWN of every in-game spend by your friend (shop, building, repairs, taxes and more). The 50% burn is not reduced: the reward comes out of the other half. If your friend spent deposited or mined CROWN, it lands in your warehouse as "mined" (matures in 14 days, then withdrawable). If they spent in-game earnings, it lands as "in game" (not withdrawable). Limit ${cap} CROWN per day.\n\n👥 Joined: ${s.invited}` + (w ? `\n🎮 Playing: ${w.inWorld}\n📅 Reward today: ${fm(w.today)} CROWN\n📈 Reward total: ${fm(w.tot)} CROWN` : '\n\nIn-game stats are unavailable right now, try later.') + (top ? `\n\n🏆 Top friends:\n${top}` : '');
    return tg('sendMessage', { chat_id: u.id, disable_web_page_preview: true, text: txt });
  }
  if (text.startsWith('/stat') && u.id === OWNER_TG) {
    const t = totals(); const us = db.prepare('SELECT COUNT(*) c, SUM(ref_by IS NOT NULL) r FROM users').get();
    return tg('sendMessage', { chat_id: u.id, text: `Игроков: ${us.c}, из них по рефссылкам: ${us.r || 0}\nПродано паков: ${t.sold} на ${t.crown} CROWN, покупателей ${t.buyers}\n` + PACKS.map(p => `${p.name.ru}: ${soldOf(p.id)} из ${p.supply}`).join('\n') + `\nК сжиганию (${BURN_PCT}%): ${t.burn} CROWN` });
  }
  const wru = !u.lang || ru;   // START-ART: без языка — по-русски
  const cap = wru
    ? `👑 <b>Crownville: Новые Земли</b>\n\nОткрытый мир уже работает. Держите телефон горизонтально и жмите «Играть».`
    : `👑 <b>Crownville: New Lands</b>\n\nThe open world is live. Hold your phone horizontally and tap Play.`;
  // Олег 11.11: пресейл больше не показываем, кнопка только в игру
  const kb = { inline_keyboard: [[{ text: wru ? '▶️ ИГРАТЬ / ПРОДОЛЖИТЬ' : '▶️ PLAY / CONTINUE', web_app: { url: WORLD_URL } }]] };
  if (text.startsWith('/start')) {   // START-ART-14: 14 языков только на /start, прочие сообщения как были
    const sl = startLang(u.lang), [title, body, play] = START_TEXT[sl];
    const scap = `👑 <b>${title}</b>\n\n${body}`;
    const skb = { inline_keyboard: [[{ text: '▶️ ' + play, web_app: { url: WORLD_URL } }], tgLinks(sl)] };
    if (await sendStartArt(u.id, sl === 'ru' || sl === 'uk' ? 'ru' : 'en', scap, skb)) return;   // START-ART: две картинки
    return tg('sendMessage', { chat_id: u.id, text: scap, parse_mode: 'HTML', reply_markup: skb });
  }
  return tg('sendMessage', { chat_id: u.id, text: cap, parse_mode: 'HTML', reply_markup: kb });
}
// Профиль бота на двух языках. Русский текст владелец вводил сам в BotFather 08.10.2026, английский — его перевод.
// Вариант без языка (по умолчанию) английский; для ru, uk, be, kk ставим русский. Картинка описания одна на всех.
const BOT_PROFILE = {
 "default": {
  "short": "👑 New Lands: open beta. Progress will be reset soon.",
  "desc": "👑 New Lands: open beta. Progress will be reset soon.\n\nTap the button below 👇",
  "commands": [
   {
    "command": "start",
    "description": "Play / Continue"
   },
   {
    "command": "ref",
    "description": "My invite link"
   }
  ]
 },
 "en": {
  "short": "👑 New Lands: open beta. Progress will be reset soon.",
  "desc": "👑 New Lands: open beta. Progress will be reset soon.\n\nTap the button below 👇",
  "commands": [
   {
    "command": "start",
    "description": "Play / Continue"
   },
   {
    "command": "ref",
    "description": "My invite link"
   }
  ]
 },
 "ru": {
  "short": "👑 Новые Земли: открытый бета-тест. Скоро будет сброс прогресса.",
  "desc": "👑 Новые Земли: открытый бета-тест. Скоро будет сброс прогресса.\n\nНажми кнопку внизу 👇",
  "commands": [
   {
    "command": "start",
    "description": "Играть / Продолжить"
   },
   {
    "command": "ref",
    "description": "Моя ссылка для друзей"
   }
  ]
 },
 "uk": {
  "short": "👑 Нові Землі: відкритий бета-тест. Скоро прогрес буде скинуто.",
  "desc": "👑 Нові Землі: відкритий бета-тест. Скоро прогрес буде скинуто.\n\nНатисни кнопку внизу 👇",
  "commands": [
   {
    "command": "start",
    "description": "Грати / Продовжити"
   },
   {
    "command": "ref",
    "description": "Моє посилання для друзів"
   }
  ]
 },
 "es": {
  "short": "👑 New Lands: beta abierta. Pronto se reiniciará el progreso.",
  "desc": "👑 New Lands: beta abierta. Pronto se reiniciará el progreso.\n\nPulsa el botón de abajo 👇",
  "commands": [
   {
    "command": "start",
    "description": "Jugar / Continuar"
   },
   {
    "command": "ref",
    "description": "Mi enlace de invitación"
   }
  ]
 },
 "pt": {
  "short": "👑 New Lands: beta aberto. O progresso será zerado em breve.",
  "desc": "👑 New Lands: beta aberto. O progresso será zerado em breve.\n\nToque no botão abaixo 👇",
  "commands": [
   {
    "command": "start",
    "description": "Jogar / Continuar"
   },
   {
    "command": "ref",
    "description": "Meu link de convite"
   }
  ]
 },
 "de": {
  "short": "👑 New Lands: offene Beta. Der Fortschritt wird bald zurückgesetzt.",
  "desc": "👑 New Lands: offene Beta. Der Fortschritt wird bald zurückgesetzt.\n\nTippe auf den Button unten 👇",
  "commands": [
   {
    "command": "start",
    "description": "Spielen / Weiter"
   },
   {
    "command": "ref",
    "description": "Mein Einladungslink"
   }
  ]
 },
 "tr": {
  "short": "👑 New Lands: açık beta. İlerleme yakında sıfırlanacak.",
  "desc": "👑 New Lands: açık beta. İlerleme yakında sıfırlanacak.\n\nAşağıdaki düğmeye dokun 👇",
  "commands": [
   {
    "command": "start",
    "description": "Oyna / Devam et"
   },
   {
    "command": "ref",
    "description": "Davet bağlantım"
   }
  ]
 },
 "id": {
  "short": "👑 New Lands: beta terbuka. Progres akan segera direset.",
  "desc": "👑 New Lands: beta terbuka. Progres akan segera direset.\n\nKetuk tombol di bawah 👇",
  "commands": [
   {
    "command": "start",
    "description": "Main / Lanjutkan"
   },
   {
    "command": "ref",
    "description": "Tautan undangan saya"
   }
  ]
 },
 "vi": {
  "short": "👑 New Lands: thử nghiệm mở. Tiến trình sẽ sớm được đặt lại.",
  "desc": "👑 New Lands: thử nghiệm mở. Tiến trình sẽ sớm được đặt lại.\n\nNhấn nút bên dưới 👇",
  "commands": [
   {
    "command": "start",
    "description": "Chơi / Tiếp tục"
   },
   {
    "command": "ref",
    "description": "Liên kết mời của tôi"
   }
  ]
 },
 "zh": {
  "short": "👑 New Lands 公开测试中，进度即将重置。",
  "desc": "👑 New Lands 公开测试中，进度即将重置。\n\n点击下方按钮 👇",
  "commands": [
   {
    "command": "start",
    "description": "开始 / 继续游戏"
   },
   {
    "command": "ref",
    "description": "我的邀请链接"
   }
  ]
 },
 "ja": {
  "short": "👑 New Lands：オープンベータ。まもなく進行状況がリセットされます。",
  "desc": "👑 New Lands：オープンベータ。まもなく進行状況がリセットされます。\n\n下のボタンをタップ 👇",
  "commands": [
   {
    "command": "start",
    "description": "プレイ / 続ける"
   },
   {
    "command": "ref",
    "description": "招待リンク"
   }
  ]
 },
 "ko": {
  "short": "👑 New Lands: 오픈 베타. 곧 진행 상황이 초기화됩니다.",
  "desc": "👑 New Lands: 오픈 베타. 곧 진행 상황이 초기화됩니다.\n\n아래 버튼을 누르세요 👇",
  "commands": [
   {
    "command": "start",
    "description": "플레이 / 계속하기"
   },
   {
    "command": "ref",
    "description": "내 초대 링크"
   }
  ]
 },
 "hi": {
  "short": "👑 New Lands: ओपन बीटा। प्रगति जल्द रीसेट होगी।",
  "desc": "👑 New Lands: ओपन बीटा। प्रगति जल्द रीसेट होगी।\n\nनीचे दिए बटन पर टैप करें 👇",
  "commands": [
   {
    "command": "start",
    "description": "खेलें / जारी रखें"
   },
   {
    "command": "ref",
    "description": "मेरा आमंत्रण लिंक"
   }
  ]
 },
 "ar": {
  "short": "👑 New Lands: نسخة تجريبية مفتوحة. سيُعاد ضبط التقدم قريباً.",
  "desc": "👑 New Lands: نسخة تجريبية مفتوحة. سيُعاد ضبط التقدم قريباً.\n\nاضغط على الزر بالأسفل 👇",
  "commands": [
   {
    "command": "start",
    "description": "العب / تابع"
   },
   {
    "command": "ref",
    "description": "رابط الدعوة الخاص بي"
   }
  ]
 },
 "be": {
  "short": "👑 Новые Земли: открытый бета-тест. Скоро будет сброс прогресса.",
  "desc": "👑 Новые Земли: открытый бета-тест. Скоро будет сброс прогресса.\n\nНажми кнопку внизу 👇",
  "commands": [
   {
    "command": "start",
    "description": "Играть / Продолжить"
   },
   {
    "command": "ref",
    "description": "Моя ссылка для друзей"
   }
  ]
 },
 "kk": {
  "short": "👑 Новые Земли: открытый бета-тест. Скоро будет сброс прогресса.",
  "desc": "👑 Новые Земли: открытый бета-тест. Скоро будет сброс прогресса.\n\nНажми кнопку внизу 👇",
  "commands": [
   {
    "command": "start",
    "description": "Играть / Продолжить"
   },
   {
    "command": "ref",
    "description": "Моя ссылка для друзей"
   }
  ]
 }
};
async function setBotProfile() {
  // Telegram ограничивает частоту таких правок, поэтому ставим только когда тексты изменились
  const sig = crypto.createHash('sha1').update(JSON.stringify(BOT_PROFILE)).digest('hex');
  if (metaGet('bot_profile_sig') === sig) return;
  let ok = true;
  for (const [code, pr] of Object.entries(BOT_PROFILE).map(([k, v]) => [k === 'default' ? '' : k, v])) {
    const lc = code ? { language_code: code } : {};
    for (const [method, body] of [['setMyShortDescription', { short_description: pr.short }], ['setMyDescription', { description: pr.desc }], ['setMyCommands', { commands: pr.commands }]]) {
      const r = await tg(method, { ...body, ...lc }).catch((e) => ({ ok: false, description: e.message }));
      if (!r || r.ok === false) { ok = false; log('профиль бота:', method, code || 'по умолчанию', 'не поставился', String(r && r.description || '').slice(0, 80)); }
    }
  }
  if (ok) { metaSet('bot_profile_sig', sig); log('профиль бота обновлён на всех языках'); }
}
// ---------- награда рефереру: 10% в CROWN, автоматически (владелец 08.10.2026) ----------
// Раз в минуту обходим оплаченные счета с реферером. Награда уходит на кошелёк, который реферер подключил в приложении,
// с комментарием в транзакции. Каждый счёт оплачивается один раз (пометка refpaid_<id>); если отправка не подтвердилась,
// повторно сама не идёт, владельцу приходит предупреждение. Кошелька нет: один раз просим реферера подключить его.
const REF_BLOCK = new Set(['6522693092', '973357497']);   // чёрный список владельца: этим не платим никогда
let refBusy = false;
async function payRefs() {
  if (refBusy || !REF_PCT) return; refBusy = true;
  try {
    const due = db.prepare("SELECT * FROM orders WHERE status='paid' AND ref_by IS NOT NULL AND ref_by<>'' AND ref_by<>tgid ORDER BY id").all();
    for (const o of due) {
      if (metaGet('refpaid_' + o.id) || REF_BLOCK.has(String(o.ref_by))) continue;
      const pct = refPct(o.ref_by), reward = Math.round(o.crown * pct) / 100;
      if (!(reward > 0)) continue;
      const r = db.prepare('SELECT * FROM users WHERE tgid=?').get(o.ref_by);
      const ln = PACK[o.pack] ? null : LAND.orderName(o), p = PACK[o.pack] || { name: ln, what: { ru: ln.ru[0].toLowerCase() + ln.ru.slice(1), en: ln.en } }, ru = isRu(r && r.lang);
      if (!r || !r.wallet) {
        if (r && !metaGet('refask_' + o.id)) {
          metaSet('refask_' + o.id, now());
          tg('sendMessage', { chat_id: o.ref_by, text: ru
            ? `🤝 Ваш приглашённый купил ${p.what ? p.what.ru : 'пак «' + p.name.ru + '»'}. Ваша награда: ${reward} CROWN.\n\nЧтобы получить её, откройте пресейл и подключите кошелёк: награда придёт на него автоматически.`
            : `🤝 Your invited friend bought ${p.what ? p.what.en : 'the “' + p.name.en + '” pack'}. Your reward: ${reward} CROWN.\n\nTo receive it, open the presale and connect your wallet: the reward will arrive there automatically.`,
            reply_markup: { inline_keyboard: [[{ text: ru ? '🏰 Открыть пресейл' : '🏰 Open the presale', web_app: { url: PRESALE_URL } }]] } });
        }
        continue;
      }
      metaSet('refpaid_' + o.id, 'started');
      let res; try { res = await sendCrown(r.wallet, reward, `Crownville New Lands: referral reward ${pct}%${pct > REF_PCT ? ' (ambassador)' : ''}, order ${o.code}`); } catch (e) { res = { ok: false, error: e.message }; }
      metaSet('refpaid_' + o.id, res.ok ? String(reward) : 'failed');
      log('награда рефереру', o.ref_by, reward, 'CROWN по счёту', o.code, res.ok ? 'отправлена' : 'НЕ отправлена: ' + res.error);
      if (res.ok) tg('sendMessage', { chat_id: o.ref_by, text: ru ? `🤝 Награда за приглашённого: ${reward} CROWN отправлены на ваш кошелёк. ${p.what ? p.name.ru : 'Пак «' + p.name.ru + '»'}, счёт ${o.code}.` : `🤝 Referral reward: ${reward} CROWN sent to your wallet. ${p.what ? p.name.en : 'Pack “' + p.name.en + '”'}, order ${o.code}.` });
      notifyOwner(res.ok ? `🤝 <b>Новые Земли: рефереру отправлено ${reward} CROWN</b>\n${r.username ? '@' + r.username : o.ref_by}, счёт ${o.code}, ${p.what ? p.what.ru : 'пак «' + p.name.ru + '»'}. На кошельке осталось ${Math.round(res.after)} CROWN.`
        : `⚠️ <b>Новые Земли: награда рефереру ${reward} CROWN не подтвердилась</b>\n${r.username ? '@' + r.username : o.ref_by}, счёт ${o.code}. Причина: ${res.error}. Повтор сам не пойдёт, нужна проверка.`);
    }
  } catch (e) { log('награды рефереров:', e.message); } finally { refBusy = false; }
}
setInterval(payRefs, 60000); setTimeout(payRefs, 20000);
// Выкуп CROWN (владелец 12.12.2026): 25% каждой оплаты в GRAM - настоящим переводом на кошелёк выкупа, только новые поступления.
const BB25 = makeBB25({ db, metaGet, metaSet, wallet: gramWallet, queue, log });
setInterval(() => BB25.tick(), 60000); setTimeout(() => BB25.tick(), 30000);
async function botLoop() {
  if (!BOT_TOKEN) return log('BOT_TOKEN не задан, бот не запущен');
  await tg('deleteWebhook', {});
  await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Play', web_app: { url: WORLD_URL } } });   // Олег 11.11: общая кнопка меню — в игру, не в пресейл
  await setBotProfile().catch((e) => log('профиль бота:', e.message));
  let offset = +(metaGet('tg_offset') || 0);
  for (;;) {
    const r = await tg('getUpdates', { offset, timeout: 25, allowed_updates: ['message', 'chat_member', 'chat_join_request', 'callback_query'] }, 35000);
    if (!r.ok) { await new Promise(x => setTimeout(x, 3000)); continue; }
    for (const up of r.result || []) {
      offset = up.update_id + 1; metaSet('tg_offset', offset);
      try { await onUpdate(up); } catch (e) { log('бот:', e.message); }
    }
  }
}

// Дрон 30.10: уведомления о нападениях в открытом мире. Игровой сервер на 136 шлёт POST /world/notify
// { to, kind: gate|gate_br|door|raid, by, n, loot } с заголовком x-world-secret; бот пишет хозяину в личку,
// только если он сам запускал бота. Одно сообщение на нападение: «ломают» не чаще раза в 10 мин, «сломали/ограбили» — раз в минуту.
const WORLD_NOTIFY_SECRET = ENV.WORLD_NOTIFY_SECRET || '';
const worldNotifyAt = new Map();
const WN_GAP = { gate: 600000, door: 600000, gate_br: 60000, raid: 60000, trade: 1, mkt: 1, imk: 1 };   // Дрон 05.11: trade — каждая сделка торговца; Дрон 06.11: mkt — каждая своя покупка/продажа на рынке; imk — рынок вещей торговцев (IMK 30.11)
const WN_MKT = { bor: ['Лабия', 'Labia'], niva: ['Солярия', 'Solaria'], kryazh: ['Понтолас', 'Pontolas'], kagun: ['Кагун', 'Kagun'] };
const WN_GOOD = { 'mat:mine': ['🔩', 'металл', 'metal'], 'mat:saw': ['🪚', 'доски', 'planks'], 'mat:mill': ['🥖', 'еда', 'food'],   // MKT-CRS 24.11: сорта на рынке мира
  'crs:steel': ['⛓️', 'сталь', 'steel'], 'crs:bulat': ['🥈', 'серебро', 'silver'], 'crs:mithril': ['🥇', 'золото (слитки)', 'gold ingots'], 'crs:oak': ['🪵', 'дуб', 'oak'], 'crs:yew': ['🎋', 'тис', 'yew'], 'crs:ebony': ['🌳', 'бакаут', 'lignum vitae'],
  'crs:cheese': ['🧀', 'сыр', 'cheese'], 'crs:honey': ['🍯', 'мёд', 'honey'], 'crs:spice': ['🌶️', 'пряности', 'spices'], 'crs:sheep': ['🟫', 'медвежина', 'bear leather'], 'crs:goat': ['🟧', 'дублёная медвежина', 'tanned bear leather'], 'crs:cow': ['🟥', 'прессованная медвежина', 'pressed bear leather'], 'crs:deer': ['🟪', 'закалённая медвежина', 'hardened bear leather'] };
// nogold 05.11: единый показ сумм игроку: центы CROWN (1 = 0,01 CROWN, как в игре) -> «1 234,5 CROWN», до 2 знаков, без хвостовых нулей
function crownTxt(cents, ru = true) {
  const v = Math.round(Math.max(0, Number(cents) || 0)) / 100;
  return v.toLocaleString(ru ? 'ru-RU' : 'en-US', { maximumFractionDigits: 2 }) + ' CROWN';
}
// GOLD-NOTE Дрон 24.11: в мире всё продаётся за золото — суммы сделок в уведомлениях в 🪙, как в игре.
// Мир шлёт центы CROWN; при выключенном курсе привязки (peg.on false в crown-econ-config.json на 136) 1 🪙 = 1 цент. Пришлёт j.gd — берём его.
function goldTxt(cents, ru = true, gd) {
  const v = Math.floor(Math.max(0, Number(gd ?? cents) || 0));
  return '🪙 ' + v.toLocaleString(ru ? 'ru-RU' : 'en-US');
}
// 13.11: имя режем по символам, а не по UTF-16: обрезка посреди эмодзи давала Telegram «strings must be encoded in UTF-8», уведомление терялось
const wnCut = (x) => Array.from(String(x || '').toWellFormed().replace(/[\r\n]/g, ' ')).slice(0, 24).join('');
function tradeText(j, ru, by) {
  const g = WN_GOOD[String(j.g || '')] || ['📦', 'товар', 'goods'], mk = WN_MKT[String(j.m || '')];
  const cnt = Math.max(0, Math.floor(Number(j.cnt) || 0)), crownC = Math.max(0, Math.floor(Number(j.crown ?? j.gold) || 0));
  const who = wnCut(j.who), buy = j.side === 'buy';
  const fmt = (x) => x.toLocaleString('ru-RU');
  const cr = goldTxt(crownC, ru, j.gd);   // GOLD-NOTE 24.11: в золоте (было «👑 128,28 CROWN»)
  return ru
    ? `${buy ? '🛒' : '💰'} Сделка вашего торговца${mk ? ' на рынке ' + mk[0] : ''}\n\n${buy ? 'Купил' : 'Продал'}: ${g[0]} ${g[1]} × ${fmt(cnt)}\n${buy ? 'Заплатил' : 'Выручка'}: ${cr}`   // NO-NICK Дрон 27.11: без ников в уведомлениях о сделках
    : `${buy ? '🛒' : '💰'} Your trader made a deal${mk ? ' at the ' + mk[1] + ' market' : ''}\n\n${buy ? 'Bought' : 'Sold'}: ${g[0]} ${g[2]} × ${cnt}\n${buy ? 'Paid' : 'Revenue'}: ${cr}`;
}
function mktText(j, ru) {
  const g = WN_GOOD[String(j.g || '')] || ['📦', 'товар', 'goods'], mk = WN_MKT[String(j.m || '')];
  const cnt = Math.max(0, Math.floor(Number(j.cnt) || 0)), cr = goldTxt(j.crown ?? j.gold, ru, j.gd);   // GOLD-NOTE 24.11
  const who = wnCut(j.who), buy = j.side === 'buy';
  return ru
    ? `${buy ? '🛒 Вы купили на рынке' : '💰 Ваш товар продан на рынке'}${mk ? ' ' + mk[0] : ''}\n\n${buy ? 'Куплено' : 'Продано'}: ${g[0]} ${g[1]} × ${cnt.toLocaleString('ru-RU')}\n${buy ? 'Заплачено' : 'Выручка'}: ${cr}`   // NO-NICK 27.11
    : `${buy ? '🛒 You bought at the' : '💰 Your goods were sold at the'}${mk ? ' ' + mk[1] : ''} market\n\n${buy ? 'Bought' : 'Sold'}: ${g[0]} ${g[2]} × ${cnt}\n${buy ? 'Paid' : 'Revenue'}: ${cr}`;
}
// IMK 30.11: рынок ✨ вещей у торговцев на повозках (136 mp-server/imk.mjs): { to, kind: imk, side: buy|sell, nm, nme, ex, gd, fee, net } — каждая покупка/продажа отдельно, без ников (NO-NICK 27.11)
// IMK-FEE 30.11 (Дрон: «Комиссия 10%»): покупатель платит цену (gd); продавцу — выручка за вычетом комиссии (net) и комиссия отдельной строкой (fee)
function imkText(j, ru) {
  const nm = wnCut(j.nm), nme = wnCut(j.nme), ex = Math.max(0, Math.floor(Number(j.ex) || 0)), buy = j.side === 'buy';
  const fee = buy ? 0 : Math.max(0, Math.floor(Number(j.fee) || 0)), cr = buy ? goldTxt(0, ru, j.gd) : goldTxt(0, ru, j.net ?? j.gd), feeTxt = fee ? goldTxt(0, ru, fee) : '';
  const it = (ru ? nm : nme) || (ru ? 'вещь' : 'item'), bon = ex ? ` ✨+${ex}%` : '';
  return ru
    ? `${buy ? '🛒 Вы купили на рынке вещей торговцев' : '✨ Ваша вещь продана на рынке вещей торговцев'}\n\n${buy ? 'Куплено' : 'Продано'}: 🔏 ${it}${bon}\n${buy ? 'Заплачено' : 'Выручка'}: ${cr}${feeTxt ? `\nКомиссия торговцев: ${feeTxt}` : ''}`
    : `${buy ? '🛒 You bought at the merchants\' item market' : '✨ Your item was sold at the merchants\' item market'}\n\n${buy ? 'Bought' : 'Sold'}: 🔏 ${it}${bon}\n${buy ? 'Paid' : 'Revenue'}: ${cr}${feeTxt ? `\nMerchants’ commission: ${feeTxt}` : ''}`;
}
async function worldNotify(j) {
  const to = String(j.to || ''), kind = String(j.kind || '');
  if (!/^\d{3,15}$/.test(to) || !WN_GAP[kind] || BLACKLIST.has(to)) return 'skip';
  const u = db.prepare('SELECT lang, bot_started FROM users WHERE tgid=?').get(to);
  if (!u || !u.bot_started) return 'no_bot';
  const key = to + ':' + kind, t = now();
  if (kind !== 'trade' && kind !== 'mkt' && kind !== 'imk' && t -(worldNotifyAt.get(key) || 0) < WN_GAP[kind]) return 'dup';
  worldNotifyAt.set(key, t);
  const ru = isRu(u.lang) || !u.lang, by = wnCut(j.n) || (ru ? 'Лорд' : 'A lord');
  const L = j.loot && typeof j.loot === 'object' ? j.loot : {};
  const lootTxt = [['crown', '🪙', 'золото', 'gold'], ['mine', '🪨', 'камень', 'stone'], ['saw', '🪵', 'доски', 'planks'], ['mill', '🌾', 'еда', 'food']]
    .filter(([k]) => k === 'crown' ? Math.floor(Number(L.cc ?? L.gc) || 0) > 0 : Math.floor(Number(L[k]) || 0) > 0).map(([k, e, r, en]) => `${e} ${ru ? r : en}: ${k === 'crown' ? goldTxt(Number(L.cc ?? L.gc) || 0, ru).replace(/^🪙 /, '') : Math.floor(Number(L[k]))}`).join('\n');
  const text = {
    gate: ru ? `⚔️ Ломают ворота вашего участка в Новых Землях!\n\nНападает: ${by}` : `⚔️ Someone is breaking the gate of your plot in the New Lands!\n\nAttacker: ${by}`,
    gate_br: ru ? `🔓 Ворота вашего участка сломаны, 5 минут они открыты для всех.\n\nСломал: ${by}` : `🔓 The gate of your plot is broken and open to everyone for 5 minutes.\n\nBroken by: ${by}`,
    door: ru ? `⚔️ Ломают дверь вашего склада в Новых Землях!\n\nНападает: ${by}` : `⚔️ Someone is breaking the door of your storehouse in the New Lands!\n\nAttacker: ${by}`,
    raid: ru ? `🚪 Ваш склад ограбили!\n\nГрабитель: ${by}${lootTxt ? '\n\nВыпало у склада:\n' + lootTxt : ''}\n\nМешок лежит у склада 10 минут: успейте его вернуть.`
      : `🚪 Your storehouse was robbed!\n\nRobber: ${by}${lootTxt ? '\n\nDropped near the storehouse:\n' + lootTxt : ''}\n\nThe bag stays there for 10 minutes: get it back in time.`,
    trade: kind === 'trade' ? tradeText(j, ru, by) : '',
    mkt: kind === 'mkt' ? mktText(j, ru) : '',
    imk: kind === 'imk' ? imkText(j, ru) : '',
  }[kind];
  const r = await tg('sendMessage', { chat_id: to, text, reply_markup: { inline_keyboard: [[{ text: ru ? '🌍 Открыть мир' : '🌍 Open the world', web_app: { url: WORLD_URL } }]] } });
  log('мир, уведомление', kind, '→', to, r.ok ? 'ок' : r.description);
  return r.ok ? 'ok' : 'tg_err';
}

// ── HTTP ──
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.mp4': 'video/mp4', '.webm': 'video/webm', '.ico': 'image/x-icon' };
const hits = new Map();
function limited(key, max, ms) { const t = now(); const a = (hits.get(key) || []).filter(x => t - x < ms); a.push(t); hits.set(key, a); return a.length > max; }
setInterval(() => { const t = now(); for (const [k, a] of hits) if (!a.some(x => t - x < 600000)) hits.delete(k); }, 600000);

http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const J = (o, code = 200) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
  try {
    if (url.pathname.startsWith('/horse/') && await HORSE.handle(req, res, url)) return;
    if (url.pathname === '/world/refmap') {   // CE-REF: мир подтягивает «приглашённый -> реферер» (привязка в боте навсегда)
      if (req.method !== 'GET' || !WORLD_NOTIFY_SECRET || req.headers['x-world-secret'] !== WORLD_NOTIFY_SECRET) return J({ error: 'forbidden' }, 403);
      const map = {}; for (const r of db.prepare("SELECT tgid, ref_by FROM users WHERE ref_by IS NOT NULL AND ref_by<>'' AND ref_by<>tgid").all()) map[r.tgid] = r.ref_by;
      return J({ ok: true, n: Object.keys(map).length, map });
    }
    if (url.pathname === '/world/testers') {   // TESTERS 25.11 (Дрон): рейтинг тестеров — балл за каждое сообщение игрока, пересланное Дроном автопилоту
      if (req.method !== 'GET' || !WORLD_NOTIFY_SECRET || req.headers['x-world-secret'] !== WORLD_NOTIFY_SECRET) return J({ error: 'forbidden' }, 403);
      let map = {}; try { map = JSON.parse(fs.readFileSync(path.join(DIR, 'bot-tasks', 'testers-ids.json'), 'utf8')) || {}; } catch (e) { /* */ }   // старые пересылки: имя → tgid (сопоставлено 25.11)
      const sc = {}, un = {};
      for (const l of fs.readFileSync(path.join(DIR, 'bot-tasks', 'admin-tasks.jsonl'), 'utf8').split('\n')) {
        let t; try { t = JSON.parse(l); } catch (e) { continue; }
        if (!t || (t.fromId !== 446223925 && t.fromId !== <ADMIN_TG_ID>) || !t.forwarded) continue;   // 25.11 Дрон: пересылки Олега тоже в счёт
        const id = String(t.forwardedId || map[t.forwarded] || '');
        if (id === '<ADMIN_TG_ID>' || id === '446223925' || id === '<ADMIN_TG_ID>') continue;   // свои сообщения админов не в счёт
        if (/^\d{3,15}$/.test(id)) sc[id] = (sc[id] || 0) + 1; else un[t.forwarded] = (un[t.forwarded] || 0) + 1;
      }
      return J({ ok: true, sc, un });
    }
    if (url.pathname === '/world/notify') {   // Дрон 30.10: нападения в мире → личка хозяину
      if (req.method !== 'POST' || !WORLD_NOTIFY_SECRET || req.headers['x-world-secret'] !== WORLD_NOTIFY_SECRET) return J({ error: 'forbidden' }, 403);
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 4000) return J({ error: 'big' }, 413); }
      let j = {}; try { j = JSON.parse(raw || '{}'); } catch (e) { return J({ error: 'json' }, 400); }
      return J({ ok: true, r: await worldNotify(j) });
    }
    if (url.pathname.startsWith('/internal/land/')) return LANDG.handle(req, res, url, J);   // Олег 09.11: игра ↔ земля (секрет LAND_GAME_SECRET)
    if (url.pathname.startsWith('/api/')) {
      if (req.method !== 'POST') return J({ error: 'method' }, 405);
      let raw = ''; for await (const c of req) { raw += c; if (raw.length > 20000) return J({ error: 'big' }, 413); }
      let j = {}; try { j = JSON.parse(raw || '{}'); } catch (e) { return J({ error: 'json' }, 400); }
      const ip = req.headers['x-real-ip'] || req.socket.remoteAddress || '';
      const au = checkInitData(j.initData);
      if (limited((au ? au.id : ip) + url.pathname, 40, 60000)) return J({ error: 'slow_down' }, 429);
      const user = au ? touchUser(au, 'app', j.startParam || au.start_param) : null;
      if (url.pathname === '/api/state') { scanTick(false); return J(stateFor(user)); }
      if (!user) return J({ error: 'auth' }, 401);
      if (url.pathname === '/api/order') {
        let wallet = '';
        if (j.wallet) { try { wallet = Address.parse(String(j.wallet)).toString({ bounceable: false }); } catch (e) { return J({ error: 'bad_wallet' }, 400); } }
        if (j.cur === 'CROWN' && j.connect && !wallet) return J({ error: 'bad_wallet' }, 400);
        const disc = wallet && j.connect ? await discountFor(user.tgid, wallet) : null;
        const r = makeOrder(user, String(j.pack || ''), String(j.cur || ''), wallet, disc);
        if (r.error) return J({ ok: false, error: r.error });
        const o = r.order;
        if (wallet) db.prepare('UPDATE users SET wallet=? WHERE tgid=?').run(wallet, user.tgid);
        let tx = null;
        if (j.connect) { tx = await txFor(o); if (tx.error) return J({ ok: false, error: tx.error, balance: tx.balance, order: { id: o.id, code: o.code, amount: o.amount, cur: o.cur, expires_at: o.expires_at } }); }
        scanTick(true);
        return J({ ok: true, order: { id: o.id, pack: o.pack, code: o.code, amount: o.amount, cur: o.cur, expires_at: o.expires_at, disc: o.disc_pct || 0, comment: payComment(o) }, wallet: PAY_FRIENDLY, tx });
      }
      if (url.pathname === '/api/land/order') {   // Олег 26.10: счёт на землю / замок в GRAM или CROWN, как /api/order у паков
        let wallet = '';
        if (j.wallet) { try { wallet = Address.parse(String(j.wallet)).toString({ bounceable: false }); } catch (e) { return J({ ok: false, error: 'bad_wallet' }); } }
        if (j.cur === 'CROWN' && j.connect && !wallet) return J({ ok: false, error: 'bad_wallet' });
        const r = LAND.order(user, { kind: j.kind === 'castle' ? 'castle' : 'land', domain: +j.domain, cur: String(j.cur || '') });
        if (r.error) return J({ ok: false, error: r.error });
        let o = r.order;
        if (wallet) { db.prepare('UPDATE users SET wallet=? WHERE tgid=?').run(wallet, user.tgid); if (wallet !== o.wallet) { db.prepare('UPDATE orders SET wallet=? WHERE id=?').run(wallet, o.id); o = { ...o, wallet }; } }
        const nm = LAND.orderName(o), view = { id: o.id, pack: o.pack, code: o.code, amount: o.amount, cur: o.cur, expires_at: o.expires_at, disc: 0, comment: payComment(o), title: isRu(user.lang) ? nm.ru : nm.en, land: { kind: o.pack, domain: o.target } };
        let tx = null;
        if (j.connect) { tx = await txFor(o); if (tx.error) return J({ ok: false, error: tx.error, balance: tx.balance, order: view }); }
        scanTick(true);
        return J({ ok: true, order: view, wallet: PAY_FRIENDLY, tx });
      }
      if (url.pathname.startsWith('/api/land/')) return J(await LAND.api(url.pathname, user, j));
      if (url.pathname === '/api/refs') return J({ ok: true, pct: refPct(user.tgid), ambassador: isAmbassador(user.tgid), list: refList(user.tgid) });
      if (url.pathname === '/api/nft') {
        let w = ''; try { w = Address.parse(String(j.wallet || '')).toString({ bounceable: false }); } catch (e) { return J({ ok: false, error: 'bad_wallet' }); }
        db.prepare('UPDATE users SET wallet=? WHERE tgid=?').run(w, user.tgid);   // сюда же придёт награда рефереру
        const d = await discountFor(user.tgid, w);
        return J({ ok: d.ok, pct: d.pct, genesis: d.genesis, hydra: d.hydra, taken: d.taken, genesisPct: d.genesisPct, hydraPct: d.hydraPct, maxPct: d.maxPct });
      }
      if (url.pathname === '/api/order/status') {
        const o = db.prepare('SELECT id, pack, status, code, amount, cur, expires_at FROM orders WHERE id=? AND tgid=?').get(+j.id || 0, user.tgid);
        if (!o) return J({ ok: false, error: 'not_found' });
        if (o.status === 'pending') await scanTick(false);
        return J({ ok: true, order: db.prepare('SELECT id, pack, status, code, amount, cur, expires_at FROM orders WHERE id=?').get(o.id) });
      }
      return J({ error: 'not_found' }, 404);
    }
    if (url.pathname === '/tonconnect-manifest.json') {
      res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
      return res.end(JSON.stringify({ url: BASE_URL.replace(/\/$/, ''), name: 'Crownville: New Lands', iconUrl: BASE_URL + 'icon.png' }));
    }
    let f = path.normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, '');
    if (!f || f.endsWith('/') || f.endsWith('\\')) f = 'index.html';
    const full = path.join(DIR, 'public', f);
    if (!full.startsWith(path.join(DIR, 'public')) || !fs.existsSync(full) || !fs.statSync(full).isFile()) { res.writeHead(404); return res.end('not found'); }
    const ext = path.extname(full).toLowerCase();
    res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream', 'cache-control': ext === '.html' ? 'no-store' : 'public, max-age=3600' });
    fs.createReadStream(full).pipe(res);
  } catch (e) { log('http:', e.message); try { J({ error: 'server' }, 500); } catch (e2) {} }
}).listen(PORT, '127.0.0.1', () => log('crownlands слушает', PORT, '| кошелёк', PAY_FRIENDLY || 'не задан', '| продажа', SALE_OPEN && PAY ? 'открыта' : 'закрыта'));

refreshRate(); setInterval(refreshRate, 60000);
setInterval(() => scanTick(false).catch(() => {}), 15000);
botLoop().catch(e => log('бот упал:', e.message));
