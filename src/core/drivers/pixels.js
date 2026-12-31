// Reshape PrintAnything's finished sheets into the dots a driver asks for.
import sharp from 'sharp';
import { toBilevel } from '../encode/bits.js';

/**
 * Cut an area out of a sheet and scale it to an exact number of dots.
 * @param {{x: number, y: number, width: number, height: number}} area in sheet pixels; may reach past the edges
 */
export async function cut(sheet, area, width, height, channels = sheet.channels) {
  const x = Math.round(area.x); const y = Math.round(area.y);
  const w = Math.max(1, Math.round(area.width)); const h = Math.max(1, Math.round(area.height));
  let data = sheet.data;
  const whole = x === 0 && y === 0 && w === sheet.width && h === sheet.height;
  if (!whole) {
    const c = sheet.channels;
    data = Buffer.alloc(w * h * c, 255);
    const x0 = Math.max(0, x); const x1 = Math.min(sheet.width, x + w);
    for (let row = Math.max(0, y); row < Math.min(sheet.height, y + h) && x1 > x0; row++) sheet.data.copy(data, ((row - y) * w + (x0 - x)) * c, (row * sheet.width + x0) * c, (row * sheet.width + x1) * c);
  }
  // A dot or two of rounding isn't worth blurring every edge for.
  if (Math.abs(w - width) <= 2 && Math.abs(h - height) <= 2) {
    if (w !== width || h !== height) data = pad(data, w, h, width, height, sheet.channels);
  } else {
    const { data: scaled } = await sharp(data, { raw: { width: w, height: h, channels: sheet.channels }, limitInputPixels: false }).resize(width, height, { fit: 'fill', kernel: width < w || height < h ? 'lanczos3' : 'cubic' })
      .toColourspace(sheet.channels === 1 ? 'b-w' : 'srgb').raw().toBuffer({ resolveWithObject: true });
    data = scaled;
  }
  return recolor({ data, width, height, channels: sheet.channels }, channels);
}

function pad(data, w, h, width, height, c) {
  const out = Buffer.alloc(width * height * c, 255);
  for (let y = 0; y < Math.min(h, height); y++) data.copy(out, y * width * c, y * w * c, (y * w + Math.min(w, width)) * c);
  return out;
}

export function recolor(b, channels) {
  if (b.channels === channels) return b;
  const n = b.width * b.height;
  const out = Buffer.allocUnsafe(n * channels);
  if (channels === 3) for (let i = 0, o = 0; i < n; i++) { const v = b.data[i]; out[o++] = v; out[o++] = v; out[o++] = v; }
  else for (let i = 0, p = 0; i < n; i++, p += 3) out[i] = (b.data[p] * 77 + b.data[p + 1] * 150 + b.data[p + 2] * 29 + 128) >> 8;
  return { ...b, data: out, channels };
}

/** Quarter turn, clockwise or not. */
export async function turn(b, degrees) {
  const { data, info } = await sharp(b.data, { raw: { width: b.width, height: b.height, channels: b.channels }, limitInputPixels: false }).rotate(degrees).toColourspace(b.channels === 1 ? 'b-w' : 'srgb').raw().toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, channels: b.channels };
}

export const blackDots = (gray, mode = 'screen') => toBilevel(gray, mode);

// One halftone screen per toner, each at its own angle, so that the colors don't beat against each other.
// (a, b) is the step between dots; the pattern repeats every a²+b² pixels.
function screen(a, b) {
  const n = a * a + b * b;
  const spot = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      const u = (a * (x + 0.5) + b * (y + 0.5)) / n; const v = (a * (y + 0.5) - b * (x + 0.5)) / n;
      spot.push([Math.cos(2 * Math.PI * u) + Math.cos(2 * Math.PI * v) + ((x * 7919 + y * 104729) % 997) * 1e-7, y * n + x]);
    }
  }
  spot.sort((p, q) => p[0] - q[0]);
  const t = new Uint8Array(n * n);
  spot.forEach(([, i], rank) => { t[i] = Math.min(254, Math.floor(((rank + 0.5) / spot.length) * 255)); });
  return { n, t };
}
let screens = null;

/** RGB to four one-bit planes [C, M, Y, K]; 1 puts toner down. Grays are printed with black alone. */
export function tonerPlanes({ data, width, height, channels }) {
  screens ??= [screen(5, 2), screen(2, 5), screen(5, 0), screen(4, 4)];
  const stride = Math.ceil(width / 8);
  const planes = [0, 1, 2, 3].map(() => Buffer.alloc(stride * height));
  const [C, M, Y, K] = planes;
  const [sc, sm, sy, sk] = screens;
  for (let y = 0; y < height; y++) {
    const rc = (y % sc.n) * sc.n; const rm = (y % sm.n) * sm.n; const ry = (y % sy.n) * sy.n; const rk = (y % sk.n) * sk.n;
    let p = y * width * channels;
    for (let x = 0; x < width; x++, p += channels) {
      const r = data[p]; const g = channels === 3 ? data[p + 1] : r; const b = channels === 3 ? data[p + 2] : r;
      const light = r > g ? (r > b ? r : b) : g > b ? g : b;
      if (r >= 250 && g >= 250 && b >= 250) continue;
      const at = y * stride + (x >> 3); const bit = 0x80 >> (x & 7);
      // Dark enough to be meant as black: solid, so small text stays sharp.
      if (light < 48 || light <= sk.t[rk + (x % sk.n)]) { K[at] |= bit; if (light < 48) continue; }
      // What color is left once black has taken its share.
      if (r < light && (light - r) * 255 > sc.t[rc + (x % sc.n)] * light) C[at] |= bit;
      if (g < light && (light - g) * 255 > sm.t[rm + (x % sm.n)] * light) M[at] |= bit;
      if (b < light && (light - b) * 255 > sy.t[ry + (x % sy.n)] * light) Y[at] |= bit;
    }
  }
  return { planes, stride, width, height };
}

/** The four planes woven together, C M Y K from the top bit down: two dots to a byte. */
export function weave({ planes, stride, width, height }) {
  const out = Buffer.alloc(((width + 1) >> 1) * height);
  const line = (width + 1) >> 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = y * stride + (x >> 3); const s = 7 - (x & 7);
      const v = (((planes[0][at] >> s) & 1) << 3) | (((planes[1][at] >> s) & 1) << 2) | (((planes[2][at] >> s) & 1) << 1) | ((planes[3][at] >> s) & 1);
      if (v) out[y * line + (x >> 1)] |= x & 1 ? v : v << 4;
    }
  }
  return out;
}

/** Row padding aside, every way a CUPS driver in the catalog asks for color. Returns whole rows of `bytesPerLine`. */
export function toRaster(b, { space, bits, order, bytesPerLine }, mode) {
  const { width, height } = b;
  if (bits === 1 && space === 3) {
    const d = blackDots(recolor(b, 1), mode);
    return stretch(d.data, d.stride, bytesPerLine, height);
  }
  if (bits === 1 && space === 6 && order === 1) { // each row: all cyan, all magenta, all yellow, all black
    const { planes, stride } = tonerPlanes(b);
    const band = bytesPerLine / 4;
    const out = Buffer.alloc(bytesPerLine * height);
    for (let y = 0; y < height; y++) planes.forEach((p, i) => p.copy(out, y * bytesPerLine + i * band, y * stride, y * stride + Math.min(stride, band)));
    return out;
  }
  if (bits !== 8 || order !== 0) throw new Error(`No conversion for color space ${space}, ${bits} bits, order ${order}`);
  const n = width * height;
  if (space === 0 || space === 18) return stretch(recolor(b, 1).data, width, bytesPerLine, height, 255);
  if (space === 3) { const g = recolor(b, 1).data; const k = Buffer.allocUnsafe(n); for (let i = 0; i < n; i++) k[i] = 255 - g[i]; return stretch(k, width, bytesPerLine, height); }
  const rgb = recolor(b, 3).data;
  if (space === 1 || space === 19) return stretch(rgb, width * 3, bytesPerLine, height, 255);
  if (space === 4) { const cmy = Buffer.allocUnsafe(n * 3); for (let i = 0; i < n * 3; i++) cmy[i] = 255 - rgb[i]; return stretch(cmy, width * 3, bytesPerLine, height); }
  if (space === 17) { // RGB with a fourth byte that is 0 where only black ink should be used
    const out = Buffer.allocUnsafe(n * 4);
    for (let i = 0, p = 0, o = 0; i < n; i++, p += 3, o += 4) {
      const black = rgb[p] < 24 && rgb[p + 1] < 24 && rgb[p + 2] < 24;
      out[o] = black ? 0 : rgb[p]; out[o + 1] = black ? 0 : rgb[p + 1]; out[o + 2] = black ? 0 : rgb[p + 2]; out[o + 3] = black ? 0 : 255;
    }
    return stretch(out, width * 4, bytesPerLine, height, 255);
  }
  throw new Error(`No conversion for color space ${space}`);
}

function stretch(data, from, to, height, blank = 0) {
  if (from === to) return data;
  const out = Buffer.alloc(to * height, blank);
  for (let y = 0; y < height; y++) data.copy(out, y * to, y * from, y * from + Math.min(from, to));
  return out;
}
