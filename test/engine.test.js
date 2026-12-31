import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Engine } from '../src/core/engine.js';
import { parseAddress } from '../src/core/discover/probe.js';
import { parseLpinfo } from '../src/core/discover/system.js';
import { languageFromCommands, languageFromModel, needsVendorDriver, parseDeviceId } from '../src/core/device-id.js';
import { parseCsv, sniff } from '../src/core/document/convert.js';
import { parsePages } from '../src/core/document/pages.js';
import { chooseDpi } from '../src/core/document/settings.js';
import { openDocument } from '../src/core/document/open.js';
import { decodeIpp, encodeIpp, OP } from '../src/core/ipp/codec.js';
import { jobAttributes, statusFrom, suppliesFrom } from '../src/core/ipp/caps.js';
import { backTransform } from '../src/core/encode/raster.js';
import { samplePdf } from './helpers.js';

const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });

/** A printer from before IPP: takes bytes on a port and says nothing. */
async function dumbPrinter() {
  const jobs = [];
  const sockets = new Set();
  const server = net.createServer((c) => {
    sockets.add(c);
    const parts = [];
    c.on('data', (d) => parts.push(d));
    c.on('error', () => {});
    c.on('close', () => { sockets.delete(c); if (parts.length) jobs.push(Buffer.concat(parts)); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(() => { sockets.forEach((s) => s.destroy()); return new Promise((r) => server.close(r)); });
  return { port: server.address().port, jobs, server };
}

async function engine(dataDir = mkdtempSync(join(tmpdir(), 'printanything-test-'))) {
  const e = new Engine({ dataDir, discovery: false });
  await e.start();
  e.store.data.sharePort = 0;
  cleanup.push(() => e.stop());
  return Object.assign(e, { dataDir });
}

const finished = (e, id) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`stuck: ${JSON.stringify(e.state().jobs)}`)), 30_000);
  const look = () => { const j = e.state().jobs.find((x) => x.id === id); if (['done', 'failed', 'canceled'].includes(j?.state)) { clearTimeout(timer); e.off('state', look); resolve(j); } };
  e.on('state', look);
  look();
});

test('a printer that will not say what it is gets one question, then works', async () => {
  const p = await dumbPrinter();
  const e = await engine();
  assert.equal((await e.addAddress(`socket://127.0.0.1:${p.port}`)).needsKind, true);
  assert.equal(p.jobs.length, 0, 'nothing was sent to find out');
  for (const [kind, start] of [['office', '\x1b%-12345X@PJL'], ['receipt', '\x1b@\x1dv0'], ['label', '^XA^PW808^LL1218'], ['label-tspl', 'SIZE 101.6 mm']]) {
    const { printer } = await e.addAddress(`socket://127.0.0.1:${p.port}`, kind);
    const before = p.jobs.length;
    const job = await e.printTest(printer);
    assert.equal((await finished(e, job.id)).state, 'done');
    assert.equal(p.jobs.length, before + 1);
    assert.ok(p.jobs.at(-1).toString('latin1').startsWith(start), `${kind}: ${JSON.stringify(p.jobs.at(-1).toString('latin1', 0, 24))}`);
  }
  assert.equal(e.state().printers.length, 1, 'adding again replaces, not duplicates');
});

test('an old raw printer, shared, works as a modern one for another device', async () => {
  const old = await dumbPrinter();
  const hub = await engine();
  const { printer } = await hub.addAddress(`socket://127.0.0.1:${old.port}`, 'office');
  await hub.update(printer, { name: 'Old laser', shared: true });

  const phone = await engine();
  const { printer: seen } = await phone.addAddress(`ipp://127.0.0.1:${hub.store.data.sharePort}/ipp/print/${printer}`);
  const p = phone.state().printers[0];
  assert.equal(p.name, 'Old laser');
  assert.equal(p.speaks, 'AirPrint raster');
  assert.equal(p.caps.duplex, true);
  const doc = await phone.openFile({ bytes: samplePdf({ pages: 3 }), name: 'three.pdf' });
  const [job] = [phone.submit({ printerId: seen, name: 'three.pdf', bytes: samplePdf({ pages: 3 }), settings: { pages: '2-3', duplex: 'long', copies: 2 } })];
  assert.equal(doc.pages, 3);
  assert.equal((await finished(phone, job.id)).state, 'done');
  const pcl = old.jobs.at(-1).toString('latin1');
  assert.ok(pcl.includes('\x1b&l1S'), 'two-sided survived the trip');
  assert.equal(pcl.match(/\x1b\*rC\f/g).length, 4, 'two pages, two copies');

  await hub.update(printer, { shared: false });
  await assert.rejects(phone.addAddress(`ipp://127.0.0.1:${hub.store.data.sharePort}/ipp/print/${printer}`), 'stops when sharing is off');
});

test('jobs queue in order, cancel cleanly, and failures can be retried', async () => {
  const p = await dumbPrinter();
  const e = await engine();
  const { printer } = await e.addAddress(`socket://127.0.0.1:${p.port}`, 'office');
  const [a, b, c] = [1, 2, 3].map((n) => e.submit({ printerId: printer, name: `job ${n}`, bytes: samplePdf(), settings: {} }));
  e.cancel(b.id);
  assert.equal((await finished(e, a.id)).state, 'done');
  assert.equal((await finished(e, b.id)).state, 'canceled');
  assert.equal((await finished(e, c.id)).state, 'done');
  assert.equal(p.jobs.length, 2);

  await new Promise((r) => p.server.close(r));
  const d = e.submit({ printerId: printer, name: 'off', bytes: samplePdf(), settings: {} });
  const failed = await finished(e, d.id);
  assert.equal(failed.state, 'failed');
  assert.match(failed.message, /Can’t reach .* switched on/);
  await new Promise((r) => p.server.listen(p.port, '127.0.0.1', r));
  e.retry(d.id);
  assert.equal((await finished(e, d.id)).state, 'done');
});

test('printers are remembered between runs, and damaged settings do not stop the app', async () => {
  const p = await dumbPrinter();
  const e = await engine();
  await e.addAddress(`socket://127.0.0.1:${p.port}`, 'receipt');
  await e.stop();
  assert.equal((await engine(e.dataDir)).state().printers[0].caps.kind, 'receipt');
  const file = join(e.dataDir, 'printanything.json');
  assert.ok(JSON.parse(readFileSync(file, 'utf8')).printers.length);
  const { writeFileSync } = await import('node:fs');
  writeFileSync(file, '{oops');
  assert.deepEqual((await engine(e.dataDir)).state().printers, []);
});

test('locked, damaged and unknown files explain themselves', async () => {
  const e = await engine();
  await assert.rejects(e.openFile({ bytes: Buffer.from('%PDF-1.4 nonsense'), name: 'x.pdf' }), /damaged/);
  await assert.rejects(e.openFile({ bytes: Buffer.alloc(0), name: 'x.pdf' }), /empty/);
  await assert.rejects(e.openFile({ bytes: Buffer.from([0, 1, 2, 0, 9]), name: 'x.bin' }), /can’t open \.bin/);
  await assert.rejects(e.openFile({ path: '/nope/x.pdf' }), { code: 'ENOENT' });
});

test('hostile raster data is refused, not allocated', async () => {
  const huge = Buffer.alloc(44);
  huge.write('UNIRAST\0', 0, 'latin1');
  huge[12] = 24;
  huge.writeUInt32BE(0xffffffff, 24);
  huge.writeUInt32BE(0xffffffff, 28);
  huge.writeUInt32BE(300, 32);
  await assert.rejects(openDocument({ type: 'urf', bytes: huge }), /recognize/);
  const short = Buffer.from(huge);
  short.writeUInt32BE(100, 24);
  short.writeUInt32BE(100, 28);
  await assert.rejects(openDocument({ type: 'urf', bytes: short }), /ended early/);
});

test('IPP messages survive a round trip, and never crash on rubbish', () => {
  const msg = encodeIpp({ code: OP.printJob, requestId: 7, groups: [['operation', [['charset', 'attributes-charset', 'utf-8'], ['keyword', 'k', ['a', 'b']]]], ['job', [
    ['range', 'r', { lower: 1, upper: 9 }], ['resolution', 'd', { x: 300, y: 600 }], ['boolean', 'b', true],
    ['collection', 'media-col', [['collection', 'media-size', [['integer', 'x-dimension', 21590]]], ['keyword', 'media-type', 'stationery']]],
  ]]] });
  const got = decodeIpp(Buffer.concat([msg, Buffer.from('DATA')]));
  assert.equal(got.length, msg.length);
  assert.deepEqual(got.groups[0].attrs.k, ['a', 'b']);
  assert.deepEqual(got.groups[1].attrs.r, [{ lower: 1, upper: 9 }]);
  assert.equal(got.groups[1].attrs['media-col'][0]['media-size'][0]['x-dimension'][0], 21590);
  for (let n = 0; n < msg.length; n++) assert.throws(() => decodeIpp(msg.subarray(0, n)));
});

test('printers are identified from what they say', () => {
  const lang = (id) => languageFromCommands(parseDeviceId(id).commands);
  assert.equal(lang('MFG:HP;MDL:LaserJet 4250;CMD:PJL,PCLXL,POSTSCRIPT,PCL;'), 'pcl5');
  assert.equal(lang('MFG:Brother;CMD:PJL,PCL,PCLXL;MDL:HL-L2350DW;'), 'pcl5');
  assert.equal(lang('MANUFACTURER:Zebra Technologies;COMMAND SET:ZPL;MODEL:ZTC ZD420;'), 'zpl');
  assert.equal(lang('MFG:X;CMD:PCLXL;'), 'pclxl');
  assert.equal(lang('MFG:X;CMD:POSTSCRIPT;'), 'postscript');
  assert.equal(languageFromModel('EPSON TM-T88V'), 'escpos');
  assert.equal(languageFromModel('Rollo X1038'), 'tspl');
  assert.equal(languageFromModel('Mystery 9000'), null);
  assert.equal(needsVendorDriver(['ZJS', 'PJL'], 'HP LaserJet 1020'), true);
  assert.equal(needsVendorDriver(['PCL'], 'HP LaserJet 4'), false);
});

test('addresses, page lists and tables are read the way people write them', () => {
  assert.deepEqual(parseAddress(' 192.168.1.20 '), { host: '192.168.1.20', hints: { ippPort: undefined, ippPath: undefined, secure: false } });
  assert.equal(parseAddress('10.0.0.5:9100').hints.rawPort, 9100);
  assert.equal(parseAddress('ipps://printer.local/ipp/print').hints.secure, true);
  assert.equal(parseAddress('lpd://host/queue1').hints.queue, 'queue1');
  for (const bad of ['', 'not an address', 'x:99999', 'ftp://a']) assert.equal(parseAddress(bad), null, bad);
  assert.deepEqual(parsePages('', 3), [0, 1, 2]);
  assert.deepEqual(parsePages('1-2, 5-', 6), [0, 1, 4, 5]);
  assert.deepEqual(parsePages('-2', 6), [0, 1]);
  for (const bad of ['0', '3-1', 'x', '9', '-']) assert.throws(() => parsePages(bad, 6), bad);
  assert.deepEqual(parseCsv('a,"b, ""c"""\r\n1,2'), [['a', 'b, "c"'], ['1', '2']]);
  assert.equal(sniff(Buffer.from('%PDF-1.7'), 'photo.jpg'), 'pdf');
  assert.equal(chooseDpi([300, 600], { color: true, quality: 'normal' }), 300);
  assert.equal(chooseDpi([300, 600, 1200], { color: false, quality: 'normal' }), 600);
  assert.equal(chooseDpi([600], { color: true, quality: 'draft' }), 600);
  const [usb] = parseLpinfo('Device: uri = usb://Zebra/ZD420\n        class = direct\n        info = Zebra\n        make-and-model = ZTC\n        device-id = MFG:Zebra;CMD:ZPL;\n        location = \nDevice: uri = socket\n');
  assert.deepEqual([usb.uri, usb.deviceId], ['usb://Zebra/ZD420', 'MFG:Zebra;CMD:ZPL;']);
  assert.deepEqual(backTransform('rotated', 'long'), { flipX: true, flipY: true });
});

test('printer trouble is put in words', () => {
  const say = (...reasons) => statusFrom({ 'printer-state': [5], 'printer-state-reasons': reasons });
  assert.deepEqual(say('media-empty-error'), { level: 'stop', text: 'Out of paper' });
  assert.deepEqual(say('toner-low-report', 'media-jam'), { level: 'stop', text: 'Paper jam' });
  assert.equal(say('marker-supply-low-warning').level, 'warn');
  assert.equal(statusFrom({ 'printer-state': [3], 'printer-state-reasons': ['none'] }).text, 'Ready');
  assert.deepEqual(suppliesFrom({ 'marker-names': ['Black', 'Waste'], 'marker-levels': [40, 10], 'marker-colors': ['#000000', 'none'], 'marker-types': ['toner', 'waste-toner'] }).map((s) => s.level), [40]);
});

test('filling the paper asks for borderless, in a form that encodes', () => {
  const caps = { canBleed: true, accepts: null, settings: ['sides'], colorModes: [] };
  const job = { scale: 'fill', duplex: 'off', color: true, quality: 'normal', copies: 1, media: { name: 'na_index-4x6_4x6in', width: 10160, height: 15240 } };
  const back = decodeIpp(encodeIpp({ code: OP.printJob, requestId: 1, groups: [['job', jobAttributes(job, caps, 'urf', {})]] })).groups[0].attrs['media-col'][0];
  assert.equal(back['media-size'][0]['y-dimension'][0], 15240);
  assert.deepEqual(back['media-top-margin'], [0]);
});
