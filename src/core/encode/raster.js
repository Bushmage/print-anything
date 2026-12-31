// PWG Raster (IPP Everywhere / Mopria) and Apple Raster (AirPrint): what nearly
// every networked printer sold since about 2010 accepts without a driver.
import { packRows } from './bits.js';
import { toPoints } from '../media.js';

/** How the back of a two-sided sheet has to be turned for this printer (PWG 5102.4). */
export function backTransform(sheetBack, duplex) {
  const short = duplex === 'short';
  if (sheetBack === 'flipped') return short ? { flipX: true } : { flipY: true };
  if (sheetBack === 'rotated') return short ? {} : { flipX: true, flipY: true };
  if (sheetBack === 'manual-tumble') return short ? { flipX: true, flipY: true } : {};
  return {};
}

export async function* pwg(pages, job) {
  yield Buffer.from('RaS2');
  let index = 0;
  for await (const page of pages) {
    const back = job.duplex !== 'off' && index % 2 === 1 ? backTransform(job.sheetBack, job.duplex) : {};
    yield pwgHeader(page, job, back);
    yield* packRows(page, false);
    index++;
  }
}

function pwgHeader(page, job, back) {
  const h = Buffer.alloc(1796);
  h.write('PwgRaster', 0, 'latin1');
  const u32 = (v, at) => h.writeUInt32BE(v >>> 0, at);
  const two = job.duplex !== 'off';
  u32(two ? 1 : 0, 272);
  u32(job.dpi, 276);
  u32(job.dpi, 280);
  u32(1, 340); // NumCopies
  u32(Math.round(toPoints(job.media.width)), 352);
  u32(Math.round(toPoints(job.media.height)), 356);
  u32(job.duplex === 'short' ? 1 : 0, 368);
  u32(page.width, 372);
  u32(page.height, 376);
  u32(8, 384);
  u32(8 * page.channels, 388);
  u32(page.width * page.channels, 392);
  u32(page.channels === 1 ? 18 : 19, 400); // sGray / sRGB
  u32(page.channels, 420);
  u32(job.totalPages, 452);
  u32(back.flipX ? -1 : 1, 456);
  u32(back.flipY ? -1 : 1, 460);
  u32(page.width, 472); // image box right, bottom
  u32(page.height, 476);
  u32(0xffffff, 480);
  u32({ draft: 3, normal: 4, best: 5 }[job.quality] ?? 4, 484);
  h.write(job.media.name.slice(0, 63), 1732, 'latin1');
  return h;
}

export async function* urf(pages, job) {
  const head = Buffer.alloc(12);
  head.write('UNIRAST\0', 0, 'latin1');
  head.writeUInt32BE(job.totalPages, 8);
  yield head;
  for await (const page of pages) {
    const h = Buffer.alloc(32);
    h[0] = 8 * page.channels;
    h[1] = page.channels === 1 ? 0 : 1; // sGray / sRGB
    h[2] = { off: 1, short: 2, long: 3 }[job.duplex];
    h[3] = { draft: 3, normal: 4, best: 5 }[job.quality] ?? 4;
    h.writeUInt32BE(page.width, 12);
    h.writeUInt32BE(page.height, 16);
    h.writeUInt32BE(job.dpi, 20);
    yield h;
    yield* packRows(page, true);
  }
}
