// Paper sizes. Everything is in hundredths of a millimetre, the unit IPP uses.

const NAMED = [
  ['na_letter_8.5x11in', 'Letter'],
  ['iso_a4_210x297mm', 'A4'],
  ['na_legal_8.5x14in', 'Legal'],
  ['iso_a5_148x210mm', 'A5'],
  ['iso_a3_297x420mm', 'A3'],
  ['na_ledger_11x17in', 'Tabloid'],
  ['na_executive_7.25x10.5in', 'Executive'],
  ['na_index-4x6_4x6in', '4 × 6 in'],
  ['na_5x7_5x7in', '5 × 7 in'],
  ['iso_a6_105x148mm', 'A6'],
  ['na_number-10_4.125x9.5in', 'Envelope #10'],
  ['iso_dl_110x220mm', 'Envelope DL'],
];
const LABELS = new Map(NAMED);

export const PAPER_SIZES = NAMED.map(([name]) => name);
export const LABEL_SIZES = [
  'na_index-4x6_4x6in', 'oe_label_4x3in', 'oe_label_4x2in', 'oe_label_3x2in', 'oe_label_2.25x1.25in',
  'oe_label_2x1in', 'om_label_100x150mm', 'om_label_100x100mm', 'om_label_62x100mm', 'om_label_62x29mm',
];
export const ROLL_SIZES = ['om_roll-80_72x297mm', 'om_roll-58_48x210mm'];

export function parseMedia(name) {
  const m = /_(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(in|mm)$/.exec(name ?? '');
  if (!m) return null;
  const unit = m[3] === 'in' ? 2540 : 100;
  const width = Math.round(m[1] * unit);
  const height = Math.round(m[2] * unit);
  return width > 0 && height > 0 ? { name, width, height } : null;
}

export function mediaLabel(name) {
  if (LABELS.has(name)) return LABELS.get(name);
  if (name === ROLL_SIZES[0]) return '80 mm roll';
  if (name === ROLL_SIZES[1]) return '58 mm roll';
  const m = /_(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)(in|mm)$/.exec(name ?? '');
  return m ? `${m[1]} × ${m[2]} ${m[3]}` : String(name);
}

/** Find a supported size matching the given dimensions (either is hundredths of mm). */
export function findMedia(names, width, height, tolerance = 150) {
  for (const name of names) {
    const m = parseMedia(name);
    if (m && Math.abs(m.width - width) <= tolerance && Math.abs(m.height - height) <= tolerance) return name;
  }
  return null;
}

const LETTER_REGIONS = new Set(['US', 'CA', 'MX', 'PH', 'CL', 'CO', 'VE', 'CR', 'GT', 'NI', 'PA', 'SV', 'DO', 'PR', 'BZ']);
export function localPaper(locale = Intl.DateTimeFormat().resolvedOptions().locale) {
  let region;
  try { region = new Intl.Locale(locale).maximize().region; } catch { /* unknown locale: A4 is the world default */ }
  return LETTER_REGIONS.has(region) ? PAPER_SIZES[0] : PAPER_SIZES[1];
}

export const toPixels = (hmm, dpi) => Math.round((hmm / 2540) * dpi);
export const toPoints = (hmm) => (hmm / 2540) * 72;
