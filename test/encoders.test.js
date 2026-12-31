import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compose } from '../src/core/document/layout.js';
import { produce } from '../src/core/document/job.js';
import { openDocument } from '../src/core/document/open.js';
import { resolveJob, sheetFor } from '../src/core/document/settings.js';
import { packBytes, packRows, packedBound, unpackRows } from '../src/core/encode/bits.js';
import { collect, difference, gpcl, officeCaps, samplePdf, which } from './helpers.js';

const encode = async (doc, settings, caps, language) => Buffer.concat(await collect(produce(doc, settings, caps, language), (p) => p.chunk));
const intended = (doc, page, settings, caps) => compose(doc, [page], sheetFor(resolveJob(settings, caps), caps));

test('row packing survives a round trip on awkward data', () => {
  for (const channels of [1, 3]) {
    for (const width of [1, 2, 127, 128, 129, 300]) {
      const height = 40;
      const data = Buffer.alloc(width * height * channels);
      let seed = width * 7 + channels;
      const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8;
      for (let i = 0; i < data.length; i++) data[i] = rand() % 3 === 0 ? rand() & 255 : 255;
      data.fill(255, 5 * width * channels, 12 * width * channels);
      for (const white of [true, false]) {
        const packed = Buffer.concat([...packRows({ data, width, height, channels }, white)]);
        const page = { width, height, bytesPerPixel: channels };
        const back = unpackRows(packed, 0, page, white);
        assert.ok(back.data.equals(data), `${width}px × ${channels}, white=${white}`);
        assert.equal(back.pos, packed.length);
        assert.equal(unpackRows(packed, 0, page, white, true).pos, packed.length);
      }
    }
  }
});

test('PackBits never exceeds its bound and decodes back', () => {
  for (let n = 1; n < 700; n += 37) {
    const src = Buffer.from(Array.from({ length: n }, (_, i) => ((i * 31) % 7 < 3 ? 9 : (i * 17) & 255)));
    const out = Buffer.alloc(packedBound(n) + 8);
    const end = packBytes(src, 0, n, out, 0);
    assert.ok(end <= packedBound(n));
    const back = [];
    for (let i = 0; i < end;) { const c = out[i++]; if (c < 128) { for (let k = 0; k <= c; k++) back.push(out[i++]); } else { for (let k = 0; k < 257 - c; k++) back.push(out[i]); i++; } }
    assert.deepEqual(Buffer.from(back), src);
  }
});

for (const [language, type] of [['urf', 'urf'], ['pwg', 'pwg'], ['pdf', 'pdf']]) {
  test(`${language} output reads back as the intended pages`, async () => {
    const doc = await openDocument({ type: 'pdf', bytes: samplePdf({ pages: 2 }) });
    const bytes = await encode(doc, {}, officeCaps, language);
    const back = await openDocument({ type, bytes });
    assert.equal(back.pages.length, 2);
    for (const i of [0, 1]) {
      const want = await intended(doc, i, {}, officeCaps);
      const got = await back.draw(i, want.width, want.height, 3);
      assert.ok((await difference(want, got)).mean < 0.6);
    }
  });
}

// Independent interpreters: these are the same engines many printers license.
const outside = [
  ['postscript', which('gs'), ['-sDEVICE=png16m', '-r150', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-q']],
  ['pdf', which('gs'), ['-sDEVICE=png16m', '-r150', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-q']],
  ['pcl5', gpcl, ['-sDEVICE=png16m', '-r150', '-dNOPAUSE', '-dBATCH']],
  ['pclxl', gpcl, ['-sDEVICE=png16m', '-r150', '-dNOPAUSE', '-dBATCH']],
];
for (const [language, program, args] of outside) {
  for (const color of [true, false]) {
    for (const media of ['na_letter_8.5x11in', 'iso_a4_210x297mm']) {
      test(`${language} (${color ? 'colour' : 'mono'}, ${media.slice(0, 9)}) is understood by an independent interpreter`, { skip: !program && 'interpreter not installed' }, async () => {
        const a4 = media.startsWith('iso');
        const doc = await openDocument({ type: 'pdf', bytes: samplePdf({ pages: 2, ...(a4 ? { width: 595, height: 842 } : {}) }) });
        const settings = { color, media, duplex: 'long' };
        const caps = { ...officeCaps, pjl: true };
        const dir = mkdtempSync(join(tmpdir(), 'printanything-test-'));
        writeFileSync(join(dir, 'job'), await encode(doc, settings, caps, language));
        execFileSync(program, [...args, `-sOutputFile=${join(dir, 'p%d.png')}`, join(dir, 'job')], { stdio: ['ignore', 'pipe', 'pipe'] });
        assert.equal(readdirSync(dir).filter((f) => f.endsWith('.png')).length, 2, 'page count');
        for (const i of [0, 1]) {
          const d = await difference(await intended(doc, i, settings, caps), readFileSync(join(dir, `p${i + 1}.png`)));
          assert.ok(d.mean < 2.5, `page ${i + 1} differs by ${d.mean.toFixed(2)} in ${dir}`);
        }
      });
    }
  }
}
