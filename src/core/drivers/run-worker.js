import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { brotliDecompressSync } from 'node:zlib';

const { name, args, env, files, ctrl, room, heard } = workerData;
const [IN, LENGTH, PENDING, REPLIED] = [0, 1, 2, 3];
const MAX_PENDING = 32;

let held = null; // input we've taken but the driver hasn't read yet
let at = 0;
function read(_stream, buffer, offset, length) {
  if (!held) {
    Atomics.wait(ctrl, IN, 0);
    if (Atomics.load(ctrl, IN) === 2) return 0;
    held = room.slice(0, Atomics.load(ctrl, LENGTH));
    at = 0;
    Atomics.store(ctrl, IN, 0);
    Atomics.notify(ctrl, IN);
  }
  const n = Math.min(length, held.length - at);
  buffer.set(held.subarray(at, at + n), offset);
  at += n;
  if (at === held.length) held = null;
  return n;
}

let out = new Uint8Array(1 << 18);
let used = 0;
function flush() {
  if (!used) return;
  for (let v = Atomics.load(ctrl, PENDING); v >= MAX_PENDING; v = Atomics.load(ctrl, PENDING)) Atomics.wait(ctrl, PENDING, v);
  Atomics.add(ctrl, PENDING, 1);
  const chunk = out.subarray(0, used);
  parentPort.postMessage({ chunk }, [chunk.buffer]);
  out = new Uint8Array(1 << 18);
  used = 0;
}
function write(_stream, buffer, offset, length) {
  for (let done = 0; done < length;) {
    const n = Math.min(length - done, out.length - used);
    out.set(buffer.subarray(offset + done, offset + done + n), used);
    used += n;
    done += n;
    if (used === out.length) flush();
  }
  return length;
}

// What the printer says back. Whatever we've written has to reach it before it can answer.
let listened = 0;
const PATIENCE = 15000;
function listen(_stream, buffer, offset, length) {
  flush();
  const until = Date.now() + PATIENCE;
  for (;;) {
    const total = Atomics.load(ctrl, REPLIED);
    if (total > listened) {
      const n = Math.min(length, total - listened);
      for (let i = 0; i < n; i++) buffer[offset + i] = heard[(listened + i) % heard.length];
      listened += n;
      return n;
    }
    const left = until - Date.now();
    if (total < 0 || left <= 0) return 0;
    Atomics.wait(ctrl, REPLIED, total, left);
  }
}

let log = '';
const text = new TextDecoder();
const note = (_s, buffer, offset, length) => { log = (log + text.decode(buffer.slice(offset, offset + length))).slice(-8000); return length; };

const [{ default: create }, packed] = await Promise.all([import(`./wasm/${name}.mjs`), readFile(new URL(`./wasm/${name}.wasm.br`, import.meta.url))]);
const m = await create({ preRun: [(module) => Object.assign(module.ENV, env)], wasmBinary: brotliDecompressSync(packed), thisProgram: name, print: () => {}, printErr: (s) => { log += `${s}\n`; }, onAbort: (why) => { log += `aborted: ${why}\n`; } });
const { FS } = m;
// Point the three standard streams at us.
[{ read }, { write }, { write: note }, ...(heard ? [{ read: listen }] : [])].forEach((ops, fd) => {
  const dev = FS.makedev(70, fd);
  FS.registerDevice(dev, { open: (s) => { s.seekable = false; }, ...ops });
  FS.mkdev(`/dev/printanything${fd}`, dev);
  if (FS.streams[fd]) FS.close(FS.streams[fd]);
  FS.open(`/dev/printanything${fd}`, ops.read ? 0 : 1);
});
for (const [path, data] of Object.entries(files)) {
  const dir = path.slice(0, path.lastIndexOf('/'));
  if (dir) FS.mkdirTree(dir);
  FS.writeFile(path, data);
}
let code;
try { code = m.callMain(args); } catch (e) {
  code = e.name === 'ExitStatus' ? e.status : -1;
  if (code === -1) log += e.stack ?? String(e);
}
flush();
parentPort.postMessage({ code, log });
