import { parseMedia, toPoints } from '../media.js';

/**
 * A page that proves placement, greys and colour, shaped for the paper that's loaded.
 * Written as a PDF because the PDF engine carries its own font.
 */
export function testPage({ name, media, caps }) {
  const paper = parseMedia(media ?? caps.defaultMedia);
  const W = toPoints(paper.width);
  const H = caps.kind === 'receipt' ? W * 1.15 : toPoints(paper.height);
  const u = Math.min(W, H) / 12;
  const left = u * 1.5;
  const n = (v) => v.toFixed(2);
  const y = (v) => n(H - v); // measure from the top, as people do
  const latin = [...name].every((c) => c.charCodeAt(0) < 256) ? name.slice(0, 40).replace(/[\\()]/g, '\\$&') : '';
  const out = ['0 g', `BT /B ${n(u * 1.1)} Tf ${n(left)} ${y(u * 2.4)} Td (It works.) Tj ET`, `BT /R ${n(u * 0.42)} Tf ${n(left)} ${y(u * 3.2)} Td (${latin}) Tj ET`];

  // Corner marks: all four visible means the paper size is right.
  for (const [x, top, a, b] of [[0, 0, 1, 1], [W, 0, -1, 1], [0, H, 1, -1], [W, H, -1, -1]]) {
    out.push(`${n(u * 0.05)} w ${n(x + a * u * 0.6)} ${y(top + b * u * 1.4)} m ${n(x + a * u * 0.6)} ${y(top + b * u * 0.6)} l ${n(x + a * u * 1.4)} ${y(top + b * u * 0.6)} l S`);
  }
  const swatches = caps.color ? ['0 0.63 0.86', '0.84 0 0.42', '1 0.83 0', '0.07 0.07 0.07'] : ['0 0 0', '0.33 0.33 0.33', '0.6 0.6 0.6', '0.8 0.8 0.8'];
  swatches.forEach((c, i) => out.push(`${c} rg ${n(left + i * u * 1.4)} ${y(u * 5.3)} ${n(u * 1.2)} ${n(u * 1.2)} re f`));
  for (let i = 0; i <= 10; i++) out.push(`${(i / 10).toFixed(2)} g ${n(left + i * u * 0.8)} ${y(u * 7)} ${n(u * 0.8 + 0.3)} ${n(u)} re f`);
  if (H > u * 10.5) for (let i = 0; i < 10; i++) out.push(`0 G ${n(0.15 + i * 0.12)} w ${n(left)} ${y(u * 7.7 + i * u * 0.16)} m ${n(left + u * 8.8)} ${y(u * 7.7 + i * u * 0.16)} l S`);

  const content = out.join('\n');
  const font = (base) => `<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${n(W)} ${n(H)}] /Contents 4 0 R /Resources << /Font << /R 5 0 R /B 6 0 R >> >> >>`,
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, font('Helvetica'), font('Helvetica-Bold'),
  ];
  let pdf = '%PDF-1.4\n';
  const at = objects.map((o, i) => { const start = pdf.length; pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; return start; });
  const xref = pdf.length;
  pdf += `xref\n0 7\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
