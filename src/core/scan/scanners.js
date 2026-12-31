// Every scanner within reach, whichever way it's reached.
import { EventEmitter } from 'node:events';
import { PlainError } from '../errors.js';
import { portOpen } from '../transport/sockets.js';
import { esclCaps, esclFeederLoaded, esclScan } from './escl.js';
import { saneCaps, saneList, saneScan } from './sane.js';
import { wiaCaps, wiaList, wiaScan } from './wia.js';
import { wsdCaps, wsdDescribe, wsdScan, wsdSearch } from './wsd.js';

const KINDS = {
  escl: { caps: (s) => esclCaps(s.at).then((r) => r.caps), scan: (s, want, o) => esclScan(s.at, s.caps, want, o) },
  wsd: { caps: (s) => wsdCaps(s.at), scan: (s, want, o) => wsdScan(s.at, s.caps, want, { ...o, model: s.name }) },
  sane: { caps: (s) => saneCaps(s.at), scan: (s, want, o) => saneScan(s.at, s.caps, want, o) },
  wia: { caps: (s) => wiaCaps(s.at), scan: (s, want, o) => wiaScan(s.at, s.caps, want, o) },
};
const RANK = ['escl', 'wsd', 'wia', 'sane'];
const urlHost = (h) => (h.includes(':') ? `[${h}]` : h);
const squash = (s) => (s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

const loopback = (h) => /^(127\.|::1$|localhost$)/.test(h);
/** Is `s` another way to reach `o`? */
function sameScanner(s, o) {
  if (s.host && s.host === o.host) return s.at === o.at || !loopback(s.host) || s.kind !== o.kind;
  if (!(s.kind === 'sane' || s.kind === 'wia') || !o.host) return false;
  // The computer's own list repeats what we reach directly.
  const [a, b] = [squash(s.name), squash(o.name)];
  return s.at.includes(o.host) || (a.length > 4 && b.length > 4 && (a.includes(b) || b.includes(a)));
}

/** Emits 'change' when the list does. */
export class Scanners extends EventEmitter {
  #all = new Map();
  #asking = new Map();

  #put(key, scanner) {
    const old = this.#all.get(key);
    this.#all.set(key, { ...old, key, ...scanner });
    this.emit('change');
    return this.#all.get(key);
  }

  /** @returns {{key: string, name: string, kind: string, host?: string, uuid?: string, caps: object|null}[]} one entry per real scanner */
  list() {
    const all = [...this.#all.values()].sort((a, b) => RANK.indexOf(a.kind) - RANK.indexOf(b.kind));
    return all.filter((s, i) => !all.slice(0, i).some((o) => sameScanner(s, o)))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  get(key) { return this.#all.get(key) ?? null; }

  /** A scanner announced itself over Bonjour. */
  heard({ type, name, host, address, port, txt }) {
    const secure = type === '_uscans';
    const key = `escl:${txt.uuid?.toLowerCase() || `${name}@${host}`.toLowerCase()}`;
    const old = this.#all.get(key);
    const at = `${secure ? 'https' : 'http'}://${urlHost(address)}:${port}/${(txt.rs ?? 'eSCL').replace(/^\/+|\/+$/g, '') || 'eSCL'}/`;
    if (old && (old.at === at || (secure && old.host === address && old.at.startsWith('http:')))) return;
    this.#put(key, { kind: 'escl', name: txt.ty || name, at, host: address, uuid: txt.uuid?.toLowerCase(), caps: old?.caps ?? null });
    this.caps(key).catch(() => {});
  }

  gone({ name, host, txt }) { if (this.#all.delete(`escl:${txt?.uuid?.toLowerCase() || `${name}@${host}`.toLowerCase()}`)) this.emit('change'); }

  /** Is there a scanner at this address? For printers that don't announce theirs. */
  async lookAt(address, { ports = [80, 443, 8080] } = {}) {
    for (const s of this.#all.values()) if (s.host === address && s.caps) return s;
    for (const port of ports) {
      if (!(await portOpen(address, port, 1200))) continue;
      const at = `${port === 443 ? 'https' : 'http'}://${urlHost(address)}:${port}/eSCL/`;
      try {
        const { model, uuid, caps } = await esclCaps(at, { timeout: 5000 });
        const known = [...this.#all.values()].find((s) => s.kind === 'escl' && (s.host === address || (uuid && s.uuid === uuid)));
        return this.#put(known?.key ?? `escl:${uuid || address}`, { kind: 'escl', name: known?.name ?? (model || 'Scanner'), at, host: address, uuid: uuid || undefined, caps });
      } catch { /* no scanner behind this door */ }
    }
    return null;
  }

  async search(addresses, wsd) {
    await Promise.allSettled([
      wsdSearch(addresses, async (found) => {
        const s = await wsdDescribe(found).catch(() => null);
        if (!s) return;
        const key = `wsd:${found.address}`;
        this.#put(key, { kind: 'wsd', name: s.model, at: s.url, host: found.host });
        this.caps(key).catch(() => {});
      }, wsd),
      this.#fromComputer('sane', saneList), this.#fromComputer('wia', wiaList),
    ]);
  }

  async #fromComputer(kind, list) {
    const now = await list();
    for (const [key, s] of this.#all) if (s.kind === kind && !now.some((n) => n.id === s.at)) { this.#all.delete(key); this.emit('change'); }
    for (const { id, name } of now) if (!this.#all.has(`${kind}:${id}`)) this.#put(`${kind}:${id}`, { kind, name, at: id, caps: null });
  }

  /** What it can do. Network scanners that won't say are dropped from the list. */
  caps(key) {
    const s = this.#all.get(key);
    if (!s) return Promise.reject(new PlainError('That scanner has gone away. Search again.', 'gone'));
    if (s.caps) return Promise.resolve(s.caps);
    if (!this.#asking.has(key)) {
      this.#asking.set(key, KINDS[s.kind].caps(s).then((caps) => { this.#put(key, { caps }); return caps; }, (e) => {
        if (process.env.PRINTANYTHING_DEBUG) console.error(s.name, e);
        if (s.host) { this.#all.delete(key); this.emit('change'); }
        throw e;
      }).finally(() => this.#asking.delete(key)));
    }
    return this.#asking.get(key);
  }

  /** @param {import('./common.js').Want & {source: 'auto'|'glass'|'feeder'}} want  @yields {{bytes: Buffer, dpi: number}} */
  async* scan(key, want, { signal } = {}) {
    const caps = await this.caps(key);
    const s = this.#all.get(key);
    let { source } = want;
    if (source === 'auto' || !caps[source]) {
      source = caps.feeder && (!caps.glass || (caps.senses && (await esclFeederLoaded(s.at)))) ? 'feeder' : 'glass';
    }
    const src = caps[source];
    yield* KINDS[s.kind].scan(s, { ...want, source, width: Math.min(want.width || Infinity, src.width), height: Math.min(want.height || Infinity, src.height), duplex: Boolean(want.duplex && source === 'feeder' && src.duplex) }, { signal });
  }
}
