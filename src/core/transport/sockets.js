// Raw port 9100 ("JetDirect") and LPD, the two ways to reach printers older than IPP.
import net from 'node:net';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { PlainError } from '../errors.js';

export function connect(host, port, timeout = 8000, signal) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port, signal });
    const timer = setTimeout(() => socket.destroy(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })), timeout);
    socket.once('connect', () => { clearTimeout(timer); socket.off('error', reject); resolve(socket); });
    socket.once('error', (e) => { clearTimeout(timer); reject(e); });
  });
}

export async function portOpen(host, port, timeout = 1500) {
  try { (await connect(host, port, timeout)).destroy(); return true; } catch { return false; }
}

/** Wait for `event`, but give up quietly after `ms`. */
const settle = (socket, event, ms) => new Promise((resolve) => {
  const done = () => { clearTimeout(timer); socket.off(event, done); resolve(); };
  const timer = setTimeout(done, ms);
  socket.once(event, done);
});

export async function sendRaw({ host, port }, body, { signal } = {}) {
  const socket = await connect(host, port, 8000, signal);
  let failure = null;
  socket.on('error', (e) => { failure = e; });
  socket.resume(); // some printers chat back; an unread buffer would stall them
  try {
    for await (const chunk of body) {
      if (failure) throw failure;
      if (!socket.write(chunk)) await Promise.race([once(socket, 'drain'), once(socket, 'close')]);
      if (socket.destroyed) throw failure ?? new PlainError('The printer hung up before the job finished.', 'hangup');
    }
    // Resetting the connection can discard what's still buffered, so close politely.
    await new Promise((resolve) => socket.end(resolve));
    await settle(socket, 'close', 5000);
    if (failure && failure.code !== 'ECONNRESET') throw failure;
  } finally { socket.destroy(); }
}

export async function sendLpd({ host, queue }, body, { name, signal } = {}) {
  // LPD wants the size up front, so spool to disk first.
  const dir = await mkdtemp(join(tmpdir(), 'printanything-'));
  const file = join(dir, 'job');
  try {
    await pipeline(body, createWriteStream(file), { signal });
    const { size } = await stat(file);
    const socket = await connect(host, 515, 8000, signal);
    try {
      let failure = null;
      socket.on('error', (e) => { failure = e; });
      const ack = async () => {
        const timer = setTimeout(() => socket.destroy(new Error('Timed out')), 120_000);
        try {
          for (;;) {
            const b = socket.read(1);
            if (b) { if (b[0]) throw new PlainError('The printer refused the job.', 'refused'); return; }
            if (failure) throw failure;
            if (socket.destroyed || socket.readableEnded) throw new PlainError('The printer hung up before the job finished.', 'hangup');
            await Promise.race([once(socket, 'readable'), once(socket, 'close')]);
          }
        } finally { clearTimeout(timer); }
      };
      const id = String(Date.now() % 1000).padStart(3, '0');
      const control = Buffer.from(`Hprintanything\nPprintanything\nJ${name.replace(/[\r\n]/g, ' ').slice(0, 99)}\nldfA${id}printanything\nUdfA${id}printanything\n`);
      socket.write(`\x02${queue || 'lp'}\n`); await ack();
      socket.write(`\x02${control.length} cfA${id}printanything\n`); await ack();
      socket.write(Buffer.concat([control, Buffer.from([0])])); await ack();
      socket.write(`\x03${size} dfA${id}printanything\n`); await ack();
      await pipeline(createReadStream(file), socket, { end: false, signal });
      socket.write(Buffer.from([0])); await ack();
      socket.end();
    } finally { socket.destroy(); }
  } finally { await rm(dir, { recursive: true, force: true }).catch(() => {}); }
}
