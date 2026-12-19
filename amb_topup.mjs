// Доплата амбассадорам до 20% за покупки, по которым уже выплачено 10% (владелец 09.10.2026: «доначислить»).
//   node amb_topup.mjs          — только показать, что причитается
//   node amb_topup.mjs --pay    — отправить, с комментарием в транзакции; каждый счёт доплачивается один раз (reftop_<id>)
import fs from 'fs';
import Database from '/root/projects/crownlands/node_modules/better-sqlite3/lib/index.js';
import { sendCrown } from '/root/projects/crownlands/burn.mjs';
const PAY = process.argv.includes('--pay');
const db = new Database('/root/projects/crownlands/data/lands.db');
const meta = (k) => (db.prepare('SELECT v FROM meta WHERE k=?').get(k) || {}).v;
const setMeta = (k, v) => db.prepare('INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v').run(k, String(v));
const amb = new Set(JSON.parse(fs.readFileSync('/root/projects/crownlands/data/ambassadors.json', 'utf8')).map(String));
const BLOCK = new Set(['6522693092']);
let total = 0;
for (const o of db.prepare("SELECT * FROM orders WHERE status='paid' AND ref_by IS NOT NULL AND ref_by<>'' ORDER BY id").all()) {
  if (!amb.has(String(o.ref_by)) || BLOCK.has(String(o.ref_by)) || meta('reftop_' + o.id)) continue;
  const paid = Number(meta('refpaid_' + o.id));
  if (!(paid > 0)) continue;                                   // основная награда ещё не выплачена: её автомат отправит уже по 20%
  const due = Math.round((Math.round(o.crown * 20) / 100 - paid) * 100) / 100;
  if (!(due > 0.01)) continue;
  const r = db.prepare('SELECT * FROM users WHERE tgid=?').get(o.ref_by);
  const who = r && r.username ? '@' + r.username : o.ref_by;
  total += due;
  if (!PAY) { console.log('причитается', who, due, 'CROWN | счёт', o.code, o.pack, '| выплачено', paid, '| кошелёк', r && r.wallet ? 'есть' : 'НЕТ'); continue; }
  if (!r || !r.wallet) { console.log('пропуск', who, o.code, ': нет кошелька'); continue; }
  setMeta('reftop_' + o.id, 'started');
  let res; try { res = await sendCrown(r.wallet, due, `Crownville New Lands: ambassador referral top-up to 20%, order ${o.code}`); } catch (e) { res = { ok: false, error: e.message }; }
  setMeta('reftop_' + o.id, res.ok ? String(due) : 'failed');
  console.log(res.ok ? 'отправлено' : 'НЕ ОТПРАВЛЕНО', who, due, 'CROWN | счёт', o.code, res.ok ? '| остаток ' + Math.round(res.after) : '| ' + res.error);
}
console.log(PAY ? 'итого к доплате было:' : 'итого к доплате:', Math.round(total * 100) / 100, 'CROWN');
process.exit(0);
