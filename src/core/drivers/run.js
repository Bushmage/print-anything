// Runs one bundled printer driver. The drivers are ordinary command-line programs
// (read pages on stdin, write printer data on stdout) compiled to WebAssembly, so the
// same build works on every computer and a crash can't escape its sandbox.
import { Worker } from 'node:worker_threads';

const WORKER = new URL('./run-worker.js', import.meta.url);
const ROOM = 1 << 20;
const MAX_AHEAD = 32;

// Shared control words.
export const IN = 0; // 0: empty, 1: full, 2: no more input
export const LENGTH = 1;
export const PENDING = 2; // output chunks sent but not yet consumed
export const REPLIED = 3; // bytes the printer has sent back so far; -1 once it has hung up
export const REPLY_ROOM = 1 << 16;

async function until(ctrl, index, test) {
  for (let v = Atomics.load(ctrl, index); !test(v); v = Atomics.load(ctrl, index)) {
    const w = Atomics.waitAsync(ctrl, index, v, 1000);
    if (w.async) await w.value;
  }
}

/**
 * @param {string} name which driver
 * @param {{args?: string[], env?: object, files?: Record<string, Uint8Array|string>, input?: AsyncIterable<Uint8Array>, replies?: AsyncIterable<Uint8Array>}} job
 *   `replies` is what the printer says back, for the few drivers that hold a conversation
 * @yields {Buffer}
 */
export async function* runDriver(name, { args = [], env = {}, files = {}, input = [], replies = null } = {}) {
  const ctrl = new Int32Array(new SharedArrayBuffer(20));
  const room = new Uint8Array(new SharedArrayBuffer(ROOM));
  const heard = replies ? new Uint8Array(new SharedArrayBuffer(REPLY_ROOM)) : null;
  const worker = new Worker(WORKER, { workerData: { name, args, env, files, ctrl, room, heard }, stdout: false, stderr: false, execArgv: [] });
  const queue = [];
  let wake = () => {};
  const over = () => { Atomics.notify(ctrl, IN); wake(); }; // the feeder may be waiting for room that will never come
  let finished = null;
  let ended = false;
  worker.on('message', (m) => { if (m.chunk) queue.push(m.chunk); else finished = m; over(); });
  worker.on('error', (e) => { finished ??= { code: -1, log: e.stack ?? String(e) }; over(); });
  worker.on('exit', () => { finished ??= { code: -1, log: 'The driver stopped' }; ended = true; over(); });

  let feedError = null;
  const feed = (async () => {
    const stopped = () => ended || finished;
    for await (const chunk of input) {
      for (let at = 0; at < chunk.length;) {
        await until(ctrl, IN, (v) => v === 0 || stopped());
        if (stopped()) return;
        const n = Math.min(ROOM, chunk.length - at);
        room.set(chunk.subarray(at, at + n));
        at += n;
        Atomics.store(ctrl, LENGTH, n);
        Atomics.store(ctrl, IN, 1);
        Atomics.notify(ctrl, IN);
      }
    }
  })().catch((e) => { feedError = e; }).finally(async () => {
    await until(ctrl, IN, (v) => v === 0 || ended || finished);
    Atomics.store(ctrl, IN, 2);
    Atomics.notify(ctrl, IN);
  });

  if (replies) {
    (async () => {
      let total = 0;
      for await (const chunk of replies) {
        if (ended || finished) return;
        // Replies are a few dozen bytes and always read at once, so the ring can't fill up.
        for (const b of chunk) heard[total++ % REPLY_ROOM] = b;
        Atomics.store(ctrl, REPLIED, total);
        Atomics.notify(ctrl, REPLIED);
      }
    })().catch(() => {}).finally(() => { Atomics.store(ctrl, REPLIED, -1); Atomics.notify(ctrl, REPLIED); });
  }

  try {
    for (;;) {
      if (queue.length) {
        const chunk = queue.shift();
        Atomics.sub(ctrl, PENDING, 1);
        Atomics.notify(ctrl, PENDING);
        yield Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      } else if (feedError) throw feedError;
      else if (finished) break;
      else await new Promise((resolve) => { wake = resolve; });
    }
    await feed;
    if (feedError) throw feedError;
    if (finished.code !== 0) throw Object.assign(new Error(`${name} failed (${finished.code}): ${finished.log.slice(-600)}`), { code: 'driver' });
  } finally {
    ended = true;
    Atomics.notify(ctrl, IN);
    await worker.terminate();
  }
}

/** For the small question-and-answer programs. */
export async function askDriver(name, job) {
  const parts = [];
  for await (const c of runDriver(name, job)) parts.push(c);
  return Buffer.concat(parts);
}

export const MAX_PENDING = MAX_AHEAD;
