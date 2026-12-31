// Opens the finished app, as a person would, and checks that it draws a page.
// node test/smoke.mjs <program> [picture to save]
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { samplePdf } from './helpers.js';

const [program, picture] = process.argv.slice(2);
const dir = mkdtempSync(join(tmpdir(), 'printanything-smoke-'));
const file = join(dir, 'hello.pdf');
writeFileSync(file, samplePdf({ pages: 2 }));
const port = 9300 + Math.floor(Math.random() * 500);
const args = [`--remote-debugging-port=${port}`, ...(process.platform === 'linux' && process.env.CI ? ['--no-sandbox'] : []), ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []), file];
const app = spawn(resolve(program), args, { stdio: 'inherit', env: { ...process.env, PRINTANYTHING_DATA: join(dir, 'data'), PRINTANYTHING_DEBUG: '1' } });
let gone = null;
app.on('error', (e) => { gone = e.message; });
app.on('exit', (code, signal) => { gone ??= `it closed by itself (${code ?? signal})`; });

async function until(what, look, ms = 180_000) {
  const end = Date.now() + ms;
  for (;;) {
    const found = await look().catch(() => null);
    if (found) return found;
    if (gone) throw new Error(`${what}: ${gone}`);
    if (Date.now() > end) throw new Error(`${what}: gave up waiting`);
    await sleep(250);
  }
}

try {
  // An Intel app's first start on an Apple chip is translated first, which can take minutes on a busy build machine.
  const started = Date.now();
  const page = await until('the window', async () => (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((p) => p.type === 'page'), 300_000);
  console.log(`The window took ${((Date.now() - started) / 1000).toFixed(1)} s.`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = () => reject(new Error('could not reach the window')); });
  const waiting = new Map();
  let id = 0;
  socket.onmessage = ({ data }) => { const m = JSON.parse(data); waiting.get(m.id)?.(m.result); waiting.delete(m.id); };
  const ask = (method, params = {}) => new Promise((resolve) => { waiting.set(++id, resolve); socket.send(JSON.stringify({ id, method, params })); });
  const look = async (expression) => (await ask('Runtime.evaluate', { expression, returnByValue: true })).result?.value;
  const width = await until('a drawn page', () => look('document.querySelector(".page.loaded:not(.rough) img")?.naturalWidth'));
  const heading = await until('the printer list', () => look('document.querySelector("#setup h2, #printer b")?.textContent'));
  if (picture) writeFileSync(picture, Buffer.from((await ask('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  if (await look('document.title') !== 'PrintAnything' || width < 500) throw new Error('the window looks wrong');
  console.log(`The app opened and drew a page ${width} pixels wide. It says "${heading}".`);
} catch (e) { console.error(e); process.exitCode = 1; } finally {
  app.kill();
  await sleep(1500);
  process.exit();
}
