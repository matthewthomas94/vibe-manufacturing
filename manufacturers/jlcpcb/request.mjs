// How everything here talks to JLCPCB: the site's private requests, through API Anything.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { call, parseSite, saveSite } from 'api-anything';

process.env.API_ANYTHING_LOCAL_ONLY = '1'; // keep API Anything from sending anything to its shared catalogue
process.env.API_ANYTHING_HOME = process.env.VIBE_MANUFACTURING_HOME || join(homedir(), '.vibe-manufacturing'); // where the sign-in is kept

saveSite(parseSite(JSON.parse(readFileSync(new URL('./site.json', import.meta.url), 'utf8'))));

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function jlc(op, args, { message, ...opts } = {}) {
  let r, body, said;
  // API Anything drops JLCPCB's own words when a write is refused, so keep them here.
  const heard = opts.allowWrites && { fetchImpl: async (url, init) => { const res = await (opts.fetchImpl ?? fetch)(url, init); said = await res.clone().json().catch(() => undefined); return res; } };
  // A read is safe to repeat when the connection drops; a write is sent once.
  for (let left = opts.allowWrites ? 0 : 2; ; left--) {
    r = await call('jlcpcb', op, args, { callOnly: true, maxTier: 1, timeoutMs: 30_000, minIntervalMs: 400, whole: true, ...opts, ...heard });
    // API Anything shortens long answers unless told not to; a shortened parts list would price the wrong board.
    if (r.truncated) throw new Error(`JLCPCB ${op}: the answer was cut short (${r.truncated})`);
    body = r.data ?? said;
    if (r.class === 'ok' && body?.code === 200) return message ? body.message : body.data ?? body.bady; // JLCPCB's own spelling, on one request
    if (left <= 0 || body?.code) break;
    await sleep(1500);
  }
  if (SIGNED_OUT.includes(body?.code) || r.class === 'auth') throw new Error(NOT_SIGNED_IN);
  throw new Error(`JLCPCB ${op} failed: ${body?.message || r.reason || r.class}`);
}

let keyId, keyAt = 0;
/** For when the sign-in changes. */
export const forgetKey = () => { keyId = undefined; };
/** A signed-in request: JLCPCB wants a key id with each, which it hands out on request. */
export async function signedIn(op, args = {}, { write, ...opts } = {}) {
  if (!keyId || Date.now() - keyAt > 600_000) { keyId = (await jlc('secretKey', {})).keyId; keyAt = Date.now(); }
  return jlc(op, { key: keyId, ...args }, { ...opts, ...(write && { allowWrites: true, idempotencyKey: randomUUID() }) });
}

/** Is the kept sign-in still good? */
export async function signedInNow() {
  try { return Boolean((await signedIn('account')).customerCode); } catch (e) { if (e.message === NOT_SIGNED_IN) return false; throw e; }
}

export const asFile = (path, type) => {
  const data = readFileSync(path);
  return { name: basename(path), type, size: data.length, digest: createHash('sha256').update(data).digest('hex'), data: data.toString('base64') };
};

export const NOT_SIGNED_IN = 'Not signed in to JLCPCB. Use sign_in first';
const SIGNED_OUT = [401, 460, 605, 606, 607, 608];
/** The allowed value that matches, whatever its capitals. */
export const pick = (value, allowed, what) => {
  const hit = allowed.find((a) => a.toLowerCase() === String(value).toLowerCase());
  if (!hit) throw new Error(`${what} must be one of: ${allowed.join(', ')}`);
  return hit;
};

/** Shipping as JLCPCB's page shows it: at the offer price when there is one, cheapest first. */
export const shippingOptions = (list) => list.filter((s) => s.support !== false && s.cost && s.day)
  .map((s) => ({ name: s.showOptions, usd: s.specialPrice || Number(s.cost), days: s.day })).sort((a, b) => a.usd - b.usd);
