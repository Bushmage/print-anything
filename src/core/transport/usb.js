// Talking straight to a USB printer, without a print system in between.
//   Linux:   the kernel's own printer device, /dev/usb/lp0
//   Windows: the plain pipe usbprint.sys opens to every USB printer, driver or not
import { constants } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import { parseDeviceId } from '../device-id.js';
import { PlainError } from '../errors.js';

/** Where Linux keeps them. Tests point this elsewhere. */
export const places = { list: '/sys/class/usbmisc', devices: '/dev/usb' };

const nap = (ms) => new Promise((r) => setTimeout(r, ms));

/** @returns {Promise<{path: string, deviceId: string}[]>} */
export async function usbPrinters() {
  if (process.platform === 'win32') return (await import('./usb-windows.js')).list();
  if (process.platform !== 'linux') return [];
  const names = (await readdir(places.list).catch(() => [])).filter((n) => /^lp\d+$/.test(n));
  return Promise.all(names.map(async (n) => ({ path: `${places.devices}/${n}`, deviceId: (await readFile(`${places.list}/${n}/device/ieee1284_id`, 'utf8').catch(() => '')).trim() })));
}

/** The same printer, wherever it's plugged in today. */
async function locate({ path, deviceId }) {
  const all = await usbPrinters();
  const same = (a, b) => { const [x, y] = [a, b].map(parseDeviceId); return x.make === y.make && x.model === y.model && x.serial === y.serial; };
  return all.find((d) => d.path === path && same(d.deviceId, deviceId)) ?? all.find((d) => same(d.deviceId, deviceId)) ?? null;
}

export async function openUsb(connection) {
  const at = connection.anywhere ? connection : await locate(connection);
  if (!at) throw Object.assign(new PlainError('The printer isn’t plugged in, or is switched off.', 'unplugged'), { unreachable: true });
  if (process.platform === 'win32') return { ...(await (await import('./usb-windows.js')).open(at.path)), deviceId: at.deviceId };
  let file;
  try { file = await open(at.path, constants.O_RDWR | constants.O_NONBLOCK | constants.O_NOCTTY); } catch (e) {
    if (e.code === 'EACCES') throw new PlainError('Your account isn’t allowed to use USB printers directly. Ask an administrator to add you to the “lp” group, then sign in again.', 'permission', { cause: e });
    if (e.code === 'EBUSY') throw new PlainError('Another program is using the printer.', 'busy', { cause: e });
    throw e;
  }
  let closed = false;
  return {
    deviceId: at.deviceId,
    async write(chunk) {
      for (let done = 0; done < chunk.length;) {
        if (closed) return;
        try { done += (await file.write(chunk, done, Math.min(16384, chunk.length - done))).bytesWritten; } catch (e) {
          if (e.code !== 'EAGAIN') throw e.code === 'ENODEV' ? new PlainError('The printer was unplugged or switched off.', 'unplugged', { cause: e }) : e;
          await nap(5); // its buffer is full
        }
      }
    },
    replies: (async function* () {
      const room = Buffer.alloc(4096);
      while (!closed) {
        let n = 0;
        try { n = (await file.read(room, 0, room.length)).bytesRead; } catch (e) { if (e.code !== 'EAGAIN') return; }
        if (n) yield Buffer.from(room.subarray(0, n)); else await nap(15);
      }
    })(),
    /** Closing throws away whatever the printer hasn't taken yet, so give it time first. */
    async drain(signal) {
      const ready = await writable(file.fd);
      while (!closed && !signal?.aborted && !ready()) await nap(20);
    },
    async close() { if (closed) return; closed = true; await nap(20); await file.close().catch(() => {}); },
  };
}

/** Node can't ask a device whether it has finished, but the system can. */
async function writable(fd) {
  try {
    const { default: koffi } = await import('koffi');
    const pollfd = koffi.pointer(koffi.struct({ fd: 'int', events: 'short', revents: 'short' }));
    const poll = koffi.load('libc.so.6').func('poll', 'int', [koffi.inout(pollfd), 'ulong', 'int']);
    return () => { const p = { fd, events: 4, revents: 0 }; return poll(p, 1, 0) !== 0; };
  } catch { await nap(2000); return () => true; }
}

/** @param {(link: object) => AsyncIterable<Buffer>} make produces the job, given the open link to answer it */
export async function sendUsb(connection, make, { signal } = {}) {
  const link = await openUsb(connection);
  const stop = () => { link.close().catch(() => {}); }; // a printer that's out of paper would hold up a write for ever
  signal?.addEventListener('abort', stop);
  try {
    for await (const chunk of make(link)) {
      if (signal?.aborted) return;
      await link.write(chunk);
    }
    await link.drain?.(signal);
  } catch (e) { if (!signal?.aborted) throw e; } finally {
    signal?.removeEventListener('abort', stop);
    await link.close();
  }
}
