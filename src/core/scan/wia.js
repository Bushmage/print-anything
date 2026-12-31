// Scanners on Windows, through WIA, the scanning system every maker's Windows driver plugs into.
// PowerShell can talk to it without anything extra being installed.
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { nearestDpi, trouble, usefulDpis } from './common.js';

// Packed inside the app's archive, which PowerShell can't read, so the script is handed over as text.
const SCRIPT = fileURLToPath(new URL('./wia.ps1', import.meta.url));
export const host = { program: 'powershell.exe', enabled: process.platform === 'win32' }; // replaceable for tests

/** Run one of the script's jobs, yielding each line of JSON it prints. */
async function* powershell(job, input, { signal } = {}) {
  const script = await readFile(SCRIPT, 'utf8');
  const child = spawn(host.program, ['-NoProfile', '-NonInteractive', '-Command', '& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))'], {
    env: { ...process.env, PRINTANYTHING_JOB: job, PRINTANYTHING_INPUT: JSON.stringify(input) }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  child.stdin.end(script);
  const stop = () => child.kill();
  signal?.addEventListener('abort', stop, { once: true });
  let said = '';
  child.stderr.on('data', (d) => { said = (said + d).slice(-4000); });
  const ended = new Promise((resolve) => { child.on('error', (e) => { said += e.message; resolve(-1); }); child.on('close', resolve); });
  try {
    for await (const line of createInterface({ input: child.stdout })) if (line.startsWith('{')) yield JSON.parse(line);
    const code = await ended;
    if (code !== 0 && !signal?.aborted) throw trouble.failed(new Error(said.trim() || `PowerShell ended with ${code}`));
  } finally {
    signal?.removeEventListener('abort', stop);
    if (child.exitCode === null) stop();
    await ended;
  }
}

export async function wiaList() {
  if (!host.enabled) return [];
  const out = [];
  try { for await (const d of powershell('list', {})) out.push({ id: d.id, name: d.name }); } catch { /* no scanning service */ }
  return out;
}

export async function wiaCaps(id) {
  let about;
  for await (const d of powershell('describe', { id })) about = d;
  if (!about) throw trouble.failed();
  const mils = (v, other) => Math.round((v > 0 ? v : other) * 2.54); // WIA counts in thousandths of an inch
  const dpis = usefulDpis(about.dpis?.length ? about.dpis : [100, 200, 300, 600]);
  const caps = {};
  const [has, colors] = [about.handling ?? 0, ['color', 'gray']];
  if (!has || has & 2) caps.glass = { width: mils(about.width, 8500), height: mils(about.height, 11690), dpis, colors };
  if (has & 1) caps.feeder = { width: mils(about.feederWidth, 8500), height: mils(about.feederHeight, 14000), dpis, colors, duplex: Boolean(has & 4) };
  return caps;
}

const ERRORS = { 0x80210002: 'jam', 0x80210003: 'empty', 0x80210004: 'jam', 0x80210006: 'busy', 0x80210007: 'busy', 0x80210016: 'open' };

export async function* wiaScan(id, caps, want, { signal } = {}) {
  const src = caps[want.source];
  const dpi = nearestDpi(src.dpis, want.dpi);
  const dir = await mkdtemp(join(tmpdir(), 'printanything-scan-'));
  let pages = 0;
  try {
    const mil = (v) => v / 2540;
    const width = Math.floor(mil(Math.min(want.width, src.width)) * dpi);
    const height = Math.floor(mil(Math.min(want.height, src.height)) * dpi);
    for await (const d of powershell('scan', { id, dir, dpi, width, height, feeder: want.source === 'feeder', duplex: Boolean(want.duplex), gray: want.color === 'gray' }, { signal })) {
      if (d.error) {
        const kind = ERRORS[d.error >>> 0];
        if (kind === 'empty' && pages) return;
        throw kind ? trouble[kind]() : trouble.failed(new Error(`0x${(d.error >>> 0).toString(16)} ${d.message}`));
      }
      const bytes = await readFile(d.file);
      await rm(d.file, { force: true });
      pages++;
      yield { bytes, dpi: d.dpi || dpi };
    }
    if (!pages && !signal?.aborted) throw trouble.failed();
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
