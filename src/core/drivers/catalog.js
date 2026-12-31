// Which driver does this printer need? The catalog joins the model lists of every bundled driver with the names
// and IDs printers report about themselves.
import { load } from './data.js';

const MAKES = [
  ['hewlett[- ]?packard|hp', 'hp'], ['seiko epson|epson', 'epson'], ['brother', 'brother'], ['canon( inc)?', 'canon'], ['samsung( electronics)?', 'samsung'],
  ['eastman kodak( company)?|kodak', 'kodak'], ['konica ?minolta|minolta( qms)?|qms', 'minolta'], ['fuji ?xerox|xerox|fx', 'xerox'], ['oki ?data( corp)?|oki', 'oki'],
  ['kyocera( mita)?|mita', 'kyocera'], ['lexmark( international)?', 'lexmark'], ['dell', 'dell'], ['ricoh', 'ricoh'], ['dymo( corporation)?', 'dymo'], ['toshiba( tec)?', 'toshiba'],
].map(([re, make]) => [new RegExp(`^(?:${re})(?=$|[^a-z0-9])[,.]?\\s*`, 'i'), make]);
const KNOWN = new Set(MAKES.map(([, make]) => make));

export function splitMake(text) {
  const t = String(text ?? '').replace(/[_\s]+/g, ' ').trim();
  for (const [re, make] of MAKES) { const m = re.exec(t); if (m) return [make, t.slice(m[0].length)]; }
  const at = t.indexOf(' ');
  return at < 0 ? [t.toLowerCase(), ''] : [t.slice(0, at).toLowerCase(), t.slice(at + 1)];
}

/** Must stay the same as key() in drivers/catalog.py. */
export function keyOf(make, model) {
  const [mk] = splitMake(`${make} -`);
  let mo = String(model ?? '').replace(/[_\s]+/g, ' ').trim();
  const [again, rest] = splitMake(mo);
  if (again === mk) mo = rest;
  mo = mo.toLowerCase().replace(/\bprofessional\b/g, 'pro').replace(/\b(series|printers?|pixma|pixus|all-in-one|aio)\b/g, ' ').replaceAll('+', 'plus').replace(/[^a-z0-9]/g, '');
  return mo ? `${mk}|${mo}` : null;
}

const TITLES = { hp: 'HP', epson: 'Epson', canon: 'Canon', kodak: 'Kodak', minolta: 'Minolta', oki: 'OKI', dymo: 'DYMO' };
/** One printer by its key, as returned from a search. */
export const entry = (key, exact = true) => {
  const c = load('catalog');
  const hit = c.printers[key];
  if (!hit) return null;
  const [name, ...at] = hit;
  const [mk, mo] = splitMake(name);
  return { key, exact, name: `${TITLES[mk] ?? mk.replace(/^\w/, (x) => x.toUpperCase())} ${mo}`, drivers: at.map((i) => c.drivers[i]), ...(c.firmware.includes(key) ? { firmware: true } : {}), ...(c.likely.includes(key) ? { exact: false } : {}) };
};

/** Trailing letters mostly mean "has Wi-Fi", "prints both sides": the printing part is the same. */
const bare = (key) => /^(.*\d)[a-z]{1,5}$/.exec(key)?.[1] ?? key;
let families = null;
function relative(key) {
  if (!families) {
    families = new Map();
    for (const k of Object.keys(load('catalog').printers)) { const b = bare(k); if (!families.has(b)) families.set(b, k); }
  }
  // "…10" and "…10dn" are relatives; two bare numbers never are.
  const found = families.get(bare(key));
  return found && /\d{3}/.test(bare(key)) ? entry(found, false) : null;
}

// Impact printers speak one of a few languages, whatever their model number.
const IMPACT = [
  [/^epson\|(lx|fx|mx|dfx|rx)\d|^citizen\|(120|180|200)d|^star\|(lc|nl)\d+$/, 'cups:epson9'],
  [/^epson\|(lq|sq|dlq|plq)\d|^citizen\|swift|^star\|(lc24|nx24|xb)|^panasonic\|kxp[13]/, 'cups:epson24'],
  [/^oki\|(ml|microline)?(39[015]|59[01])/, 'cups:okidat24'], [/^oki\|(ml|microline)?(1[0-9]{2}|32[01]|3[89]0|52[01]|720|1120|1190)/, 'cups:okidata9'],
];
const impact = (key, name) => { const d = IMPACT.find(([re]) => re.test(key))?.[1]; return d ? { key, exact: true, name, drivers: [d] } : null; };

/**
 * @param {{make?: string, model?: string, usb?: string}} id  `usb` is "vendor:product" in hex
 * @returns {{key: string, name: string, drivers: string[], exact: boolean, firmware?: boolean}|null}
 */
export function findPrinter({ make = '', model = '', usb = '' }) {
  const c = load('catalog');
  const keys = [];
  if (model) {
    const [mk, mo] = splitMake(model);
    if (make) keys.push(keyOf(make, model));
    if (KNOWN.has(mk)) keys.push(keyOf(mk, mo));
    // "LBP3010/LBP3018/LBP3050", "LBP6030/6040/6018L"
    if (model.includes('/')) for (const part of model.split('/')) keys.push(keyOf(make || mk, part));
  }
  // HP itself wavers between "LaserJet P1102w", "LaserJet Pro P1102w" and "LaserJet Professional P1102w".
  for (const k of [...keys]) if (k?.startsWith('hp|')) keys.push(k.replace('laserjetpro', 'laserjet'), k.replace(/laserjet(?!pro)/, 'laserjetpro'));
  for (const k of keys) { const e = k && entry(k); if (e) return e; }
  if (c.usb[usb.toLowerCase()]) return entry(c.usb[usb.toLowerCase()]);
  for (const k of keys) { const e = k && (impact(k, model) ?? relative(k)); if (e) return e; }
  return null;
}

/** For choosing by hand: every name that contains all the words typed. */
export function searchPrinters(text, limit = 40) {
  const squash = (s) => s.toLowerCase().replace(/[^a-z0-9+ ]/g, '');
  const words = squash(text).split(' ').filter(Boolean);
  if (!words.length) return [];
  const seen = new Set();
  const out = [];
  for (const key of Object.keys(load('catalog').printers)) {
    const e = load('catalog').printers[key];
    const name = squash(e[0]);
    if (!words.every((w) => name.includes(w))) continue;
    const full = entry(key);
    const id = full.name.toLowerCase().replace(/ (series|printer)$/, '');
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(full);
  }
  return out.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name)).slice(0, limit);
}
