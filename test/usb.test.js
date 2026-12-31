// USB printers from being plugged in to paper coming out, with pseudo-terminals standing in for the kernel's printer devices.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { Engine } from '../src/core/engine.js';
import { places } from '../src/core/transport/usb.js';
import { fakeCanon } from './fake-canon.js';
import { which } from './helpers.js';

const skip = process.platform !== 'linux' || !which('python3') ? 'needs Linux and Python' : false;
const BRIDGE = `
import os,pty,select,sys,tty
m,s=pty.openpty(); tty.setraw(m); tty.setraw(s)
sys.stderr.write(os.ttyname(s)); sys.stderr.flush()
while True:
    for f in select.select([m,0],[],[])[0]:
        d=os.read(f,65536)
        if not d: sys.exit()
        while d: d=d[os.write(1 if f==m else m,d):]
`;
const root = mkdtempSync(join(tmpdir(), 'printanything-usb-'));
const cleanup = [];
after(async () => { for (const f of cleanup.reverse()) await f(); });

async function plugIn(name, deviceId, onData) {
  const child = spawn('python3', ['-c', BRIDGE]);
  cleanup.push(() => child.kill());
  child.stdout.on('data', onData);
  const path = await new Promise((r) => child.stderr.once('data', (d) => r(String(d))));
  mkdirSync(join(root, 'sys', name, 'device'), { recursive: true });
  mkdirSync(join(root, 'dev'), { recursive: true });
  const describe = (id) => writeFileSync(join(root, 'sys', name, 'device', 'ieee1284_id'), id);
  describe(deviceId);
  symlinkSync(path, join(root, 'dev', name));
  return { describe, reply: (d) => child.stdin.write(d) };
}
async function until(what, ms = 30_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) { const v = what(); if (v) return v; }
  throw new Error(`waited too long for ${what}`);
}

test('USB printers are found, set up in one click and printed to', { skip }, async () => {
  Object.assign(places, { list: join(root, 'sys'), devices: join(root, 'dev') });
  const canon = fakeCanon();
  const port = await plugIn('lp0', 'MFG:Canon;MDL:LBP2900;CMD:CAPT;VER:1.0;CLS:PRINTER;DES:Canon LBP2900;', (d) => canon.write(d));
  (async () => { for await (const r of canon.replies) port.reply(r); })();

  const got = [];
  const START_UP = Buffer.concat([Buffer.from('\x7fELF', 'latin1'), Buffer.alloc(5000, 7)]);
  const asleep = 'MFG:Hewlett-Packard;MDL:HP LaserJet 1020;CMD:ACL;CLS:PRINTER;DES:HP LaserJet 1020;';
  const hp = await plugIn('lp1', asleep, (d) => { got.push(d); if (Buffer.concat(got).includes(START_UP)) hp.describe(`${asleep}FWVER:20050309;`); });

  const e = new Engine({ dataDir: mkdtempSync(join(tmpdir(), 'printanything-test-')), discovery: false });
  await e.start();
  cleanup.push(() => e.stop());
  cleanup.push(() => canon.close());
  e.search();
  const found = (name) => e.state().found.find((f) => f.name === name);
  await until(() => found('Canon LBP2900') && found('HP LaserJet 1020'));

  const last = async (state) => until(() => e.state().jobs[0]?.state === state && e.state().jobs[0]);
  const { printer: one } = await e.add(found('Canon LBP2900').key);
  assert.equal(e.state().printers[0].via, 'USB');
  await e.printTest(one);
  await last('done');
  assert.equal(canon.printed, 1);

  const { printer: two } = await e.add(found('HP LaserJet 1020').key);
  await e.printTest(two);
  assert.match((await last('failed')).message, /start-up file/);
  assert.equal(got.length, 0);

  const file = join(root, 'sihp1020.img');
  writeFileSync(file, START_UP);
  await e.setFirmware(two, file);
  e.retry(e.state().jobs[0].id);
  await last('done');
  await until(() => Buffer.concat(got).includes('JZJZ'));
  const all = Buffer.concat(got);
  assert.ok(all.indexOf(START_UP) < all.indexOf('JZJZ'), 'start-up file goes first');

  got.length = 0;
  await e.printTest(two);
  await last('done');
  assert.ok(!Buffer.concat(got).includes(START_UP), 'only sent when it is needed');
});
