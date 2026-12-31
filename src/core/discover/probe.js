// Given an address, work out how to print there. This is what makes setup one click:
// try the best way first, then progressively older ones.
import { displayModel, kindOf, needsVendorDriver, parseDeviceId } from '../device-id.js';
import { driverCaps } from '../drivers/index.js';
import { matchPrinter } from '../drivers/match.js';
import { PlainError } from '../errors.js';
import { capsFromIpp, chooseLanguage, describe } from '../ipp/caps.js';
import { IppClient } from '../ipp/client.js';
import { LABEL_SIZES, localPaper, PAPER_SIZES, ROLL_SIZES } from '../media.js';
import { portOpen } from '../transport/sockets.js';
import { snmpGet } from './snmp.js';

const PATHS = ['/ipp/print', '/ipp/printer', '/ipp', '/'];

/** What to assume when a printer can't tell us about itself. */
export function assumedCaps(language, { color = false, dpi } = {}) {
  const kind = kindOf(language);
  const base = { kind, sheetBack: 'normal', maxCopies: 1, assumed: true, pjl: true };
  if (kind === 'receipt') return { ...base, color: false, duplex: false, media: ROLL_SIZES, defaultMedia: ROLL_SIZES[0], margins: { top: 0, right: 0, bottom: 0, left: 0 }, dpis: [203] };
  if (kind === 'label') return { ...base, color: false, duplex: false, media: LABEL_SIZES, defaultMedia: LABEL_SIZES[0], margins: { top: 150, right: 150, bottom: 150, left: 150 }, dpis: [dpi ?? 203] };
  return { ...base, color, duplex: true, media: PAPER_SIZES, defaultMedia: localPaper(), margins: { top: 423, right: 423, bottom: 423, left: 423 }, dpis: [300, 600] };
}

const looksColour = (text) => /colou?r|\bCLJ\b|\bC\d{3,4}[a-z]*\b|MFC-(J|L8|L9|9)|HL-(L8|L9|3|4)|phaser 6/i.test(text ?? '');

/** How to use a match: the language, what the printer can do, and what to remember about it. */
export async function setUpFor(match, { about = '', color } = {}) {
  const { language, driver, name, similar, firmware } = match;
  if (driver) return { language, caps: await driverCaps(driver), ...(similar ? { likeModel: name } : {}), ...(firmware ? { firmware: {} } : {}) };
  return { language, caps: assumedCaps(language, { color: color ?? looksColour(about), dpi: /300 ?dpi/i.test(about) ? 300 : 203 }) };
}

export async function probeIpp(target, { system = false, timeout = 6000 } = {}) {
  const client = new IppClient(target);
  const attrs = await client.attributes(timeout);
  const { raw, ...match } = chooseLanguage(attrs, { system });
  if (!match.language) return null;
  const how = raw ? await setUpFor(match, { color: Boolean(attrs['color-supported']?.[0]) }) : { language: match.language, caps: capsFromIpp(attrs, match.language, { system }) };
  return { ...describe(attrs), ...how, connection: { type: 'ipp', url: client.url, ...(target.socketPath ? { socketPath: target.socketPath } : {}), ...(raw ? { octets: true } : {}) } };
}

const urlHost = (host) => (host.includes(':') ? `[${host}]` : host);

/**
 * @param {string} host
 * @param {{ippPort?: number, ippPath?: string, secure?: boolean, rawPort?: number|null, rawOnly?: boolean, queue?: string, model?: string}} hints
 */
export async function probeHost(host, hints = {}) {
  const ippPort = hints.ippPort ?? 631;
  const rawPort = hints.rawPort === undefined ? 9100 : hints.rawPort;
  const [ipp, raw, lpd, snmp] = await Promise.all([
    !hints.rawOnly && portOpen(host, ippPort), rawPort !== null && portOpen(host, rawPort), !hints.rawOnly && portOpen(host, 515),
    snmpGet(host, ['deviceId', 'deviceDescription', 'systemDescription']),
  ]);

  if (ipp) {
    paths: for (const path of [...new Set([hints.ippPath, ...PATHS].filter(Boolean))]) {
      for (const scheme of hints.secure ? ['ipps', 'ipp'] : ['ipp', 'ipps']) {
        try {
          const found = await probeIpp({ url: `${scheme}://${urlHost(host)}:${ippPort}${path}` });
          if (found) return found;
        } catch (e) {
          if (e instanceof PlainError) throw e;
          if (e.code === 'ETIMEDOUT') break paths; // it accepts connections but doesn't speak IPP
        }
      }
    }
  }

  if (!raw && !lpd) return null;
  const id = parseDeviceId(snmp.deviceId);
  const model = displayModel(id) || hints.model || snmp.deviceDescription || '';
  const about = `${model} ${id.description} ${snmp.deviceDescription ?? ''} ${snmp.systemDescription ?? ''}`;
  const connection = raw ? { type: 'raw', host, port: rawPort } : { type: 'lpd', host, queue: hints.queue || 'lp' };
  const match = matchPrinter({ make: id.make, model: id.model || model, commands: id.commands, about });
  const name = model || `Printer at ${host}`;
  // Never send test bytes to find out: a receipt printer would print them.
  if (!match) return { name, model, location: '', uuid: null, connection, language: null, caps: null, needsKind: true, stranger: needsVendorDriver(id.commands, model) };
  return { name, model, location: '', uuid: null, connection, ...(await setUpFor(match, { about })) };
}

/** The question asked when a printer won't identify itself. */
export const KINDS = { office: 'pcl5', receipt: 'escpos', label: 'zpl', 'label-tspl': 'tspl', postscript: 'postscript' };

/** "192.168.1.20", "printer.local:9100", "ipp://…", "socket://…", "lpd://host/queue" */
export function parseAddress(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const m = /^(?:(ipps?|https?|socket|lpd):\/\/)?(\[[0-9a-f:]+\]|[^\s/:]+)(?::(\d{1,5}))?(\/\S*)?$/i.exec(t);
  if (!m) return null;
  const [, scheme = '', rawHost, port, path] = m;
  const host = rawHost.replace(/^\[|\]$/g, '');
  const n = port ? Number(port) : undefined;
  if (n !== undefined && (n < 1 || n > 65535)) return null;
  const s = scheme.toLowerCase();
  const hints = {};
  // Raw ports print whatever arrives, so never try talking IPP to something that looks like one.
  if (s === 'socket' || (!s && n >= 9100 && n <= 9109)) { hints.rawPort = n ?? 9100; hints.rawOnly = true; }
  else if (s === 'lpd') { hints.queue = path?.slice(1); hints.rawPort = null; } else {
    hints.ippPort = n;
    hints.ippPath = path && path !== '/' ? path : undefined;
    hints.secure = s === 'ipps' || s === 'https';
  }
  return { host, hints };
}

/** Knock on every door in the local network. Only runs when someone asks for it. */
export async function sweep(addresses, onHost, { signal } = {}) {
  const targets = [];
  for (const own of addresses) {
    const base = own.split('.').slice(0, 3).join('.');
    for (let i = 1; i < 255; i++) if (`${base}.${i}` !== own) targets.push(`${base}.${i}`);
  }
  const next = async () => {
    for (let host = targets.shift(); host && !signal?.aborted; host = targets.shift()) {
      for (const port of [631, 9100, 515]) if (await portOpen(host, port, 500)) { onHost(host); break; }
    }
  };
  await Promise.all(Array.from({ length: 64 }, next));
}
