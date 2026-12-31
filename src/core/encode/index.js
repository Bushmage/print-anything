import sharp from 'sharp';
import { pwg, urf } from './raster.js';
import { pcl5, pclxl, postscript } from './laser.js';
import { escpos, zpl, tspl, epl } from './thermal.js';
import { pdf } from './pdf.js';

async function* jpeg(pages) {
  for await (const p of pages) yield sharp(p.data, { raw: { width: p.width, height: p.height, channels: p.channels } }).jpeg({ quality: 92 }).toBuffer();
}

/** Every language PrintAnything can speak: async (pages, job) → stream of bytes. */
export const ENCODERS = { pwg, urf, pdf, jpeg, postscript, pcl5, pclxl, escpos, zpl, tspl, epl };
