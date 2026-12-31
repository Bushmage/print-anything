import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import { choreData } from '../src/core/care.js';
import { openDocument } from '../src/core/document/open.js';
import { sheetsOf } from '../src/core/document/job.js';
import { resolveJob } from '../src/core/document/settings.js';
import { paperFor } from '../src/core/drivers/choose.js';
import { Engine } from '../src/core/engine.js';
import { OP } from '../src/core/ipp/codec.js';
import { fakePrinter } from './fake-printer.js';
import { fakeEscl, fakeWsd, sheet } from './fake-scanner.js';
import { officeCaps, samplePdf } from './helpers.js';

const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });
const tmp = () => mkdtempSync(join(tmpdir(), 'printanything-test-'));

async function engine() {
  const e = new Engine({ dataDir: tmp(), discovery: false });
  await e.start();
  cleanup.push(() => e.stop());
  e.docs = [];
  e.on('document', (d) => e.docs.push(d));
  return e;
}
async function scanner(options) { const s = await fakeEscl(options); cleanup.push(() => s.close()); return s; }
const use = (e, s) => e.addScanner(`127.0.0.1:${s.port}`);
const finished = (e, id) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`stuck: ${JSON.stringify(e.state().jobs)}`)), 30_000);
  const look = () => { const j = e.state().jobs.find((x) => !id || x.id === id); if (['done', 'failed', 'canceled'].includes(j?.state)) { clearTimeout(timer); e.off('state', look); resolve(j); } };
  e.on('state', look);
  look();
});
const want = { source: 'auto', duplex: false, color: 'color', dpi: 100, paper: null, photos: false, separate: false };
const scans = (e) => (existsSync(join(e.host.dataDir, 'scans')) ? readdirSync(join(e.host.dataDir, 'scans'), { recursive: true }) : []);

test('scan a stack, add a page, put it right, save it, and leave nothing behind', async () => {
  const e = await engine();
  const s = await scanner({ glass: await sheet('G'), feeder: [await sheet('1'), await sheet('2'), await sheet('3')] });
  const key = await use(e, s);
  const caps = await e.scannerCaps(key);
  assert.ok(caps.glass.papers.some((p) => p.label === 'Letter') && caps.feeder && caps.senses);

  const id = await e.scan(key, want);
  assert.deepEqual(e.docs.map((d) => d.pages), [1, 2, 3], 'pages appear as they are scanned');
  assert.equal(e.state().scan, null);
  assert.equal(await e.scan(key, want, id), id, 'the empty feeder means the glass, added to the same document');
  assert.equal(e.docs.at(-1).pages, 4);

  let d = await e.edit(id, 0, 'turn');
  assert.ok(d.sizes[0].width > d.sizes[0].height, 'on its side');
  d = await e.edit(id, 3, { to: 0 });
  assert.ok(d.sizes[1].width > d.sizes[1].height, 'moved along one');
  d = await e.edit(id, 2, 'remove');
  assert.equal(d.pages, 3);

  const out = join(tmp(), 'out');
  const [pdf] = await e.save(id, { format: 'pdf', path: `${out}.pdf` });
  const saved = await openDocument({ type: 'pdf', bytes: readFileSync(pdf) });
  assert.deepEqual(saved.pages.map((p) => p.width > p.height), [false, true, false]);
  assert.deepEqual([Math.round(saved.pages[0].width), Math.round(saved.pages[0].height)], [612, 842]);
  const pictures = await e.save(id, { format: 'jpeg', path: `${out}.jpg` });
  assert.equal(pictures.length, 3);
  assert.equal((await sharp(pictures[0]).metadata()).width, 850);

  assert.ok(scans(e).length > 0);
  e.closeFile(id);
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(scans(e), []);
  assert.deepEqual(s.log.filter((l) => l.startsWith('refused')), []);
});

test('a jam keeps the pages already scanned, and says what happened', async () => {
  const e = await engine();
  const key = await use(e, await scanner({ feeder: [await sheet('1'), await sheet('2'), await sheet('3')], jamAfter: 2 }));
  await assert.rejects(e.scan(key, { ...want, source: 'feeder' }), /jam/i);
  assert.equal(e.docs.at(-1).pages, 2);
  assert.equal(e.state().scan, null, 'ready to try again');
  assert.equal((await e.preview(e.docs.at(-1).id, 1, {}, null, 300)).type, 'image/jpeg');
});

test('stopping a scan is quick, and is not an error', async () => {
  const e = await engine();
  const key = await use(e, await scanner({ feeder: await Promise.all([1, 2, 3, 4, 5, 6].map((n) => sheet(String(n)))), slow: 250 }));
  const scanning = e.scan(key, { ...want, source: 'feeder' });
  await new Promise((r) => e.once('document', r));
  await assert.rejects(e.scan(key, want), /already working/);
  const t = Date.now();
  e.cancelScan();
  assert.equal(e.state().scan.stopping, true);
  await scanning;
  assert.ok(Date.now() - t < 2500, `took ${Date.now() - t} ms`);
  assert.ok(e.docs.at(-1).pages < 6);
});

test('an older WS-Scan machine works the same way', async () => {
  const s = await fakeWsd({ glass: await sheet('G'), feeder: [await sheet('1')] });
  cleanup.push(() => s.close());
  const { Scanners } = await import('../src/core/scan/scanners.js');
  const all = new Scanners();
  const { wsdCaps, wsdScan } = await import('../src/core/scan/wsd.js');
  assert.deepEqual(all.list(), []);
  const at = s.url ?? `http://127.0.0.1:${s.port}/scan`;
  const caps = await wsdCaps(at);
  const pages = [];
  for await (const p of wsdScan(at, caps, { source: 'glass', duplex: false, color: 'color', dpi: 100, width: caps.glass.width, height: caps.glass.height }, {})) pages.push(p);
  assert.equal(pages.length, 1);
});

/** Three pictures lying crookedly on the glass. */
async function glassful() {
  const photo = (w, h, a, b) => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="g" x2="1" y2="1"><stop stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${w / 2}" cy="${h / 2}" r="60" fill="#234"/></svg>`);
  const lay = async (svg, turn) => sharp(await sharp(svg).png().toBuffer()).rotate(turn, { background: '#f7f7f5' }).png().toBuffer();
  return sharp({ create: { width: 1275, height: 1753, channels: 3, background: '#f7f7f5' } }).composite([
    { input: await lay(photo(900, 600, '#355c7d', '#c06c84'), 3), left: 60, top: 60 }, { input: await lay(photo(450, 640, '#2a7', '#137'), -4), left: 60, top: 860 }, { input: await lay(photo(450, 300, '#e84', '#a23'), 0), left: 700, top: 900 },
  ]).withMetadata({ density: 150 }).png().toBuffer();
}

test('photos on the glass come out one by one, straight', async () => {
  const e = await engine();
  const key = await use(e, await scanner({ glass: await glassful() }));
  const id = await e.scan(key, { ...want, source: 'glass', dpi: 300, photos: true, separate: true });
  assert.equal(e.docs.at(-1).pages, 3);
  assert.equal(e.docs.at(-1).photos, true);
  const files = await e.save(id, { format: 'jpeg', path: join(tmp(), 'pic.jpg') });
  const sizes = (await Promise.all(files.map((f) => sharp(f).metadata()))).map((m) => [m.width / 2, m.height / 2]).sort((a, b) => b[0] * b[1] - a[0] * a[1]);
  for (const [i, [w, h]] of [[900, 600], [450, 640], [450, 300]].entries()) assert.ok(Math.abs(sizes[i][0] - w) < 12 && Math.abs(sizes[i][1] - h) < 12, `photo ${i}: ${sizes[i]}`);
});

test('copying is one step, and tidies up after itself', async () => {
  const jobs = [];
  const old = net.createServer((c) => { const a = []; c.on('data', (d) => a.push(d)); c.on('error', () => {}); c.on('close', () => a.length && jobs.push(Buffer.concat(a))); });
  await new Promise((r) => old.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => old.close(r)));
  const e = await engine();
  const { printer } = await e.addAddress(`socket://127.0.0.1:${old.address().port}`, 'office');
  const key = await use(e, await scanner({ feeder: [await sheet('1'), await sheet('2')] }));
  await e.copy(key, printer, { ...want, paper: 'na_letter_8.5x11in' }, { copies: 2, scale: 'actual' });
  const job = await finished(e);
  assert.deepEqual([job.name, job.state, job.sheets], ['Copy', 'done', 4]);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(jobs.length, 1);
  assert.deepEqual(scans(e), []);
});

const allInOne = async (options) => { const p = await fakePrinter(options); cleanup.push(p.close); return p; };
const known = async (e, key) => { for (let i = 0; i < 60; i++) { const p = e.state().printers[0]; if (key(p)) return p; await new Promise((r) => setTimeout(r, 50)); } return e.state().printers[0]; };

test('an all-in-one: paper types, blinking, its own page, and faxing', async () => {
  const mfp = await allInOne();
  const e = await engine();
  const { printer } = await e.addAddress(mfp.url);
  await e.refresh?.(printer);
  const p = await known(e, (x) => x.fax && x.identify);
  assert.deepEqual(p.types, ['glossy', 'envelope']);
  assert.equal(p.fax, true);
  assert.equal(e.webPage(printer), 'http://127.0.0.1/settings');
  await e.identify(printer);
  assert.equal(mfp.seen.at(-1).code, 0x3c);

  const doc = await e.openFile({ bytes: samplePdf({ pages: 2 }), name: 'letter.pdf' });
  assert.throws(() => e.fax(doc.id, printer, 'call me'), /number/);
  const fax = e.fax(doc.id, printer, '9, (555) 010-0134', {});
  assert.equal((await finished(e, fax.id)).state, 'done');
  const sent = mfp.seen.filter((x) => x.code === OP.printJob);
  assert.equal(sent.length, 1, 'one call, not one per page');
  assert.equal(sent[0].url, '/ipp/faxout');
  const job = Object.assign({}, ...sent[0].groups.map((g) => g.attrs));
  assert.deepEqual(job['destination-uris'][0]['destination-uri'], ['tel:9,5550100134']);

  const photo = e.print(doc.id, printer, { paperType: 'glossy' });
  assert.equal((await finished(e, photo.id)).state, 'done');
  const last = mfp.seen.filter((x) => x.code === OP.printJob).at(-1);
  assert.equal(last.url, '/ipp/print');
  assert.deepEqual(Object.assign({}, ...last.groups.map((g) => g.attrs))['media-col'][0]['media-type'], ['photographic-glossy']);
});

test('a printer that answers at the fax address, but has no line, is not offered as one', async () => {
  const mfp = await allInOne({ fax: false });
  const e = await engine();
  await e.addAddress(mfp.url);
  assert.equal((await known(e, (x) => x.identify)).fax, false);
});

test('several pages share a sheet, and copies and sides still come out right', () => {
  const job = resolveJob({ perSheet: 2, copies: 2, duplex: 'long' }, officeCaps);
  assert.deepEqual(sheetsOf(job, 5), [[0, 1], [2, 3], [4]]);
  assert.equal(resolveJob({ perSheet: 3 }, officeCaps).perSheet, 1);
  assert.equal(resolveJob({ paperType: 'glossy' }, officeCaps).paperType, 'plain', 'only what the printer has');
});

test('a driver gets its own name for the paper, to suit the quality', () => {
  const epson = [['PLAIN_NORMAL', 'Plain Paper'], ['PGPP_DRAFT', 'Epson Premium Glossy Photo Paper'], ['PGPP_NORMAL', 'Epson Premium Glossy Photo Paper'], ['PGPP_HIGH', 'Epson Premium Glossy Photo Paper'], ['ENV_NORMAL', 'Envelope']];
  assert.equal(paperFor(epson, 'glossy', 'best'), 'PGPP_HIGH');
  assert.equal(paperFor(epson, 'glossy', 'normal'), 'PGPP_NORMAL');
  assert.equal(paperFor(epson, 'plain', 'best'), null);
  assert.equal(paperFor(epson, 'labels', 'best'), null);
});

test('head cleaning is only for printers that understand it', () => {
  assert.equal(choreData({ language: 'driver', caps: { driver: 'splix:m2020' } }, 'clean'), null);
  // The same bytes Gutenprint's escputil sends.
  assert.equal(choreData({ language: 'driver', caps: { driver: 'escpr:x' } }, 'clean').toString('hex'), '0000001b0140454a4c20313238342e340a40454a4c20202020200a1b401b401b285208000052454d4f5445314348020000001b0000001b000c1b001b00');
});

test('a handful of photos opens as one document', async () => {
  const e = await engine();
  const pic = (c) => sharp({ create: { width: 600, height: 400, channels: 3, background: c } }).jpeg().toBuffer();
  const d = await e.openPhotos([{ bytes: await pic('#a00'), name: 'a.jpg' }, { bytes: await pic('#0a0'), name: 'b.jpg' }]);
  assert.deepEqual([d.name, d.pages, d.photos], ['2 photos', 2, true]);
  await assert.rejects(e.openPhotos([{ bytes: samplePdf(), name: 'x.pdf' }, { bytes: await pic('#a00'), name: 'a.jpg' }]), { code: 'mixed' });
});
