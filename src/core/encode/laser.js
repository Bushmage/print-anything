// The classic office languages: PCL 5, PCL XL (PCL 6) and PostScript.
import { packBytes, packedBound, toBilevel, rowIsBlank } from './bits.js';
import { toPoints } from '../media.js';

const UEL = '\x1b%-12345X';
const pjl = (language) => `${UEL}@PJL\r\n@PJL ENTER LANGUAGE=${language}\r\n`;

/** Printers differ slightly in how they round a size, so match by dimensions. */
function sizeCode(table, media, fallback) {
  for (const [w, h, code] of table) if (Math.abs(w - media.width) < 150 && Math.abs(h - media.height) < 150) return code;
  return fallback;
}

const PCL_SIZES = [
  [21590, 27940, 2], [21000, 29700, 26], [21590, 35560, 3], [27940, 43180, 6], [29700, 42000, 27], [14800, 21000, 25],
  [18415, 26670, 1], [10500, 14800, 24], [10478, 24130, 81], [11000, 22000, 90], [10160, 15240, 74],
];

export async function* pcl5(pages, job) {
  yield Buffer.from(pjl('PCL'), 'latin1');
  const code = sizeCode(PCL_SIZES, job.media, 101);
  const duplex = { off: 0, long: 1, short: 2 }[job.duplex];
  const colour = job.channels === 3;
  yield Buffer.from(`\x1bE\x1b&l${duplex}S\x1b&l${code}a0o0E\x1b*t${job.dpi}R\x1b&u${job.dpi}D`, 'latin1');

  // PCL measures from a "logical page" inset from the paper's left edge, so shift
  // our full-sheet image left by the same amount to land where it should.
  const iso = job.media.name.startsWith('iso_') || job.media.name.startsWith('om_');
  const inset = Math.round(((iso ? 71 : 75) / 300) * job.dpi);

  for await (const page of pages) {
    const cols = page.width - inset * 2;
    const raster = (y) => `\x1b*p0x${y}Y\x1b*r0f${cols}s1A\x1b*b2M`;
    yield Buffer.from(`${colour ? '\x1b*v6W\x00\x03\x00\x08\x08\x08' : ''}${raster(0)}`, 'latin1');
    const image = colour ? { data: page.data, stride: page.width * 3 } : toBilevel(cropColumns(page, inset, cols), 'screen');
    const from = colour ? inset * 3 : 0;
    const length = colour ? cols * 3 : image.stride;
    const blank = colour ? 255 : 0;
    let out = Buffer.allocUnsafe(1 << 18);
    let pos = 0;
    let skipped = 0;
    for (let y = 0; y < page.height; y++) {
      const start = y * image.stride + from;
      if (rowIsBlank(image.data, start, start + length, blank)) { skipped++; continue; }
      if (pos + packedBound(length) + 64 > out.length) {
        yield out.subarray(0, pos);
        out = Buffer.allocUnsafe(Math.max(1 << 18, packedBound(length) * 4 + 256));
        pos = 0;
      }
      if (skipped) {
        // Skipped rows are filled with zeros: white in 1-bit, but solid black in RGB.
        // In colour, end the image and start a new one further down instead.
        pos += out.write(colour ? `\x1b*rC${raster(y)}` : `\x1b*b${skipped}Y`, pos, 'latin1');
        skipped = 0;
      }
      let end = start + length;
      while (end > start && image.data[end - 1] === blank && !colour) end--;
      // Row length must be written before the data, so pack past a reserved gap first.
      const gap = 16;
      const packed = packBytes(image.data, start, end, out, pos + gap) - pos - gap;
      const head = `\x1b*b${packed}W`;
      out.copyWithin(pos + head.length, pos + gap, pos + gap + packed);
      out.write(head, pos, 'latin1');
      pos += head.length + packed;
    }
    yield out.subarray(0, pos);
    yield Buffer.from('\x1b*rC\f', 'latin1');
  }
  yield Buffer.from(`\x1bE${UEL}`, 'latin1');
}

function cropColumns({ data, width, height }, left, cols) {
  const out = Buffer.allocUnsafe(cols * height);
  for (let y = 0; y < height; y++) data.copy(out, y * cols, y * width + left, y * width + left + cols);
  return { data: out, width: cols, height };
}

const XL_SIZES = [
  [21590, 27940, 0], [21590, 35560, 1], [21000, 29700, 2], [18415, 26670, 3], [27940, 43180, 4], [29700, 42000, 5],
  [10478, 24130, 6], [11000, 22000, 9], [14800, 21000, 16], [10500, 14800, 17],
];

/** PCL XL is a binary token stream: typed attributes, then the operator that uses them. */
const xl = {
  u8: (id, v) => Buffer.from([0xc0, v, 0xf8, id]),
  u16: (id, v) => Buffer.from([0xc1, v & 255, v >> 8, 0xf8, id]),
  xy: (id, x, y) => Buffer.from([0xd1, x & 255, x >> 8, y & 255, y >> 8, 0xf8, id]),
  realXy: (id, x, y) => { const b = Buffer.alloc(11); b[0] = 0xd5; b.writeFloatLE(x, 1); b.writeFloatLE(y, 5); b[9] = 0xf8; b[10] = id; return b; },
  op: (code) => Buffer.from([code]),
};

export async function* pclxl(pages, job) {
  yield Buffer.from(`${pjl('PCLXL')}) HP-PCL XL;2;0;PrintAnything\n`, 'latin1');
  yield Buffer.concat([
    xl.xy(0x89, job.dpi, job.dpi), xl.u8(0x86, 0), xl.u8(0x8f, 0), xl.op(0x41), // BeginSession, in inches
    xl.u8(0x88, 0), xl.u8(0x82, 1), xl.op(0x48), // OpenDataSource
  ]);
  const code = sizeCode(XL_SIZES, job.media, null);
  let index = 0;
  for await (const page of pages) {
    const size = code === null
      ? [xl.realXy(0x2f, job.media.width / 2540, job.media.height / 2540), xl.u8(0x30, 0)] // CustomMediaSize, inches
      : [xl.u8(0x25, code)];
    const sides = job.duplex === 'off' ? [xl.u8(0x34, 0)] : [xl.u8(0x35, job.duplex === 'long' ? 1 : 0), xl.u8(0x36, index % 2)];
    yield Buffer.concat([
      xl.u8(0x28, 0), ...size, ...sides, xl.op(0x43), // BeginPage
      xl.u8(0x03, page.channels === 1 ? 1 : 2), xl.op(0x6a), // SetColorSpace
      xl.xy(0x4c, 0, 0), xl.op(0x6b), // SetCursor
      xl.u8(0x62, 2), xl.u8(0x64, 0), xl.u16(0x6c, page.width), xl.u16(0x6b, page.height), xl.xy(0x67, page.width, page.height), xl.op(0xb0), // BeginImage
    ]);
    const bytes = page.width * page.channels;
    const padded = Math.ceil(bytes / 4) * 4;
    const band = 64;
    const row = Buffer.alloc(padded);
    for (let y = 0; y < page.height; y += band) {
      const rows = Math.min(band, page.height - y);
      const packed = Buffer.allocUnsafe(packedBound(padded) * rows);
      let pos = 0;
      for (let r = 0; r < rows; r++) {
        page.data.copy(row, 0, (y + r) * bytes, (y + r + 1) * bytes);
        pos = packBytes(row, 0, padded, packed, pos);
      }
      const length = Buffer.alloc(5);
      length[0] = 0xfa;
      length.writeUInt32LE(pos, 1);
      yield Buffer.concat([xl.u16(0x6d, y), xl.u16(0x63, rows), xl.u8(0x65, 1), xl.op(0xb1), length, packed.subarray(0, pos)]); // ReadImage
    }
    yield Buffer.concat([xl.op(0xb2), xl.op(0x44)]); // EndImage, EndPage
    index++;
  }
  yield Buffer.concat([xl.op(0x49), xl.op(0x42), Buffer.from(UEL, 'latin1')]);
}

export async function* postscript(pages, job) {
  const w = toPoints(job.media.width);
  const h = toPoints(job.media.height);
  const n = (v) => v.toFixed(2);
  if (job.pjl) yield Buffer.from(pjl('POSTSCRIPT'), 'latin1');
  yield Buffer.from([
    '%!PS-Adobe-3.0', '%%Creator: PrintAnything', '%%LanguageLevel: 2', `%%Pages: ${job.totalPages}`, `%%BoundingBox: 0 0 ${Math.ceil(w)} ${Math.ceil(h)}`, '%%EndComments', '%%BeginSetup',
    // Each request on its own, so a printer that lacks one still honours the other.
    `mark {<< /PageSize [${n(w)} ${n(h)}] /ImagingBBox null >> setpagedevice} stopped cleartomark`,
    `mark {<< /Duplex ${job.duplex !== 'off'} /Tumble ${job.duplex === 'short'} >> setpagedevice} stopped cleartomark`,
    '%%EndSetup', '',
  ].join('\n'), 'latin1');
  let index = 0;
  for await (const page of pages) {
    index++;
    const gray = page.channels === 1;
    yield Buffer.from([
      `%%Page: ${index} ${index}`, 'gsave', `${n(w)} ${n(h)} scale`, `/Device${gray ? 'Gray' : 'RGB'} setcolorspace`,
      `<< /ImageType 1 /Width ${page.width} /Height ${page.height} /BitsPerComponent 8 /Decode [${gray ? '0 1' : '0 1 0 1 0 1'}]`,
      `/ImageMatrix [${page.width} 0 0 ${-page.height} 0 ${page.height}]`,
      '/DataSource currentfile /ASCII85Decode filter /RunLengthDecode filter >> image', '',
    ].join('\n'), 'latin1');
    const stride = page.width * page.channels;
    const a85 = new Ascii85();
    const band = Math.max(1, Math.floor((1 << 18) / stride));
    const packed = Buffer.allocUnsafe(packedBound(stride) * band + 1);
    for (let y = 0; y < page.height; y += band) {
      let pos = 0;
      for (let r = y; r < Math.min(page.height, y + band); r++) pos = packBytes(page.data, r * stride, (r + 1) * stride, packed, pos);
      yield a85.push(packed.subarray(0, pos));
    }
    yield a85.finish();
    yield Buffer.from('\ngrestore showpage\n', 'latin1');
  }
  yield Buffer.from(`%%EOF\n${job.pjl ? UEL : ''}`, 'latin1');
}

/** Streaming ASCII85, so the data survives any serial or parallel link. */
class Ascii85 {
  #held = Buffer.alloc(0);
  #column = 0;

  push(chunk) {
    const src = this.#held.length ? Buffer.concat([this.#held, chunk]) : chunk;
    const whole = src.length - (src.length % 4);
    const out = Buffer.allocUnsafe(Math.ceil((whole / 4) * 5 * (76 / 75)) + 8);
    let pos = 0;
    let column = this.#column;
    for (let i = 0; i < whole; i += 4) {
      let v = ((src[i] << 24) | (src[i + 1] << 16) | (src[i + 2] << 8) | src[i + 3]) >>> 0;
      if (v === 0) {
        out[pos++] = 122; // 'z'
        column++;
      } else {
        for (let k = 4; k >= 0; k--) { out[pos + k] = 33 + (v % 85); v = Math.floor(v / 85); }
        pos += 5;
        column += 5;
      }
      if (column >= 75) { out[pos++] = 10; column = 0; }
    }
    this.#column = column;
    this.#held = Buffer.from(src.subarray(whole));
    return out.subarray(0, pos);
  }

  finish() {
    // RunLength end-of-data marker, then the padded tail.
    const tail = this.push(Buffer.from([128]));
    let last = '';
    const n = this.#held.length;
    if (n) {
      let v = Buffer.concat([this.#held, Buffer.alloc(4 - n)]).readUInt32BE(0);
      const chars = [];
      for (let k = 0; k < 5; k++) { chars.unshift(String.fromCharCode(33 + (v % 85))); v = Math.floor(v / 85); }
      last = chars.slice(0, n + 1).join('');
    }
    return Buffer.concat([tail, Buffer.from(`${last}~>`, 'latin1')]);
  }
}
