// Produce exact sheets, encoded for a printer or drawn for the screen.
import sharp from 'sharp';
import { planDriver } from '../drivers/index.js';
import { ENCODERS } from '../encode/index.js';
import { backTransform } from '../encode/raster.js';
import { compose, transform } from './layout.js';
import { parsePages } from './pages.js';
import { resolveJob, sheetFor } from './settings.js';

/** Which pages go on each side of paper. */
export function sheetsOf(job, count) {
  const pages = parsePages(job.pages, count);
  return Array.from({ length: Math.ceil(pages.length / job.perSheet) }, (_, i) => pages.slice(i * job.perSheet, (i + 1) * job.perSheet));
}

/**
 * Render and encode a document for a printer.
 * @yields {{chunk: Buffer, sheet: number, sheets: number}}
 */
export async function* produce(doc, settings, caps, language, { nativeCopies = false, replies, deviceId } = {}) {
  const job = { ...resolveJob(settings, caps), sheetBack: caps.sheetBack, pjl: caps.pjl ?? false };
  const copy = sheetsOf(job, doc.pages.length);
  const copies = nativeCopies ? 1 : job.copies;
  // Keep each two-sided copy starting on a fresh sheet.
  if (job.duplex !== 'off' && (copies > 1 || caps.evenPages) && copy.length % 2) copy.push(null);
  const order = Array.from({ length: copies }, () => copy).flat();
  job.totalPages = order.length;
  const driver = language === 'driver' ? await planDriver(caps.driver, job) : null;
  if (driver) job.dpi = driver.dpi;
  const sheet = sheetFor(job, caps);
  let at = 0;
  let last = { page: undefined, bitmap: null };

  async function* sheets() {
    for (; at < order.length; at++) {
      const page = order[at];
      let bitmap = last.page === page ? last.bitmap : null;
      bitmap ??= page === null
        ? { data: Buffer.alloc(sheet.width * sheet.height * sheet.channels, 255), width: sheet.width, height: sheet.height, channels: sheet.channels }
        : await compose(doc, page, sheet);
      last = { page, bitmap };
      if ((driver || language === 'pwg' || language === 'urf') && job.duplex !== 'off' && at % 2 === 1) {
        const { flipX, flipY } = backTransform(job.sheetBack, job.duplex);
        if (flipX || flipY) { yield await transform(bitmap, (s) => s.flip(Boolean(flipY)).flop(Boolean(flipX))); continue; }
      }
      yield bitmap;
    }
  }
  const encoded = driver ? driver.print(sheets(), { replies, deviceId }) : ENCODERS[language](sheets(), job);
  for await (const chunk of encoded) yield { chunk, sheet: Math.min(at + 1, order.length), sheets: order.length };
}

/** A picture of one finished sheet, for the screen. */
/** Photos are big. Keep a screen-sized copy, so trying another option doesn't decode millions of pixels again. */
const copies = new WeakMap();
const SCREEN = 1600;
function onScreen(doc) {
  if (!doc.pages.some((p) => p.photo)) return doc;
  if (!copies.has(doc)) copies.set(doc, new Map());
  const kept = copies.get(doc);
  return { ...doc, draw: async (i, w, h, channels) => {
    const page = doc.pages[i];
    if (!page.photo || Math.max(w, h) > SCREEN) return doc.draw(i, w, h, channels);
    const key = `${i} ${channels}`;
    if (!kept.has(key)) {
      const k = SCREEN / Math.max(page.width, page.height);
      kept.set(key, doc.draw(i, Math.max(1, Math.round(page.width * k)), Math.max(1, Math.round(page.height * k)), channels));
      kept.get(key).catch(() => kept.delete(key));
      if (kept.size > 12) kept.delete(kept.keys().next().value);
    }
    const b = await kept.get(key);
    return b.width === w && b.height === h ? { ...b, data: Buffer.from(b.data) } : transform(b, (s) => s.resize(w, h, { fit: 'fill' }));
  } };
}

export async function preview(doc, page, settings, caps, maxPixels = 1000) {
  const job = resolveJob(settings, caps);
  const pages = job.perSheet > 1 ? sheetsOf(job, doc.pages.length)[page] : [page];
  if (!pages) throw new Error('No such sheet');
  const longest = caps.kind === 'receipt' ? job.media.width * 1.5 : Math.max(job.media.width, job.media.height);
  const dpi = Math.min(300, (maxPixels / longest) * 2540);
  const sheet = sheetFor(job, caps, dpi);
  let b = await compose(onScreen(doc), pages, sheet);
  // Landscape pages go through the printer sideways, but nobody wants to read them that way.
  if (b.rotated) b = await transform(b, (s) => s.rotate(90));
  // This is on its way to a screen, not a file: what matters is how soon it gets there.
  const raw = sharp(b.data, { raw: { width: b.width, height: b.height, channels: b.channels } });
  const image = await (caps.kind === 'page' ? raw.jpeg({ quality: 90, chromaSubsampling: '4:4:4' }) : raw.png({ compressionLevel: 1 })).toBuffer();
  return { image, type: caps.kind === 'page' ? 'image/jpeg' : 'image/png', width: b.width, height: b.height };
}
