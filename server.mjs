#!/usr/bin/env node
// An MCP server for getting things made: prices, part stock and the cart at manufacturers, from the user's own computer.
// Each manufacturer is a folder in manufacturers/. No tool here can place an order or pay.
import { existsSync } from 'node:fs';
import { extname, isAbsolute } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import * as jlcpcb from './manufacturers/jlcpcb/index.mjs';
import { signInWindow } from './sign-in.mjs';

const manufacturers = { jlcpcb };
const names = Object.keys(manufacturers);

const server = new McpServer({ name: 'vibe-manufacturing', version: '0.1.0' }, {
  instructions: 'Prices and prepares manufacturing orders. Nothing here orders or pays: the user does that on the manufacturer\'s website. '
    + 'Quotes upload design files to the manufacturer, so only quote files the user asked to have quoted. '
    + 'Before save_pcb_to_cart or save_part_to_cart, show the user the total and get their yes. Call edit_cart_item without confirm_total_usd first, show the user what changes and the new total, and get their yes before calling it with one. Before remove_from_cart, name the item and get their yes. Before cancel_order, name the order and its file, and get their yes.',
});

const manufacturer = z.enum(names).describe('Which manufacturer');
const file = (exts, what) => z.string().describe(`${what}. Full path to a ${exts.join(' or ')} file on this computer`)
  .refine((p) => isAbsolute(p) && exts.includes(extname(p).toLowerCase()) && existsSync(p), `must be the full path of an existing ${exts.join(' or ')} file`);
const board = {
  manufacturer,
  gerber: file(['.zip'], 'Gerber and drill files'),
  country: z.string().regex(/^[A-Za-z]{2}$/).transform((c) => c.toUpperCase()).describe('Two-letter country to ship to, such as US. Ask the user if unknown'),
  quantity: z.number().int().default(5).describe('Boards, in multiples of 5'),
  colour: z.enum(['green', 'purple', 'red', 'yellow', 'blue', 'white', 'black']).default('green'),
  thickness_mm: z.number().default(1.6).describe('0.4, 0.6, 0.8, 1.0, 1.2, 1.6 or 2.0'),
  finish: z.enum(['osp', 'hasl', 'leadfree-hasl', 'enig']).optional().describe('Left out: the manufacturer\'s cheapest for the layer count'),
  copper_oz: z.union([z.literal(1), z.literal(2)]).default(1),
  assembly: z.enum(['economic', 'standard']).default('economic').describe('Only used with a BOM and CPL. Parts on both sides need standard'),
};
const bom = file(['.csv', '.xlsx'], 'Parts list, with LCSC part numbers'), cpl = file(['.csv', '.xlsx'], 'Placement file');
const options = (a) => ({ qty: a.quantity, colour: a.colour, thickness: a.thickness_mm, finish: a.finish, copper: a.copper_oz, country: a.country, assembly: a.assembly, bom: a.bom, cpl: a.cpl });

/** Registers a tool whose answer is plain data. Tells waiting clients it is still working, as quotes can take a minute. */
function tool(name, description, inputSchema, annotations, run) {
  server.registerTool(name, { description, inputSchema, annotations: { openWorldHint: true, ...annotations } }, async (args, extra) => {
    const progressToken = extra._meta?.progressToken;
    let progress = 0;
    const beat = progressToken !== undefined && setInterval(() => extra.sendNotification({ method: 'notifications/progress', params: { progressToken, progress: ++progress } }).catch(() => {}), 5000);
    try {
      const data = await run(manufacturers[args.manufacturer], args);
      return { content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 1) }] };
    } catch (e) {
      return { isError: true, content: [{ type: 'text', text: e.message }] };
    } finally { clearInterval(beat); }
  });
}
const READS = { readOnlyHint: true };
const WRITES = { readOnlyHint: false, destructiveHint: false };

const windows = {}; // sign-in windows still open, by manufacturer
tool('sign_in', 'Sign the user in to a manufacturer. Opens a browser window where they sign in themselves; passwords are never seen here, and the sign-in is kept on this computer only. '
  + 'If it answers that it is still waiting, tell the user to finish in the window, then call it again.', { manufacturer }, WRITES, async (m, { manufacturer: name }) => {
  if (!windows[name]) {
    if (await m.signedInNow()) return 'Already signed in.';
    windows[name] = signInWindow(m.signIn).then(() => 'Signed in.', (e) => `Not signed in. ${e.message}.`);
  }
  const waiting = 'Still waiting. The sign-in window is open on the user\'s computer.';
  const said = await Promise.race([windows[name], new Promise((r) => setTimeout(r, 40_000, waiting))]);
  if (said !== waiting) delete windows[name];
  return said;
});
tool('sign_out', 'Forget the sign-in kept on this computer.', { manufacturer }, WRITES, async (m) => { m.signIn.forget(); return 'Signed out on this computer.'; });
tool('sign_in_status', 'Whether the user is signed in to each manufacturer.', {}, READS, async () => Object.fromEntries(await Promise.all(Object.entries(manufacturers).map(async ([name, m]) => [name, await m.signedInNow()]))));

tool('quote_pcb', 'Price circuit boards, with shipping. Give both bom and cpl to include assembly, which needs the user to be signed in. Uploads the files to the manufacturer. Prices are USD before tax; part rotation is not checked.',
  { ...board, bom: bom.optional(), cpl: cpl.optional() }, WRITES, (m, a) => m.quote(a.gerber, options(a)));
tool('save_pcb_to_cart', 'Save assembled boards to the user\'s cart at the manufacturer. Does not order or pay. Call only after the user has seen the quote and agreed to the total. Every part must be in stock.',
  { ...board, bom, cpl, used_for: z.string().describe('What the board is for, as customs will read it, such as Keyboard. Ask the user; a wrong value lists the choices'), confirm_total_usd: z.number().describe('The total before shipping that the user agreed to') },
  WRITES, (m, a) => m.addToCart(a.gerber, { ...options(a), description: a.used_for, confirm: a.confirm_total_usd }));
const part = {
  manufacturer,
  process: z.enum(['3d-printing', 'cnc']),
  model: file(['.stl', '.step', '.stp', '.obj', '.3mf'], 'The part, one body per file. CNC takes STEP only'),
  material: z.string().describe('A material name from part_options'),
  colour: z.string().optional().describe('3D printing only, from part_options'),
  finish: z.string().optional().describe('From part_options. Left out: the one the manufacturer starts on, named in the quote'),
  tolerance: z.string().optional().describe('CNC only, from part_options. Left out: the loosest'),
  build_time: z.string().default('Standard').describe('A name from the quote\'s buildTimes, such as Expedited'),
  quantity: z.number().int().positive().default(1),
  country: board.country,
};
const partChoices = (a) => ({ material: a.material, colour: a.colour, finish: a.finish, tolerance: a.tolerance, buildTime: a.build_time, qty: a.quantity, country: a.country });
tool('part_options', 'Materials for 3D printing or CNC. With a material: its colours, finishes and tolerances.', { manufacturer, process: part.process, material: part.material.optional() }, READS, (m, a) => m.partOptions(a.process, a.material));
tool('quote_part', 'Price a 3D print or CNC part, with build times and shipping. No sign-in needed. Uploads the model to the manufacturer. Prices are USD before tax. Check the size in the answer: STL files carry no units and are read as mm.',
  part, WRITES, (m, a) => m.quotePart(a.process, a.model, partChoices(a)));
tool('save_part_to_cart', 'Save a 3D print or CNC part to the user\'s cart at the manufacturer. Does not order or pay. Call only after the user has seen the quote and agreed to the total.',
  { ...part, used_for: z.string().describe('What the part is, as customs will read it, such as Plastic Enclosure. Ask the user; a wrong value lists the choices'), confirm_total_usd: z.number().describe('The total before shipping that the user agreed to') },
  WRITES, (m, a) => m.addPartToCart(a.process, a.model, { ...partChoices(a), description: a.used_for, confirm: a.confirm_total_usd }));
tool('view_cart', 'List what is in the user\'s cart.', { manufacturer }, READS, (m) => m.listCart());
tool('edit_cart_item', 'Change an item in the user\'s cart in place: an assembled board, 3D print or CNC part. Give only what should change; the rest stays as it is, but the price is worked out again at today\'s rates. A part\'s model cannot be swapped: save the new one, then remove this. '
  + 'Without confirm_total_usd it saves nothing and answers with the settings and total before and after. With it, call only after the user agreed to that total.', {
  manufacturer, code: z.string().describe('The item\'s code from view_cart'), country: board.country,
  quantity: z.number().int().positive().optional(),
  colour: z.string().optional().describe('Boards and 3D prints'),
  finish: z.string().optional().describe('Boards: osp, hasl, leadfree-hasl or enig. Parts: a name from part_options'),
  thickness_mm: z.number().optional().describe('Boards only'),
  copper_oz: z.number().optional().describe('Boards only: 1 or 2'),
  gerber: file(['.zip'], 'Boards only: new Gerber and drill files').optional(), bom: bom.optional().describe('Boards only: a new parts list'), cpl: cpl.optional().describe('Boards only: a new placement file'),
  material: z.string().optional().describe('Parts only, from part_options'),
  tolerance: z.string().optional().describe('CNC only, from part_options'),
  build_time: z.string().optional().describe('Parts only, such as Expedited'),
  used_for: z.string().optional().describe('What it is, as customs will read it. Only needed to change it, or when a new material asks for it'),
  confirm_total_usd: z.number().optional().describe('The new total before shipping that the user agreed to'),
}, { readOnlyHint: false, destructiveHint: true }, (m, a) => m.editCartItem(a.code, {
  country: a.country, qty: a.quantity, colour: a.colour, finish: a.finish, thickness: a.thickness_mm, copper: a.copper_oz, gerber: a.gerber, bom: a.bom, cpl: a.cpl,
  material: a.material, tolerance: a.tolerance, buildTime: a.build_time, description: a.used_for, confirm: a.confirm_total_usd,
}));
tool('remove_from_cart', 'Remove one item from the user\'s cart. Cannot be undone, so get the user\'s yes first.', { manufacturer, code: z.string().describe('The item\'s code from view_cart') }, { readOnlyHint: false, destructiveHint: true }, (m, a) => m.removeFromCart(a.code));
tool('view_orders', 'List the user\'s latest orders at the manufacturer, with their status and whether each can still be cancelled.', { manufacturer, checkouts: z.number().int().min(1).max(15).default(3).describe('How many checkouts to go back. One can hold several orders') }, READS, (m, a) => m.listOrders(a.checkouts));
tool('cancel_order', 'Cancel an order the user has placed, before production starts. Cannot be undone, so get the user\'s yes to this order first. Anything listed under the order\'s "includes" is cancelled with it.',
  { manufacturer, order: z.string().min(1).describe('The order number from view_orders'), reason: z.string().min(1).describe('The user\'s reason. A wrong value lists the choices. Anything else goes as "Other: why"') }, { readOnlyHint: false, destructiveHint: true }, (m, a) => m.cancelOrder(a.order, a.reason));
tool('find_parts', 'Search the manufacturer\'s assembly parts: stock, price and type.', { manufacturer, query: z.string().describe('An LCSC number or words') }, READS, (m, a) => m.findPart(a.query));
tool('check_bom', 'Check every line of a parts list against the manufacturer\'s stock. Sends only the part numbers.', { manufacturer, bom, quantity: z.number().int().positive().default(5) }, READS, (m, a) => m.checkBom(a.bom, { qty: a.quantity }));

await server.connect(new StdioServerTransport());
