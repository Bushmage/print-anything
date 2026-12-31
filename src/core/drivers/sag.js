// Sagem's SAG-GDI, for the Ricoh Aficio SP 1000S and SP 1100S. A port of rastertosag-gdi by palz (GPL).
const PAPERS = { A4: [0x129a, 0x1a7a, 0], A5: [0x0ce2, 0x1276, 4], A6: [0x08e9, 0x0cbe, 14], Letter: [0x1324, 0x18dc, 1], Legal: [0x1324, 0x1fe4, 2], B5: [0x1006, 0x16cc, 5], B6: [0x0b14, 0x0fe2, 13], Monarch: [0x0850, 0x10a8, 8] };
const three = (a) => { const b = Buffer.alloc(6); b.writeUInt16BE(a, 0); return b; };

/** @param {AsyncIterable<{data: Buffer, stride: number, width: number, height: number}>} pages one bit per dot, 1 is black */
export async function* sagGdi(pages, { size, mediaType = 0, mediaPosition = 0 }) {
  const [width, height, index] = PAPERS[size] ?? PAPERS.A4;
  const head = Buffer.alloc(86);
  head.write(') SAG-GDI RL;0;0;Comment Copyright Sagem Communication 2005. Version 1.0.0.0', 0, 'latin1');
  head[76] = 0x0d; head[77] = 0x0a;
  head.writeUInt16BE(0x1000, 78); head.writeUInt16BE(0x0200, 80);
  yield head;
  for await (const page of pages) {
    yield pageHead(mediaPosition, width, height, index, mediaType);
    const out = [];
    let block = Buffer.alloc(255);
    let used = 0;
    const flush = () => { const h = Buffer.alloc(6); h.writeUInt16LE(0x0012, 0); h.writeUInt16LE(used, 2); out.push(h, block.subarray(0, used)); block = Buffer.alloc(255); used = 0; };
    const run = (black, n) => {
      if (n <= 0) return;
      const long = Math.trunc(n / 64);
      const need = long ? 2 : 1;
      if (used + need > 255) flush();
      block[used++] = (long ? 0x80 : 0) | (black ? 0x40 : 0) | (n % 64);
      if (long) block[used++] = long;
    };
    const w = Math.min(page.width, width);
    for (let y = 0; y < height; y++) {
      if (y >= page.height) { run(0, width); continue; }
      const row = y * page.stride;
      const dot = (x) => (page.data[row + (x >> 3)] >> (7 - (x & 7))) & 1;
      let color = dot(0); let from = 0;
      for (let x = 1; x < w; x++) { const c = dot(x); if (c !== color) { run(color, x - from); color = c; from = x; } }
      run(color, w - from);
      run(0, width - w);
    }
    flush();
    yield Buffer.concat(out);
    yield three(0x1300);
  }
  yield three(0x1400);
}

function pageHead(position, width, height, index, type) {
  const b = Buffer.alloc(21); // <II4H2B3B>, packed
  b.writeUInt32LE(0x000f0011, 0); b.writeUInt32LE(position, 4);
  b.writeUInt16LE(0x0404, 8); b.writeUInt16LE(0, 10); b.writeUInt16LE(width, 12); b.writeUInt16LE(height, 14);
  b[16] = index; b[17] = type; b[18] = 1; b[19] = 0; b[20] = 0;
  return b;
}
