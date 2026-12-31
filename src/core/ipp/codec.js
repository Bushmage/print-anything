// IPP (RFC 8010) wire format: requests and responses to and from bytes.

export const TAG = {
  operation: 0x01, job: 0x02, end: 0x03, printer: 0x04, unsupportedGroup: 0x05,
  unsupported: 0x10, unknown: 0x12, noValue: 0x13,
  integer: 0x21, boolean: 0x22, enum: 0x23,
  octetString: 0x30, dateTime: 0x31, resolution: 0x32, range: 0x33, collection: 0x34, textLang: 0x35, nameLang: 0x36, endCollection: 0x37,
  text: 0x41, name: 0x42, keyword: 0x44, uri: 0x45, uriScheme: 0x46, charset: 0x47, language: 0x48, mimeType: 0x49, memberName: 0x4a,
};

export const OP = {
  printJob: 0x02, validateJob: 0x04, createJob: 0x05, sendDocument: 0x06, cancelJob: 0x08, getJobAttributes: 0x09,
  getJobs: 0x0a, getPrinterAttributes: 0x0b, cancelMyJobs: 0x39, closeJob: 0x3b, identifyPrinter: 0x3c,
  cupsGetPrinters: 0x4002,
};

/**
 * @typedef {[tag: string, name: string, value: any]} Attr   value may be an array for 1setOf
 * @param {{version?: number[], code: number, requestId: number, groups: [string, Attr[]][]}} msg
 */
export function encodeIpp({ version = [2, 0], code, requestId, groups }) {
  const parts = [];
  const head = Buffer.alloc(8);
  head[0] = version[0];
  head[1] = version[1];
  head.writeUInt16BE(code, 2);
  head.writeUInt32BE(requestId, 4);
  parts.push(head);
  for (const [group, attrs] of groups) {
    parts.push(Buffer.from([TAG[group]]));
    for (const attr of attrs) writeAttr(parts, attr);
  }
  parts.push(Buffer.from([TAG.end]));
  return Buffer.concat(parts);
}

function writeAttr(parts, [tag, name, value]) {
  // A collection is itself a list of members, so tell one collection from several.
  const single = !Array.isArray(value) || (tag === 'collection' && typeof value[0]?.[0] === 'string');
  const values = single ? [value] : value;
  values.forEach((v, i) => writeValue(parts, tag, i === 0 ? name : '', v));
}

function writeRaw(parts, tag, name, body) {
  const n = Buffer.from(name, 'utf8');
  const buf = Buffer.alloc(5 + n.length + body.length);
  buf[0] = tag;
  buf.writeUInt16BE(n.length, 1);
  n.copy(buf, 3);
  buf.writeUInt16BE(body.length, 3 + n.length);
  body.copy(buf, 5 + n.length);
  parts.push(buf);
}

function writeValue(parts, tag, name, v) {
  if (tag === 'collection') {
    writeRaw(parts, TAG.collection, name, Buffer.alloc(0));
    for (const [memberTag, memberName, memberValue] of v) {
      writeRaw(parts, TAG.memberName, '', Buffer.from(memberName));
      for (const mv of Array.isArray(memberValue) && memberTag !== 'collection' ? memberValue : [memberValue]) writeValue(parts, memberTag, '', mv);
    }
    writeRaw(parts, TAG.endCollection, '', Buffer.alloc(0));
    return;
  }
  writeRaw(parts, TAG[tag], name, valueBytes(tag, v));
}

function valueBytes(tag, v) {
  switch (tag) {
    case 'integer': case 'enum': { const b = Buffer.alloc(4); b.writeInt32BE(v); return b; }
    case 'boolean': return Buffer.from([v ? 1 : 0]);
    case 'range': { const b = Buffer.alloc(8); b.writeInt32BE(v.lower); b.writeInt32BE(v.upper, 4); return b; }
    case 'resolution': { const b = Buffer.alloc(9); b.writeInt32BE(v.x); b.writeInt32BE(v.y, 4); b[8] = 3; return b; }
    case 'dateTime': {
      const b = Buffer.alloc(11);
      b.writeUInt16BE(v.getUTCFullYear());
      b.set([v.getUTCMonth() + 1, v.getUTCDate(), v.getUTCHours(), v.getUTCMinutes(), v.getUTCSeconds(), 0, 43, 0, 0], 2);
      return b;
    }
    case 'unsupported': case 'unknown': case 'noValue': return Buffer.alloc(0);
    default: return Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
  }
}

/** Thrown when more bytes are needed; lets a server parse headers off a stream. */
export class NeedMoreData extends Error {}

/** @returns {{version:number[], code:number, requestId:number, groups:{tag:number, attrs:Record<string, any[]>}[], length:number}} */
export function decodeIpp(buf) {
  let pos = 0;
  const need = (n) => { if (pos + n > buf.length) throw new NeedMoreData('IPP message is incomplete'); };
  need(8);
  const msg = { version: [buf[0], buf[1]], code: buf.readUInt16BE(2), requestId: buf.readUInt32BE(4), groups: [], length: 0 };
  pos = 8;

  const readRaw = () => {
    need(3);
    const tag = buf[pos];
    const nameLength = buf.readUInt16BE(pos + 1);
    need(5 + nameLength);
    const name = buf.toString('utf8', pos + 3, pos + 3 + nameLength);
    const length = buf.readUInt16BE(pos + 3 + nameLength);
    need(5 + nameLength + length);
    const start = pos + 5 + nameLength;
    pos = start + length;
    return { tag, name, body: buf.subarray(start, pos) };
  };

  const readCollection = (depth) => {
    if (depth > 16) throw new Error('IPP collection is nested too deeply');
    const out = {};
    let member = null;
    for (;;) {
      const { tag, body } = readRaw();
      if (tag === TAG.endCollection) return out;
      if (tag === TAG.memberName) { member = body.toString(); out[member] = []; continue; }
      const value = tag === TAG.collection ? readCollection(depth + 1) : parseValue(tag, body);
      if (member !== null) out[member].push(value);
    }
  };

  let group = null;
  let current = null;
  for (;;) {
    need(1);
    const tag = buf[pos];
    if (tag === TAG.end) { pos++; break; }
    if (tag < 0x10) { pos++; group = { tag, attrs: {} }; msg.groups.push(group); current = null; continue; }
    const raw = readRaw();
    if (!group) throw new Error('IPP attribute outside any group');
    if (raw.name) { current = raw.name; group.attrs[current] = []; }
    const value = raw.tag === TAG.collection ? readCollection(0) : parseValue(raw.tag, raw.body);
    if (current && value !== undefined) group.attrs[current].push(value);
  }
  msg.length = pos;
  return msg;
}

function parseValue(tag, b) {
  switch (tag) {
    case TAG.integer: case TAG.enum: return b.length >= 4 ? b.readInt32BE(0) : undefined;
    case TAG.boolean: return b[0] !== 0;
    case TAG.range: return { lower: b.readInt32BE(0), upper: b.readInt32BE(4) };
    case TAG.resolution: {
      const k = b[8] === 4 ? 2.54 : 1; // 4 = dots per centimetre
      return { x: Math.round(b.readInt32BE(0) * k), y: Math.round(b.readInt32BE(4) * k) };
    }
    case TAG.textLang: case TAG.nameLang: {
      const at = 2 + b.readUInt16BE(0);
      return b.toString('utf8', at + 2, at + 2 + b.readUInt16BE(at));
    }
    case TAG.octetString: case TAG.dateTime: return Buffer.from(b);
    default:
      if (tag >= 0x10 && tag < 0x20) return undefined; // unsupported / unknown / no-value
      return b.toString('utf8');
  }
}

export const first = (attrs, name) => attrs?.[name]?.[0];
