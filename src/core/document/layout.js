// Put a page on a sheet of paper. The preview and the printer both use this, so
// what's on screen is what comes out.
import { transform } from './open.js';

export { transform };

/**
 * @typedef {{ width:number, height:number, dpi:number, channels:1|3, kind:'page'|'receipt'|'label',
 *   margins:{top:number,right:number,bottom:number,left:number}, scale:'fit'|'fill'|'actual' }} Sheet   width/height/margins in pixels
 */

/** Decide scale (pixels per point), rotation and position for one page. */
export function plan(page, sheet, { photo = false, box = null } = {}) {
  const src = box ?? { x: 0, y: 0, width: page.width, height: page.height };
  const natural = sheet.dpi / 72;
  const near = (a, b) => Math.abs(a - b) <= b * 0.02;

  if (sheet.kind === 'receipt') {
    // The roll has a fixed width and as much length as needed. Don't blow small text up absurdly.
    const scale = Math.min(sheet.width / src.width, photo ? Infinity : natural * 1.5);
    const width = Math.round(src.width * scale);
    return { rotate: false, scale, x: Math.floor((sheet.width - width) / 2), y: 0, src, sheetHeight: Math.max(1, Math.ceil(src.height * scale)) };
  }

  const rotate = src.width > src.height !== sheet.width > sheet.height && src.width !== src.height;
  const [w, h] = rotate ? [src.height, src.width] : [src.width, src.height];
  const m = sheet.margins;
  const inner = { width: sheet.width - m.left - m.right, height: sheet.height - m.top - m.bottom };
  const sameSize = !photo && near(w * natural, sheet.width) && near(h * natural, sheet.height);

  let scale;
  let area = { x: 0, y: 0, width: sheet.width, height: sheet.height };
  if (sheet.scale === 'actual' || (sheet.scale === 'fit' && sameSize)) scale = natural;
  else if (sheet.scale === 'fill') scale = Math.max(sheet.width / w, sheet.height / h);
  else {
    scale = Math.min(inner.width / w, inner.height / h);
    area = { x: m.left, y: m.top, ...inner };
  }
  return {
    rotate, scale, src, sheetHeight: sheet.height,
    x: Math.round(area.x + (area.width - w * scale) / 2),
    y: Math.round(area.y + (area.height - h * scale) / 2),
  };
}

/** Find the inked part of a page, for narrow paper where white margins waste space. */
async function inkedBox(doc, i) {
  const page = doc.pages[i];
  const k = Math.min(1, 1000 / Math.max(page.width, page.height));
  const w = Math.max(1, Math.round(page.width * k));
  const h = Math.max(1, Math.round(page.height * k));
  const { data } = await doc.draw(i, w, h, 1);
  let [x0, y0, x1, y1] = [w, h, -1, -1];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (data[y * w + x] < 245) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; y1 = y; }
    }
  }
  if (x1 < 0) return null;
  const pad = 2;
  [x0, y0, x1, y1] = [Math.max(0, x0 - pad), Math.max(0, y0 - pad), Math.min(w, x1 + 1 + pad), Math.min(h, y1 + 1 + pad)];
  return { x: x0 / k, y: y0 / k, width: (x1 - x0) / k, height: (y1 - y0) / k };
}

const MAX_RENDER = 30_000;

/** @returns {Promise<import('./open.js').Bitmap>} a full sheet, white where nothing is printed. `pages` is more than one when they share it. */
export async function compose(doc, pages, sheet) {
  const b = sheet.perSheet > 1 && sheet.kind === 'page' ? await tile(doc, pages, sheet) : await place(doc, pages[0], sheet);
  if (sheet.tone) {
    const curve = Uint8Array.from({ length: 256 }, (_, v) => Math.round(255 * (v / 255) ** ({ '-2': 1.9, '-1': 1.4, 1: 0.72, 2: 0.5 }[sheet.tone] ?? 1)));
    for (let k = 0; k < b.data.length; k++) b.data[k] = curve[b.data[k]];
  }
  return b;
}

const GRIDS = { 2: [1, 2], 4: [2, 2], 6: [2, 3], 9: [3, 3] };

/** Several pages on one sheet, in reading order, as large as they'll go. */
async function tile(doc, pages, sheet) {
  const [few, many] = GRIDS[sheet.perSheet];
  const m = Math.max(...Object.values(sheet.margins), Math.round(sheet.dpi * 0.17));
  const gap = Math.round(sheet.dpi * 0.12);
  const { channels } = sheet;
  const fit = (cell, p) => (sheet.scale === 'fill' && p.photo ? Math.max : Math.min)(cell.width / p.width, cell.height / p.height);
  const flip = (p) => ({ ...p, width: p.height, height: p.width });
  const wide = sheet.width > sheet.height;
  const ways = [false, true].map((turned) => {
    // Read the sheet upright, or turned a quarter so its long side runs across.
    const [w, h] = turned ? [sheet.height, sheet.width] : [sheet.width, sheet.height];
    const [cols, rows] = w > h ? [many, few] : [few, many];
    const cell = { width: (w - 2 * m - (cols - 1) * gap) / cols, height: (h - 2 * m - (rows - 1) * gap) / rows };
    const first = doc.pages[pages.find((i) => i !== null) ?? 0];
    return { turned, w, h, cols, cell, scale: Math.min(cell.width / first.width, cell.height / first.height) };
  });
  const way = ways[1].scale > ways[0].scale * 1.01 ? ways[1] : ways[0];
  const canvas = Buffer.alloc(way.w * way.h * channels, 255);
  for (const [n, i] of pages.entries()) {
    if (i === null) continue;
    const page = doc.pages[i];
    // Photos may lie on their side to fill their space. Words stay the right way up.
    const side = page.photo && fit(way.cell, flip(page)) > fit(way.cell, page) * (sheet.scale === 'fill' ? 0 : 1.01) && (page.width > page.height) !== (way.cell.width > way.cell.height);
    const scale = Math.min(fit(way.cell, side ? flip(page) : page), sheet.scale === 'actual' ? sheet.dpi / 72 : Infinity);
    let art = await doc.draw(i, Math.max(1, Math.round(page.width * scale)), Math.max(1, Math.round(page.height * scale)), channels);
    if (side) art = await transform(art, (s) => s.rotate(270));
    const [cw, ch] = [Math.floor(way.cell.width), Math.floor(way.cell.height)];
    const x0 = Math.round(m + (n % way.cols) * (way.cell.width + gap));
    const y0 = Math.round(m + Math.floor(n / way.cols) * (way.cell.height + gap));
    const [w, h] = [Math.min(cw, art.width), Math.min(ch, art.height)];
    const [sx, sy] = [(art.width - w) >> 1, (art.height - h) >> 1];
    const [dx, dy] = [x0 + ((cw - w) >> 1), y0 + ((ch - h) >> 1)];
    for (let y = 0; y < h; y++) art.data.copy(canvas, ((dy + y) * way.w + dx) * channels, ((sy + y) * art.width + sx) * channels, ((sy + y) * art.width + sx + w) * channels);
  }
  const b = { data: canvas, width: way.w, height: way.h, channels };
  return way.turned ? { ...(await transform(b, (s) => s.rotate(270))), rotated: !wide } : b;
}

async function place(doc, i, sheet) {
  const page = doc.pages[i];
  let box = null;
  if (sheet.kind !== 'page' && !page.photo) {
    // A shipping label on a Letter page should fill the label; a label-sized PDF is already right.
    const pageDots = { w: (page.width * sheet.dpi) / 72, h: (page.height * sheet.dpi) / 72 };
    const fits = Math.max(pageDots.w, pageDots.h) <= Math.max(sheet.width, sheet.height) * 1.05;
    if (sheet.kind === 'receipt' || !fits) box = await inkedBox(doc, i);
  }
  const p = plan(page, sheet, { photo: page.photo, box });
  const { channels } = sheet;
  const height = p.sheetHeight;
  const canvas = Buffer.alloc(sheet.width * height * channels, 255);

  const w = Math.min(MAX_RENDER, Math.max(1, Math.round(page.width * p.scale)));
  const h = Math.min(MAX_RENDER, Math.max(1, Math.round(page.height * p.scale)));
  let art = await doc.draw(i, w, h, channels);
  let [cropX, cropY] = [Math.round(p.src.x * p.scale), Math.round(p.src.y * p.scale)];
  let [cropW, cropH] = [Math.min(Math.round(p.src.width * p.scale), w - cropX), Math.min(Math.round(p.src.height * p.scale), h - cropY)];
  if (p.rotate) {
    // Quarter turn anticlockwise: the page's right edge becomes the sheet's top.
    art = await transform(art, (s) => s.rotate(270));
    [cropX, cropY, cropW, cropH] = [cropY, w - cropX - cropW, cropH, cropW];
  }

  const x0 = Math.max(0, p.x);
  const x1 = Math.min(sheet.width, p.x + cropW);
  const y0 = Math.max(0, p.y);
  const y1 = Math.min(height, p.y + cropH);
  for (let y = y0; y < y1 && x1 > x0; y++) {
    const from = ((y - p.y + cropY) * art.width + (x0 - p.x + cropX)) * channels;
    art.data.copy(canvas, (y * sheet.width + x0) * channels, from, from + (x1 - x0) * channels);
  }
  return { data: canvas, width: sheet.width, height, channels, rotated: p.rotate };
}

