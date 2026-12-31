// Receipt and label printers. All of them take a 1-bit image; only the wrapping differs.
import { toBilevel, rowIsBlank } from './bits.js';

const ascii = (s) => Buffer.from(s, 'latin1');
const invert = (b) => { const out = Buffer.allocUnsafe(b.length); for (let i = 0; i < b.length; i++) out[i] = ~b[i]; return out; };

export async function* escpos(pages, job) {
  yield Buffer.from([0x1b, 0x40]); // reset
  for await (const page of pages) {
    const bits = toBilevel(page, 'diffuse');
    const band = 128; // small bands: cheap printers have tiny buffers
    for (let y = 0; y < bits.height; y += band) {
      const rows = Math.min(band, bits.height - y);
      yield Buffer.concat([
        Buffer.from([0x1d, 0x76, 0x30, 0, bits.stride & 255, bits.stride >> 8, rows & 255, rows >> 8]),
        bits.data.subarray(y * bits.stride, (y + rows) * bits.stride),
      ]);
    }
    yield Buffer.from([0x1b, 0x64, 4, 0x1d, 0x56, 66, 0]); // feed past the cutter, cut
  }
}

export async function* zpl(pages) {
  for await (const page of pages) {
    const bits = toBilevel(page, 'diffuse');
    const total = bits.stride * bits.height;
    yield ascii(`^XA^PW${bits.width}^LL${bits.height}^LH0,0^FO0,0^GFA,${total},${total},${bits.stride},`);
    const lines = [];
    let previous = null;
    for (let y = 0; y < bits.height; y++) {
      const start = y * bits.stride;
      let line;
      if (rowIsBlank(bits.data, start, start + bits.stride)) line = ',';
      else {
        const hex = bits.data.toString('hex', start, start + bits.stride).toUpperCase().replace(/0+$/, '');
        // "," fills the rest of the row with white; a full row needs no terminator.
        line = hex.length < bits.stride * 2 ? `${hex.length % 2 ? `${hex}0` : hex}` : hex;
        if (line.length < bits.stride * 2) line += ',';
      }
      lines.push(y > 0 && line === previous ? ':' : line); // ":" repeats the row above
      previous = line;
    }
    yield ascii(lines.join(''));
    yield ascii('^FS^PQ1^XZ\n');
  }
}

export async function* tspl(pages, job) {
  const mm = (v) => (v / 100).toFixed(1).replace(/\.0$/, '');
  yield ascii(`SIZE ${mm(job.media.width)} mm,${mm(job.media.height)} mm\r\nDIRECTION 0\r\nREFERENCE 0,0\r\n`);
  for await (const page of pages) {
    const bits = toBilevel(page, 'diffuse');
    yield ascii(`CLS\r\nBITMAP 0,0,${bits.stride},${bits.height},0,`);
    yield invert(bits.data); // here a 0 bit is black
    yield ascii('\r\nPRINT 1,1\r\n');
  }
}

export async function* epl(pages, job) {
  const gap = Math.round(job.dpi / 8);
  for await (const page of pages) {
    const bits = toBilevel(page, 'diffuse');
    yield ascii(`\nN\nq${bits.width}\nQ${bits.height},${gap}\nGW0,0,${bits.stride},${bits.height},`);
    yield invert(bits.data);
    yield ascii('\nP1\n');
  }
}
