// Shared pixel plumbing for the encoders.

/**
 * PWG / Apple raster row coding: a repeat count for identical rows, then
 * PackBits counted in whole pixels. The two formats share it exactly, apart
 * from 0x80, which Apple defines as "white to the end of the line".
 */
export function* packRows({ data, width, height, channels }, whiteFill) {
  const stride = width * channels;
  const worst = 2 + stride + Math.ceil(width / 128) + 1;
  let out = Buffer.allocUnsafe(Math.max(1 << 18, worst * 2));
  let pos = 0;
  for (let y = 0; y < height;) {
    const start = y * stride;
    let repeat = 1;
    while (repeat < 256 && y + repeat < height && data.compare(data, start, start + stride, start + repeat * stride, start + (repeat + 1) * stride) === 0) repeat++;
    if (pos + worst > out.length) {
      yield out.subarray(0, pos);
      out = Buffer.allocUnsafe(out.length);
      pos = 0;
    }
    out[pos++] = repeat - 1;
    pos = channels === 1 ? packRow1(data, start, width, out, pos, whiteFill) : packRow3(data, start, width, out, pos, whiteFill);
    y += repeat;
  }
  if (pos) yield out.subarray(0, pos);
}

function packRow1(src, start, width, out, pos, whiteFill) {
  let end = start + width;
  if (whiteFill) while (end > start && src[end - 1] === 255) end--;
  let i = start;
  while (i < end) {
    const v = src[i];
    let n = 1;
    while (n < 128 && i + n < end && src[i + n] === v) n++;
    if (n > 1 || i + 1 >= end) {
      out[pos++] = n - 1;
      out[pos++] = v;
      i += n;
    } else {
      while (n < 128 && i + n < end && (i + n + 1 >= end || src[i + n] !== src[i + n + 1])) n++;
      if (n === 1) { out[pos++] = 0; } else { out[pos++] = 257 - n; }
      for (let k = 0; k < n; k++) out[pos++] = src[i + k];
      i += n;
    }
  }
  if (end < start + width) out[pos++] = 128;
  return pos;
}

function packRow3(src, start, width, out, pos, whiteFill) {
  let end = start + width * 3;
  const full = end;
  if (whiteFill) while (end > start && src[end - 1] === 255 && src[end - 2] === 255 && src[end - 3] === 255) end -= 3;
  const same = (a, b) => src[a] === src[b] && src[a + 1] === src[b + 1] && src[a + 2] === src[b + 2];
  let i = start;
  while (i < end) {
    let n = 1;
    while (n < 128 && i + n * 3 < end && same(i, i + n * 3)) n++;
    if (n > 1 || i + 3 >= end) {
      out[pos++] = n - 1;
      out[pos++] = src[i]; out[pos++] = src[i + 1]; out[pos++] = src[i + 2];
      i += n * 3;
    } else {
      while (n < 128 && i + n * 3 < end && (i + n * 3 + 3 >= end || !same(i + n * 3, i + n * 3 + 3))) n++;
      out[pos++] = n === 1 ? 0 : 257 - n;
      const stop = i + n * 3;
      while (i < stop) out[pos++] = src[i++];
    }
  }
  if (end < full) out[pos++] = 128;
  return pos;
}

/** Decode the same row coding. With `scan`, only find where the page ends. */
export function unpackRows(buf, pos, { width, height, bytesPerPixel }, whiteFill, scan = false) {
  const stride = width * bytesPerPixel;
  const data = scan ? null : Buffer.alloc(stride * height, 255);
  let y = 0;
  const check = (n) => { if (pos + n > buf.length) throw new Error('The print data ended early'); };
  while (y < height) {
    check(1);
    const repeat = buf[pos++] + 1;
    const row = y * stride;
    let x = 0;
    while (x < stride) {
      check(1);
      const c = buf[pos++];
      if (c === 128 && whiteFill) break;
      if (c < 128) {
        const n = Math.min((c + 1) * bytesPerPixel, stride - x);
        check(bytesPerPixel);
        if (data) for (let k = 0; k < n; k++) data[row + x + k] = buf[pos + (k % bytesPerPixel)];
        pos += bytesPerPixel;
        x += n;
      } else {
        const n = (257 - c) * bytesPerPixel;
        check(n);
        if (data) buf.copy(data, row + x, pos, pos + Math.min(n, stride - x));
        pos += n;
        x += n;
      }
    }
    if (data) for (let r = 1; r < repeat && y + r < height; r++) data.copyWithin(row + r * stride, row, row + stride);
    y += repeat;
  }
  return { data, pos };
}

/** Byte-wise PackBits, as used by PCL, PCL XL and PostScript RunLength. Returns the new write position. */
export function packBytes(src, start, end, out, pos) {
  let i = start;
  while (i < end) {
    const v = src[i];
    let n = 1;
    while (n < 128 && i + n < end && src[i + n] === v) n++;
    if (n > 2) {
      out[pos++] = 257 - n;
      out[pos++] = v;
      i += n;
      continue;
    }
    const from = i;
    i += n;
    while (i < end && i - from < 128) {
      if (i + 2 < end && src[i] === src[i + 1] && src[i] === src[i + 2]) break;
      i++;
    }
    out[pos++] = i - from - 1;
    for (let k = from; k < i; k++) out[pos++] = src[k];
  }
  return pos;
}
export const packedBound = (n) => n + Math.ceil(n / 128) + 1;

// 8×8 clustered-dot screen at 45°. Laser toner can't hold single isolated dots, so
// growing clusters print smoother greys than error diffusion does.
const SCREEN = (() => {
  const spot = [];
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) spot.push([Math.cos(((x + 0.5) * Math.PI) / 4) + Math.cos(((y + 0.5) * Math.PI) / 4) + (x * 8 + y) * 1e-6, y * 8 + x]);
  spot.sort((a, b) => a[0] - b[0]);
  const t = new Uint8Array(64);
  spot.forEach(([, i], rank) => { t[i] = Math.round(((rank + 0.5) / 64) * 255); });
  return t;
})();

/** 8-bit grey to 1-bit, 1 = black. `mode` is 'screen' for lasers, 'diffuse' for thermal heads. */
export function toBilevel({ data, width, height }, mode) {
  const stride = Math.ceil(width / 8);
  const out = Buffer.alloc(stride * height);
  if (mode === 'screen') {
    for (let y = 0; y < height; y++) {
      const src = y * width;
      const dst = y * stride;
      const row = (y & 7) * 8;
      for (let x = 0; x < width; x++) {
        const v = data[src + x];
        if (v < 250 && (v < 48 || v < SCREEN[row + (x & 7)])) out[dst + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
    return { data: out, stride, width, height };
  }
  let line = new Float32Array(width + 2);
  let next = new Float32Array(width + 2);
  for (let y = 0; y < height; y++) {
    const src = y * width;
    const dst = y * stride;
    next.fill(0);
    for (let x = 0; x < width; x++) {
      const v = data[src + x] + line[x + 1];
      const black = v < 128;
      if (black) out[dst + (x >> 3)] |= 0x80 >> (x & 7);
      const e = (black ? v : v - 255) / 16;
      line[x + 2] += e * 7;
      next[x] += e * 3;
      next[x + 1] += e * 5;
      next[x + 2] += e;
    }
    [line, next] = [next, line];
  }
  return { data: out, stride, width, height };
}

export function rowIsBlank(buf, start, end, blank = 0) {
  for (let i = start; i < end; i++) if (buf[i] !== blank) return false;
  return true;
}
