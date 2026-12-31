// A minimal PDF writer: one image per page. Used for printers that only take PDF
// and for handing finished pages to the computer's own print system.
import { deflate } from 'node:zlib';
import { promisify } from 'node:util';
import { toPoints } from '../media.js';

const squeeze = promisify(deflate);

export async function* pdf(pages, job) {
  const offsets = [];
  let at = 0;
  const emit = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); at += buf.length; return buf; };
  const begin = (id) => { offsets[id] = at; return `${id} 0 obj\n`; };
  const w = toPoints(job.media.width).toFixed(2);
  const h = toPoints(job.media.height).toFixed(2);

  yield emit(Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1'));
  yield emit(`${begin(1)}<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  const kids = [];
  let id = 3;
  for await (const page of pages) {
    const [pageId, contentId, imageId] = [id, id + 1, id + 2];
    id += 3;
    kids.push(pageId);
    const image = await squeeze(page.data, { level: 3 });
    const content = `q ${w} 0 0 ${h} 0 0 cm /I Do Q`;
    yield emit(`${begin(pageId)}<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Contents ${contentId} 0 R /Resources << /XObject << /I ${imageId} 0 R >> >> >>\nendobj\n`);
    yield emit(`${begin(contentId)}<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`);
    yield emit(`${begin(imageId)}<< /Type /XObject /Subtype /Image /Width ${page.width} /Height ${page.height} /ColorSpace /Device${page.channels === 1 ? 'Gray' : 'RGB'} /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>\nstream\n`);
    yield emit(image);
    yield emit('\nendstream\nendobj\n');
  }
  yield emit(`${begin(2)}<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] >>\nendobj\n`);
  const xref = at;
  const rows = [];
  for (let i = 1; i < id; i++) rows.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  yield emit(`xref\n0 ${id}\n0000000000 65535 f \n${rows.join('')}trailer\n<< /Size ${id} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}
