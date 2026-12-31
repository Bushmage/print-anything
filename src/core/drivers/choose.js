// From "color, both sides, best" to the option names one particular driver uses.

const pick = (option, ...tests) => {
  for (const t of tests) { const c = option.choices.find(([name]) => t.test(name)); if (c) return c[0]; }
  return null;
};
const COLOR = [/^(RGB|CMYK|CMY|Color|COLOR)$/i, /^(RGB|CMYK|Color)/i];
const GRAY = [/^(KGray|KGrayscale)$/i, /^(Gray|Grayscale|Black|Mono|Monochrome|K)$/i, /^(Mono|Gray|Black)/i];
export const isGray = (choice) => GRAY.some((t) => t.test(choice)) || /^CMYGray$/.test(choice);

const PAPERS = {
  glossy: [/premium glossy photo|^photo paper$/i, /^HP photo papers?$|glossy photo|photo paper(?!.*matt)/i, /photo inkjet|glossy|photo(?!.*matt)/i],
  matte: [/photo.*matt|matte paper|matte photo/i, /matt/i, /coated|inkjet paper/i],
  thick: [/^(thick|heavy)( ?weight)?( paper)?$/i, /card ?stock|thick|heavy/i],
  envelope: [/envelope/i],
  labels: [/label/i],
};
/** The driver's own names for a kind of paper, best first. Epson lists one per quality. */
export function paperNames(choices = [], type) {
  for (const t of PAPERS[type] ?? []) { const found = choices.filter(([name, label]) => t.test(label || name) && !/cd|dvd|sticker|postcard|hagaki|film/i.test(label || name)); if (found.length) return found.map(([name]) => name); }
  return [];
}
export const paperTypes = (choices) => Object.fromEntries(Object.keys(PAPERS).filter((t) => paperNames(choices, t).length).map((t) => [t, true]));
export function paperFor(choices, type, quality) {
  const names = paperNames(choices, type);
  const suits = { draft: /_(DRAFT|FAST)$/, normal: /_NORMAL$/, best: /_(HIGH|BEST)$/ }[quality];
  return names.find((n) => suits.test(n)) ?? names.find((n) => /_NORMAL$/.test(n)) ?? names[0] ?? null;
}

/** Can it print color, going by its own option list? */
export function hasColor(d) {
  for (const n of ['ColorModel', 'Ink', 'ColorMode', 'PrintoutMode']) if (d.options[n]) return Boolean(pick(d.options[n], ...COLOR));
  // HP's older inkjets have no separate color setting: it's part of the quality.
  return Boolean(d.options.OutputMode?.choices.some(([name]) => /RGB|Color|Photo/i.test(name)));
}
export function hasDuplex(d) {
  if (!d.options.Duplex || !pick(d.options.Duplex, /^DuplexNoTumble$/)) return false;
  // Duplexers sold as an extra are listed too, marked as not fitted.
  const fitted = Object.entries(d.options).find(([n]) => /^(Option|HPOption_)?Duplex(er|Unit)?$/i.test(n) && n !== 'Duplex')?.[1];
  return !fitted || /^(true|installed|yes)$/i.test(fitted.default);
}

/**
 * @param {object} d what the `ppd describe` program said
 * @param {{size: string, color: boolean, quality: 'draft'|'normal'|'best', duplex: 'off'|'long'|'short'}} want
 */
export function chooseOptions(d, { size, color, quality, duplex, paperType }) {
  const o = d.options;
  const out = { PageSize: size };
  for (const n of ['ColorModel', 'Ink', 'ColorMode']) {
    const c = o[n] && pick(o[n], ...(color ? COLOR : GRAY));
    if (c) out[n] = c;
  }
  if (o.OutputMode) { // HP
    const side = color ? '(RGB)?$' : '(Gray|Grayl|GrayK)?$';
    const want = { draft: [`^Draft${side}`, '^Draft', `^FastDraft${side}`, '^FastDraft', '^FastRes600'], normal: [`^Normal${side}`, '^Norma', '^Auto', '^FastNormal'], best: [`^Best${side}`, '^Best', '^FastRes1200', '^ImageREt'] }[quality];
    const c = pick(o.OutputMode, ...want.map((t) => new RegExp(t)));
    if (c) out.OutputMode = c;
  }
  if (o.MediaType && /^PLAIN_/.test(o.MediaType.default)) { // Epson folds quality into the paper type
    const c = pick(o.MediaType, { draft: /^PLAIN_(DRAFT|FAST)$/, normal: /^PLAIN_NORMAL$/, best: /^PLAIN_(HIGH|BEST)$/ }[quality]);
    if (c) out.MediaType = c;
  }
  const special = paperFor(o.MediaType?.choices, paperType, quality);
  if (special) out.MediaType = special;
  if (o.Duplex) {
    const c = pick(o.Duplex, { off: /^None$/, long: /^DuplexNoTumble$/, short: /^DuplexTumble$/ }[duplex]);
    if (c) out.Duplex = c;
  }
  return out;
}
