// JLCPCB: circuit boards, with or without assembly. 3D prints and CNC parts are in parts.mjs, placed orders in orders.mjs.
// Nothing in this file can place an order or pay.
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readSheet } from 'read-excel-file/node';
import { changeInCart, findInCart, growCart } from './cart.mjs';
import { editPart, partInCart } from './parts.mjs';
import { asFile, forgetKey, jlc, NOT_SIGNED_IN, pick, shippingOptions, signedIn, signedInNow, sleep } from './request.mjs';

export { cancelOrder, listOrders } from './orders.mjs';
export { listCart, removeFromCart } from './cart.mjs';
export { addPartToCart, partOptions, quotePart } from './parts.mjs';
export { signedInNow };

const templates = JSON.parse(readFileSync(new URL('./templates.json', import.meta.url), 'utf8'));

const COLOURS = ['Green', 'Purple', 'Red', 'Yellow', 'Blue', 'White', 'Black'];
const FINISHES = { osp: 'OSP', hasl: 'HASL(with lead)', 'leadfree-hasl': 'LeadFree HASL-RoHS', enig: 'ENIG-RoHS' };

/** JLCPCB reads the destination from a cookie, as its page sets it, and API Anything drops a spec's own cookie header. */
const shipTo = (country) => (url, init) => {
  const headers = new Headers(init?.headers);
  const rest = (headers.get('cookie') ?? '').split('; ').filter((c) => c && !c.startsWith('iconCountryFlag='));
  headers.set('cookie', [...rest, `iconCountryFlag=${country}`].join('; '));
  return fetch(url, { ...init, headers });
};

/** Upload a Gerber zip and return what JLCPCB reads from it. */
export async function readGerber(path) {
  return readUploaded((await jlc('uploadGerber', {}, { allowWrites: true, idempotencyKey: randomUUID(), files: { gerber: asFile(path, 'application/zip') } })).fileId);
}

async function readUploaded(fileId) {
  for (let i = 0; i < 40; i++) {
    const d = await jlc('readGerber', { fileId });
    if (d.head === 'ok') {
      const dfm = JSON.parse(JSON.parse(JSON.parse(d.resultJson).fileResult).dfm_base_info);
      const holes = dfm.drill_sum?.holes ?? {};
      return {
        fileId,
        recordId: Number(d.technologyDiscernRecordId),
        layers: Number(d.stencilLayer),
        length: Number(d.pcsLength),
        width: Number(d.pcsWidth),
        minHole: holes.min_dia ? +(holes.min_dia * 25.4).toFixed(3) : null,
        halfHoles: Boolean(dfm.drill_sum?.has_half_hole),
        flex: dfm.fpc != null,
      };
    }
    if (d.head !== 'timeout') throw new Error(`JLCPCB could not read this Gerber (${d.head})`);
    await sleep(1500);
  }
  throw new Error('JLCPCB took over a minute to read the Gerber; try again');
}

/** Price a board, with assembly when given a BOM and CPL. Returns the board, the price in USD, build times and shipping options. */
export async function quote(path, options = {}) {
  if (!options.bom !== !options.cpl) throw new Error('assembly needs both bom and cpl');
  return price(path, options);
}

/** `held` is an assembled board already in the cart. What is not given anew, files included, stays as it is there. */
async function price(path, { qty = 5, colour = 'Green', thickness = 1.6, finish, copper = 1, country, bom, cpl, assembly = 'economic' }, held) {
  if (!['economic', 'standard'].includes(assembly)) throw new Error('assembly must be economic or standard');
  colour = pick(colour, COLOURS, 'colour');
  if (![0.4, 0.6, 0.8, 1, 1.2, 1.6, 2].includes(thickness)) throw new Error('thickness must be 0.4, 0.6, 0.8, 1.0, 1.2, 1.6 or 2.0 mm');
  if (![1, 2].includes(copper)) throw new Error('copper must be 1 or 2 oz');
  if (!Number.isInteger(qty) || qty < 5 || qty % 5) throw new Error('qty must be a multiple of 5');
  if (!/^[A-Z]{2}$/.test(country)) throw new Error('country must be a two-letter code such as US');

  if (bom && !(await signedInNow())) throw new Error(NOT_SIGNED_IN); // before any file is uploaded
  const g = path ? await readGerber(path) : await readUploaded(held.fileId);
  const t = templates[g.layers];
  if (!t) throw new Error(`Only 2 and 4 layer boards are supported; JLCPCB reads ${g.layers} layers`);
  if (g.flex) throw new Error('JLCPCB reads this as a flex board, which is not supported here');
  finish = FINISHES[pick(finish ?? (g.layers === 2 ? 'osp' : 'hasl'), Object.keys(FINISHES), 'finish')];
  if (g.layers === 4 && finish === 'OSP') throw new Error('OSP is not offered on 4 layer boards');

  const board = {
    ...t.pcbGoodsRequest,
    fileAccessId: g.fileId, technologyDiscernRecordId: g.recordId,
    stencilLength: g.length, stencilLengthInch: g.length, stencilWidth: g.width, stencilWidthInch: g.width,
    stencilCounts: qty, stencilPly: thickness.toFixed(1), adornColor: colour, charFontColor: colour === 'White' ? 'Black' : 'White',
    adornPut: finish, cuprumThickness: copper,
  };
  const ask = (time) => jlc('quoteBoard', { board, services: t.orderServiceConfigVos, ...(time && { hours: time.value, hoursId: time.orderAchieveDateNum }) });
  const first = await ask();
  // With assembly the page moves to the build time JLCPCB keeps for assembled boards, which costs nothing extra.
  const standard = first.achieveDateList.find((d) => d.value === held?.hours) || ((bom || held) && first.achieveDateList.find((d) => d.smtExclusiveAchieve && !d.price)) || (first.achieveDateList.find((d) => d.checked) ?? first.achieveDateList[0]);
  const q = await ask(standard); // the page prices twice too: once for the build times, once with one chosen
  const a = (bom || held) && await quoteAssembly({ board, g, time: standard, bom, cpl, qty, economic: assembly === 'economic', services: t.orderServiceAddCartVos, name: path ? basename(path) : held.name, held });
  const total = a ? a.total : q.orderCountTolls.dummyMoney;

  const ship = await jlc('shipping', {
    money: total, pcbWeight: q.pcbWeight, totalWeight: a ? a.weight : q.orderTotalWeight, qty,
    length: g.length, width: g.width, packLength: g.length + 8, packWidth: g.width + 8,
  }, { fetchImpl: shipTo(country) });
  const warnings = [];
  if (g.minHole && g.minHole < 0.3) warnings.push(`smallest hole is ${g.minHole} mm; under 0.3 mm may cost extra`);
  if (g.halfHoles) warnings.push('castellated holes found; they may cost extra');
  return {
    board: { layers: g.layers, length: g.length, width: g.width, qty, colour, thickness, finish, copper, minHole: g.minHole },
    priceUSD: total,
    buildTime: standard.name,
    ...(a && { assembly: a.summary, save: a.save }),
    shipping: shippingOptions(ship.orderShippingVoList),
    warnings,
  };
}

/** Which sides of the board the CPL places parts on. */
async function sides(cpl) {
  const [head, ...rows] = await readTable(cpl);
  const layer = head.findIndex((h) => /^(layer|side)$/i.test(h.trim()));
  if (layer < 0) throw new Error('The CPL needs a Layer column');
  const has = (c) => rows.some((r) => r[layer]?.trim().toLowerCase().startsWith(c));
  return (has('t') ? 'T' : '') + (has('b') ? 'B' : '');
}

async function matchParts({ boardId, bomNo, cplNo, g, assembly, hours }) {
  await signedIn('analyseParts', { pcbGoodsAccessId: boardId, bomFileNo: bomNo, coordinateFileNo: cplNo }, { write: true });
  let st;
  for (let i = 0; i < 60; i++) {
    st = await signedIn('analyseStatus', { bomFileNo: bomNo });
    if (st.failedMsg) throw new Error(`JLCPCB could not read the parts files: ${st.failedMsg}`);
    if (st.taskState === 4) break;
    await sleep(1000);
  }
  if (st.taskState !== 4) throw new Error('JLCPCB took over a minute to match the parts; try again');
  return signedIn('matchedParts', {
    fileAccessId: g.fileId, checkDesignatorFlag: true, checkSpellBordFlag: true,
    smtGoodsParam: { ...assembly, autoConfirmDfmFlag: true, bomFileNo: bomNo, coordinateFileNo: cplNo, bomParsingTaskId: st.bomParsingTaskId, pcbAchieveTime: hours },
  }, { write: true });
}

async function quoteAssembly({ board, g, time: built, bom, cpl, qty, economic, services, name, held }) {
  const side = cpl ? await sides(cpl) : held.side, hours = built.value;
  if (!side) throw new Error('The CPL places no parts on the top or bottom');
  if (side === 'TB' && economic) throw new Error('Parts are on both sides, which needs standard assembly');
  const [bomNo, cplNo, options] = await Promise.all([
    bom ? signedIn('uploadParts', { kind: 'bom' }, { write: true, message: true, files: { file: asFile(bom, TABLES[extname(bom).toLowerCase()]) } }) : held.bomNo,
    cpl ? signedIn('uploadParts', { kind: 'coordinate' }, { write: true, message: true, files: { file: asFile(cpl, TABLES[extname(cpl).toLowerCase()]) } }) : held.cplNo,
    signedIn('assemblyOptions'),
  ]);
  // JLCPCB marks each option as Standard (0), Economic (1) or both (2), and which one it starts on.
  const config = held?.config ?? options.map((o) => ({ serviceItemCode: o.serviceItemCode, childCode: o.childNames.find((c) => c.defaultCheckedFlag && [2, economic ? 1 : 0].includes(c.productType))?.childCode }));
  const assembly = {
    bomFileNo: '', coordinateFileNo: '', confirmFile: false, fiducials: 'no', locaitonHole: 'yes', pasteNumber: qty, patchLocation: side, patchType: 'all',
    pcbAType: economic ? 1 : 0, fixtureBackOrderFlag: false, steelBackOrderFlag: false, spellBoardType: 1, increaseWidth: 0, increaseLength: 0, smtPersonalConfigs: config,
  };
  await signedIn('prepareBoard', {
    orderServiceAddCartVos: services, pcbGerberResult: 1, smtGoodsParam: assembly,
    pcbGoods: { ...board, goodsType: 4, fileName: name, pcbAType: assembly.pcbAType, smtExclusiveAchieve: Boolean(built.smtExclusiveAchieve), achieveDate: hours },
  }, { write: true });
  const boardId = (await signedIn('draft', { fileId: g.fileId })).pcbGoods.pcbGoodsAccessId;

  // An unchanged board keeps the parts picked for it, which may not be the ones JLCPCB would match today.
  const found = held && g.fileId === held.fileId && !bom && !cpl ? await signedIn('savedParts', { fileAccessId: g.fileId }) : await matchParts({ boardId, bomNo, cplNo, g, assembly, hours });
  const codes = (l) => l.map((o) => o.serviceItemCode + o.childCode).sort().join(' ');
  const label = (c) => [c.topDesignators, c.bottomDesignators].filter(Boolean).join(',');
  const placed = found.componentList.filter((c) => c.selectStatus === 1 && c.componentCode);
  const missing = found.componentList.filter((c) => !placed.includes(c) || c.stockStatus !== 'inStock').map((c) => ({ refs: label(c), lcsc: c.componentCode || null, why: placed.includes(c) ? 'not in stock' : 'not matched or out of stock' }));
  if (!placed.length) throw new Error('JLCPCB matched none of the parts');

  // Price what JLCPCB saved, and check that it saved what was asked for.
  const d = await signedIn('draft', { fileId: g.fileId });
  const p = d.pcbGoods, same = [
    ['layers', p.stencilLayer, g.layers], ['length', p.stencilLength, g.length], ['width', p.stencilWidth, g.width], ['quantity', p.stencilCounts, qty], ['colour', p.adornColor, board.adornColor],
    ['thickness', Number(p.stencilPly), Number(board.stencilPly)], ['finish', p.adornPut, board.adornPut], ['copper', p.cuprumThickness, board.cuprumThickness], ['assembly quantity', d.smtGoodsCache.allPatchNum, qty],
    ['assembly type', d.smtGoodsCache.pcbAType, assembly.pcbAType], ['side', d.smtGoodsCache.patchLocation, side],
    ['assembly options', codes(d.smtPersonalService), codes(config)],
  ].filter(([, got, want]) => got !== want);
  if (same.length) throw new Error(`JLCPCB saved something else than asked: ${same.map(([n, got, want]) => `${n} ${got} instead of ${want}`).join(', ')}`);
  const order = {
    achieveDate: hours, calculationCostsType: 4, orderType: 4, cartAccessId: held?.id ?? '', holidayFlag: false, pcbGerberResult: 0, pcbGoodsRequest: { pcbGoodsAccessId: boardId },
    smtGoodRequest: {
      // what the page adds for a board with no extra requests
      taskId: 0, timeConsuming: 0, expandTotal: 0, edgeRails: 'no', addPcbConfirmFlag: false, replaceFileOrderFlag: false, patchImgBase64: '', shopCode: '', usageDescription: '', originalSmtOrderCode: '',
      notSelectList: [], pasterFileNo: [], matchType: [], smtPersonalFileNos: [], bomSmtFileUuid: bomNo,
      ...d.smtGoodsCache, bomFileNo: bomNo, coordinateFileNo: cplNo, pasteNumber: qty, smtPersonalConfigs: d.smtPersonalService,
      selectList: placed.map((c) => ({ ...c, isChecked: true, statusFlag: 'parts-confirmed', designator: label(c) })),
      stencilWidth: g.width, stencilLength: g.length, stencilWidthInch: g.width, stencilLengthInch: g.length,
    },
  };
  const c = await signedIn('quoteAssembly', order);
  const time = c.itemCosts.smtPriceInfo.smtAchieves[0];
  return {
    total: c.totalRealMoney, weight: c.itemCosts.orderTotalWeight,
    summary: {
      type: economic ? 'economic' : 'standard', sides: side, boardsUSD: c.pcbRealMoney, assemblyUSD: c.smtDummyMoney, partsUSD: c.itemCosts.smtPriceInfo.materialMoney,
      lines: found.componentList.length, missing, buildTime: time.archiveDateShow, review: `https://cart.jlcpcb.com/smt-order/?pcbFileNo=${g.fileId}`,
    },
    /** Saves exactly this quote to the cart. */
    save: async (description) => {
      const all = (await signedIn('categories', { boardId })).flatMap((k) => k.child);
      const hits = all.filter((k) => (description === undefined && held ? k.key === held.category : k.categoryNameEn.toLowerCase().startsWith(description.toLowerCase()) && !k.otherFlag));
      if (hits.length !== 1) throw new Error(`description must be one of:\n${all.filter((k) => !k.otherFlag).map((k) => `  ${k.categoryNameEn.trim()}`).join('\n')}`);
      const { child, ...category } = hits[0];
      // JLCPCB refuses the cart until the parts are confirmed, as Next on its parts page does.
      await signedIn('confirmParts', {
        coordinateFileNo: cplNo, matchBomList: found.componentList.map((c) => ({ ...c, isChecked: placed.includes(c), statusFlag: placed.includes(c) ? 'parts-confirmed' : 'parts-to-be-confirmed' })),
        patchLocation: side, patchNum: qty, patchType: 'all', pcbFileAccessId: boardId, spellBoardType: 1, stencilNumber: 1, matchNumList: found.matchNumList, smtGoodsCacheAccessId: found.smtGoodsCacheAccessId,
      }, { write: true });
      const put = () => signedIn('addToCart', {
        ...order, assistSubmitFlag: false,
        // 2 is what the page sends when its placement viewer made no edits file
        smtGoodRequest: { ...order.smtGoodRequest, noEditorFileType: 2, productCategoryRequest: category, smtAchieveDateAccessId: time.smtArchiveDateAccessId, smtArchiveDateAccessId: time.smtArchiveDateAccessId },
      }, { write: true });
      return held ? changeInCart(held.id, put) : growCart(put);
    },
  };
}

/** Save a quote with assembly to the cart, only if it still costs exactly `confirm`. Never orders or pays. */
export async function addToCart(path, { confirm, description, ...options }) {
  if (!options.bom) throw new Error('The cart works for boards with assembly only: give bom and cpl');
  if (!description) throw new Error('description is needed: what the board is for, as customs will read it, such as Keyboard');
  const q = await quote(path, options);
  if (q.assembly.missing.length) throw new Error(`Not saved: ${q.assembly.missing.map((m) => `${m.refs} ${m.why}`).join('; ')}`);
  if (Number(confirm) !== q.priceUSD) throw new Error(`Not saved. The total is $${q.priceUSD.toFixed(2)} before shipping; save it only once the user has agreed to that total, with confirm_total_usd ${q.priceUSD.toFixed(2)}`);
  return { ...q, cart: await q.save(description) };
}

/** A board's settings that quotes here have no option for, and that JLCPCB would otherwise quietly set back. */
function otherSettings(d, t) {
  const g = d.pcbGoodsDetail, s = d.smtGoodsDetail, none = (v) => v == null || ['', 'no', 'nocode', '0', '0.0'].includes(String(v).toLowerCase());
  const set = ['adornBestrow', 'columnSpacing', 'customerSestencilType', 'customerSestencilX', 'customerSestencilY', 'goldFingerBevel', 'halfHole', 'hdiGradeLevel', 'impedanceFlag', 'isAddCustomerCode', 'needTechnics', 'orderProductType', 'orderRemark',
    'plateType', 'rowSpacing', 'showTagValue', 'stencilCompany', 'stencilNumber', 'stiffener', 'testProduct', 'insideCuprumThickness']
    .filter((k) => !none(g[k]) && String(g[k]) !== String(t.pcbGoodsRequest[k]));
  if (g.goldThickness > 1) set.push('gold thickness');
  if ((g.markOnPcb?.markOnPcbType ?? 1) !== 1) set.push('mark on PCB');
  const usual = Object.fromEntries(t.orderServiceAddCartVos.map((v) => [v.serviceConfigCode, v.configOptionShow]));
  set.push(...d.orderServiceAddCartVoList.filter((v) => v.configOptionShow !== (usual[v.serviceConfigCode] ?? 'No')).map((v) => `${v.serviceConfigShow}: ${v.configOptionShow}`));
  if (s.confirmFile) set.push('confirm parts placement');
  if (s.spellBoardType !== 1 || !none(s.edgeRails) || s.increaseWidth || s.increaseLength) set.push('panel or edge rails');
  if (!none(s.fiducials) || s.patchType !== 'all' || s.allPatchNum !== g.stencilCounts) set.push('how many boards are assembled, or fiducials');
  if (s.serviceRecordVos.some((v) => v.fileAccessId || v.personalRemark)) set.push('an assembly note or file');
  return set;
}

/** Change an item in the cart in place, as the cart's Edit Order does. Saves only when it costs exactly `confirm`; without `confirm` it only says what would change. */
export async function editCartItem(code, { confirm, ...changes }) {
  const { item } = await findInCart(code);
  const given = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
  const { country, description, ...asked } = given;
  const no = Object.keys(asked).filter((k) => !(item.kind === 'pcb' ? ['gerber', 'bom', 'cpl', 'qty', 'colour', 'thickness', 'finish', 'copper'] : ['material', 'colour', 'finish', 'tolerance', 'buildTime', 'qty']).includes(k));
  if (no.length) throw new Error(`${item.name} is ${item.kind === 'pcb' ? 'a board' : 'a part'}, which has no ${no.join(' or ')} to change here`);
  if (!Object.keys(asked).length && !description) throw new Error('Nothing to change was given');
  const look = item.kind === 'pcb' ? boardInCart : partInCart;
  const { was, held } = await look(item);
  const { gerber, ...choices } = asked;
  const all = { ...was, buildTime: undefined, ...choices, country }; // `held` knows the build time
  const q = item.kind === 'pcb' ? await price(gerber, all, held) : await editPart(item.kind, all, held);
  if (q.assembly?.missing.length && confirm !== undefined) throw new Error(`Not saved: ${q.assembly.missing.map((m) => `${m.refs} ${m.why}`).join('; ')}`);
  const { save, ...now } = q;
  const answer = { item: { code, name: item.name }, before: { ...was, usd: item.usd }, after: now };
  if (confirm === undefined) return { saved: false, ...answer, next: `Nothing has changed yet. To save, get the user's yes to $${q.priceUSD.toFixed(2)} and call again with confirm_total_usd ${q.priceUSD.toFixed(2)}` };
  if (Number(confirm) !== q.priceUSD) throw new Error(`Not saved. The total is $${q.priceUSD.toFixed(2)} before shipping; save it only once the user has agreed to that total, with confirm_total_usd ${q.priceUSD.toFixed(2)}`);
  const cart = await save(description);
  // Look at what the cart holds now, rather than trust that an accepted save did all of it.
  const { was: is } = await look(cart.item), same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const wrong = Object.keys(was).filter((k) => !['buildTime', 'used_for'].includes(k) && !same(is[k], choices[k] ?? was[k]));
  if (cart.item.usd !== q.priceUSD) wrong.push('total');
  if (description && !is.used_for.toLowerCase().startsWith(description.toLowerCase())) wrong.push('used_for');
  if (wrong.length) throw new Error(`JLCPCB accepted the change but the cart does not show it (${wrong.join(', ')}). Check the cart on jlcpcb.com before trying again`);
  return { saved: true, ...answer, cart };
}

/** An assembled board's settings in the cart, and what it takes to save it back in the same place. */
async function boardInCart(item) {
  if (!item.assembled) throw new Error('Only assembled boards can be edited here. Edit this one in the cart on jlcpcb.com');
  const d = await signedIn('boardInCart', { cartAccessId: item.id });
  const g = d.pcbGoodsDetail, s = d.smtGoodsDetail, t = templates[g.stencilLayer];
  const finish = Object.keys(FINISHES).find((k) => FINISHES[k] === g.adornPut);
  const other = t && finish ? otherSettings(d, t) : [`${g.stencilLayer} layers, ${g.adornPut}`];
  if (other.length) throw new Error(`This board has settings that editing here would lose (${other.join('; ')}). Edit it in the cart on jlcpcb.com`);
  // JLCPCB gives each file a new id on every look; the number it was uploaded under is in its address.
  const fileNo = (type) => s.smtGoodsFileRecords.find((f) => f.smtFileType === type)?.smtFileUrl.match(/([0-9a-f]{32})\.\w+$/)?.[1];
  if (!fileNo('bom') || !fileNo('coordinate')) throw new Error('JLCPCB does not show which parts files this board has. Edit it in the cart on jlcpcb.com');
  const was = { qty: g.stencilCounts, colour: g.adornColor, thickness: Number(g.stencilPly), finish, copper: Number(g.cuprumThickness), assembly: s.pcbAType === 1 ? 'economic' : 'standard' };
  const held = {
    id: item.id, fileId: g.fileAccessId, name: item.name, hours: g.shoppingCart.buildTime, side: s.patchLocation, category: s.smtCategoryKeyId, bomNo: fileNo('bom'), cplNo: fileNo('coordinate'),
    config: s.serviceRecordVos.map((v) => ({ serviceItemCode: v.serviceItemCode, childCode: v.childCode })),
  };
  return { was: { ...was, used_for: s.categoryNameEn.trim() }, held };
}

const inDomain = (c) => c.domain === 'jlcpcb.com' || c.domain.endsWith('.jlcpcb.com');

/** How sign-in.mjs signs a user in here. `check` asks JLCPCB whether these cookies belong to an account; `save` keeps them. */
export const signIn = {
  url: 'https://jlcpcb.com/user-center/orders/', // signed out, JLCPCB answers this with its sign-in page
  async check(cookies) {
    const host = 'cart.jlcpcb.com';
    const jar = cookies.filter((c) => c.domain.replace(/^\./, '') === host || c.domain === '.jlcpcb.com' || c.domain === 'jlcpcb.com');
    if (!jar.some((c) => c.name === 'JLCPCB_SESSION_ID')) return false;
    const res = await fetch(`https://${host}/api/overseas-core-platform/customer/customerInfo`, {
      headers: { accept: 'application/json', cookie: jar.map((c) => `${c.name}=${c.value}`).join('; ') }, signal: AbortSignal.timeout(15_000),
    });
    const body = await res.json().catch(() => null);
    return body?.code === 200 && Boolean(body.data?.customerCode);
  },
  save(cookies) {
    apiAnything('logout', 'jlcpcb');
    const dir = mkdtempSync(join(tmpdir(), 'vibe-manufacturing-')); // private to this user
    try {
      const file = join(dir, 'cookies.json');
      writeFileSync(file, JSON.stringify(cookies.filter(inDomain)), { mode: 0o600 });
      const r = apiAnything('login', 'jlcpcb', '--cookies', file);
      if (r.status) throw new Error('The JLCPCB sign-in could not be saved');
    } finally { rmSync(dir, { recursive: true, force: true }); }
    forgetKey();
  },
  forget() { apiAnything('logout', 'jlcpcb'); forgetKey(); },
};

const apiAnything = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./cli.js', import.meta.resolve('api-anything'))), ...args], { encoding: 'utf8', timeout: 60_000 });

/** Search the assembly parts library. */
export async function findPart(keyword) {
  const d = await jlc('findPart', { keyword });
  return (d.componentPageInfo?.list ?? []).map((c) => ({
    lcsc: c.componentCode, model: c.componentModelEn, type: c.componentTypeEn, stock: c.stockCount,
    library: c.componentLibraryType === 'base' ? 'basic' : 'extended', prices: c.componentPrices ?? [],
  }));
}

const unitPrice = (prices, n) => (prices.find((p) => n >= p.startNumber && (p.endNumber === -1 || n <= p.endNumber)) ?? prices[0])?.productPrice ?? null;

const TABLES = { '.csv': 'text/csv', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' };

/** The rows of a csv, or of the first sheet of an Excel file, as text. */
async function readTable(path) {
  if (extname(path).toLowerCase() === '.csv') return parseCsv(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  return (await readSheet(path)).map((r) => r.map((c) => String(c ?? '')));
}

function parseCsv(text) {
  const rows = [[]];
  let cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { rows.at(-1).push(cell); cell = ''; }
    else if (c === '\n') { rows.at(-1).push(cell.replace(/\r$/, '')); cell = ''; rows.push([]); }
    else cell += c;
  }
  rows.at(-1).push(cell);
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** Check every part of a BOM csv against JLCPCB's stock. Sends only the LCSC numbers. */
export async function checkBom(path, { qty = 5 } = {}) {
  const [head, ...rows] = await readTable(path);
  const col = (re) => head.findIndex((h) => re.test(h.trim()));
  const ref = col(/^(designator|ref)/i), lcsc = col(/lcsc|jlc/i);
  if (ref < 0 || lcsc < 0) throw new Error('The BOM needs a Designator column and an LCSC part number column');
  const out = [];
  for (const r of rows) {
    const refs = r[ref].split(',').map((s) => s.trim()).filter(Boolean);
    const code = (r[lcsc] ?? '').trim(), need = refs.length * qty;
    const part = code ? (await findPart(code)).find((p) => p.lcsc === code) : undefined;
    out.push({
      refs: refs.join(' '), lcsc: code, need, stock: part?.stock ?? null, library: part?.library ?? null, unitUSD: part ? unitPrice(part.prices, need) : null,
      status: !code ? 'no LCSC number' : !part ? 'not found' : part.stock < need ? 'NOT ENOUGH STOCK' : 'ok',
    });
  }
  return out;
}
