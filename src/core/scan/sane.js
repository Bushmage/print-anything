// Scanners plugged into a Linux computer, through SANE's own command-line tool. It has drivers for over a thousand of them.
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { dpiRange, nearestDpi, trouble, usefulDpis } from './common.js';

const run = promisify(execFile);
const env = { ...process.env, LC_ALL: 'C' };

/** @returns {Promise<{id: string, name: string}[]>} */
export async function saneList() {
  if (process.platform !== 'linux') return [];
  try {
    const { stdout } = await run('scanimage', ['-f', '%d\t%v\t%m\t%t%n'], { env, timeout: 40_000 });
    return stdout.split('\n').map((l) => l.split('\t')).filter((f) => f.length >= 4 && !/^v4l:/.test(f[0]) && !/video|camera/i.test(f[3]))
      .map(([id, maker, model]) => ({ id, name: (/^(noname|unknown|)$/i.test(maker) || model.toLowerCase().startsWith(maker.toLowerCase()) ? model : `${maker} ${model}`).replace(/_/g, ' ').trim() || 'Scanner' }));
  } catch { return []; } // not installed
}

/** Read what `scanimage -A` says a scanner's options are: {name: {values}|{min, max}}. */
export function parseOptions(text) {
  const out = {};
  for (const m of text.matchAll(/^\s+(-[a-z]|--[\w-]+)(?:\[?=\(?|\s+)(.*?)\s+\[([^\]]*)\]/gmi)) {
    const [, flag, choices, now] = m;
    if (/inactive|read-only/.test(now)) continue;
    const range = /^(-?[\d.]+)\.\.(-?[\d.]+)([a-z%]*)/.exec(choices);
    out[flag.replace(/^-+/, '')] = range ? { min: Number(range[1]), max: Number(range[2]) } : { values: choices.split('|') };
  }
  return out;
}

export async function saneCaps(id) {
  const { stdout } = await run('scanimage', ['-d', id, '-A'], { env, timeout: 40_000 });
  const o = parseOptions(stdout);
  const res = o.resolution ?? o['x-resolution'];
  const dpis = usefulDpis(!res ? [300] : res.values ? res.values.map((v) => parseInt(v, 10)).filter((v) => v > 0) : dpiRange(res.min, res.max));
  const modes = o.mode?.values ?? [];
  const find = (...tests) => { for (const t of tests) { const v = modes.find((m) => t.test(m)); if (v) return v; } return undefined; };
  const mode = { color: find(/^(24.?bit )?colou?r$/i, /colou?r/i, /rgb/i), gray: find(/^(true )?gr[ae]y(scale)?$/i, /gr[ae]y/i) };
  const colors = ['color', 'gray'].filter((c) => mode[c]);
  const area = { width: Math.round((o.x?.max ?? 215.9) * 100), height: Math.round((o.y?.max ?? 297) * 100) };
  const src = { ...area, dpis: dpis.length ? dpis : [300], colors: colors.length ? colors : ['color'] };
  const sources = o.source?.values ?? [];
  const fed = sources.filter((s) => /adf|feeder/i.test(s));
  const caps = { mode, sources: { glass: sources.find((s) => /flat|platen|glass|normal/i.test(s)), feeder: fed.find((s) => !/duplex|back/i.test(s)) ?? fed[0], both: fed.find((s) => /duplex/i.test(s)) }, sized: Boolean(o.x && o.y) };
  if (caps.sources.glass || !fed.length) caps.glass = src;
  if (fed.length) caps.feeder = { ...src, duplex: Boolean(caps.sources.both) };
  return caps;
}

export async function* saneScan(id, caps, want, { signal } = {}) {
  const src = caps[want.source];
  const feeding = want.source === 'feeder';
  const dpi = nearestDpi(src.dpis, want.dpi);
  const dir = await mkdtemp(join(tmpdir(), 'printanything-scan-'));
  const args = ['-d', id, '--format=png'];
  const source = feeding ? (want.duplex && caps.sources.both) || caps.sources.feeder : caps.sources.glass;
  if (source) args.push(`--source=${source}`);
  const mode = caps.mode[want.color] ?? caps.mode.color ?? caps.mode.gray;
  if (mode) args.push(`--mode=${mode}`);
  args.push(`--resolution=${dpi}`);
  if (caps.sized) args.push('-l', '0', '-t', '0', '-x', String(Math.min(want.width, src.width) / 100), '-y', String(Math.min(want.height, src.height) / 100));
  args.push(`--batch=${join(dir, 'p%04d.png')}`, '--batch-print', ...(feeding ? [] : ['--batch-count=1']));
  const child = spawn('scanimage', args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () => child.kill('SIGINT'); // lets it park the lamp
  signal?.addEventListener('abort', stop, { once: true });
  let said = '';
  child.stderr.on('data', (d) => { said = (said + d).slice(-4000); });
  const ended = new Promise((resolve) => { child.on('error', resolve); child.on('close', resolve); });
  let pages = 0;
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      const file = line.trim();
      if (!file.startsWith(dir)) continue;
      const bytes = await readFile(file);
      await rm(file, { force: true });
      pages++;
      yield { bytes, dpi };
    }
    await ended;
    if (signal?.aborted) return;
    if (/jammed/i.test(said)) throw trouble.jam();
    if (/cover open/i.test(said)) throw trouble.open();
    if (pages) return;
    if (/out of documents/i.test(said)) throw trouble.empty();
    if (/busy/i.test(said)) throw trouble.busy();
    throw trouble.failed(new Error(said.trim()));
  } finally {
    signal?.removeEventListener('abort', stop);
    if (child.exitCode === null) stop();
    await ended;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
