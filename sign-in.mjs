// Signs a user in to a manufacturer in an ordinary browser window, with a throwaway profile of its own.
// The user types into the manufacturer's page. This reads the window's cookies until the manufacturer recognises them,
// hands them to the manufacturer's `save`, closes the window and deletes the profile.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MINUTES = 10;

function findBrowser() {
  if (process.env.VIBE_MANUFACTURING_BROWSER) return process.env.VIBE_MANUFACTURING_BROWSER;
  const env = process.env;
  const places = {
    darwin: ['', homedir()].flatMap((root) => ['Google Chrome', 'Microsoft Edge', 'Brave Browser', 'Chromium'].map((n) => `${root}/Applications/${n}.app/Contents/MacOS/${n}`)),
    win32: [env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA].filter(Boolean).flatMap((root) => ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe'].map((p) => join(root, p))),
  }[process.platform] ?? ['google-chrome', 'google-chrome-stable', 'microsoft-edge', 'brave-browser', 'chromium', 'chromium-browser'].map((n) => spawnSync('which', [n], { encoding: 'utf8' }).stdout?.trim()).filter(Boolean);
  const found = places.find((p) => existsSync(p));
  if (!found) throw new Error('Signing in needs Chrome, Edge, Brave or Chromium. Install one, or set VIBE_MANUFACTURING_BROWSER to its program file');
  return found;
}

const freePort = () => new Promise((resolve, reject) => {
  const s = createServer().once('error', reject).listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** One DevTools command on its own connection. */
const ask = (url, method) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url);
  const timer = setTimeout(() => { ws.close(); reject(new Error('the browser did not answer')); }, 10_000);
  const end = (fn, v) => { clearTimeout(timer); ws.close(); fn(v); };
  ws.onopen = () => ws.send(JSON.stringify({ id: 1, method }));
  ws.onmessage = (m) => { const d = JSON.parse(m.data); if (d.id === 1) end(d.error ? reject : resolve, d.error ? new Error(d.error.message) : d.result); };
  ws.onerror = () => end(reject, new Error('the browser closed'));
});

/** Opens the window and settles once the user is signed in. Rejects if they close it or take too long. */
export async function signInWindow({ url, check, save }) {
  const browser = findBrowser();
  const port = await freePort(); // only reachable from this computer, and only while the window is open
  const profile = mkdtempSync(join(tmpdir(), 'vibe-manufacturing-browser-'));
  const child = spawn(browser, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, '--no-first-run', '--no-default-browser-check', '--new-window', url], { stdio: 'ignore' });
  const gone = new Promise((r) => { child.once('exit', r); child.once('error', r); });
  const stop = () => child.kill();
  process.once('exit', stop);
  const api = async (path) => (await fetch(`http://127.0.0.1:${port}${path}`, { signal: AbortSignal.timeout(5000) })).json();
  let socket;
  try {
    for (let i = 0; i < 30 && !socket; i++) { await sleep(500); socket = await api('/json/version').then((v) => v.webSocketDebuggerUrl, () => undefined); }
    if (!socket) throw new Error('The sign-in window did not open');
    for (const until = Date.now() + MINUTES * 60_000; Date.now() < until; await sleep(3000)) {
      // On a Mac the browser keeps running after its last window closes, so count the pages.
      const pages = await api('/json/list').then((l) => l.filter((t) => t.type === 'page').length, () => 0);
      if (!pages) throw new Error('The sign-in window was closed before signing in');
      const { cookies } = await ask(socket, 'Storage.getCookies');
      if (await check(cookies).catch(() => false)) return await save(cookies);
    }
    throw new Error(`Nobody signed in within ${MINUTES} minutes, so the window was closed`);
  } finally {
    process.off('exit', stop);
    if (socket) await ask(socket, 'Browser.close').catch(() => {});
    await Promise.race([gone, sleep(5000)]);
    stop();
    await Promise.race([gone, sleep(2000)]);
    rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
