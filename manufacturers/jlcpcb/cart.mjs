// What is in the cart. Boards, 3D prints and CNC parts share one.
import { signedIn } from './request.mjs';

const KINDS = { pcbGoods: 'pcb', tdpGoods: '3d-printing', cncGoods: 'cnc' };

/** What is in the cart: one entry per board or part, with a board's assembly added in. */
export async function listCart() {
  const { list, total } = await signedIn('cart');
  const items = (list ?? []).map((i) => {
    const parts = Object.values(i).filter((g) => g?.goodsCode && g.shoppingCartAccessId);
    return { id: i.shoppingCartAccessId, code: parts[0]?.goodsCode, kind: KINDS[Object.keys(KINDS).find((k) => i[k])] ?? 'other', name: parts[0]?.gerberFile ?? i.tdpGoods?.tdpGoodsVO?.fileName ?? i.cncGoods?.cncGoodsVO?.fileModelInfo?.fileName3D ?? null, qty: parts[0]?.quantity, usd: +parts.reduce((sum, g) => sum + (g.price ?? 0), 0).toFixed(2), assembled: Boolean(i.smtGoods), added: new Date(parts[0]?.createTime).toISOString() };
  });
  return { total, items };
}

/** The one item with this code, and the cart it is in. */
export async function findInCart(code) {
  const cart = await listCart(), hits = cart.items.filter((i) => i.code === code);
  if (hits.length !== 1) throw new Error(`The cart has ${hits.length ? 'several items' : 'no item'} with the code ${code}`);
  return { cart, item: hits[0] };
}

/** Take one item, named by its code, out of the cart. */
export async function removeFromCart(code) {
  const { cart: before, item } = await findInCart(code);
  await signedIn('removeFromCart', { id: item.id }, { write: true });
  const after = await listCart();
  if (after.total !== before.total - 1 || after.items.some((i) => i.id === item.id)) throw new Error('JLCPCB accepted the removal but the cart does not show it. Check the cart on jlcpcb.com');
  return { removed: item, items: after.total };
}

/** Runs a save that should add to the cart, and checks that it did. */
export async function growCart(save) {
  const before = (await signedIn('cart')).total;
  await save();
  const after = (await signedIn('cart')).total;
  if (after <= before) throw new Error('JLCPCB accepted it but the cart did not grow. Check the cart on jlcpcb.com before trying again');
  return { items: after };
}

/** Runs a save that should change only the item with this id, and checks that nothing else in the cart moved. */
export async function changeInCart(id, save) {
  const before = await listCart();
  await save();
  const after = await listCart();
  const text = (i) => JSON.stringify(i), others = before.items.filter((i) => i.id !== id).map(text);
  const changed = after.items.filter((i) => !others.includes(text(i)));
  if (after.total !== before.total || changed.length !== 1) throw new Error(`JLCPCB accepted the change but the cart is not as expected: ${after.total} items, ${before.total} before. Check the cart on jlcpcb.com before trying again`);
  return { items: after.total, item: changed[0] };
}
