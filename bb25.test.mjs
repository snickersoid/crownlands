import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { makeBB25, BB_ADDRESS } from './bb25.mjs';

function setup({ balance = 100, sendFails = false } = {}) {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE txs(id TEXT PRIMARY KEY, kind TEXT, amount REAL, note TEXT, at INTEGER, seen_at INTEGER)');
  const meta = new Map(); let t = 1_800_000_000_000, seq = 5; const sent = [];
  const wallet = { seqno: async () => seq, balance: async () => balance,
    send: async (to, amount, comment) => { if (sendFails) throw new Error('net'); sent.push({ to, amount: Number(amount), comment }); seq++; } };
  const make = () => makeBB25({ db, metaGet: (k) => meta.get(k) || '', metaSet: (k, v) => meta.set(k, String(v)), wallet, queue: (f) => f(), now: () => t, sleep: async () => { t += 3000; } });
  const add = (id, amount, note = 'paid', kind = 'GRAM', dt = 1000) => db.prepare('INSERT INTO txs VALUES(?,?,?,?,?,?)').run(id, kind, amount, note, Math.floor((t + dt) / 1000), t + dt);
  return { make, add, sent, advance: (ms) => { t += ms; }, setSend: (v) => { sendFails = v; } };
}

// старое не досылается; чужие и CROWN не считаются; повторно не шлётся
{
  const s = setup(); s.add('old', 40, 'paid', 'GRAM', -5000);
  const b = s.make();
  s.add('a', 12); s.add('b', 6, 'touchheart'); s.add('c', 100, 'no_order'); s.add('d', 100, 'paid', 'CROWN');
  assert.equal(await b.tick(), 'sent');
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].amount, 4.5); assert.equal(s.sent[0].to, BB_ADDRESS);
  assert.match(s.sent[0].comment, /BB25 nl$/);
  assert.equal(await b.tick(), 'below');
  assert.equal(await s.make().tick(), 'below');   // после перезапуска тоже не повторяет
  assert.equal(s.sent.length, 1);
}
// мало денег - ждём; сбой отправки - повтор только после истечения срока сообщения
{
  const s = setup({ balance: 1 }); const b = s.make(); s.add('a', 40);
  assert.equal(await b.tick(), 'nofunds'); assert.equal(s.sent.length, 0);
}
{
  const s = setup({ sendFails: true }); const b = s.make(); s.add('a', 8);
  assert.equal(await b.tick(), 'wait');
  s.setSend(false);
  assert.equal(await b.tick(), 'wait');   // срок ещё не истёк - не дублируем
  s.advance(120000);
  assert.equal(await b.tick(), 'retry');
  assert.equal(await b.tick(), 'sent');
  assert.equal(s.sent.length, 1); assert.equal(s.sent[0].amount, 2);
}
console.log('bb25: все проверки прошли');
