// Write a document out as a PDF or as pictures. Whatever can be kept exactly as it came, is.
import { open as openFile, writeFile } from 'node:fs/promises';
import { dirname, extname, basename, join } from 'node:path';
import sharp from 'sharp';
import { PlainError } from '../errors.js';

const QUALITY = { quality: 92, chromaSubsampling: '4:4:4' };

/** @param {import('./open.js').Doc} doc  @param {{format: 'pdf'|'jpeg'|'png', path: string}} how  @returns {Promise<string[]>} the files written */
export async function saveDocument(doc, { format, path }) {
  if (format === 'pdf') {
    await writeFile(path, doc.pdf ? (doc.order ? reorderedPdf(doc) : doc.pdf.bytes) : await picturePdf(doc));
    return [path];
  }
  if (doc.pages.length === 1) { await writeFile(path, await picture(doc, 0, format)); return [path]; }
  const stem = join(dirname(path), basename(path, extname(path)));
  const written = [];
  for (let i = 0; i < doc.pages.length; i++) {
    const bytes = await picture(doc, i, format);
    // Only the first name was agreed to, so never write over anything.
    for (let again = 1; ; again++) {
      const file = `${stem} ${i + 1}${again > 1 ? ` (${again})` : ''}${extname(path)}`;
      let handle;
      try { handle = await openFile(file, 'wx'); } catch (e) { if (e.code === 'EEXIST' && again < 1000) continue; throw e; }
      try { await handle.writeFile(bytes); } finally { await handle.close(); }
      written.push(file);
      break;
    }
  }
  return written;
}

async function picture(doc, i, format) {
  let image;
  let dpi;
  if (doc.picture) {
    const p = await doc.picture(i);
    if (format === 'jpeg' && p.jpeg) return p.jpeg;
    ({ image, dpi } = p);
  } else {
    dpi = 300;
    const { width, height } = doc.pages[i];
    const k = Math.min(dpi / 72, 12_000 / Math.max(width, height));
    const b = await doc.draw(i, Math.round(width * k), Math.round(height * k), 3);
    image = sharp(b.data, { raw: { width: b.width, height: b.height, channels: b.channels }, limitInputPixels: false });
  }
  image = image.withMetadata(dpi ? { density: dpi } : {});
  return format === 'png' ? image.toColourspace('srgb').png().toBuffer() : image.flatten({ background: '#fff' }).toColourspace('srgb').jpeg(QUALITY).toBuffer();
}

/** One picture per page. JPEGs go in untouched, so nothing is lost. */
async function picturePdf(doc) {
  const objects = [null, null];
  const kids = [];
  const order = doc.order ?? doc.pages.map((_, page) => ({ page, turn: 0 }));
  const upright = doc.inner ?? doc;
  for (const { page, turn } of order) {
    let jpeg;
    if (upright.picture) {
      const p = await upright.picture(page);
      jpeg = p.jpeg ?? (await p.image.flatten({ background: '#fff' }).toColourspace('srgb').jpeg(QUALITY).toBuffer());
    } else jpeg = await picture(upright, page, 'jpeg'); // pages another device drew
    const meta = await sharp(jpeg, { limitInputPixels: false }).metadata();
    let { width: w, height: h } = upright.pages[page];
    // A camera's idea of size can be five feet across. Keep photos to something a PDF reader opens sensibly.
    if (upright.pages[page].photo) { const k = Math.min(1, 1008 / Math.max(w, h)); w *= k; h *= k; }
    const [pw, ph] = [w.toFixed(2), h.toFixed(2)];
    const content = `q ${pw} 0 0 ${ph} 0 0 cm /I Do Q`;
    const id = objects.length + 1;
    kids.push(`${id} 0 R`);
    objects.push(
      Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pw} ${ph}]${turn ? ` /Rotate ${turn}` : ''} /Contents ${id + 1} 0 R /Resources << /XObject << /I ${id + 2} 0 R >> >> >>`),
      Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`),
      Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${meta.width} /Height ${meta.height} /ColorSpace /${meta.channels === 1 ? 'DeviceGray' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`), jpeg, Buffer.from('\nendstream')]),
    );
  }
  objects[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>');
  objects[1] = Buffer.from(`<< /Type /Pages /Count ${kids.length} /Kids [${kids.join(' ')}] >>`);
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let at = parts[0].length;
  const offsets = objects.map((o, i) => {
    const start = at;
    const whole = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]);
    parts.push(whole);
    at += whole.length;
    return start;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}

/** The original pages, moved and turned, with their text still text. */
function reorderedPdf({ pdf: { module: m, handle }, order }) {
  const out = m._FPDF_CreateNewDocument();
  const list = m.wasmExports.malloc(order.length * 4);
  const writer = m.wasmExports.malloc(8);
  const chunks = [];
  const take = m.addFunction((_self, data, size) => { chunks.push(Buffer.from(m.HEAPU8.slice(data, data + size))); return 1; }, 'iiii');
  try {
    order.forEach(({ page }, i) => m.setValue(list + i * 4, page, 'i32'));
    if (!m._FPDF_ImportPagesByIndex(out, handle, list, order.length, 0)) throw new PlainError('This PDF doesn’t allow its pages to be rearranged.', 'locked');
    order.forEach(({ turn }, i) => {
      if (!turn) return;
      const page = m._FPDF_LoadPage(out, i);
      m._FPDFPage_SetRotation(page, (m._FPDFPage_GetRotation(page) + turn / 90) % 4);
      m._FPDF_ClosePage(page);
    });
    m.setValue(writer, 1, 'i32'); // version of the writer structure
    m.setValue(writer + 4, take, 'i32');
    if (!m._FPDF_SaveAsCopy(out, writer, 0)) throw new Error('The PDF could not be written');
    return Buffer.concat(chunks);
  } finally {
    m.removeFunction(take);
    m.wasmExports.free(list);
    m.wasmExports.free(writer);
    m._FPDF_CloseDocument(out);
  }
}
