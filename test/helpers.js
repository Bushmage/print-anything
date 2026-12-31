import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import sharp from 'sharp';

/** A small real PDF: text, a colour bar, a grey ramp and marks near each corner. */
export function samplePdf({ pages = 1, width = 612, height = 792, color = true } = {}) {
  const objects = [];
  const add = (s) => { objects.push(s); return objects.length; };
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add('');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids = [];
  for (let i = 1; i <= pages; i++) {
    const m = 36;
    const mark = (x, y, s) => `${x} ${y} ${s} ${s} re f`;
    const c = [
      '0 g', mark(m, m, 10), mark(width - m - 10, m, 14), mark(m, height - m - 10, 18), mark(width - m - 22, height - m - 22, 22),
      `BT /F1 40 Tf ${width * 0.2} ${height * 0.6} Td (Page ${i} of ${pages}) Tj ET`,
      `BT /F1 10 Tf ${width * 0.2} ${height * 0.55} Td (The quick brown fox jumps over the lazy dog.) Tj ET`,
      ...(color ? [`0.9 0.1 0.3 rg ${width * 0.2} ${height * 0.35} 80 60 re f`, `0 0.5 0.8 rg ${width * 0.2 + 90} ${height * 0.35} 80 60 re f`] : []),
      ...Array.from({ length: 8 }, (_, k) => `${(k / 8).toFixed(3)} g ${width * 0.2 + k * 25} ${height * 0.2} 25 40 re f`),
    ].join('\n');
    const content = add(`<< /Length ${c.length} >>\nstream\n${c}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Contents ${content} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`));
  }
  objects[1] = `<< /Type /Pages /Count ${pages} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] >>`;
  let out = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const pos = out.length; out += `${i + 1} 0 obj\n${o}\nendobj\n`; return pos; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((p) => `${String(p).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export const which = (name) => { try { return execFileSync('which', [name], { encoding: 'utf8' }).trim(); } catch { return null; } };
export const gpcl = process.env.GPCL6 && existsSync(process.env.GPCL6) ? process.env.GPCL6 : which('gpcl6');

/** Mean absolute difference (0–255) after shrinking both, which cancels halftoning. */
export async function difference(a, b, size = 170) {
  const norm = (img) => sharp(img.data ?? img, img.data ? { raw: { width: img.width, height: img.height, channels: img.channels } } : {})
    .flatten({ background: '#fff' }).toColourspace('srgb').resize(size, Math.round(size * 1.294), { fit: 'fill', kernel: 'cubic' }).raw().toBuffer();
  const [x, y] = await Promise.all([norm(a), norm(b)]);
  if (x.length !== y.length) throw new Error(`cannot compare ${x.length} with ${y.length}`);
  let sum = 0;
  let worst = 0;
  for (let i = 0; i < x.length; i++) { const d = Math.abs(x[i] - y[i]); sum += d; worst = Math.max(worst, d); }
  return { mean: sum / x.length, worst };
}

export const officeCaps = {
  kind: 'page', color: true, duplex: true, media: ['na_letter_8.5x11in', 'iso_a4_210x297mm', 'na_legal_8.5x14in'], defaultMedia: 'na_letter_8.5x11in',
  margins: { top: 423, right: 423, bottom: 423, left: 423 }, dpis: [300, 600], sheetBack: 'normal',
};

export async function collect(iterable, pick = (x) => x) {
  const out = [];
  for await (const x of iterable) out.push(pick(x));
  return out;
}
