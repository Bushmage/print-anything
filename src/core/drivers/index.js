// Printing through a bundled driver: what the printer can do, and how to feed it.
//
// A driver reference is "family:name", as listed in the catalog. Each family below knows how to describe a
// printer and how to turn finished sheets into that printer's own language.
import { backTransform } from '../encode/raster.js';
import { localPaper, mediaLabel, PAPER_SIZES, parseMedia } from '../media.js';
import { chooseOptions, hasColor, hasDuplex, paperFor, paperTypes } from './choose.js';
import { gutenprintFiles, load } from './data.js';
import { foomaticArgs, parseFoomatic, words } from './foomatic.js';
import { blackDots, cut, recolor, tonerPlanes, toRaster, turn, weave } from './pixels.js';
import { askDriver, runDriver } from './run.js';
import { sagGdi } from './sag.js';

const split = (ref) => { const at = ref.indexOf(':'); return [ref.slice(0, at), ref.slice(at + 1)]; };
const ppdOf = (family, name) => { const p = load(`ppd-${family}`)[name]; if (!p) throw new Error(`No description for ${family}:${name}`); return p; };

/** Program behind each family whose drivers are CUPS filters. */
const FILTERS = { hp: 'hpcups', brlaser: 'brlaser', splix: 'splix', capt: 'capt', carps: 'carps', kpsl: 'kpsl' };
const LABEL = /^(dymo:|foomatic:Brother-(PT|QL))/;
/** Drivers that will happily ask for two-sided printing from printers that have no way to do it. */
const ONE_SIDED = /^HP-(LaserJet_1022|Color_LaserJet_(1600|2600n|CP1215))|magicolor_1600W$|^Oki-C110$/;
/** Color printers with no option for it. */
const ALWAYS_COLOR = /^\*hpPrinterLanguage:\s*"quickconnect"|Lexmark Color Jetprinter 2050/m;
const described = new Map();

function describePpd(family, name) {
  const ref = `${family}:${name}`;
  if (!described.has(ref)) {
    const ask = askDriver('ppd', { args: ['describe', '/p.ppd'], files: { '/p.ppd': ppdOf(family, name) } }).then((out) => JSON.parse(out));
    ask.catch(() => described.delete(ref));
    described.set(ref, ask);
  }
  return described.get(ref);
}

// ——— Paper ———

const round = (v) => Math.round(v * 10) / 10;
/** Points to one of PrintAnything's paper names. */
function paperName(w, h, label) {
  const [W, H] = [(w / 72) * 2540, (h / 72) * 2540];
  const known = PAPER_SIZES.find((n) => { const m = parseMedia(n); return Math.abs(m.width - W) < 160 && Math.abs(m.height - H) < 160; });
  if (known && !label) return known;
  return `${label ? 'om_label' : 'om_sheet'}_${round(W / 100)}x${round(H / 100)}mm`;
}

/** The driver's sizes [name, w, h, left, top, right, bottom] by PrintAnything's names, with the edge-to-edge twin if any. */
function papers(sizes, label, fallback) {
  const out = new Map();
  for (const [name, w, h, ...margins] of sizes) {
    if (!(w > 20 && h > 20)) continue;
    const media = paperName(w, h, label);
    const [left, top, right, bottom] = margins.map((m) => Math.max(0, m));
    const size = { name, w, h, left, top, right, bottom };
    const slot = out.get(media) ?? out.set(media, {}).get(media);
    const bleeds = margins.every((m) => m < 1);
    if (bleeds && !label) slot.bleed ??= size;
    // Prefer the plain name, and the default when the driver has one of this size.
    else if (!slot.plain || (name === fallback && slot.plain.name !== fallback)) slot.plain = size;
  }
  for (const [media, slot] of out) { slot.plain ??= slot.bleed; if (!slot.plain) out.delete(media); }
  return out;
}

const hmm = (pt) => Math.round((pt / 72) * 2540);
const marginsOf = (s) => ({ top: hmm(s.top), right: hmm(s.right), bottom: hmm(s.bottom), left: hmm(s.left) });

function capsFrom(sizes, { label = false, fallback, ...rest }) {
  const map = papers(sizes, label, fallback);
  let media = [...map.keys()];
  if (!label) media.sort((a, b) => (/ × /.test(mediaLabel(a)) ? 1 : 0) - (/ × /.test(mediaLabel(b)) ? 1 : 0));
  const usual = media.find((m) => map.get(m).plain.name === fallback);
  const defaultMedia = (!label && media.includes(localPaper()) ? localPaper() : null) ?? usual ?? media[0];
  if (!media.length) throw new Error('This driver lists no paper');
  return {
    kind: label ? 'label' : 'page', maxCopies: 1, sheetBack: 'normal', color: false, duplex: false, dpis: [300], pjl: false,
    media, defaultMedia, margins: marginsOf(map.get(defaultMedia).plain), mediaMargins: Object.fromEntries(media.map((m) => [m, marginsOf(map.get(m).plain)])),
    canBleed: media.some((m) => map.get(m).bleed && map.get(m).bleed !== map.get(m).plain), ...rest,
  };
}

function sizeFor(sizes, job, label, fallback) {
  const map = papers(sizes, label, fallback);
  const slot = map.get(job.media.name) ?? map.values().next().value;
  return job.scale === 'fill' && slot.bleed ? slot.bleed : slot.plain;
}

// ——— What a printer can do ———

/** @returns {Promise<object>} capabilities, in the same shape an IPP printer's would have */
export async function driverCaps(ref) {
  const [family, name] = split(ref);
  const base = { driver: ref };
  if (family === 'gp') {
    const d = await gutenprintDescribe(name);
    return { ...base, ...capsFrom(d.sizes, { fallback: d.PageSize, color: Boolean(d.PrintingMode?.choices.some(([c]) => c === 'Color')), duplex: Boolean(d.Duplex?.choices.some(([c]) => c === 'DuplexNoTumble')), dpis: [360], types: paperTypes(d.MediaType?.choices) }) };
  }
  const d = await describePpd(family, name);
  const label = LABEL.test(ref);
  if (family === 'foo') {
    const table = load('foo').printers[name];
    const known = d.sizes.filter(([n]) => table[n]);
    const modes = Object.keys(Object.values(table)[0]);
    const long = modes.find((m) => m.includes(' long '));
    const duplex = Boolean(long) && !ONE_SIDED.test(name);
    // These have no duplexer: they print the fronts, then wait for someone to turn the stack over.
    const byHand = duplex && load('foo').args[Object.values(table)[0][long]][0] === 'foo2xqx' && !/dn\b|dnf/.test(name);
    return { ...base, ...capsFrom(known, { fallback: d.options.PageSize.default, color: modes.some((m) => m.startsWith('color')), duplex, byHand, dpis: [600] }) };
  }
  const backs = { normal: 'normal', rotated: 'rotated', flipped: 'flipped', manualtumble: 'manual-tumble' };
  return {
    ...base,
    ...capsFrom(ref.startsWith('foomatic:HP-') ? d.sizes.filter(([n]) => /^(Letter|A4|Legal)$/.test(n)) : d.sizes, { // all pnm2ppa knows
      label, fallback: d.options.PageSize?.default, color: (hasColor(d) || ALWAYS_COLOR.test(ppdOf(family, name))) && !label, duplex: hasDuplex(d) && !label && !/ManualDuplex: "On"/.test(ppdOf(family, name)),
      sheetBack: backs[d.backSide?.toLowerCase()] ?? (d.flipDuplex ? 'rotated' : 'normal'), evenPages: d.evenDuplex, types: label ? {} : paperTypes(d.options.MediaType?.choices), ...(family === 'capt' ? { twoWay: true } : {}),
    }),
  };
}

// ——— Printing ———

/**
 * Decide everything about a job before its pages are drawn.
 * @returns {Promise<{dpi: number, print: (pages: AsyncIterable<object>, extra?: object) => AsyncIterable<Buffer>}>}
 */
export async function planDriver(ref, job) {
  const [family, name] = split(ref);
  if (family === 'gp') return planGutenprint(name, job);
  if (family === 'foo') return planFoo(name, job);
  const d = await describePpd(family, name);
  const text = ppdOf(family, name);
  const size = sizeFor(d.sizes, job, LABEL.test(ref), d.options.PageSize?.default);
  // HPLIP's "best" for its oldest inkjets asks for a resolution its own tables don't have.
  const quality = job.quality === 'best' && /^\*OutputMode Best\/.*PlainBestGrayK/m.test(text) ? 'normal' : job.quality;
  const options = chooseOptions(d, { ...job, quality, size: size.name });
  if (family === 'm2300w') return planMagicolor(text, size, job);
  if (family === 'foomatic' && !LABEL.test(ref)) return planPnm(name, text, options, size, job);

  const h = Buffer.from(await askDriver('ppd', { args: ['header', '/p.ppd', ...Object.entries(options).map(([k, v]) => `${k}=${v}`)], files: { '/p.ppd': text } }));
  let args = ['1', 'printanything', 'Document', '1', Object.entries(options).map(([k, v]) => `${k}=${v}`).join(' ')];
  let program = FILTERS[family] ?? null;
  if (family === 'foomatic') { // Brother's label makers: a CUPS filter, but set up by Foomatic
    const spots = foomaticArgs(parseFoomatic(text), options);
    const [, x, y] = /-r(\d+)(?:x(\d+))?/.exec(spots.A ?? '') ?? [null, '180'];
    resize(h, Number(x), Number(y ?? x));
    if (!h.readUInt32LE(384)) { h.writeUInt32LE(1, 384); }
    h.writeUInt32LE(3, 400); h.writeUInt32LE(1, 384); h.writeUInt32LE(1, 388); h.writeUInt32LE(1, 420); h.writeUInt32LE(0, 396);
    h.writeUInt32LE(Math.ceil(h.readUInt32LE(372) / 8), 392);
    program = 'ptouch'; args = [words(spots.B).join(' ')];
  }
  if (family === 'dymo' || family === 'cups') program = /cupsFilter:\s*"\S+\s+\d+\s+([^"]+)"/.exec(text)[1].trim().replace(/^raster2/, '');
  if (family === 'kodak') program = /\/(c2esp\w*)"/.exec(text)[1];
  const head = readHeader(h);
  const dpi = Math.min(600, Math.max(head.hres, head.vres));
  const mode = family === 'dymo' || family === 'foomatic' ? 'diffuse' : 'screen';
  // Label makers would otherwise wait for a status report after every label.
  const env = { PPD: '/p.ppd', DEVICE_URI: 'printanything://' }; const files = { '/p.ppd': text };
  if (family === 'escpr') return { dpi, print: (pages) => printEscpr(pages, { head, options, job, d, text }) };
  if (family === 'sag') return { dpi, print: (pages) => sagGdi(dots(pages, head, mode), { size: size.name, mediaType: h.readUInt32LE(380), mediaPosition: h.readUInt32LE(324) }) };
  return { dpi, print: (pages, { replies, deviceId } = {}) => runDriver(program, { args, env: deviceId ? { ...env, PRINTER_ID: deviceId } : env, files, replies, input: raster(pages, h, head, mode) }) };
}

function resize(h, hres, vres) {
  const box = [h.readFloatLE(436), h.readFloatLE(440), h.readFloatLE(444), h.readFloatLE(448)];
  h.writeUInt32LE(hres, 276); h.writeUInt32LE(vres, 280);
  h.writeUInt32LE(Math.round(((box[2] - box[0]) * hres) / 72), 372); h.writeUInt32LE(Math.round(((box[3] - box[1]) * vres) / 72), 376);
}

function readHeader(h) {
  const u = (at) => h.readUInt32LE(at); const f = (at) => h.readFloatLE(at);
  const page = { width: f(428) || u(352), height: f(432) || u(356) };
  let box = [f(436), f(440), f(444), f(448)];
  if (!(box[2] > box[0] && box[3] > box[1])) box = [0, 0, page.width, page.height];
  return { hres: u(276), vres: u(280), width: u(372), height: u(376), bits: u(384), bytesPerLine: u(392), order: u(396), space: u(400), page, box };
}

/** The printable part of each sheet, at the driver's own resolution. */
async function* printable(pages, head, channels) {
  for await (const sheet of pages) {
    const sx = sheet.width / head.page.width; const sy = sheet.height / head.page.height;
    yield cut(sheet, { x: head.box[0] * sx, y: (head.page.height - head.box[3]) * sy, width: (head.box[2] - head.box[0]) * sx, height: (head.box[3] - head.box[1]) * sy }, head.width, head.height, channels);
  }
}
async function* dots(pages, head, mode) { for await (const b of printable(pages, head, 1)) yield blackDots(b, mode); }

async function* raster(pages, h, head, mode) {
  yield Buffer.from('3SaR');
  for await (const b of printable(pages, head)) {
    yield h;
    yield toRaster(b, head, mode);
  }
}

/** Epson's filter takes bare rows, each page led by a count of the sides still to come. */
async function* printEscpr(pages, { head, options, d, text, job }) {
  const o = (n, other) => options[n] ?? d.options[n]?.default ?? other;
  const model = /^\*ModelName:\s*"([^"]*)"/m.exec(text)[1];
  const args = [model, head.width, head.height, head.hres, o('Ink', 'COLOR'), o('PageSize'), o('MediaType'), o('Duplex', 'None'), o('InputSlot', 'AUTO'), o('Brightness', 0), o('Contrast', 0), o('Saturation', 0)].map(String);
  const rows = { ...head, bytesPerLine: Math.ceil(head.bytesPerLine / 4) * 4 };
  async function* input() {
    const total = job.totalPages;
    let at = 0;
    for await (const b of printable(pages, head)) {
      // Same numbering as Epson's own wrapper: pairs of sides, 99 for "more pairs follow".
      if (at === 0) yield Buffer.from([Math.min(2, total)]);
      const left = total - at;
      yield Buffer.from([left === 1 ? 0 : left === 2 ? 1 : at % 2 || left === 4 ? 99 : 2]);
      yield toRaster(b, rows);
      at++;
    }
  }
  yield* runDriver('escpr', { args, input: input() });
}

// ——— foo2zjs and relatives: a bitmap of the whole sheet, and arguments looked up per model and paper ———

async function planFoo(name, job) {
  const d = await describePpd('foo', name);
  const { args: table, printers } = load('foo');
  const size = sizeFor(d.sizes.filter(([n]) => printers[name][n]), job, false, d.options.PageSize.default);
  const modes = printers[name][size.name];
  const color = job.color ? 'color' : 'gray';
  const at = [`${color} ${job.duplex} ${job.quality === 'draft' ? 'draft' : 'normal'}`, `${color} ${job.duplex} normal`, `gray ${job.duplex} normal`, 'gray off normal'].find((m) => modes[m] !== undefined) ?? Object.keys(modes)[0];
  const [program, format, args] = table[modes[at]];
  const [w, h] = args.find((a) => /^-g\d/.test(a)).slice(2).split('x').map(Number);
  const [hres, vres] = args.find((a) => /^-r\d/.test(a)).slice(2).split('x').map(Number);
  return {
    dpi: Math.min(600, Math.max(hres, vres)),
    print: (pages) => runDriver(program, { args: [...args, '-J', 'Document', '-U', 'printanything'], input: bitmaps(pages, { w, h, format, sideways: w / hres > (h / vres) * 1.01 && size.w < size.h }) }),
  };
}

/** Netpbm pages, or Ghostscript's own raw CMYK. */
async function* bitmaps(pages, { w, h, format, sideways = false }) {
  for await (const page of pages) {
    const sheet = sideways ? await turn(page, 90) : page;
    const b = await cut(sheet, { x: 0, y: 0, width: sheet.width, height: sheet.height }, w, h);
    if (format === 'pbmraw') { yield Buffer.from(`P4\n${w} ${h}\n`); yield blackDots(recolor(b, 1)).data; }
    else if (format === 'ppmraw') { yield Buffer.from(`P6\n${w} ${h}\n255\n`); yield recolor(b, 3).data; }
    else if (format === 'pksmraw') for (const plane of tonerPlanes(b).planes) { yield Buffer.from(`P4\n${w} ${h}\n`); yield plane; }
    else if (format === 'bitcmyk') yield weave(tonerPlanes(b));
    else throw new Error(`No page format ${format}`);
  }
}

// ——— Small drivers that read Netpbm ———

function planPnm(name, text, options, size, job) {
  const table = parseFoomatic(text);
  const spots = foomaticArgs(table, options);
  const res = /-r *(\d+)(?:x(\d+))?/.exec(`${spots.A ?? ''} ${table.line.split('|')[0]}`);
  const [x, y] = [Number(res?.[1] ?? 300), Number(res?.[2] ?? res?.[1] ?? 300)];
  const [w, h] = [Math.round((size.w * x) / 72), Math.round((size.h * y) / 72)];
  const program = /\|\s*(\w+)/.exec(table.line)[1];
  const format = program === 'pnm2ppa' ? (job.color ? 'ppmraw' : 'pbmraw') : program === 'c2050' ? 'bitcmyk' : 'pbmraw';
  const args = [...words(spots.C), ...words(spots.B)];
  if (program === 'pnm2ppa') args.push('-s', /legal/i.test(size.name) ? 'legal' : /a4/i.test(size.name) ? 'a4' : 'letter', '-i', '-', '-o', '-');
  if (program === 'c2050') return { dpi: 300, print: (pages) => runDriver(program, { input: bitmaps(onA4(pages, size), { w: 2480, h: 3507, format }) }) };
  return { dpi: Math.min(600, Math.max(x, y)), print: (pages) => runDriver(program, { args, input: bitmaps(pages, { w, h, format }) }) };
}

/** The Lexmark program always reads an A4 page; smaller paper goes in its top left corner. */
async function* onA4(pages, size) {
  for await (const sheet of pages) yield cut(sheet, { x: 0, y: 0, width: (sheet.width * 2480) / ((size.w * 300) / 72), height: (sheet.height * 3507) / ((size.h * 300) / 72) }, 2480, 3507);
}

function planMagicolor(text, size, job) {
  const model = /2400W/.test(text) ? 'm2400w' : 'm2300w';
  const paper = /-p (\d+)/.exec(parseFoomatic(text).options.PageSize.settings[size.name])[1];
  const [w, h] = [Math.trunc((size.w * 1200) / 72), Math.trunc((size.h * 600) / 72)];
  const args = ['-p', paper, '-m', '0', '-i', '-', '-o', '-', '-c', job.color ? '2' : '1', '-r', '2', ...(job.quality === 'draft' ? ['-s'] : [])];
  return { dpi: 600, print: (pages) => runDriver(model, { args, input: bitmaps(pages, { w, h, format: job.color ? 'pksmraw' : 'pbmraw' }) }) };
}

// ——— Gutenprint ———

function gutenprintDescribe(name) {
  const ref = `gp:${name}`;
  if (!described.has(ref)) {
    const ask = askDriver('gutenprint', { args: ['describe', name], ...gutenprintFiles() }).then((out) => JSON.parse(out));
    ask.catch(() => described.delete(ref));
    described.set(ref, ask);
  }
  return described.get(ref);
}

async function planGutenprint(name, job) {
  const d = await gutenprintDescribe(name);
  const size = sizeFor(d.sizes, job, false, d.PageSize);
  const channels = job.color ? 3 : 1;
  const args = [`PageSize=${size.name}`];
  const set = (option, ...names) => { const c = names.find((n) => d[option]?.choices.some(([x]) => x === n)); if (c) args.push(`${option}=${c}`); return c; };
  set('PrintingMode', job.color ? 'Color' : 'BW');
  set('Quality', ...{ draft: ['Draft', 'FastEconomy', 'Economy'], normal: ['Standard'], best: ['High', 'Best', 'Photo'] }[job.quality]);
  const paper = paperFor(d.MediaType?.choices, job.paperType, job.quality);
  if (paper) set('MediaType', paper);
  if (job.duplex !== 'off') set('Duplex', job.duplex === 'long' ? 'DuplexNoTumble' : 'DuplexTumble');
  if (size === undefined) throw new Error('No paper');
  if (job.scale === 'fill') args.push('FullBleed=1');
  const dpi = 360;
  const [w, h] = [Math.round(((size.w - size.left - size.right) * dpi) / 72), Math.round(((size.h - size.top - size.bottom) * dpi) / 72)];
  async function* input() {
    for await (const sheet of pages()) {
      const k = sheet.width / size.w; const m = sheet.height / size.h;
      yield Buffer.from([1]);
      yield (await cut(sheet, { x: size.left * k, y: size.top * m, width: w * (k * 72) / dpi, height: h * (m * 72) / dpi }, w, h, channels)).data;
    }
  }
  let pages;
  return { dpi, print: (source) => { pages = () => source; return runDriver('gutenprint', { args: ['print', name, String(w), String(h), String(channels), ...args], ...gutenprintFiles(), input: input() }); } };
}

export { backTransform };
