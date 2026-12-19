// Выкуп CROWN (слово владельца 12.12.2026): 25% каждой оплаты в GRAM на этот кошелёк уходит настоящим переводом
// на общий кошелёк выкупа (хаб CrownPay на 89 засчитывает его по входящей транзакции с комментарием «BB25 …»).
// Только поступления после включения (meta bb25_since); старое не досылается.
// Без двойной отправки: пачка записывается в meta ДО отправки; повтор только если сообщение заведомо не могло исполниться.
export const BB_ADDRESS = 'UQBGuepSOLmQdD7GS1vR19liIDjq3GQmMeNZ-P-HfrIfyOQ6';
export const BB_COMMENT = 'Crownville New Lands: 25% of sales for CROWN buyback · BB25 nl';
const PCT = 25, MIN_SEND = 0.1, GAS_RESERVE = 0.1, GRACE = 60000;
const nano = (g) => Math.round(Number(g) * 1e9);

// wallet: { seqno(), balance(), send(to, amountGram, comment, seqno, validUntilSec) }
export function makeBB25({ db, metaGet, metaSet, wallet, queue, log = () => {}, notify = () => {}, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  if (!metaGet('bb25_since')) metaSet('bb25_since', String(now()));
  const since = Number(metaGet('bb25_since'));
  const batch = () => { const v = metaGet('bb25_batch'); return v ? JSON.parse(v) : null; };

  function pending() {
    const rows = db.prepare("SELECT id, amount FROM txs WHERE kind='GRAM' AND note IN ('paid','touchheart') AND seen_at>=? AND at>=? ORDER BY seen_at")
      .all(since, Math.floor(since / 1000));
    return rows.filter((r) => !metaGet('bb25_' + r.id));
  }
  const done = (b) => { for (const id of b.ids) metaSet('bb25_' + id, b.tag); metaSet('bb25_batch', ''); };

  async function resolve(b) {
    if ((await wallet.seqno()) > b.seqno) { done(b); log('выкуп 25%: отправлено', b.sumN / 1e9, 'GRAM'); return 'sent'; }
    if (now() < b.validUntil * 1000 + GRACE) return 'wait';
    metaSet('bb25_batch', ''); log('выкуп 25%: перевод не ушёл (срок сообщения истёк), повторим'); return 'retry';
  }

  async function run() {
    const old = batch();
    if (old) return resolve(old);
    const rows = pending();
    const sumN = rows.reduce((s, r) => s + Math.floor(nano(r.amount) * PCT / 100), 0);
    if (sumN < nano(MIN_SEND)) return 'below';
    const bal = await wallet.balance();
    if (nano(bal) < sumN + nano(GAS_RESERVE)) { log('выкуп 25%: на кошельке', bal, 'GRAM, не хватает на', sumN / 1e9); return 'nofunds'; }
    const seqno = await wallet.seqno();
    const validUntil = Math.floor(now() / 1000) + 60;
    const b = { ids: rows.map((r) => r.id), sumN, seqno, validUntil, tag: 'sent:' + now() };
    metaSet('bb25_batch', JSON.stringify(b));   // сначала запись, потом отправка
    try { await wallet.send(BB_ADDRESS, (sumN / 1e9).toFixed(9), BB_COMMENT, seqno, validUntil); }
    catch (e) { log('выкуп 25%: отправка', e.message); }   // исход решает seqno
    for (let i = 0; i < 20; i++) { await sleep(3000); const r = await resolve(b).catch(() => 'wait'); if (r !== 'wait') return r; }
    return 'wait';
  }

  let busy = false;
  async function tick() {
    if (busy) return 'busy'; busy = true;
    try { return await queue(run); }   // та же очередь, что у сжигания и наград: кошелёк один
    catch (e) { log('выкуп 25%:', e.message); return 'error'; }
    finally { busy = false; }
  }
  return { tick, pending, since };
}
