// Bonjour: hearing printers announce themselves, and announcing the ones we share.
import { EventEmitter } from 'node:events';
import { networkInterfaces } from 'node:os';
import createMdns from 'multicast-dns';

const TYPES = ['_ipp._tcp.local', '_ipps._tcp.local', '_pdl-datastream._tcp.local', '_printer._tcp.local', '_uscan._tcp.local', '_uscans._tcp.local'];
const lower = (s) => s.toLowerCase();

export function parseTxt(data) {
  const out = {};
  for (const item of [].concat(data ?? [])) {
    const s = item.toString('utf8');
    const at = s.indexOf('=');
    if (at > 0) out[s.slice(0, at).toLowerCase()] = s.slice(at + 1);
  }
  return out;
}

export function localAddresses() {
  return Object.values(networkInterfaces()).flat().filter((a) => a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

/** Emits 'service' {type, name, host, address, port, txt} and 'gone' {type, name}. */
export class Mdns extends EventEmitter {
  #mdns = null;
  #services = new Map();
  #addresses = new Map();
  #timers = [];
  #published = new Map();

  start() {
    if (this.#mdns) return;
    this.#mdns = createMdns();
    this.#mdns.on('error', (e) => { this.emit('unavailable', e); this.#mdns = null; });
    this.#mdns.on('warning', () => {});
    this.#mdns.on('response', (r, from) => this.#heard([...r.answers, ...r.additionals], from));
    this.#mdns.on('query', (q, from) => this.#answer(q, from));
    this.#mdns.on('ready', () => { this.search(); for (const p of this.#published.values()) this.#announce(p); });
    this.#timers.push(setInterval(() => this.#ask(), 60_000));
    for (const t of this.#timers) t.unref();
  }

  search() {
    for (const wait of [0, 700, 2000, 4000]) { const t = setTimeout(() => this.#ask(), wait); t.unref(); }
  }

  #ask() { this.#mdns?.query(TYPES.map((name) => ({ name, type: 'PTR' }))); }

  #heard(records, from) {
    const touched = new Set();
    for (const r of records) {
      if (r.type === 'PTR' && TYPES.includes(lower(r.name))) {
        const key = lower(r.data);
        if (r.ttl === 0) {
          const s = this.#services.get(key);
          if (s) { this.#services.delete(key); this.emit('gone', s); }
          continue;
        }
        if (!this.#services.has(key)) this.#services.set(key, { type: lower(r.name).split('.')[0], name: r.data.slice(0, -r.name.length - 1), full: r.data });
        touched.add(key);
      }
    }
    for (const r of records) {
      const key = lower(r.name ?? '');
      if (r.type === 'A') { this.#addresses.set(key, r.data); for (const [k, s] of this.#services) if (s.host && lower(s.host) === key) touched.add(k); }
      const s = this.#services.get(key);
      if (!s) continue;
      if (r.type === 'SRV') { s.host = r.data.target; s.port = r.data.port; s.from = from.address; touched.add(key); }
      if (r.type === 'TXT') { s.txt = parseTxt(r.data); touched.add(key); }
    }
    for (const key of touched) {
      const s = this.#services.get(key);
      if (!s) continue;
      if (!s.host || !s.txt) {
        if ((s.asked = (s.asked ?? 0) + 1) <= 5) this.#mdns?.query([{ name: s.full, type: 'SRV' }, { name: s.full, type: 'TXT' }]);
        continue;
      }
      const address = this.#addresses.get(lower(s.host));
      if (!address && (s.askedHost = (s.askedHost ?? 0) + 1) <= 2) this.#mdns?.query([{ name: s.host, type: 'A' }]);
      const found = { type: s.type, name: s.name, host: s.host, address: address ?? s.from, port: s.port, txt: s.txt };
      const print = JSON.stringify(found);
      if (print !== s.last) { s.last = print; this.emit('service', found); }
    }
  }

  // ——— Announcing ———

  /** @param {{id: string, name: string, port: number, txt: Record<string,string>, subtypes?: string[]}} service */
  publish(service) {
    this.unpublish(service.id);
    const type = '_ipp._tcp.local';
    const p = { ...service, type, full: `${service.name}.${type}`, host: `printanything-${service.id}.local` };
    this.#published.set(service.id, p);
    this.#announce(p);
  }

  unpublish(id) {
    const p = this.#published.get(id);
    if (!p) return;
    this.#published.delete(id);
    this.#mdns?.respond({ answers: this.#pointers(p).map((r) => ({ ...r, ttl: 0 })) });
  }

  #announce(p) {
    for (const wait of [0, 1000]) {
      setTimeout(() => { if (this.#published.get(p.id) === p) this.#mdns?.respond({ answers: [...this.#pointers(p), ...this.#details(p)] }); }, wait).unref();
    }
  }

  #pointers(p) {
    return [{ name: p.type, type: 'PTR', ttl: 4500, data: p.full }, ...(p.subtypes ?? []).map((s) => ({ name: `_${s}._sub.${p.type}`, type: 'PTR', ttl: 4500, data: p.full }))];
  }

  #details(p) {
    return [
      { name: p.full, type: 'SRV', ttl: 120, flush: true, data: { priority: 0, weight: 0, port: p.port, target: p.host } },
      { name: p.full, type: 'TXT', ttl: 4500, flush: true, data: Object.entries(p.txt).map(([k, v]) => Buffer.from(`${k}=${v}`).subarray(0, 255)) },
      ...localAddresses().map((data) => ({ name: p.host, type: 'A', ttl: 120, flush: true, data })),
    ];
  }

  #answer(query, from) {
    for (const p of this.#published.values()) {
      const answers = [];
      const extra = [];
      for (const q of query.questions) {
        const name = lower(q.name);
        const wants = (t) => q.type === t || q.type === 'ANY';
        for (const r of this.#pointers(p)) if (wants('PTR') && name === lower(r.name)) { answers.push(r); extra.push(...this.#details(p)); }
        if (wants('PTR') && name === '_services._dns-sd._udp.local') answers.push({ name: q.name, type: 'PTR', ttl: 4500, data: p.type });
        for (const r of this.#details(p)) if (wants(r.type) && name === lower(r.name)) answers.push(r);
      }
      if (!answers.length) continue;
      if (from.port !== 5353) {
        // A simple one-shot resolver: reply to it directly, echoing its question.
        const plain = (r) => ({ ...r, flush: false, ttl: Math.min(r.ttl, 10) });
        this.#mdns.respond({ id: query.id, questions: query.questions, answers: answers.map(plain), additionals: extra.map(plain) }, from);
      } else this.#mdns.respond({ answers, additionals: extra });
    }
  }

  async stop() {
    this.#timers.forEach(clearInterval);
    this.#timers = [];
    for (const id of [...this.#published.keys()]) this.unpublish(id);
    const m = this.#mdns;
    if (!m) return;
    await new Promise((resolve) => setTimeout(resolve, 50)); // let the goodbyes leave
    this.#mdns = null;
    await new Promise((resolve) => m.destroy(resolve));
  }
}
