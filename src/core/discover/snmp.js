// Just enough SNMP v1 to ask an older network printer who it is. Broadcasting this
// question is how printers were found before Bonjour, and nearly all still answer.
import dgram from 'node:dgram';
import { networkInterfaces } from 'node:os';

export const OID = {
  deviceType: '1.3.6.1.2.1.25.3.2.1.2.1',
  deviceDescription: '1.3.6.1.2.1.25.3.2.1.3.1',
  systemDescription: '1.3.6.1.2.1.1.1.0',
  deviceId: '1.3.6.1.4.1.2699.1.2.1.2.1.1.3.1',
};
const PRINTER = '1.3.6.1.2.1.25.3.1.5';

const tlv = (tag, body) => {
  const n = body.length;
  return Buffer.concat([Buffer.from(n < 128 ? [tag, n] : n < 256 ? [tag, 0x81, n] : [tag, 0x82, n >> 8, n & 255]), body]);
};
const int = (v) => { const b = Buffer.alloc(5); b.writeUInt32BE(v, 1); let i = 0; while (i < 4 && b[i] === 0 && !(b[i + 1] & 0x80)) i++; return tlv(2, b.subarray(i)); };
function oidBytes(oid) {
  const [a, b, ...rest] = oid.split('.').map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const part = [n & 127];
    for (let v = n >>> 7; v; v >>>= 7) part.unshift((v & 127) | 128);
    out.push(...part);
  }
  return Buffer.from(out);
}

export function encodeGet(oid, id) {
  const bind = tlv(0x30, Buffer.concat([tlv(6, oidBytes(oid)), tlv(5, Buffer.alloc(0))]));
  const pdu = tlv(0xa0, Buffer.concat([int(id), int(0), int(0), tlv(0x30, bind)]));
  return tlv(0x30, Buffer.concat([int(0), tlv(4, Buffer.from('public')), pdu]));
}

function readTlv(b, pos) {
  if (pos + 2 > b.length) throw new Error('short');
  const tag = b[pos++];
  let n = b[pos++];
  if (n & 128) { let k = n & 127; if (k > 3) throw new Error('long'); n = 0; while (k--) n = (n << 8) | b[pos++]; }
  if (pos + n > b.length) throw new Error('short');
  return { tag, body: b.subarray(pos, pos + n), end: pos + n };
}
const children = (b) => { const out = []; for (let p = 0; p < b.length;) { const t = readTlv(b, p); out.push(t); p = t.end; } return out; };

function oidText(b) {
  const out = [Math.floor(b[0] / 40), b[0] % 40];
  let v = 0;
  for (const c of b.subarray(1)) { v = v * 128 + (c & 127); if (!(c & 128)) { out.push(v); v = 0; } }
  return out.join('.');
}

/** @returns {{id: number, oid: string, value: string}|null} null if malformed or the printer has no answer */
export function decodeReply(b) {
  try {
    const [, , pdu] = children(readTlv(b, 0).body);
    if (pdu.tag !== 0xa2) return null;
    const [id, status, , list] = children(pdu.body);
    if (status.body.some(Boolean)) return null;
    const [name, value] = children(children(list.body)[0].body);
    const text = value.tag === 6 ? oidText(value.body) : value.tag === 4 ? value.body.toString('utf8').replace(/\0+$/, '') : null;
    return text === null ? null : { id: id.body.reduce((a, c) => a * 256 + c, 0), oid: oidText(name.body), value: text };
  } catch { return null; }
}

/** Ask one printer several things; anything unanswered is missing from the result. */
export function snmpGet(host, names, { timeout = 1200, port = 161 } = {}) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const out = {};
    let left = names.length;
    const finish = () => { clearTimeout(timer); clearTimeout(again); socket.close(); resolve(out); };
    const ask = () => names.forEach((n, i) => { if (!(n in out)) socket.send(encodeGet(OID[n], i + 1), port, host, () => {}); });
    const timer = setTimeout(finish, timeout);
    const again = setTimeout(ask, timeout / 2);
    socket.on('error', () => {});
    socket.on('message', (m) => {
      const r = decodeReply(m);
      const n = names[(r?.id ?? 0) - 1];
      if (n && !(n in out)) { out[n] = r.value; if (--left === 0) finish(); }
    });
    ask();
  });
}

export function broadcastAddresses(interfaces = networkInterfaces()) {
  const out = new Set();
  for (const a of Object.values(interfaces).flat()) {
    if (a.family !== 'IPv4' || a.internal) continue;
    const ip = a.address.split('.').map(Number);
    const mask = a.netmask.split('.').map(Number);
    out.add(ip.map((v, i) => (v & mask[i]) | (~mask[i] & 255)).join('.'));
  }
  return [...out];
}

/** Shout "any printers?" on the local network and report each address that says yes. */
export function snmpDiscover(onHost, { addresses = broadcastAddresses(), port = 161, duration = 3000 } = {}) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    const seen = new Set();
    socket.on('error', () => {});
    socket.on('message', (m, from) => {
      const r = decodeReply(m);
      if (r?.value === PRINTER && !seen.has(from.address)) { seen.add(from.address); onHost(from.address); }
    });
    socket.bind(0, () => {
      try { socket.setBroadcast(true); } catch { /* not allowed here */ }
      const ask = () => addresses.forEach((a) => socket.send(encodeGet(OID.deviceType, 1), port, a, () => {}));
      ask();
      const again = setTimeout(ask, Math.min(1000, duration / 2));
      setTimeout(() => { clearTimeout(again); socket.close(); resolve([...seen]); }, duration);
    });
  });
}
