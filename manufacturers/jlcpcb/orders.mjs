// Orders already placed at JLCPCB, JLC3DP and JLCCNC: listing them, and cancelling one before production starts.
import { pick, signedIn } from './request.mjs';

// JLCPCB's own rule: an order cannot be cancelled once it has been put into production.
const BEFORE_PRODUCTION = { fileReview: 'file review', awaitPay: 'awaiting payment', paid: 'paid' };
const BOARD = [0, 1];

const time = (ms) => (ms ? new Date(ms).toISOString() : null);
/** The details sit under a different name for each kind of order. */
const details = (o) => o.myOrdersRecord ?? o.tdpOrderInfoDTO ?? o.cncOrderInfoDTO ?? o.steelMeshOrderInfoDTO ?? {};

/** The orders in one checkout. A board's assembly and stencil belong to the board, as on JLCPCB's page. */
async function ordersIn(batch) {
  const all = [];
  for (const [paySuccess, side] of [[true, batch.payUnionSecondVO], [false, batch.unPayUnionSecondVO]]) {
    if (!side) continue;
    const { unionOrderInfoVOList: orders } = await signedIn('ordersInBatch', { batchNum: batch.batchNum, paySuccess });
    all.push(...(orders ?? []).map((o) => ({ ...o, payTime: paySuccess ? o.payTime : null }))); // an unpaid order has a payment time too
  }
  const boards = all.filter((o) => BOARD.includes(o.orderType));
  const boardOf = (o) => !BOARD.includes(o.orderType) && details(o).customerOrderNum && boards.find((b) => details(b).customerOrderNum === details(o).customerOrderNum);
  return all.filter((o) => !boardOf(o)).map((o) => {
    const withIt = all.filter((x) => boardOf(x) === o);
    return {
      batch: batch.batchNum, id: o.orderCenterAccessId,
      shown: {
        order: o.orderCode, ...(withIt.length && { includes: withIt.map((x) => x.orderCode) }),
        kind: o.orderTypeStr?.replace('order_', ''), file: details(o).orderFileName ?? details(o).fileName ?? null, qty: o.quantity,
        status: o.orderStatus, placed: time(o.createTime), paid: time(o.payTime),
        canCancel: o.canCancelOrder === true && [o, ...withIt].every((x) => x.orderStatus in BEFORE_PRODUCTION),
      },
    };
  });
}

const batches = async (args) => (await signedIn('orderBatches', args)).list ?? [];

/** The latest orders, newest first. `count` is how many checkouts to go back. */
export async function listOrders(count) {
  const found = [];
  for (const b of await batches({ pageRows: count })) found.push(...(await ordersIn(b)).map((o) => o.shown));
  return found;
}

/** One order by its number, with or without the customer code JLCPCB's page adds to the end. */
async function findOrder(number) {
  const code = number.trim().split('-')[0].toUpperCase();
  for (const b of await batches({ pageRows: 15, searchKey: code })) {
    for (const o of await ordersIn(b)) {
      if (o.shown.order === code) return o;
      if (o.shown.includes?.includes(code)) throw new Error(`${code} is part of ${o.shown.order} and can only be cancelled with it`);
    }
  }
  throw new Error(`There is no order ${code} on this account`);
}

/** JLCPCB wants the key of one of its own reasons, or the user's words (100 characters at most). */
async function reasonFor(reason) {
  const own = reason.match(/^others?:\s*(.+)$/is)?.[1];
  if (own) return own.slice(0, 100);
  const keys = Object.fromEntries((await signedIn('cancelReasons', { needShippingFlag: true }))
    .map((r) => [r.cancelReason.replace(/\s+/g, ' ').trim(), r.cancelReasonKey]) // some are written with non-breaking spaces
    .filter(([text]) => !/^others$|payment timeout/i.test(text)));
  return keys[pick(reason, [...Object.keys(keys), 'Other: why'], 'reason')];
}

/** Cancel one order, only while JLCPCB still allows it and before production. Sent once, never repeated. */
export async function cancelOrder(number, reason) {
  const order = await findOrder(number);
  if (order.shown.status === 'cancelled') throw new Error(`${order.shown.order} is already cancelled`);
  if (!order.shown.canCancel) throw new Error(`Not cancelled. ${order.shown.order} is ${order.shown.status}, and JLCPCB only lets an order be cancelled before production starts. Their support may still help`);
  const closeReason = await reasonFor(reason);
  await signedIn('cancelOrder', { batchNum: order.batch, orders: [{ orderAccessId: order.id, bizParams: Buffer.from(JSON.stringify({ closeReason, languageCode: 'en' })).toString('base64') }] }, { write: true });
  const after = (await findOrder(order.shown.order)).shown;
  if (after.status !== 'cancelled') throw new Error(`JLCPCB accepted the cancellation, but ${after.order} still shows as ${after.status}. Check it on jlcpcb.com before trying again`);
  return { cancelled: after, refund: order.shown.paid ? 'JLCPCB handles the refund. Check it on jlcpcb.com' : 'Nothing was paid' };
}
