// Lay a handful of photos on the scanner and get each one back on its own, cut out and straightened.
import sharp from 'sharp';

const LONGEST = 900; // working size; plenty to find edges with

/** Distance of every pixel from the color of the scanner's lid. */
async function contrast(input) {
  const { data, info } = await sharp(input, { limitInputPixels: false }).flatten({ background: '#fff' }).toColourspace('srgb').resize(LONGEST, LONGEST, { fit: 'inside', kernel: 'cubic' }).median(3).raw().toBuffer({ resolveWithObject: true });
  const { width: w, height: h, channels: c } = info;
  const px = (x, y, k) => data[(y * w + x) * c + Math.min(k, c - 1)];
  // The lid is whatever color runs around most of the edge.
  const lid = [0, 1, 2].map((k) => {
    const edge = [];
    for (let x = 0; x < w; x++) edge.push(px(x, 1, k), px(x, h - 2, k));
    for (let y = 0; y < h; y++) edge.push(px(1, y, k), px(w - 2, y, k));
    return edge.sort((a, b) => a - b)[edge.length >> 1];
  });
  // A clean lid lets us notice paler edges; a grubby one needs more care.
  const strays = [];
  for (let x = 0; x < w; x++) for (const y of [1, h - 2]) strays.push(Math.max(...lid.map((v, k) => Math.abs(px(x, y, k) - v))));
  const limit = Math.min(24, Math.max(7, strays.sort((a, b) => a - b)[strays.length >> 1] * 2 + 5));
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) mask[y * w + x] = Math.max(...lid.map((v, k) => Math.abs(px(x, y, k) - v))) > limit ? 1 : 0;
  return { mask, w, h };
}

/** Grow then shrink, so a photo's own pale patches don't split it. */
function close(mask, w, h, r) {
  const pass = (src, want) => {
    const out = new Uint8Array(src);
    for (const [count, length, step, stride] of [[h, w, 1, w], [w, h, w, 1]]) {
      const from = Uint8Array.from(out);
      for (let line = 0; line < count; line++) {
        let last = -Infinity;
        for (let i = 0; i < length; i++) { const p = line * stride + i * step; if (from[p] === want) last = i; else if (i - last <= r) out[p] = want; }
        last = Infinity;
        for (let i = length - 1; i >= 0; i--) { const p = line * stride + i * step; if (from[p] === want) last = i; else if (last - i <= r) out[p] = want; }
      }
    }
    return out;
  };
  return pass(pass(mask, 1), 0);
}

/** Separate patches, each as the outline points of its rows. */
function patches(mask, w, h) {
  const seen = new Uint8Array(w * h);
  const out = [];
  for (let start = 0; start < mask.length; start++) {
    if (!mask[start] || seen[start]) continue;
    const stack = [start];
    seen[start] = 1;
    let area = 0;
    const rows = new Map();
    while (stack.length) {
      const p = stack.pop();
      const [x, y] = [p % w, (p / w) | 0];
      area++;
      const row = rows.get(y);
      if (!row) rows.set(y, [x, x]); else { if (x < row[0]) row[0] = x; if (x > row[1]) row[1] = x; }
      for (const [q, ok] of [[p - 1, x > 0], [p + 1, x < w - 1], [p - w, y > 0], [p + w, y < h - 1]]) if (ok && mask[q] && !seen[q]) { seen[q] = 1; stack.push(q); }
    }
    out.push({ area, points: [...rows].flatMap(([y, [a, b]]) => [[a, y], [b + 1, y], [a, y + 1], [b + 1, y + 1]]) });
  }
  return out;
}

function hull(points) {
  const p = points.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list) => {
    const out = [];
    for (const q of list) {
      while (out.length > 1 && (out.at(-1)[0] - out.at(-2)[0]) * (q[1] - out.at(-2)[1]) - (out.at(-1)[1] - out.at(-2)[1]) * (q[0] - out.at(-2)[0]) <= 0) out.pop();
      out.push(q);
    }
    return out.slice(0, -1);
  };
  return [...half(p), ...half(p.reverse())];
}

/** The smallest rectangle around a shape: {cx, cy, width, height, angle}, with the angle within an eighth of a turn. */
function tightBox(points) {
  const h = hull(points);
  let best = null;
  for (let i = 0; i < h.length; i++) {
    const [a, b] = [h[i], h[(i + 1) % h.length]];
    let angle = Math.atan2(b[1] - a[1], b[0] - a[0]);
    angle -= Math.round(angle / (Math.PI / 2)) * (Math.PI / 2);
    const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
    const u = h.map(([x, y]) => x * cos + y * sin);
    const v = h.map(([x, y]) => y * cos - x * sin);
    const [u0, u1, v0, v1] = [Math.min(...u), Math.max(...u), Math.min(...v), Math.max(...v)];
    const size = (u1 - u0) * (v1 - v0);
    if (best && size >= best.size) continue;
    const [cu, cv] = [(u0 + u1) / 2, (v0 + v1) / 2];
    best = { size, width: u1 - u0, height: v1 - v0, angle, cx: cu * cos - cv * sin, cy: cu * sin + cv * cos };
  }
  return best;
}

/**
 * @param {Buffer|string} input a scan of the whole glass
 * @returns {Promise<Buffer[]>} one JPEG per photo, in reading order; empty if nothing stood out
 */
export async function separatePhotos(input, dpi) {
  const { mask, w, h } = await contrast(input);
  const meta = await sharp(input, { limitInputPixels: false }).metadata();
  const k = meta.width / w;
  const inch = dpi / k; // in working pixels
  const boxes = patches(close(mask, w, h, Math.max(2, Math.round(inch * 0.06))), w, h)
    // Smaller than a stamp is dust; a real photo mostly fills its own rectangle.
    .map((p) => ({ ...tightBox(p.points), area: p.area })).filter((b) => Math.min(b.width, b.height) > inch * 0.7 && b.area > b.size * 0.6);
  if (!boxes.length) return [];
  boxes.sort((a, b) => (Math.abs(a.cy - b.cy) < Math.min(a.height, b.height) / 2 ? a.cx - b.cx : a.cy - b.cy));
  const out = [];
  for (const b of boxes) {
    const reach = (Math.abs(Math.cos(b.angle)) * b.width + Math.abs(Math.sin(b.angle)) * b.height) / 2 + 2;
    const drop = (Math.abs(Math.sin(b.angle)) * b.width + Math.abs(Math.cos(b.angle)) * b.height) / 2 + 2;
    const left = Math.max(0, Math.floor((b.cx - reach) * k));
    const top = Math.max(0, Math.floor((b.cy - drop) * k));
    const width = Math.min(meta.width, Math.ceil((b.cx + reach) * k)) - left;
    const height = Math.min(meta.height, Math.ceil((b.cy + drop) * k)) - top;
    let piece = sharp(input, { limitInputPixels: false }).extract({ left, top, width, height });
    let [cx, cy] = [b.cx * k - left, b.cy * k - top];
    let size = { width, height };
    const turned = Math.abs(b.angle) > 0.003; // a sixth of a degree
    if (turned) {
      const { data, info } = await piece.toColourspace('srgb').rotate((-b.angle * 180) / Math.PI, { background: '#fff' }).png({ compressionLevel: 1 }).toBuffer({ resolveWithObject: true });
      const [dx, dy] = [cx - width / 2, cy - height / 2];
      const [cos, sin] = [Math.cos(b.angle), Math.sin(b.angle)];
      cx = info.width / 2 + dx * cos + dy * sin;
      cy = info.height / 2 + dy * cos - dx * sin;
      piece = sharp(data, { limitInputPixels: false });
      size = info;
    }
    // Come in a hair, so no sliver of lid shows.
    const trim = Math.max(1, Math.round(dpi * 0.012));
    const box = { left: Math.max(0, Math.round(cx - (b.width * k) / 2) + trim), top: Math.max(0, Math.round(cy - (b.height * k) / 2) + trim) };
    box.width = Math.min(size.width - box.left, Math.round(b.width * k) - 2 * trim);
    box.height = Math.min(size.height - box.top, Math.round(b.height * k) - 2 * trim);
    if (turned) piece = piece.extract(box); else piece = sharp(input, { limitInputPixels: false }).extract({ left: left + box.left, top: top + box.top, width: box.width, height: box.height });
    out.push(await piece.jpeg({ quality: 95, chromaSubsampling: '4:4:4' }).withMetadata({ density: dpi }).toBuffer());
  }
  return out;
}
