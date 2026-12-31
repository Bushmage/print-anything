// Bundled drivers: choosing the right one, and printing through every family of them.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import net from 'node:net';
import { availableParallelism, tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { produce } from '../src/core/document/job.js';
import { openDocument } from '../src/core/document/open.js';
import { findPrinter, searchPrinters } from '../src/core/drivers/catalog.js';
import { needsFirmware, wrapFirmware } from '../src/core/drivers/firmware.js';
import { driverCaps } from '../src/core/drivers/index.js';
import { matchPrinter } from '../src/core/drivers/match.js';
import { runDriver } from '../src/core/drivers/run.js';
import { Engine } from '../src/core/engine.js';
import { fakeCanon } from './fake-canon.js';
import { samplePdf } from './helpers.js';

const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });

test('printers get the right language from what they say', () => {
  const pick = (id) => { const m = matchPrinter(id); return m && (m.driver ?? m.language); };
  const of = (make, model, cmd = '') => pick({ make, model, commands: cmd.split(',').filter(Boolean) });
  // Host-based lasers
  assert.match(of('Hewlett-Packard', 'HP LaserJet Professional P1102w', 'ZJS,URF,PCLm,PJL'), /^foo:/);
  assert.match(of('', 'HP LaserJet P1102w'), /^foo:/);
  assert.match(of('Samsung', 'M2020 Series', 'SPL,FWV,PIC,BDN,EXT'), /^splix:/);
  assert.match(of('Canon', 'LBP2900', 'CAPT'), /^capt:/);
  assert.match(of('Brother', 'HL-L2300D series', 'PJL,HBP'), /^brlaser:/);
  // Inkjets that call their language PCL but don't mean it
  assert.match(of('HP', 'Deskjet 2130 series', 'PCL3GUI,PJL,Automatic'), /^hp:/);
  assert.match(of('EPSON', 'ET-2720 Series', 'ESCPL2,BDC,D4,D4PX,ESCPR7'), /^escpr:/);
  assert.match(of('Canon', 'iP2700 series', 'BJL,BJRaster3,BSCCe'), /^gp:bjc/);
  // An unlisted Epson that says it takes ESC/P-R
  assert.match(of('EPSON', 'XX-99999 Series', 'ESCPL2,ESCPR1'), /^escpr:/);
  // Office printers keep the standard language they claim
  assert.equal(of('HP', 'LaserJet 4250', 'PJL,PCLXL,POSTSCRIPT,PCL'), 'pcl5');
  assert.equal(of('Zebra Technologies', 'ZTC ZD420', 'ZPL'), 'zpl');
  assert.equal(of('Acme', 'Unheard Of', 'UFRII'), null);
});

test('searching by hand finds models however they are typed', () => {
  for (const [text, want] of [['laserjet 1020', /LaserJet 1020/i], ['lbp2900', /LBP.?2900/i], ['ml-1640', /1640/], ['1020 laserjet', /1020/]]) assert.match(searchPrinters(text)[0]?.name ?? '', want, text);
  assert.deepEqual(searchPrinters('   '), []);
  assert.deepEqual(searchPrinters('zzzz'), []);
  assert.equal(findPrinter({ model: '__proto__' }), null);
  assert.equal(findPrinter({ make: 'constructor', model: 'toString' }), null);
});

test('firmware images are wrapped the way the printer expects', () => {
  const elf = Buffer.concat([Buffer.from('\x7fELF', 'latin1'), Buffer.from([1, 2, 3, 4, 0xff, 0xfe, 9, 9, 0, 0, 0, 1])]);
  const out = wrapFirmware(elf.length > 16 ? elf : Buffer.concat([elf, Buffer.alloc(4)]));
  assert.equal(out.readUInt16BE(0), 0xbeef);
  assert.deepEqual(wrapFirmware(out), out);
  // Words after the file header, checksum included, sum to all ones.
  const body = out.subarray(17, -4);
  let sum = out.readUInt16LE(out.length - 2);
  for (let i = 0; i < body.length; i += 2) sum += body.readUInt16LE(i);
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >> 16);
  assert.equal(sum, 0xffff);
  assert.throws(() => wrapFirmware(Buffer.from('%PDF-1.4 not firmware at all')), /start-up file/);
  assert.equal(needsFirmware('MFG:HP;MDL:HP LaserJet 1020;'), true);
  assert.equal(needsFirmware('MFG:HP;MDL:HP LaserJet 1020;FWVER:20041129;'), false);
});

// ——— Every family, from document to printer language ———

const count = (b, needle) => { let n = 0; for (let at = b.indexOf(needle); at >= 0; at = b.indexOf(needle, at + 1)) n++; return n; };
const E = (s) => Buffer.from(s, 'latin1');
const FAMILIES = [
  ['foo:HP-LaserJet_1020', (b) => b.includes(E('JZJZ'))],
  ['foo:HP-Color_LaserJet_CP1215', (b) => b.includes(E('JZJZ'))],
  ['hp:hp-deskjet_2130_series', (b) => b.includes(E('@PJL ENTER LANGUAGE=PCL3GUI'))],
  ['splix:m2020', (b) => b.includes(E('@PJL ENTER LANGUAGE = QPDL')) || b.includes(E('QPDL'))],
  ['brlaser:br2130', (b) => b.includes(E('@PJL ENTER LANGUAGE = PCL')) && count(b, E('\f')) >= 2],
  ['escpr:Epson-ET-2720_Series-epson-escpr-en', (b) => b.includes(E('ESCPR'))],
  ['gp:bjc-PIXMA-iP2700', (b) => b.includes(E('\x1b[K'))],
  ['foomatic:HP-DeskJet_720C', (b) => b.length > 5000],
  ['foomatic:Minolta-PagePro_1300W', (b) => b.length > 5000],
  ['cups:epson9', (b) => b.includes(E('\x1b@'))],
  ['dymo:lw450', (b) => b.length > 500],
  ['kpsl:Kyocera_FS-1020MFPGDI', (b) => b.length > 1000],
];

describe('every driver family prints', { concurrency: Math.min(4, availableParallelism()) }, () => {
  for (const [ref, looksRight] of FAMILIES) {
    test(ref, async () => {
      const caps = await driverCaps(ref);
      assert.ok(caps.media.includes(caps.defaultMedia) && caps.margins.left >= 0);
      const doc = await openDocument({ type: 'pdf', bytes: samplePdf({ pages: 3 }) });
      const parts = [];
      let last;
      for await (const p of produce(doc, { copies: 1, duplex: 'off', scale: 'fit', quality: 'normal', color: false, media: null, pages: '1-2' }, caps, 'driver')) { parts.push(p.chunk); last = p; }
      doc.close();
      assert.equal(last.sheets, 2);
      assert.ok(looksRight(Buffer.concat(parts)), `unexpected output from ${ref}: ${Buffer.concat(parts).subarray(0, 200).toString('latin1')}`);
    });
  }
});

test('color printers know they are, however their driver words it', async () => {
  for (const ref of ['hp:apollo-2100', 'hp:hp-deskjet_3320', 'hp:hp-deskjet_1220c', 'hp:hp-photosmart_a530_series', 'hp:hp-deskjet_2130_series', 'foomatic:Lexmark-2050', 'foo:HP-Color_LaserJet_CP1215']) assert.equal((await driverCaps(ref)).color, true, ref);
  for (const ref of ['foo:HP-LaserJet_1020', 'brlaser:br2130', 'hp:hp-laserjet_p1005', 'splix:m2020']) assert.equal((await driverCaps(ref)).color, false, ref);
});

test('two-sided jobs through a driver always fill the last sheet where the printer needs it', async () => {
  const caps = { ...(await driverCaps('foo:HP-LaserJet_1020')), duplex: true, evenPages: true };
  const doc = await openDocument({ type: 'pdf', bytes: samplePdf({ pages: 3 }) });
  let sheets;
  for await (const p of produce(doc, { copies: 1, duplex: 'long', scale: 'fit', quality: 'draft', color: false, pages: '' }, caps, 'driver')) sheets = p.sheets;
  doc.close();
  assert.equal(sheets, 4);
});

test('a Canon that talks back gets a proper conversation', async () => {
  const caps = await driverCaps('capt:CanonLBP-2900-3000');
  assert.equal(caps.twoWay, true);
  const canon = fakeCanon();
  const doc = await openDocument({ type: 'pdf', bytes: samplePdf({ pages: 2 }) });
  for await (const p of produce(doc, { copies: 1, duplex: 'off', scale: 'fit', quality: 'normal', color: false, pages: '' }, caps, 'driver', { replies: canon.replies, deviceId: 'MFG:Canon;MDL:LBP2900;CMD:CAPT;VER:1.0;CLS:PRINTER;' })) canon.write(p.chunk);
  canon.close();
  doc.close();
  assert.equal(canon.printed, 2);
});

test('a driver that crashes fails the job instead of hanging it', async () => {
  async function* never() { yield Buffer.from('rubbish'); }
  await assert.rejects(async () => { for await (const _ of runDriver('splix', { args: ['1', 'u', 't', '1', ''], env: { PPD: '/none' }, files: {}, input: never() })); });
});

test('an unidentified printer can be chosen by name, and changed later', async () => {
  const jobs = [];
  const server = net.createServer((c) => { const parts = []; c.on('data', (d) => parts.push(d)); c.on('error', () => {}); c.on('close', () => { if (parts.length) jobs.push(Buffer.concat(parts)); }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => new Promise((r) => server.close(r)));
  const e = new Engine({ dataDir: mkdtempSync(join(tmpdir(), 'printanything-test-')), discovery: false });
  await e.start();
  cleanup.push(() => e.stop());

  const at = `socket://127.0.0.1:${server.address().port}`;
  assert.equal((await e.addAddress(at)).needsKind, true);
  const [model] = e.models('HL-2130');
  const { printer } = await e.addAddress(at, { model: model.key });
  const shown = () => e.state().printers.find((p) => p.id === printer);
  assert.equal(shown().language, 'driver');
  assert.match(shown().speaks, /brlaser/);

  const print = async () => {
    const had = jobs.length;
    await e.printTest(printer);
    for (let i = 0; i < 300 && jobs.length === had; i++) await new Promise((r) => setTimeout(r, 100));
    return jobs.at(-1);
  };
  assert.ok((await print()).includes(E('PJL')));
  await e.update(printer, { model: e.models('laserjet 1020')[0].key });
  assert.equal(shown().firmware.have, false);
  assert.match(shown().name, /LaserJet 1020/i);
  assert.ok((await print()).includes(E('JZJZ')));
  await assert.rejects(e.update(printer, { model: e.models('lbp2900')[0].key }), /USB/);
});
