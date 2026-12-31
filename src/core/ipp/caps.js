// Read a printer's IPP description into the few facts PrintAnything needs, and turn
// job choices back into IPP attributes.
import { displayModel, kindOf, languageFromCommands, languageFromModel, parseDeviceId } from '../device-id.js';
import { matchPrinter } from '../drivers/match.js';
import { localPaper, mediaLabel, parseMedia } from '../media.js';
import { first } from './codec.js';

export const FORMATS = {
  pwg: 'image/pwg-raster', urf: 'image/urf', pdf: 'application/pdf', jpeg: 'image/jpeg', postscript: 'application/postscript', pcl5: 'application/vnd.hp-PCL', pclxl: 'application/vnd.hp-PCLXL',
  escpos: 'application/octet-stream', zpl: 'application/octet-stream', tspl: 'application/octet-stream', epl: 'application/octet-stream', driver: 'application/octet-stream',
};

const range = (urf, prefix) => urf.find((u) => u.startsWith(prefix))?.slice(prefix.length).split('-').map(Number).filter(Boolean) ?? [];

/** Pixels first: raster is what phones send, so it is the best-tested path in any printer's firmware. */
export function chooseLanguage(attrs, { system = false } = {}) {
  const formats = new Set((attrs['document-format-supported'] ?? []).map((f) => f.toLowerCase()));
  if (system && formats.has('application/pdf')) return { language: 'pdf' };
  if (formats.has('image/urf') && attrs['urf-supported']?.length) return { language: 'urf' };
  if (formats.has('image/pwg-raster')) return { language: 'pwg' };
  if (formats.has('application/pdf')) return { language: 'pdf' };
  const id = parseDeviceId(first(attrs, 'printer-device-id'));
  const said = first(attrs, 'printer-make-and-model');
  const known = matchPrinter({ make: id.make, model: id.model || said, commands: id.commands });
  if (known?.driver && !known.similar) return { ...known, raw: true };
  const spoken = languageFromCommands(id.commands);
  if (spoken) return { language: spoken, raw: true };
  if (formats.has('application/vnd.hp-pcl') || formats.has('application/pcl')) return { language: 'pcl5' };
  if (formats.has('application/postscript')) return { language: 'postscript' };
  if (formats.has('application/vnd.hp-pclxl')) return { language: 'pclxl' };
  if (formats.has('image/jpeg')) return { language: 'jpeg' };
  if (known) return { ...known, raw: true };
  const guess = languageFromModel(said);
  return guess ? { language: guess, raw: true } : { language: null };
}

export function capsFromIpp(attrs, language, options) {
  const urf = attrs['urf-supported'] ?? [];
  const kind = kindOf(language);
  let media = [...new Set(attrs['media-supported'] ?? [])].filter((m) => parseMedia(m) && !/^(custom|roll)_(min|max)/.test(m));
  const preferred = first(attrs, 'media-ready') ?? first(attrs, 'media-default');
  if (!media.length) media = [localPaper()];
  // Lead with sizes people know by name.
  media.sort((a, b) => (/ × /.test(mediaLabel(a)) ? 1 : 0) - (/ × /.test(mediaLabel(b)) ? 1 : 0));
  const defaultMedia = [preferred, first(attrs, 'media-default'), localPaper()].find((m) => media.includes(m)) ?? media[0];

  const margin = (side) => { const v = attrs[`media-${side}-margin-supported`] ?? []; return v.length ? Math.max(...v) : 423; };
  const canBleed = ['top', 'left', 'right', 'bottom'].every((s) => attrs[`media-${s}-margin-supported`]?.includes(0));

  const res = (name) => (attrs[name] ?? []).filter((r) => r.x === r.y).map((r) => r.x);
  let dpis = language === 'urf' ? range(urf, 'RS') : language === 'pwg' ? res('pwg-raster-document-resolution-supported') : res('printer-resolution-supported');
  if (!dpis.length) dpis = options?.system ? [300, 600] : [300];

  const types = attrs['pwg-raster-document-type-supported'] ?? [];
  const color = language === 'urf' ? urf.some((u) => u.startsWith('SRGB24')) && first(attrs, 'color-supported') !== false
    : language === 'pwg' && types.length ? types.includes('srgb_8') && first(attrs, 'color-supported') !== false
      : Boolean(first(attrs, 'color-supported'));
  const turn = { DM1: 'normal', DM2: 'flipped', DM3: 'rotated', DM4: 'manual-tumble' };
  return {
    kind, color, media, defaultMedia, dpis, canBleed,
    duplex: (attrs['sides-supported'] ?? []).some((s) => s.startsWith('two-sided')),
    margins: { top: margin('top'), right: margin('right'), bottom: margin('bottom'), left: margin('left') },
    sheetBack: language === 'urf' ? turn[urf.find((u) => /^DM\d/.test(u))] ?? 'normal' : first(attrs, 'pwg-raster-document-sheet-back') ?? 'normal',
    maxCopies: language === 'urf' && !urf.some((u) => /^CP\d+/.test(u) && u !== 'CP1') ? 1 : first(attrs, 'copies-supported')?.upper ?? 1,
    accepts: attrs['job-creation-attributes-supported'] ?? null,
    settings: ['print-quality', 'print-color-mode', 'print-scaling', 'sides', 'printer-resolution'].filter((n) => attrs[`${n}-supported`]?.length),
    colorModes: attrs['print-color-mode-supported'] ?? [], types: typesFrom(attrs),
  };
}

const TYPES = {
  glossy: [/^photographic-glossy$/, /^photographic-high-gloss$/, /^photographic$/, /^photographic-(semi-gloss|satin)$/, /gloss|photographic(?!-(matte|film))/],
  matte: [/^photographic-matte$/, /^stationery-(inkjet|coated|fine)$/, /matte/],
  thick: [/^cardstock$/, /^stationery-heavyweight$/, /heavy|card/],
  envelope: [/^envelope$/, /^envelope/], labels: [/^labels$/, /^labels/],
};
/** The printer's own names for the kinds of paper people have. */
export function typesFrom(attrs) {
  const names = attrs['media-type-supported'] ?? [];
  const out = {};
  for (const [type, tests] of Object.entries(TYPES)) { const n = tests.map((t) => names.find((x) => t.test(x))).find(Boolean); if (n) out[type] = n; }
  return out;
}

/** IPP job attributes for a resolved job. */
export function jobAttributes(job, caps, language, { nativeCopies }) {
  const out = [];
  const can = (n) => (caps.accepts ? caps.accepts.includes(n) : true) && (caps.settings?.includes(n) ?? true);
  const canAny = (n) => !caps.accepts || caps.accepts.includes(n);
  const bleed = job.scale === 'fill' && caps.canBleed && !(job.perSheet > 1);
  const type = typeof caps.types?.[job.paperType] === 'string' ? caps.types[job.paperType] : null;
  if ((bleed || type) && canAny('media-col')) {
    const zero = bleed ? ['top', 'right', 'bottom', 'left'].map((s) => ['integer', `media-${s}-margin`, 0]) : [];
    out.push(['collection', 'media-col', [['collection', 'media-size', [['integer', 'x-dimension', job.media.width], ['integer', 'y-dimension', job.media.height]]], ...zero, ...(type ? [['keyword', 'media-type', type]] : [])]]);
  } else if (canAny('media')) out.push(['keyword', 'media', job.media.name]);
  if (can('sides')) out.push(['keyword', 'sides', { off: 'one-sided', long: 'two-sided-long-edge', short: 'two-sided-short-edge' }[job.duplex]]);
  if (can('print-color-mode')) {
    const want = job.color ? ['color', 'auto'] : ['monochrome', 'process-monochrome', 'auto-monochrome'];
    const mode = want.find((m) => caps.colorModes?.includes(m));
    if (mode) out.push(['keyword', 'print-color-mode', mode]);
  }
  if (can('print-quality')) out.push(['enum', 'print-quality', { draft: 3, normal: 4, best: 5 }[job.quality] ?? 4]);
  // Pages arrive already placed on the sheet, so the printer mustn't scale again.
  if (can('print-scaling') && (language === 'pdf' || language === 'jpeg')) out.push(['keyword', 'print-scaling', 'none']);
  if (nativeCopies && job.copies > 1) out.push(['integer', 'copies', job.copies]);
  return out;
}

export function describe(attrs) {
  const id = parseDeviceId(first(attrs, 'printer-device-id'));
  const model = first(attrs, 'printer-make-and-model') || displayModel(id);
  const name = first(attrs, 'printer-info') || first(attrs, 'printer-name') || model;
  return { name, model, location: first(attrs, 'printer-location') ?? '', uuid: first(attrs, 'printer-uuid')?.replace(/^urn:uuid:/, '').toLowerCase() ?? null };
}

// ——— Status, in words ———

const REASONS = [
  [/^media-empty|^media-needed/, 'Out of paper', 'stop'], [/^media-jam/, 'Paper jam', 'stop'], [/^(door|cover|interlock)-open/, 'A door or cover is open', 'stop'],
  [/^(toner-empty|marker-supply-empty|developer-empty|opc-life-over)/, 'Out of ink or toner', 'stop'], [/^input-tray-missing/, 'The paper tray is missing', 'stop'],
  [/^output-area-full|^output-tray-missing/, 'The output tray needs attention', 'stop'], [/^(marker-waste-full|developer-low)/, 'Needs maintenance', 'warn'],
  [/^(offline|shutdown|connecting-to-device|timed-out)/, 'Not responding', 'stop'], [/^(paused|moving-to-paused)/, 'Paused', 'stop'],
  [/^(toner-low|marker-supply-low)/, 'Ink or toner is running low', 'warn'], [/^media-low/, 'Paper is running low', 'warn'],
  [/^spool-area-full/, 'The printer’s memory is full', 'stop'], [/^fuser/, 'Needs maintenance', 'stop'], [/^cups-waiting-for-job-completed/, '', 'ok'],
];

export function statusFrom(attrs) {
  let best = null;
  for (const raw of attrs['printer-state-reasons'] ?? []) {
    if (raw === 'none') continue;
    const report = raw.endsWith('-report');
    for (const [re, text, level] of REASONS) {
      if (!re.test(raw) || !text) continue;
      const found = { level: report ? 'warn' : level, text };
      if (!best || (found.level === 'stop' && best.level !== 'stop')) best = found;
    }
  }
  if (best) return best;
  if (first(attrs, 'printer-state') === 5 || first(attrs, 'printer-is-accepting-jobs') === false) return { level: 'stop', text: 'Paused' };
  return { level: 'ok', text: first(attrs, 'printer-state') === 4 ? 'Printing' : 'Ready' };
}

export function suppliesFrom(attrs) {
  const levels = attrs['marker-levels'] ?? [];
  return levels.map((level, i) => ({
    name: attrs['marker-names']?.[i] ?? 'Ink',
    color: /^#[0-9a-f]{6}/i.exec(attrs['marker-colors']?.[i] ?? '')?.[0] ?? '#000000',
    level, type: attrs['marker-types']?.[i] ?? '',
  })).filter((s) => s.level >= 0 && s.level <= 100 && !/waste/i.test(s.type + s.name));
}

/** A web address the printer gives for its own settings pages. */
export const webPage = (attrs) => { const u = first(attrs, 'printer-more-info'); return /^https?:\/\//i.test(u ?? '') ? u : null; };
export const canIdentify = (attrs) => (attrs['operations-supported'] ?? []).includes(0x3c);
/** Is this a fax line, not a printer answering at a fax address? */
export const isFax = (attrs) => (attrs['ipp-features-supported'] ?? []).includes('faxout') || (attrs['destination-uri-schemes-supported'] ?? []).includes('tel');
