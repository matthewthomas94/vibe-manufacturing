// 3D prints (JLC3DP) and CNC parts (JLCCNC). Both are JLCPCB's, and share its sign-in and cart.
// Nothing in this file can place an order or pay.
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { asFile, jlc, NOT_SIGNED_IN, pick, shippingOptions, signedIn, signedInNow, sleep } from './request.mjs';

const write = () => ({ allowWrites: true, idempotencyKey: randomUUID() });
const id = () => randomUUID().replaceAll('-', '');

async function measured(ask) {
  for (let i = 0; i < 40; i++) {
    const m = await ask();
    if (m.parseStatus === 2) return m;
    if (m.parseStatus || m.errorMsg) throw new Error(`JLCPCB could not read this model${m.errorMsg ? `: ${m.errorMsg}` : ''}`);
    await sleep(1500);
  }
  throw new Error('JLCPCB took over a minute to measure the model; try again');
}

/** Every way through a finish's choices, leaving out those that want an uploaded drawing. */
const ways = (option) => (!option ? [[]] : option.attributes.filter((a) => !a.enterType).flatMap((a) => ways(a.option).map((rest) => [{ ...a, showType: option.showType }, ...rest])));
const finishesOf = (crafts) => crafts.flatMap((craft) => {
  const all = ways(craft.option);
  return all.map((way) => ({ name: all.length === 1 ? craft.craftName : [craft.craftName, ...way.map((a) => a.value)].join(' / '), craft, way }));
});
const NONE = { name: 'None' };
/** The finish asked for, or the one JLCPCB's page starts on. */
const chooseFinish = (wanted, { finishes, standard }) => (wanted ? finishes.find((f) => f.name === pick(wanted, finishes.map((n) => n.name), 'finish')) : standard);
const attributes = (way) => way.map((a) => ({ craftAttributeAccessId: a.craftAttributeAccessId, customerCraft: '', resourceUrl: '', showType: a.showType, enterType: 0, value: a.value }));

const byName = (list, key, wanted, what) => list.find((x) => x[key] === pick(wanted, list.map((l) => l[key]), what));
const BUILD = { 1: 'Expedited', 2: 'Standard', 5: 'Economic' };
const days = (hours) => { const n = Math.ceil(hours / 24); return `${n} day${n === 1 ? '' : 's'}`; };

const print = {
  files: ['.stl', '.step', '.stp', '.obj', '.3mf'],
  materials: async () => (await jlc('printMaterials', {})).filter((m) => m.materialStatus === 1).map((m) => ({ ...m, group: m.materialTechnicsName })),
  colours: (m) => m.materialColorList.filter((c) => c.showColor).map((c) => c.materialColor),
  async finishes(m, colour) {
    const c = m.materialColorList.find((x) => x.materialColor === colour);
    const crafts = await jlc('printFinishes', { materialAccessId: m.materialAccessId, materialColorAccessId: c.materialColorAccessId });
    const finishes = finishesOf(crafts);
    const start = c.noSelectCraft ? undefined : finishes.find((f) => f.craft.defaultSelectFlag);
    // JLCPCB makes some colours with a finish, such as dyed black, so "None" is not always on offer.
    return { finishes: c.noCraft || !finishes.length ? [NONE, ...finishes] : finishes, standard: start ?? NONE };
  },
  async quote(path, { m, colour, finish, qty, country, buildTime }) {
    const { fileSystemAccessId: fileId } = await jlc('uploadPrintModel', {}, { ...write(), files: { file: asFile(path, 'application/octet-stream') } });
    const model = await measured(() => jlc('readPrintModel', { fileAccessId: fileId }));
    if (model.modelAnalysisVO?.assembleFlag) throw new Error('This file holds several bodies. Quote one part per file');
    const size = { sizeX: model.sizeX, sizeY: model.sizeY, sizeZ: model.sizeZ }; // in cm
    const [fit] = await jlc('checkPrintSize', { batchEditFlag: true, validateList: [{ materialAccessId: m.materialAccessId, fileAccessId: fileId, fileName: model.fileName, ...size, uuid: id() }] });
    if (fit.resultCode) throw new Error(`The model does not fit ${m.materialName}: ${fit.resultDsc ?? `JLCPCB refused ${size.sizeX} x ${size.sizeY} x ${size.sizeZ} cm`}`);

    const { craft, way } = finish;
    const item = {
      fileName: model.fileName, fileAccessId: fileId, itemCount: qty, pkgBox: '2', itemName: model.fileName, materialAccessId: m.materialAccessId, modelAccessId: model.modelAccessId,
      materialColorAccessId: m.materialColorList.find((c) => c.materialColor === colour).materialColorAccessId,
      craftShoppingCartDTOList: craft ? [{ craftAccessId: craft.craftAccessId, craftCode: craft.craftCode, craftName: craft.craftName, craftCategoryName: craft.craftCategoryName, attributes: attributes(way), craftExtensionList: [] }] : [],
    };
    const ask = (time) => jlc('quotePrint', { calculationCostsType: 7, tdpShoppingCartVOList: [{ ...item, goodsUsefulness: '', operationType: 2, businessId: id() }], ...(time && { selectDeliveryType: time.deliveryType, selectDeliveryHour: time.deliveryHour }) });
    const times = (await ask()).threeDimensionsDeliverTypeList.map((t) => ({ ...t, name: BUILD[t.deliveryType] ?? `Type ${t.deliveryType}` }));
    const time = byName(times, 'name', buildTime, 'build_time');
    const q = await ask(time);
    const line = q.tdpCostsVOList[0];
    return {
      part: { name: model.fileName, mm: [size.sizeX, size.sizeY, size.sizeZ].map((v) => +(v * 10).toFixed(2)), cm3: model.modelVolume },
      price: q.tdpTotalMoney,
      times: times.map((t) => ({ name: t.name, days: days(t.deliveryHour), usd: t.price })), time,
      shipping: await jlc('shipPrint', { ...q.expressRequestQO, countryCode: country }),
      warnings: ['JLC3DP may add charges for special cases', ...(model.modelAnalysisVO?.thinWall ? ['JLC3DP found thin walls, which may break or fail to print'] : [])],
      size, business: 7,
      save: (category) => signedIn('addPrintToCart', {
        tdpShoppingCartVOList: [{ ...item, goodsAccessId: null, goodsCustomsType: category.value, goodsUsefulness: category.label, itemPrice: line.price, operationType: 0, shoppingCartAccessId: null, printRiskFlag: null }],
        selectDeliveryType: time.deliveryType, selectDeliveryHour: time.deliveryHour,
      }, { write: true }),
    };
  },
};

const cnc = {
  files: ['.step', '.stp'],
  materials: async () => (await jlc('cncMaterials', {})).flatMap((g) => g.cncMaterialVoList.map((m) => ({ ...m, group: g.materialCategoryName, groupId: g.materialCategoryAccessId }))),
  colours: () => [],
  async finishes(m) {
    const finishes = finishesOf(await jlc('cncFinishes', { materialAccessId: m.materialAccessId }));
    return { finishes: [NONE, ...finishes], standard: (m.defaultCraft && finishes.find((f) => f.craft.defaultSelectFlag)) || NONE };
  },
  /** The ones that need no drawing. */
  tolerances: (m) => m.cncToleranceVOS.filter((t) => !t.uploadFlag),
  async quote(path, { m, finish, tolerance, qty, country, buildTime }) {
    const [file] = await jlc('uploadCncModel', {}, { ...write(), files: { file: asFile(path, 'application/octet-stream') } });
    if (!file?.uploadFlag) throw new Error(`JLCPCB refused the file: ${file?.errorMsg ?? 'no reason given'}`);
    await jlc('analyseCncModel', { fileId: file.fileInfoAccessId }, write());
    const model = await measured(() => jlc('readCncModel', { fileId: file.fileInfoAccessId }));
    if (model.assembleFlag) throw new Error('This file holds several bodies. Quote one part per file');
    const size = { sizeX: model.sizeX, sizeY: model.sizeY, sizeZ: model.sizeZ }; // in mm
    if (Math.min(...Object.values(size)) < m.thicknessLimitMin) throw new Error(`${m.materialName} needs to be at least ${m.thicknessLimitMin} mm thick`);

    const { craft, way } = finish, businessId = id();
    const crafts = craft ? [{ craftAccessId: craft.craftAccessId, craftAttributeAccessId: way.map((a) => a.craftAttributeAccessId) }] : [];
    const [ok] = await jlc('checkCncFinish', { part: { businessId, materialAccessId: m.materialAccessId, craftAttributeRelationDTOList: crafts, ...size } });
    if (!ok.valid) throw new Error(`${finish.name} cannot be done at this size${ok.message ? `: ${ok.message}` : ''}`);
    const grades = await jlc('cncRoughness', { materialAccessId: m.materialAccessId, craftAccessIds: crafts.map((c) => c.craftAccessId) });
    const item = { materialAccessId: m.materialAccessId, toleranceAccessId: tolerance.toleranceAccessId, roughnessAccessId: grades.find((g) => !g.uploadFlag).roughnessAccessId };
    const ask = (time) => jlc('quoteCnc', {
      needMockPrice: true, countryCode: country, ...(time && { deliveryTypeQuoteAccessId: time.deliveryTypeQuoteAccessId }),
      calculateCncGoodsInfoRequestList: [{ ...item, businessId, craftAttributeRelationDTOList: crafts, goodsQuantity: qty, productModelAccessId: model.productModelAccessId, reorderFlag: false, ...size, volume: model.volume }],
    });
    const first = await ask();
    const limit = first.calculateCncGoodsInfoResponseList[0];
    if (!limit.goodsLimitValidate) throw new Error(`JLCCNC will not make this: ${limit.goodsLimitMessage}`);
    if (!first.autoPriceFlag) throw new Error('JLCCNC prices this part by hand. Ask for a quote on jlccnc.com');
    const times = first.deliveryTypeVOList.map((t) => ({ ...t, name: t.deliveryTypeName }));
    const time = byName(times, 'name', buildTime, 'build_time');
    const q = await ask(time);
    return {
      part: { name: file.fileName, mm: Object.values(size), cm3: +(model.volume / 1000).toFixed(2) },
      price: q.totalGoodsPrice,
      times: times.map((t) => ({ name: t.name, days: days(t.deliveryHour), usd: t.totalGoodsPrice })), time,
      shipping: await jlc('shipCnc', { ...q.expressRequestDTO, businessType: undefined, countryCode: country }),
      warnings: ['JLCCNC reviews each part by hand and may change the price'],
      size, business: 8,
      save: (category) => signedIn('addCncToCart', {
        deliveryTypeQuoteAccessId: time.deliveryTypeQuoteAccessId, operationType: 0,
        cncGoodsShoppingVOList: [{
          ...item, materialCategoryAccessId: m.groupId, quantity: qty, fileInfoAccessIdList: model.drawFileVOS.map((f) => f.fileInfoAccessId),
          craftShoppingCartDTOList: craft ? [{ craftAccessId: craft.craftAccessId, attributes: attributes(way) }] : [],
          goodsCustomsType: category.value, goodsUsefulness: category.label, calcResponseInfo: q.calculateCncGoodsInfoResponseList[0], customerRemark: '',
          whorlFlag: false, whorlShoppingCartDTOList: [], assembleFlag: false, assembleFileList: [], assembleDrawingFile: null,
          toleranceFileFlag: false, toleranceShoppingCartDTOList: [], roughnessFileFlag: false, roughnessShoppingCartDTOList: [],
        }],
      }, { write: true }),
    };
  },
};

const PROCESSES = { '3d-printing': print, cnc };
const material = async (p, name) => byName(await p.materials(), 'materialName', name, 'material');

/** The materials of a process, or what one material can be had in. */
export async function partOptions(process, name) {
  const p = PROCESSES[process];
  if (!name) return Object.fromEntries(Object.entries(Object.groupBy(await p.materials(), (m) => m.group)).map(([group, list]) => [group, list.map((m) => m.materialName)]));
  const m = await material(p, name);
  const shown = ({ finishes, standard }) => ({ default: standard.name, finishes: finishes.map((f) => f.name) });
  if (p === cnc) return { material: m.materialName, ...shown(await p.finishes(m)), tolerances: p.tolerances(m).map((t) => t.toleranceValue) };
  const colours = {};
  for (const c of p.colours(m)) colours[c] = shown(await p.finishes(m, c));
  return { material: m.materialName, about: m.materialIntroduce, colours };
}

/** Price one 3D print or CNC part. */
export async function quotePart(process, path, { material: name, colour, finish, tolerance, qty = 1, buildTime = 'Standard', country }) {
  const p = PROCESSES[process];
  if (!p.files.includes(extname(path).toLowerCase())) throw new Error(`${process} takes ${p.files.join(', ')} files`);
  const m = await material(p, name), colours = p.colours(m);
  if (p === cnc && colour) throw new Error('CNC colours come with the finish. Leave colour out');
  if (p !== cnc && tolerance) throw new Error('tolerance is for CNC only');
  if (!colour && colours.length > 1) throw new Error(`colour must be one of: ${colours.join(', ')}`);
  const c = colours.length ? pick(colour ?? colours[0], colours, 'colour') : undefined;
  const f = chooseFinish(finish, await p.finishes(m, c));
  const t = p === cnc ? (tolerance ? byName(p.tolerances(m), 'toleranceValue', tolerance, 'tolerance without a drawing') : p.tolerances(m)[0]) : undefined;
  const { part, price, times, time, shipping, warnings, ...rest } = await p.quote(path, { m, colour: c, finish: f, tolerance: t, qty, buildTime, country });
  return {
    part, made: { process, material: m.materialName, ...(c && { colour: c }), finish: f.name, ...(t && { tolerance: t.toleranceValue }), qty },
    priceUSD: price, buildTime: `${time.name}, ${days(time.deliveryHour)}`, buildTimes: times,
    shipping: shippingOptions(shipping),
    warnings,
    save: async (description) => {
      const groups = await jlc('partCategories', { materialAccessId: m.materialAccessId, businessType: rest.business, ...rest.size });
      const all = groups.flatMap((g) => g.children ?? []).filter((k) => !/^others?$/i.test(k.label)).map((k) => ({ ...k, name: k.label.replace(/\s*-\s*HS Code.*$/i, '') }));
      const use = byName(all, 'name', description, 'used_for');
      const before = (await signedIn('cart')).total;
      await rest.save(use);
      const after = (await signedIn('cart')).total;
      if (after <= before) throw new Error('JLCPCB accepted the part but the cart did not grow. Check the cart on jlcpcb.com before trying again');
      return { items: after };
    },
  };
}

/** Save a part to the cart, only if it still costs exactly `confirm`. Never orders or pays. */
export async function addPartToCart(process, path, { confirm, description, ...options }) {
  if (!(await signedInNow())) throw new Error(NOT_SIGNED_IN); // before the file is uploaded
  const q = await quotePart(process, path, options);
  if (Number(confirm) !== q.priceUSD) throw new Error(`Not saved. The total is $${q.priceUSD.toFixed(2)} before shipping; save it only once the user has agreed to that total, with confirm_total_usd ${q.priceUSD.toFixed(2)}`);
  return { ...q, cart: await q.save(description) };
}
