// A document is a list of page sizes and a way to draw each page at any size.
import { readFile } from 'node:fs/promises';
import { PDFiumLibrary } from '@hyzyla/pdfium';
import sharp from 'sharp';
import { unpackRows } from '../encode/bits.js';
import { PlainError } from '../errors.js';
import { testPage } from './test-page.js';

/** @typedef {{data: Buffer, width: number, height: number, channels: 1|3}} Bitmap */
/**
 * @typedef {{pages: {width:number,height:number,photo?:boolean}[], draw(i:number, w:number, h:number, channels:1|3): Promise<Bitmap>, close(): void,
 *   picture?(i:number): Promise<{image: import('sharp').Sharp, jpeg?: Buffer}>, pdf?: {bytes: Buffer, module: object, handle: number}, order?: {page: number, turn: number}[]}} Doc
 *   Page sizes are in points. A `photo` may be stretched to suit the paper; other pages have a size of their own.
 *   `picture` is there when the pages are pictures, and gives one at full size.
 */

/** @returns {Promise<Doc>} */
export async function openDocument(source) {
  const doc = await openOne(source);
  return source.order ? arrange(doc, source.order) : doc;
}

/** The same document with pages turned, moved or left out. */
export function arrange(doc, order) {
  const inner = doc.inner ?? doc;
  const turned = (b, turn) => (turn ? transform(b, (s) => s.rotate(turn)) : b);
  return {
    ...inner, inner, order,
    pages: order.map(({ page, turn }) => { const p = inner.pages[page]; return turn % 180 ? { ...p, width: p.height, height: p.width } : p; }),
    draw: async (i, w, h, channels) => { const { page, turn } = order[i]; return turned(await inner.draw(page, ...(turn % 180 ? [h, w] : [w, h]), channels), turn); },
    picture: inner.picture && (async (i) => {
      const { page, turn } = order[i];
      const p = await inner.picture(page);
      return turn ? { image: sharp(await p.image.png({ compressionLevel: 1 }).toBuffer(), { limitInputPixels: false }).rotate(turn) } : p;
    }),
  };
}

export const transform = (b, fn) => toBitmap(fn(sharp(b.data, { raw: { width: b.width, height: b.height, channels: b.channels }, limitInputPixels: false })), b.channels);

async function openOne({ type, bytes, password, printer, pages, parts }) {
  if (type === 'scan') return openScan(pages);
  if (type === 'photos') return together(await Promise.all(parts.map(openOne)));
  if (type === 'test') return openPdf(testPage(printer));
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (type === 'pdf') return openPdf(buf, password);
  if (type === 'heic') return openHeic(buf);
  if (type === 'image') return openImage(buf);
  if (type === 'urf') return openUrf(buf);
  if (type === 'pwg') return openPwg(buf);
  throw new PlainError('This kind of file can’t be opened.', 'unsupported');
}

let library;
async function openPdf(bytes, password) {
  library ??= PDFiumLibrary.init();
  const pdfium = await library;
  let doc;
  try {
    doc = await pdfium.loadDocument(bytes, password || undefined);
  } catch (e) {
    if (/password/i.test(String(e?.message))) {
      throw new PlainError(password ? 'That password didn’t work.' : 'This PDF is locked with a password.', 'password', { cause: e });
    }
    throw new PlainError('This PDF is damaged and can’t be opened.', 'damaged', { cause: e });
  }
  try { doc.initializeFormFields(); } catch { /* no form in this file */ }
  const count = doc.getPageCount();
  if (!count) throw new PlainError('This PDF has no pages.', 'empty');
  const pages = [];
  for (let i = 0; i < count; i++) {
    const page = doc.getPage(i);
    const { originalWidth: width, originalHeight: height } = page.getOriginalSize();
    pages.push({ width, height });
    page.close();
  }
  return {
    pages,
    pdf: { bytes, module: pdfium.module, handle: doc.documentIdx },
    async draw(i, w, h, channels) {
      const page = doc.getPage(i);
      try {
        const out = await page.render({ width: w, height: h, render: 'bitmap', colorSpace: channels === 1 ? 'Gray' : 'RGBA', renderFormFields: true });
        const data = Buffer.from(out.data.buffer, out.data.byteOffset, out.data.byteLength);
        if (channels === 1) return { data: tighten(data, out.width, out.height, 1), width: out.width, height: out.height, channels: 1 };
        const rgb = Buffer.allocUnsafe(out.width * out.height * 3);
        for (let s = 0, d = 0; d < rgb.length; s += 4, d += 3) { rgb[d] = data[s]; rgb[d + 1] = data[s + 1]; rgb[d + 2] = data[s + 2]; }
        return { data: rgb, width: out.width, height: out.height, channels: 3 };
      } finally { page.close(); }
    },
    close: () => doc.destroy(),
  };
}

/** Drop any row padding the renderer added. */
function tighten(data, width, height, channels) {
  const stride = data.length / height;
  if (stride === width * channels) return data;
  const out = Buffer.allocUnsafe(width * height * channels);
  for (let y = 0; y < height; y++) data.copy(out, y * width * channels, y * stride, y * stride + width * channels);
  return out;
}

async function openHeic(bytes) {
  const { default: decode } = await import('heic-decode');
  try {
    const { width, height, data } = await decode({ buffer: bytes });
    return imageDoc(() => sharp(Buffer.from(data.buffer, data.byteOffset, data.byteLength), { raw: { width, height, channels: 4 }, limitInputPixels: false }), { width, height, density: 300 });
  } catch (e) {
    throw new PlainError('This photo is damaged and can’t be opened.', 'damaged', { cause: e });
  }
}

async function openImage(bytes) {
  try {
    const meta = await sharp(bytes).metadata();
    const turned = meta.orientation >= 5;
    const count = meta.format === 'tiff' ? meta.pages ?? 1 : 1; // scans come as multi-page TIFFs
    return imageDoc((i) => sharp(bytes, { page: i, limitInputPixels: false }).rotate(), {
      width: turned ? meta.height : meta.width, height: turned ? meta.width : meta.height, density: meta.density >= 50 ? meta.density : 150, jpeg: plainJpeg(meta) ? bytes : undefined,
    }, count);
  } catch (e) {
    throw new PlainError('This image is damaged and can’t be opened.', 'damaged', { cause: e });
  }
}

/** Can the file's own bytes be used as they are? Not if it's stored sideways or in printer's inks. */
const plainJpeg = (meta) => meta.format === 'jpeg' && !(meta.orientation > 1) && (meta.channels === 1 || (meta.channels === 3 && meta.space === 'srgb'));

function imageDoc(source, { width, height, density, jpeg }, count = 1) {
  return {
    pages: Array.from({ length: count }, () => ({ width: (width / density) * 72, height: (height / density) * 72, photo: true })),
    draw: (i, w, h, channels) => toBitmap(source(i).resize(w, h, { fit: 'fill' }), channels),
    picture: async (i) => ({ image: source(i), jpeg }),
    close() {},
  };
}

/** Pages from a scanner, one file each, read when needed. */
async function openScan(files) {
  const list = await Promise.all(files.map(async ({ path, dpi, photo }) => {
    const meta = await sharp(path, { limitInputPixels: false }).metadata();
    return { path, meta, page: { width: (meta.width / dpi) * 72, height: (meta.height / dpi) * 72, photo: Boolean(photo) }, dpi };
  }));
  const image = (i) => sharp(list[i].path, { limitInputPixels: false });
  return {
    pages: list.map((f) => f.page),
    draw: (i, w, h, channels) => toBitmap(image(i).resize(w, h, { fit: 'fill' }), channels),
    picture: async (i) => ({ image: image(i), dpi: list[i].dpi, jpeg: plainJpeg(list[i].meta) ? await readFile(list[i].path) : undefined }),
    close() {},
  };
}

/** Several pictures as one document. */
function together(docs) {
  const at = docs.flatMap((d) => d.pages.map((_, i) => [d, i]));
  return {
    pages: at.map(([d, i]) => d.pages[i]),
    draw: (i, w, h, channels) => at[i][0].draw(at[i][1], w, h, channels),
    picture: (i) => at[i][0].picture(at[i][1]),
    close: () => docs.forEach((d) => d.close()),
  };
}

export async function toBitmap(image, channels) {
  let out = image.flatten({ background: '#fff' }).toColourspace(channels === 1 ? 'b-w' : 'srgb');
  if (channels === 1) out = out.grayscale();
  const { data, info } = await out.raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true });
  if (info.channels === channels) return { data, width: info.width, height: info.height, channels };
  // A grey source can stay single-channel when RGB was asked for.
  const rgb = Buffer.allocUnsafe(info.width * info.height * 3);
  for (let s = 0, d = 0; d < rgb.length; s += info.channels, d += 3) rgb.fill(data[s], d, d + 3);
  return { data: rgb, width: info.width, height: info.height, channels: 3 };
}

/** Pages another device already rasterised: indexed now, unpacked one at a time. */
function rasterDoc(buf, index, whiteFill) {
  if (!index.length) throw new PlainError('The print data had no pages in it.', 'empty');
  return {
    pages: index.map((p) => ({ width: (p.width / p.dpi) * 72, height: (p.height / p.dpi) * 72 })),
    async draw(i, w, h, channels) {
      const p = index[i];
      const { data } = unpackRows(buf, p.at, p, whiteFill);
      const image = sharp(data, { raw: { width: p.width, height: p.height, channels: p.bytesPerPixel }, limitInputPixels: false });
      return toBitmap(p.width === w && p.height === h ? image : image.resize(w, h, { fit: 'fill' }), channels);
    },
    close() {},
  };
}

function checkPage(p) {
  const sane = p.width > 0 && p.height > 0 && p.width <= 40_000 && p.height <= 200_000 && p.dpi > 0 && (p.bytesPerPixel === 1 || p.bytesPerPixel === 3);
  if (!sane || p.width * p.height * p.bytesPerPixel > 1.5e9) throw new PlainError('The print data is in a form PrintAnything doesn’t recognize.', 'unsupported');
  return p;
}

function openUrf(buf) {
  const index = [];
  let pos = 12;
  while (pos + 32 <= buf.length) {
    const p = checkPage({ bytesPerPixel: buf[pos] / 8, width: buf.readUInt32BE(pos + 12), height: buf.readUInt32BE(pos + 16), dpi: buf.readUInt32BE(pos + 20), at: pos + 32 });
    index.push(p);
    pos = unpackRows(buf, p.at, p, true, true).pos;
  }
  return rasterDoc(buf, index, true);
}

function openPwg(buf) {
  if (buf.toString('latin1', 0, 4) !== 'RaS2') throw new PlainError('The print data is in a form PrintAnything doesn’t recognize.', 'unsupported');
  const index = [];
  let pos = 4;
  while (pos + 1796 <= buf.length) {
    const u32 = (at) => buf.readUInt32BE(pos + at);
    if (u32(384) !== 8) throw new PlainError('The print data is in a form PrintAnything doesn’t recognize.', 'unsupported');
    const p = checkPage({ bytesPerPixel: u32(388) / 8, width: u32(372), height: u32(376), dpi: u32(276), at: pos + 1796 });
    index.push(p);
    pos = unpackRows(buf, p.at, p, false, true).pos;
  }
  return rasterDoc(buf, index, false);
}
