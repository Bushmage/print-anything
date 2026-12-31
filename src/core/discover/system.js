// Printers this computer already knows. On macOS and Linux that's CUPS, reached over
// its socket with the same IPP client used for network printers.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { PlainError } from '../errors.js';
import { first } from '../ipp/codec.js';
import { IppClient } from '../ipp/client.js';

const run = promisify(execFile);
const env = { ...process.env, LC_ALL: 'C', PATH: `${process.env.PATH ?? ''}:/usr/sbin:/usr/bin:/sbin:/bin` };

export const cupsSocket = () => ['/private/var/run/cupsd', '/run/cups/cups.sock', '/var/run/cups/cups.sock'].find((p) => existsSync(p)) ?? null;

export async function cupsPrinters() {
  const socketPath = cupsSocket();
  if (!socketPath) return [];
  const all = await new IppClient({ url: 'ipp://localhost/', socketPath }).systemPrinters();
  return all.map((attrs) => ({ queue: first(attrs, 'printer-name'), deviceUri: first(attrs, 'device-uri') ?? '', attrs, socketPath, url: `ipp://localhost/printers/${encodeURIComponent(first(attrs, 'printer-name'))}` }));
}

/** USB printers that are plugged in, whether or not the system set them up. */
export async function usbDevices() {
  if (process.platform === 'win32' || !cupsSocket()) return [];
  try {
    const { stdout } = await run('lpinfo', ['--include-schemes', 'usb', '-l', '-v'], { env, timeout: 20_000 });
    return parseLpinfo(stdout).filter((d) => d.uri.startsWith('usb:'));
  } catch { return []; }
}

export function parseLpinfo(text) {
  return text.split(/^Device: /m).slice(1).map((block) => {
    const get = (k) => new RegExp(`(?:^|\\n)\\s*${k} = (.*)`).exec(block)?.[1].trim() ?? '';
    return { uri: get('uri'), info: get('info'), model: get('make-and-model'), deviceId: get('device-id') };
  }).filter((d) => d.uri);
}

const adminHelp = () => new PlainError(process.platform === 'linux'
  ? 'Your account isn’t allowed to add printers. Ask an administrator to add you to the “lpadmin” group.'
  : 'Your account isn’t allowed to add printers. Try from an administrator account.', 'permission');

async function lpadmin(args) {
  try { await run('lpadmin', args, { env, timeout: 60_000 }); } catch (e) {
    if (e.code === 'ENOENT') throw new PlainError('This computer’s print system isn’t available.', 'no-system', { cause: e });
    if (/forbidden|not authorized|password|unauthorized/i.test(`${e.stderr}`)) throw adminHelp();
    throw new PlainError(`The computer refused to add the printer. ${String(e.stderr || '').replace(/^lpadmin:\s*/, '').trim()}`.trim(), 'system', { cause: e });
  }
}

/** Give a USB printer a plain pass-through queue; PrintAnything supplies the finished bytes. */
export async function addUsbQueue(name, uri) {
  await lpadmin(['-p', name, '-E', '-v', uri]);
  return { url: `ipp://localhost/printers/${name}`, socketPath: cupsSocket() };
}

/** Put a PrintAnything printer in every other app's print dialog. */
export async function addToSystem(name, label, port, path) {
  if (process.platform === 'win32') {
    const script = 'Add-Printer -Name $env:PRINTANYTHING_NAME -IppURL $env:PRINTANYTHING_URL';
    try {
      await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, PRINTANYTHING_NAME: label, PRINTANYTHING_URL: `http://127.0.0.1:${port}${path}` }, timeout: 60_000, windowsHide: true });
    } catch (e) {
      throw new PlainError('Windows couldn’t add it automatically. This needs Windows 11, or an administrator account.', 'system', { cause: e });
    }
    return label;
  }
  await lpadmin(['-p', name, '-E', '-D', label, '-v', `ipp://localhost:${port}${path}`, '-m', 'everywhere']);
  return name;
}

export async function removeFromSystem(name) {
  if (process.platform === 'win32') {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', 'Remove-Printer -Name $env:PRINTANYTHING_NAME'], { env: { ...process.env, PRINTANYTHING_NAME: name }, timeout: 30_000, windowsHide: true }).catch(() => {});
  } else await lpadmin(['-x', name]).catch(() => {});
}
