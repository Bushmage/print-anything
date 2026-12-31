// Turn whatever someone drops on the window into something we can draw:
// a PDF, an image, or raster pages sent by another device.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { PlainError } from '../errors.js';

const run = promisify(execFile);
const OFFICE = new Set(['.doc', '.docx', '.odt', '.rtf', '.xls', '.xlsx', '.ods', '.ppt', '.pptx', '.odp', '.pages', '.numbers', '.key', '.wpd', '.epub']);
const TEXT = new Set(['.txt', '.log', '.csv', '.tsv', '.json', '.xml', '.yaml', '.yml', '.ini', '.js', '.ts', '.py', '.java', '.c', '.cpp', '.h', '.css', '.sh', '.sql', '.ics', '.eml']);

export const OPENABLE = [
  'pdf', 'jpg', 'jpeg', 'png', 'gif', 'webp', 'tif', 'tiff', 'avif', 'heic', 'heif', 'bmp', 'svg', 'html', 'htm', 'md', 'markdown', 'pwg', 'urf',
  ...[...OFFICE, ...TEXT].map((e) => e.slice(1)),
];

/** Identify by content first; file names lie. */
export function sniff(bytes, name = '') {
  const head = bytes.toString('latin1', 0, 1024);
  if (head.includes('%PDF-')) return 'pdf';
  if (head.startsWith('UNIRAST')) return 'urf';
  if (/^(RaS[t23]|[t23]SaR)/.test(head)) return 'pwg';
  if (head.startsWith('%!') || head.startsWith('\x1b%-12345X')) return 'postscript';
  if (head.startsWith('\xff\xd8\xff') || head.startsWith('\x89PNG') || /^GIF8/.test(head) || /^(II\*\0|MM\0\*)/.test(head) || (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP')) return 'image';
  if (head.slice(4, 8) === 'ftyp') {
    if (/avi[fs]/.test(head.slice(8, 32))) return 'image';
    if (/hei[cxms]|hev[cx]|mif1|msf1/.test(head.slice(8, 32))) return 'heic';
  }
  const ext = extname(name).toLowerCase();
  if (OFFICE.has(ext)) return 'office';
  if (head.startsWith('BM') && ext === '.bmp') return 'bmp';
  if (ext === '.svg' || /^\s*(<\?xml[^>]*>\s*)?(<!--.*?-->\s*)?<svg[\s>]/s.test(head)) return 'svg';
  if (ext === '.html' || ext === '.htm' || /^\s*<(!doctype html|html)/i.test(head)) return 'html';
  if (ext === '.md' || ext === '.markdown') return 'markdown';
  if (TEXT.has(ext) || !bytes.subarray(0, 4096).includes(0)) return 'text';
  return null;
}

/**
 * @param {{bytes: Buffer, name: string, path?: string}} file
 * @param {{htmlToPdf?: (html: string, opts?: {path?: string, paper?: string}) => Promise<Buffer>, paper?: string}} host
 * @returns {Promise<{bytes: Buffer, type: 'pdf'|'image'|'heic'|'urf'|'pwg'}>}
 */
export async function convert(file, host = {}) {
  const { bytes, name } = file;
  if (!bytes.length) throw new PlainError('This file is empty.', 'empty');
  const type = sniff(bytes, name);
  const viaHtml = async (html, opts) => {
    if (!host.htmlToPdf) throw new PlainError('This kind of file can only be opened in the desktop app.', 'unsupported');
    return { type: 'pdf', bytes: await host.htmlToPdf(html, { paper: host.paper, ...opts }) };
  };
  switch (type) {
    case 'pdf': case 'image': case 'heic': case 'urf': case 'pwg': return { type, bytes };
    case 'svg': case 'bmp': {
      const mime = type === 'svg' ? 'image/svg+xml' : 'image/bmp';
      // A page exactly the picture's shape; placing it on paper comes later.
      const [w, h] = pictureSize(type, bytes);
      return viaHtml(`<style>@page{margin:0;size:${w}px ${h}px}body{margin:0}img{display:block;width:${w}px;height:${h - 1}px}</style><img src="data:${mime};base64,${bytes.toString('base64')}">`, { bare: true });
    }
    case 'html': return viaHtml(decodeText(bytes), { path: file.path });
    case 'markdown': {
      const { marked } = await import('marked');
      return viaHtml(article(await marked.parse(decodeText(bytes))));
    }
    case 'text': {
      const text = decodeText(bytes);
      return viaHtml(/\.(csv|tsv)$/i.test(name) ? table(text, /\.tsv$/i.test(name) ? '\t' : ',') : article(`<pre>${escapeHtml(text)}</pre>`));
    }
    case 'office': return convertOffice(file, viaHtml);
    default: throw new PlainError(`PrintAnything can’t open ${extname(name) || 'this kind of'} files yet. If you can save it as a PDF, that will work.`, 'unsupported');
  }
}

function pictureSize(type, bytes) {
  let [w, h] = [0, 0];
  if (type === 'bmp') [w, h] = [bytes.readInt32LE(18), Math.abs(bytes.readInt32LE(22))];
  else {
    const tag = /<svg[^>]*>/s.exec(decodeText(bytes))?.[0] ?? '';
    const box = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(tag);
    const side = (n) => Number(new RegExp(`\\s${n}\\s*=\\s*["']([\\d.]+)(?:px)?["']`).exec(tag)?.[1]);
    [w, h] = box ? [Number(box[1]), Number(box[2])] : [side('width'), side('height')];
  }
  if (!(w > 0 && h > 0)) [w, h] = [800, 800];
  const k = 1000 / Math.max(w, h);
  return [Math.max(20, Math.round(w * k)), Math.max(20, Math.round(h * k))];
}

async function convertOffice({ bytes, name }, viaHtml) {
  const office = findLibreOffice();
  if (office) {
    const dir = await mkdtemp(join(tmpdir(), 'printanything-'));
    try {
      const input = join(dir, `document${extname(name).toLowerCase()}`);
      await writeFile(input, bytes);
      // Its own profile, so this works while the person has LibreOffice open.
      await run(office, [`-env:UserInstallation=${pathToFileURL(join(dir, 'profile'))}`, '--headless', '--convert-to', 'pdf', '--outdir', dir, input], { timeout: 120_000, windowsHide: true });
      const made = (await readdir(dir)).find((f) => f.endsWith('.pdf'));
      if (made) return { type: 'pdf', bytes: await readFile(join(dir, made)) };
    } catch { /* fall through to the built-in reader */ } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
  if (/\.docx$/i.test(name)) {
    const { default: mammoth } = await import('mammoth');
    const { value } = await mammoth.convertToHtml({ buffer: bytes });
    return viaHtml(article(value));
  }
  throw new PlainError(`To print ${extname(name)} files, save as PDF first, or install LibreOffice (free) and PrintAnything will use it automatically.`, 'needs-office');
}

let libreOffice;
function findLibreOffice() {
  if (libreOffice !== undefined) return libreOffice;
  const places = {
    darwin: ['/Applications/LibreOffice.app/Contents/MacOS/soffice', join(homedir(), 'Applications/LibreOffice.app/Contents/MacOS/soffice')],
    win32: [process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).map((p) => join(p, 'LibreOffice', 'program', 'soffice.exe')),
  }[process.platform] ?? ['/usr/bin/soffice', '/usr/bin/libreoffice', '/usr/local/bin/soffice', '/snap/bin/libreoffice', '/opt/libreoffice/program/soffice'];
  return (libreOffice = places.find((p) => existsSync(p)) ?? null);
}

export function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return new TextDecoder('windows-1252').decode(bytes); }
}

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const STYLE = `<meta charset="utf-8"><style>
  body{font:11pt/1.5 -apple-system,"Segoe UI",Roboto,"Noto Sans",sans-serif;color:#000;margin:0}
  pre,code{font:9.5pt/1.45 ui-monospace,Consolas,Menlo,"DejaVu Sans Mono",monospace}
  pre{white-space:pre-wrap;overflow-wrap:anywhere;margin:0}
  img{max-width:100%} h1,h2,h3{line-height:1.25;break-after:avoid}
  table{border-collapse:collapse} th,td{border:1px solid #999;padding:3pt 6pt;text-align:left;vertical-align:top}
  tr{break-inside:avoid} blockquote{margin-left:0;padding-left:12pt;border-left:2pt solid #999}
</style>`;
const article = (body) => `<!doctype html>${STYLE}<body>${body}`;

function table(text, comma) {
  const rows = parseCsv(text, comma);
  const cells = (row, tag) => `<tr>${row.map((c) => `<${tag}>${escapeHtml(c)}</${tag}>`).join('')}</tr>`;
  return article(`<table style="font-size:9pt"><thead>${rows[0] ? cells(rows[0], 'th') : ''}</thead>${rows.slice(1).map((r) => cells(r, 'td')).join('')}</table>`);
}

export function parseCsv(text, comma = ',') {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === comma) { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
