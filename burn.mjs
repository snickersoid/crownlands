// Сжигание CROWN с кошелька пресейла «Новые Земли» (владелец 08.10.2026: половина CROWN с покупок сжигается).
// Сделано по образцу Crown Miner (server/crown.mjs, burnCrown). Ключ: /root/.secrets/crownlands-wallet.env, строка MNEMONIC=...
//   node burn.mjs check              — проверить ключ, адрес и остаток, ничего не отправляя
//   node burn.mjs burn <сумма> "<за что>"  — сжечь и дождаться подтверждения сети
// Ключ никуда не печатается. Если из ключа не получается адрес приёма пресейла, ничего не отправляем.
import fs from 'fs';
import crypto from 'crypto';
import path from 'path';
import { fileURLToPath } from 'url';
import { TonClient, WalletContractV5R1, WalletContractV4, WalletContractV3R2, JettonMaster, internal, toNano, fromNano, Address, beginCell, SendMode } from '@ton/ton';
import { mnemonicToPrivateKey, mnemonicValidate, deriveEd25519Path, keyPairFromSeed } from '@ton/crypto';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const KEY_FILE = '/root/.secrets/crownlands-wallet.env';
const OP_BURN = 0x595f07bc;
const readEnv = (p) => { const o = {}; try { for (const l of fs.readFileSync(p, 'utf8').split(/\r?\n/)) { const i = l.indexOf('='); if (i > 0) o[l.slice(0, i).trim()] = l.slice(i + 1).trim(); } } catch (e) {} return o; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOG = path.join(DIR, 'data', 'burn-log.json');
const burnLog = () => { try { return JSON.parse(fs.readFileSync(LOG, 'utf8')); } catch (e) { return []; } };

let ctx = null, lock = Promise.resolve();
async function init() {
  if (ctx) return ctx;
  const env = readEnv(path.join(DIR, '.env'));
  const words = String(readEnv(KEY_FILE).MNEMONIC || '').trim().split(/\s+/).filter(Boolean);
  if (words.length < 12) throw new Error('нет ключа кошелька пресейла (' + KEY_FILE + ')');
  // Кошелёк CrownLands заведён 12 словами общего образца (не родными словами TON): ключ получается по пути m/44'/607'/0',
  // версия кошелька v5r1 (проверено 08.10.2026). Родной способ TON оставлен на случай замены кошелька.
  const kps = [keyPairFromSeed(await deriveEd25519Path(crypto.pbkdf2Sync(words.join(' ').normalize('NFKD'), 'mnemonic', 2048, 64, 'sha512'), [44, 607, 0]))];
  if (await mnemonicValidate(words)) kps.push(await mnemonicToPrivateKey(words));
  const want = Address.parse(env.PAY_WALLET);
  let kp = null, wallet = null;
  for (const k of kps) { const cands = [WalletContractV5R1.create({ workchain: 0, publicKey: k.publicKey }), WalletContractV4.create({ workchain: 0, publicKey: k.publicKey }), WalletContractV3R2.create({ workchain: 0, publicKey: k.publicKey })];
    const w = cands.find((x) => x.address.equals(want)); if (w) { kp = k; wallet = w; break; } }
  if (!wallet) throw new Error('ключ не от кошелька пресейла: адрес не совпал ни в одной версии кошелька');
  const apiKey = readEnv('/root/projects/crownville/prod/.env').TONCENTER_API_KEY || '';
  const client = new TonClient({ endpoint: 'https://toncenter.com/api/v2/jsonRPC', apiKey: apiKey || undefined, timeout: 20000 });
  const jw = await client.open(JettonMaster.create(Address.parse(env.JETTON))).getWalletAddress(wallet.address);
  ctx = { client, wallet, kp, jw, version: wallet.constructor.name };
  return ctx;
}
async function crownBalance(c) {
  const r = await c.client.runMethod(c.jw, 'get_wallet_data');
  return Number(fromNano(r.stack.readBigNumber()));
}
export async function check() {
  const c = await init();
  return { ok: true, version: c.version, address: c.wallet.address.toString({ bounceable: false }), crown: await crownBalance(c), ton: Number(fromNano(await c.client.getBalance(c.wallet.address))) };
}
// Сжигает amount CROWN. Успех только если сеть провела операцию И остаток CROWN реально уменьшился.
export function burn(amount, why) {
  const job = lock.then(() => burnNow(amount, why));
  lock = job.catch(() => {});
  return job;
}
async function burnNow(amount, why) {
  amount = Math.floor(Number(amount));
  if (!(amount > 0)) return { ok: false, error: 'сумма не задана' };
  const c = await init();
  const before = await crownBalance(c);
  if (before < amount) return { ok: false, error: `на кошельке ${before} CROWN, меньше чем ${amount}` };
  const ton = Number(fromNano(await c.client.getBalance(c.wallet.address)));
  if (ton < 0.08) return { ok: false, error: `на кошельке мало TON на комиссию: ${ton}` };
  const opened = c.client.open(c.wallet);
  const seqno = await opened.getSeqno();
  const body = beginCell().storeUint(OP_BURN, 32).storeUint(BigInt(Date.now()), 64).storeCoins(toNano(String(amount))).storeAddress(c.wallet.address).storeMaybeRef(null).endCell();
  await opened.sendTransfer({ seqno, secretKey: c.kp.secretKey, sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages: [internal({ to: c.jw, value: toNano('0.05'), body, bounce: true })] });
  let after = before, moved = false;
  for (let i = 0; i < 30; i++) {
    await sleep(4000);
    try { if (!moved && (await opened.getSeqno()) > seqno) moved = true; if (moved) { after = await crownBalance(c); if (after <= before - amount + 0.001) break; } } catch (e) {}
  }
  const ok = after <= before - amount + 0.001;
  const rec = { amount, why: why || '', at: new Date().toISOString(), seqno, before, after, ok };
  const log = burnLog(); log.push(rec); fs.writeFileSync(LOG, JSON.stringify(log, null, 1));
  return ok ? { ok: true, ...rec } : { ok: false, error: moved ? 'операция ушла, но остаток CROWN не уменьшился' : 'сеть не подтвердила операцию', ...rec };
}
// Отправка CROWN с кошелька пресейла (награда рефереру) с комментарием в транзакции. Та же очередь, что у сжигания:
// кошелёк один, операции идут строго по одной.
export function sendCrown(to, amount, comment) {
  const job = lock.then(() => sendNow(to, amount, comment));
  lock = job.catch(() => {});
  return job;
}
async function sendNow(to, amount, comment) {
  amount = Math.round(Number(amount) * 100) / 100;
  if (!(amount > 0)) return { ok: false, error: 'сумма не задана' };
  const c = await init();
  const dest = Address.parse(String(to));
  if (dest.equals(c.wallet.address)) return { ok: false, error: 'получатель совпадает с кошельком пресейла' };
  const before = await crownBalance(c);
  if (before < amount) return { ok: false, error: `на кошельке ${before} CROWN, меньше чем ${amount}` };
  const ton = Number(fromNano(await c.client.getBalance(c.wallet.address)));
  if (ton < 0.1) return { ok: false, error: `на кошельке мало TON на комиссию: ${ton}` };
  const opened = c.client.open(c.wallet);
  const seqno = await opened.getSeqno();
  const note = beginCell().storeUint(0, 32).storeStringTail(String(comment || '').slice(0, 110)).endCell();
  const body = beginCell().storeUint(0xf8a7ea5, 32).storeUint(BigInt(Date.now()), 64).storeCoins(toNano(amount.toFixed(2))).storeAddress(dest).storeAddress(c.wallet.address)
    .storeMaybeRef(null).storeCoins(1n).storeMaybeRef(note).endCell();
  await opened.sendTransfer({ seqno, secretKey: c.kp.secretKey, sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
    messages: [internal({ to: c.jw, value: toNano('0.06'), body, bounce: true })] });
  let after = before, moved = false;
  for (let i = 0; i < 30; i++) {
    await sleep(4000);
    try { if (!moved && (await opened.getSeqno()) > seqno) moved = true; if (moved) { after = await crownBalance(c); if (after <= before - amount + 0.001) break; } } catch (e) {}
  }
  const ok = after <= before - amount + 0.001;
  const rec = { kind: 'send', to: dest.toString({ bounceable: false }), amount, why: comment || '', at: new Date().toISOString(), seqno, before, after, ok };
  const f = path.join(DIR, 'data', 'send-log.json'); let log = []; try { log = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) {}
  log.push(rec); fs.writeFileSync(f, JSON.stringify(log, null, 1));
  return ok ? { ok: true, ...rec } : { ok: false, error: moved ? 'операция ушла, но остаток CROWN не уменьшился на сумму выплаты' : 'сеть не подтвердила операцию', ...rec };
}
// Очередь операций кошелька и перевод GRAM - для доли 25% на выкуп CROWN (bb25.mjs).
export const queue = (f) => { const job = lock.then(f); lock = job.catch(() => {}); return job; };
export const gramWallet = {
  seqno: async () => { const c = await init(); return c.client.open(c.wallet).getSeqno(); },
  balance: async () => { const c = await init(); return Number(fromNano(await c.client.getBalance(c.wallet.address))); },
  send: async (to, amount, comment, seqno, validUntil) => {
    const c = await init();
    await c.client.open(c.wallet).sendTransfer({ seqno, secretKey: c.kp.secretKey, timeout: validUntil, sendMode: SendMode.PAY_GAS_SEPARATELY + SendMode.IGNORE_ERRORS,
      messages: [internal({ to: Address.parse(to), value: toNano(amount), body: comment, bounce: false })] });
  },
};
export const burnedTotal = () => burnLog().filter((r) => r.ok).reduce((a, r) => a + r.amount, 0);

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = process.argv[2];
  try {
    if (cmd === 'check') console.log(JSON.stringify(await check()));
    else if (cmd === 'burn') console.log(JSON.stringify(await burn(process.argv[3], process.argv[4] || 'ручное сжигание')));
    else console.log('usage: node burn.mjs check | burn <сумма> "<за что>"');
  } catch (e) { console.log('ОШИБКА:', e.message); process.exit(1); }
  process.exit(0);
}
