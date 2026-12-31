// The one object the app talks to: finds printers, remembers them, runs jobs.
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { CHORES, choreData, chores } from './care.js';
import { displayModel, needsVendorDriver, parseDeviceId } from './device-id.js';
import { cupsPrinters, addToSystem, addUsbQueue, removeFromSystem, usbDevices } from './discover/system.js';
import { assumedCaps, KINDS, parseAddress, probeHost, probeIpp, setUpFor, sweep } from './discover/probe.js';
import { localAddresses, Mdns } from './discover/mdns.js';
import { snmpDiscover } from './discover/snmp.js';
import { convert, sniff } from './document/convert.js';
import { DEFAULT_SETTINGS, resolveJob } from './document/settings.js';
import { Renderer } from './document/renderer.js';
import { entry, searchPrinters } from './drivers/catalog.js';
import { driverCaps } from './drivers/index.js';
import { needsFirmware, wrapFirmware } from './drivers/firmware.js';
import { driverTitle, fromDriver, matchPrinter } from './drivers/match.js';
import { LANGUAGE_NAMES } from './encode/names.js';
import { PlainError } from './errors.js';
import { explain, isUnreachable } from './friendly.js';
import { canIdentify, capsFromIpp, chooseLanguage, FORMATS, isFax, jobAttributes, statusFrom, suppliesFrom, typesFrom, webPage } from './ipp/caps.js';
import { IppClient } from './ipp/client.js';
import { announcement, pathFor, ShareServer } from './ipp/server.js';
import { localPaper, mediaLabel, PAPER_SIZES, parseMedia } from './media.js';
import { Scanners } from './scan/scanners.js';
import { Store } from './store.js';
import { sendLpd, sendRaw } from './transport/sockets.js';
import { sendUsb, usbPrinters } from './transport/usb.js';

const newId = () => randomBytes(5).toString('hex');
const sleep = (ms, signal) => new Promise((resolve) => {
  const t = setTimeout(done, ms);
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
  signal?.addEventListener('abort', done);
});
const DONE = new Set(['done', 'failed', 'canceled']);

export class Engine extends EventEmitter {
  #mdns = new Mdns();
  #found = new Map();
  #looking = 0;
  #screen = new Renderer();
  #press = new Renderer();
  #desk = new Renderer(); // saving and cutting out photos, so neither holds up what's on screen
  #scanners = new Scanners();
  #scan = null;
  #documents = new Map();
  #jobs = new Map();
  #running = new Map();
  #sources = new Map();
  #announced = new Set();
  #timers = [];
  #notify = null;
  #server;

  /**
   * @param {{dataDir: string, htmlToPdf?: Function, windows?: {list(): Promise<object[]>, print(o: object): Promise<void>}, discovery?: boolean}} host
   *   What the surrounding app provides.
   */
  constructor(host) {
    super();
    this.host = host;
    this.store = new Store(join(host.dataDir, 'printanything.json'), { printers: [], selected: null, sharePort: 8631 });
    this.#server = new ShareServer({
      printer: (id) => this.#printer(id, true),
      submit: (o) => this.submit(o),
      job: (id) => this.#jobs.get(id) ?? null,
      cancel: (id) => this.cancel(id),
      identify: (id) => this.emit('identify', id),
    });
  }

  async start() {
    await this.store.load();
    await rm(this.#scansDir(), { recursive: true, force: true }).catch(() => {}); // left behind by a crash
    this.#scanners.on('change', () => this.#changed());
    for (const p of this.store.data.printers) if (p.caps.driver && !p.caps.types) driverCaps(p.caps.driver).then((c) => { p.caps.types = c.types ?? {}; this.#changed(); }).catch(() => {});
    for (const p of this.store.data.printers) { delete p.status; delete p.supplies; delete p.unreachable; } // stale by now
    await this.#reshare();
    if (this.host.discovery !== false) {
      this.#mdns.on('service', (s) => this.#heard(s));
      this.#mdns.on('gone', (s) => { if (s.type?.startsWith('_uscan')) return this.#scanners.gone(s); if (this.#found.delete(`${s.name}@${s.host}`.toLowerCase())) this.#changed(); });
      this.#mdns.on('unavailable', () => {});
      this.#mdns.start();
      this.search();
    }
    this.#timers.push(setInterval(() => this.refreshStatus(), 30_000).unref());
    this.refreshStatus();
  }

  async stop() {
    this.#timers.forEach(clearInterval);
    for (const { abort } of this.#running.values()) abort.abort();
    this.#scan?.abort.abort();
    await this.#server.close();
    await this.#mdns.stop();
    await Promise.all([this.#screen.destroy(), this.#press.destroy(), this.#desk.destroy()]);
    await rm(this.#scansDir(), { recursive: true, force: true }).catch(() => {});
    await this.store.save();
  }

  #changed() {
    this.#notify ??= setTimeout(() => { this.#notify = null; this.emit('state', this.state()); }, 40);
  }

  /** Everything the window shows, as plain data. */
  state() {
    return {
      printers: this.store.data.printers.map((p) => ({
        id: p.id, name: p.name, model: p.model, location: p.location, caps: p.caps, media: p.media ?? p.caps.defaultMedia, shared: Boolean(p.shared), inSystem: Boolean(p.systemQueue),
        papers: p.caps.media.map((name) => ({ name, label: mediaLabel(name) })), status: p.status ?? { level: 'unknown', text: '' }, supplies: p.supplies ?? [],
        speaks: p.language === 'driver' ? `${LANGUAGE_NAMES.driver}, through the ${driverTitle(p.caps.driver)} driver` : LANGUAGE_NAMES[p.language], likeModel: p.likeModel ?? '', canChoose: !(p.connection.type === 'windows' || (p.connection.type === 'ipp' && !p.connection.octets)), firmware: p.firmware ? { have: Boolean(p.firmware.file) } : null, via: p.connection.type === 'usb' ? 'USB' : via(p.connection), language: p.language, settings: p.settings ?? {},
        types: Object.keys(p.caps.types ?? {}), chores: chores(p), identify: Boolean(p.identify), web: Boolean(this.webPage(p.id)), fax: Boolean(p.fax),
      })),
      selected: this.store.data.selected,
      scanners: this.#scanners.list().map((s) => ({ key: s.key, name: s.name, caps: s.caps && scanCaps(s.caps), of: this.store.data.printers.filter((p) => belongs(s, p)).map((p) => p.id) })),
      scanner: this.store.data.scanner ?? null,
      scan: this.#scan && { page: this.#scan.page, copy: this.#scan.copy, name: this.#scan.name, stopping: this.#scan.abort.signal.aborted },
      found: this.#visible(),
      looking: this.#looking > 0,
      jobs: [...this.#jobs.values()].reverse().map(({ id, name, printerId, state, sheet, sheets, message, warn, from, fax }) => ({ id, name, printerId, state, sheet, sheets, message, warn, from, fax })),
    };
  }

  // ——— Finding printers ———

  async #look(work) {
    this.#looking++;
    this.#changed();
    try { return await work(); } finally { this.#looking--; this.#changed(); }
  }

  /** Quick, quiet and safe to run any time. */
  async search() {
    this.#mdns.search();
    await this.#look(() => Promise.allSettled([this.#systemSearch(), this.#usbSearch(), snmpDiscover((host) => this.#foundHost(host)), this.#scannerSearch(), sleep(3500)]));
  }

  /** Scanners announce themselves, answer a call, are plugged in, or are the other half of a printer we know. */
  async #scannerSearch() {
    const hosts = new Set([...this.store.data.printers.map((p) => (p.connection.socketPath ? null : hostOf(p.connection))), ...(this.store.data.scanHosts ?? [])].filter(Boolean));
    await Promise.allSettled([this.#scanners.search(localAddresses()), ...[...hosts].map((h) => this.#scanners.lookAt(h))]);
  }

  /** Try every address on the local network. For stubborn printers, when asked. */
  async searchHarder() {
    await this.#look(() => Promise.allSettled([this.search(), sweep(localAddresses(), (host) => this.#foundHost(host))]));
  }

  #add(key, entry) {
    this.#found.set(key, { ...this.#found.get(key), key, ...entry });
    this.#changed();
  }

  #heard(s) {
    if (s.txt.printanything || s.txt.platen || s.port === 0) return;
    if (s.type.startsWith('_uscan')) { this.#scanners.heard(s); return; }
    const key = `${s.name}@${s.host}`.toLowerCase();
    const old = this.#found.get(key) ?? { hints: {} };
    const hints = { ...old.hints, model: s.txt.ty || s.txt.product?.replace(/^\(|\)$/g, '') || old.hints.model };
    if (s.type === '_ipp') { hints.ippPort = s.port; hints.ippPath = `/${(s.txt.rp ?? 'ipp/print').replace(/^\//, '')}`; hints.secure = false; }
    if (s.type === '_ipps' && !hints.ippPort) { hints.ippPort = s.port; hints.ippPath = `/${(s.txt.rp ?? 'ipp/print').replace(/^\//, '')}`; hints.secure = true; }
    if (s.type === '_pdl-datastream') hints.rawPort = s.port;
    if (s.type === '_printer') hints.queue = s.txt.rp;
    const uuid = s.txt.uuid?.toLowerCase() ?? old.uuid ?? null;
    this.#add(key, { from: 'network', name: s.name, model: hints.model ?? '', location: s.txt.note ?? old.location ?? '', host: s.address, uuid, hints });
    this.#heal(key, uuid, s);
  }

  /** Printers change address when the router feels like it. Follow them. */
  #heal(key, uuid, s) {
    for (const p of this.store.data.printers) {
      if (!(p.seenAs === key || (uuid && p.uuid === uuid)) || p.connection.socketPath) continue;
      const c = p.connection;
      if (c.type === 'ipp') {
        if (s.type !== '_ipp' && s.type !== '_ipps') continue;
        const u = new URL(c.url.replace(/^ipp/, 'http'));
        if (u.hostname === s.address) continue;
        c.url = c.url.replace(u.hostname, s.address);
      } else if (c.host && c.host !== s.address) c.host = s.address; else continue;
      this.store.save();
      this.refreshStatus();
    }
  }

  #foundHost(host) {
    for (const f of this.#found.values()) if (f.host === host) return;
    this.#add(`host:${host}`, { from: 'network', name: `Printer at ${host}`, model: '', location: '', host, hints: {}, unnamed: true });
    // Fill in its real name when it tells us; until then the address will do.
    probeHost(host).then((p) => {
      const f = this.#found.get(`host:${host}`);
      if (f && p?.name) this.#add(f.key, { name: p.name, model: p.model, location: p.location, uuid: p.uuid, unnamed: false });
      else if (f && !p) { this.#found.delete(f.key); this.#changed(); }
    }).catch(() => {});
  }

  async #systemSearch() {
    if (this.host.windows) {
      for (const p of await this.host.windows.list()) this.#add(`windows:${p.name}`, { from: 'system', name: p.displayName || p.name, model: p.description ?? '', location: '', windows: p });
      return;
    }
    for (const q of await cupsPrinters()) {
      if (q.attrs['printer-is-temporary']?.[0]) continue; // CUPS echoing what we already hear on the network
      const label = q.attrs['printer-info']?.[0] || q.queue;
      this.#add(`cups:${q.queue}`, { from: 'system', name: label, model: q.attrs['printer-make-and-model']?.[0] ?? '', location: q.attrs['printer-location']?.[0] ?? '', queue: q });
    }
  }

  async #usbSearch() {
    const [queued, direct] = await Promise.all([usbDevices(), usbPrinters().catch(() => [])]);
    const seen = new Set();
    const add = (d, where) => {
      const id = parseDeviceId(d.deviceId);
      const model = displayModel(id) || d.model || 'USB printer';
      const same = `${model} ${id.serial}`.toLowerCase();
      if (seen.has(same) && !d.uri) return;
      seen.add(same);
      this.#add(`usb:${d.uri ?? d.path}`, { from: 'usb', name: model, model, location: '', usb: { uri: d.uri, make: id.make, model: id.model || d.model, commands: id.commands, direct: where } });
    };
    for (const d of queued) add(d, direct.find((x) => sameDevice(x.deviceId, d.deviceId)));
    for (const d of direct) if (d.deviceId) add(d, d);
  }

  /** What to list: no duplicates, none of our own reflections, nothing already added. */
  #visible() {
    const all = [...this.#found.values()];
    const saved = this.store.data.printers;
    const uris = all.filter((f) => f.queue).map((f) => decodeURIComponent(safe(f.queue.deviceUri)).toLowerCase());
    return all.filter((f) => {
      if (saved.some((p) => p.seenAs === f.key || (p.uuid && p.uuid === f.uuid) || (f.host && !f.hints?.ippPort && !f.hints?.rawPort && hostOf(p.connection) === f.host))) return false;
      if (f.queue) {
        const uri = decodeURIComponent(safe(f.queue.deviceUri)).toLowerCase();
        if (/^(printanything|platen)_/.test(f.queue.queue) || uri.includes('/ipp/print/') && new RegExp(`:${this.#server.port}/`).test(uri)) return false;
        // Prefer reaching a modern printer directly over going through the computer's queue.
        if (all.some((o) => o.hints?.ippPort && ((o.uuid && uri.includes(o.uuid)) || uri.includes(`${o.name.toLowerCase()}._ipp`)))) return false;
      }
      if (f.windows && saved.some((p) => p.systemQueue === f.windows.name)) return false;
      // On Windows the maker's driver, where there is one, is the surer way.
      if (f.usb && all.some((o) => o.windows && alike(o.model || o.name, f.model))) return false;
      if (f.usb?.uri && uris.includes(decodeURIComponent(safe(f.usb.uri)).toLowerCase())) return false;
      if (f.key.startsWith('host:') && all.some((o) => o !== f && o.host === f.host && !o.key.startsWith('host:'))) return false;
      return true;
    }).map(({ key, name, model, location, from, host }) => ({ key, name, model: model === name ? '' : model, location, from, host }))
      .sort((a, b) => (a.from === b.from ? a.name.localeCompare(b.name) : a.from === 'usb' ? -1 : b.from === 'usb' ? 1 : a.from === 'network' ? -1 : 1));
  }

  // ——— Adding printers ———

  /** Set up something from the list. Returns {printer} or {needsKind}; `kind` is a sort of printer or {model}. */
  async add(key, kind) {
    const f = this.#found.get(key);
    if (!f) throw new PlainError('That printer has gone away. Search again.', 'gone');
    let made;
    if (f.windows) made = { name: f.name, model: f.model, language: 'windows', connection: { type: 'windows', queue: f.windows.name }, caps: f.windows.caps };
    else if (f.queue) made = await probeIpp(f.queue, { system: true });
    else if (f.usb) made = await this.#setUpUsb(f, kind);
    else made = await this.#probe(f.host, f.hints, kind);
    if (made?.needsKind) return { needsKind: true, name: f.name, stranger: made.stranger };
    if (!made) throw new PlainError(`${f.name} isn’t answering. Make sure it’s awake, then try again.`, 'silent');
    if (f.from === 'network' && !f.unnamed) { made.name = f.name; made.uuid ??= f.uuid; }
    if (f.queue) made.name = f.name;
    return { printer: this.#save({ ...made, seenAs: key }) };
  }

  async addAddress(text, kind) {
    const at = parseAddress(text);
    if (!at) throw new PlainError('That doesn’t look like an address. It’s usually four numbers, like 192.168.1.20.', 'address');
    const made = await this.#look(() => this.#probe(at.host, at.hints, kind));
    if (!made) throw new PlainError(`Nothing at ${at.host} answers like a printer. Check the address on the printer’s network screen.`, 'silent');
    if (made.needsKind) return { needsKind: true, name: made.name, stranger: made.stranger };
    return { printer: this.#save(made) };
  }

  async #probe(host, hints, kind) {
    const made = await probeHost(host, hints);
    if (made?.needsKind && kind) {
      const about = await chosen(kind);
      return { ...made, needsKind: false, name: made.model || kind.model && about.model || { receipt: 'Receipt printer', label: 'Label printer', page: 'Printer' }[about.caps.kind], ...about, model: made.model || about.model };
    }
    return made;
  }

  async #setUpUsb(f, kind) {
    const { uri, direct, make, model, commands } = f.usb;
    const match = kind ? null : matchPrinter({ make, model, commands });
    if (!match && !kind) return { needsKind: true, stranger: needsVendorDriver(commands, f.model) };
    const about = match ? await setUpFor(match, { about: f.model }) : await chosen(kind);
    const made = { name: f.name, ...about, model: f.model, location: '' };
    const straight = direct && { type: 'usb', path: direct.path, deviceId: direct.deviceId };
    if (about.caps.twoWay || about.firmware) {
      // These need answers from the printer, which a print queue doesn't pass on.
      if (straight) return { ...made, connection: straight };
      if (about.caps.twoWay) throw new PlainError(`PrintAnything can’t reach ${f.name} directly on this computer. Install its maker’s driver, and it will show up here by itself.`, 'vendor-driver');
    }
    if (!uri) return { ...made, connection: straight };
    try {
      return { ...made, connection: { type: 'ipp', ...(await addUsbQueue(`printanything_usb_${newId()}`, uri)), octets: true, rawQueue: true, uri } };
    } catch (e) {
      if (straight && e.code === 'permission') return { ...made, connection: straight };
      throw e;
    }
  }

  #save(made) {
    const list = this.store.data.printers;
    const same = list.find((p) => (made.uuid && p.uuid === made.uuid) || via(p.connection) === via(made.connection));
    const p = { ...same, id: same?.id ?? newId(), name: made.name || made.model || 'Printer', model: made.model ?? '', location: made.location ?? '', uuid: made.uuid ?? null, seenAs: made.seenAs ?? same?.seenAs, connection: made.connection, language: made.language, caps: made.caps, likeModel: made.likeModel, firmware: made.firmware && { ...same?.firmware, ...made.firmware } };
    if (same) list[list.indexOf(same)] = p; else list.push(p);
    this.store.data.selected = p.id;
    if (!p.connection.socketPath && hostOf(p.connection)) this.#scanners.lookAt(hostOf(p.connection)).catch(() => {});
    this.store.save();
    this.#changed();
    this.refreshStatus();
    return p.id;
  }

  #printer(id, quiet = false) {
    const p = this.store.data.printers.find((x) => x.id === id);
    if (!p && !quiet) throw new PlainError('That printer is no longer set up.', 'gone');
    return p ?? null;
  }

  /** Printers PrintAnything knows by name, for choosing by hand. */
  models(text) { return searchPrinters(String(text ?? '')).map(({ key, name }) => ({ key, name })); }

  /** The start-up file some small LaserJets need after every power-on. */
  async setFirmware(id, path) {
    const p = this.#printer(id);
    if ((await stat(path)).size > 8e6) throw new PlainError('That file is too big to be a printer’s start-up file.', 'firmware');
    p.firmware = { file: wrapFirmware(await readFile(path)).toString('base64') };
    this.store.save();
    this.#changed();
  }

  select(id) { this.#printer(id); this.store.data.selected = id; this.store.save(); this.#changed(); }

  /** Change what the person can change: name, sharing, paper, remembered settings, label resolution. */
  async update(id, { name, shared, media, settings, dpi, kind, model }) {
    const p = this.#printer(id);
    if (typeof name === 'string' && name.trim()) p.name = name.trim().slice(0, 60);
    if (media && p.caps.media.includes(media)) p.media = media;
    if (settings) p.settings = pick(settings, ['color', 'duplex', 'scale', 'quality']);
    if (model || (p.caps.assumed && kind && KINDS[kind])) {
      const { caps, language, likeModel, firmware, model: called } = await chosen(model ? { model } : kind);
      if (caps.twoWay && p.connection.type !== 'usb') throw new PlainError('That model only works when it’s plugged straight into this computer by USB. Remove this printer and add it from the list.', 'two-way');
      if (called) { if (p.name === p.model) p.name = called; p.model = called; }
      Object.assign(p, { caps, language, likeModel, firmware: firmware && (p.firmware ?? firmware), media: undefined });
    }
    if (p.caps.kind === 'label' && p.caps.assumed && [203, 300, 600].includes(dpi)) p.caps.dpis = [dpi];
    if (typeof shared === 'boolean') p.shared = shared;
    this.store.save();
    if (shared !== undefined || name || media || kind || model) await this.#reshare();
    this.#changed();
  }

  async remove(id) {
    const p = this.#printer(id);
    for (const j of this.#jobs.values()) if (j.printerId === id && !DONE.has(j.state)) this.cancel(j.id);
    if (p.systemQueue) await removeFromSystem(p.systemQueue);
    if (p.connection.rawQueue) await removeFromSystem(decodeURIComponent(p.connection.url.split('/').pop()));
    this.store.data.printers = this.store.data.printers.filter((x) => x !== p);
    if (this.store.data.selected === id) this.store.data.selected = this.store.data.printers[0]?.id ?? null;
    this.store.save();
    await this.#reshare();
    this.#changed();
  }

  // ——— Being a printer for everything else ———

  async #reshare() {
    const { printers } = this.store.data;
    const shared = printers.filter((p) => p.shared);
    const needed = printers.some((p) => p.shared || p.systemQueue);
    if (needed) {
      const port = await this.#server.listen(this.store.data.sharePort, shared.length > 0);
      if (port !== this.store.data.sharePort) { this.store.data.sharePort = port; this.store.save(); }
    } else await this.#server.close();
    for (const p of printers) if (p.shared) this.#mdns.publish(announcement(p, this.#server.port)); else this.#mdns.unpublish(p.id);
    const known = new Set(printers.map((p) => p.id));
    for (const id of this.#announced) if (!known.has(id)) this.#mdns.unpublish(id);
    this.#announced = known;
  }

  async setInSystem(id, on) {
    const p = this.#printer(id);
    if (on && !p.systemQueue) {
      p.systemQueue = `printanything_${p.id}`; // the server must answer before the system asks
      try {
        await this.#reshare();
        p.systemQueue = await addToSystem(p.systemQueue, `${p.name} (PrintAnything)`, this.#server.port, pathFor(p.id));
      } catch (e) { p.systemQueue = undefined; await this.#reshare(); throw e; }
    } else if (!on && p.systemQueue) {
      await removeFromSystem(p.systemQueue);
      p.systemQueue = undefined;
      await this.#reshare();
    }
    this.store.save();
    this.#changed();
  }

  // ——— Status ———

  async refreshStatus() {
    await Promise.all(this.store.data.printers.map((p) => this.#refresh(p).catch(() => {})));
  }

  async #refresh(p) {
    const before = JSON.stringify([p.status, p.supplies]);
    if (p.connection.type === 'ipp') {
      const { url } = p.connection;
      try {
        const attrs = await new IppClient(p.connection).attributes(6000);
        p.status = statusFrom(attrs);
        p.supplies = suppliesFrom(attrs);
        Object.assign(p, { identify: canIdentify(attrs), web: webPage(attrs) });
        if (!p.connection.octets) p.caps.types = typesFrom(attrs);
        if (p.fax === undefined) await this.#findFax(p);
      } catch (e) {
        if (p.connection.url !== url) return p.status; // it moved while we were asking
        p.status = { level: 'stop', text: isUnreachable(e) ? 'Not responding' : 'Needs attention' };
      }
    } else p.status = p.unreachable ? { level: 'stop', text: 'Not responding' } : { level: 'unknown', text: '' }; // it can't say, so don't claim
    if (JSON.stringify([p.status, p.supplies]) !== before) this.#changed();
    return p.status;
  }

  /** All-in-ones answer for their fax line at an address of its own. */
  async #findFax(p) {
    if (p.connection.socketPath || p.connection.octets) { p.fax = null; return; }
    const url = new URL('/ipp/faxout', p.connection.url.replace(/^ipp/, 'http')).href.replace(/^http/, 'ipp');
    try {
      const attrs = await new IppClient({ url }).attributes(4000);
      // Plenty of printers answer at any address. Only a real fax line says it dials.
      const { language } = isFax(attrs) ? chooseLanguage(attrs) : {};
      p.fax = language && language !== 'jpeg' && FORMATS[language] !== 'application/octet-stream' ? { url, language, caps: capsFromIpp(attrs, language) } : null;
    } catch (e) { if (!isUnreachable(e)) p.fax = null; }
  }

  // ——— Looking after the printer ———

  /** Clean the heads, or print the test that shows whether they need it. */
  care(id, chore) {
    const bytes = choreData(this.#printer(id), chore);
    if (!bytes) throw new PlainError('This printer does that from its own screen or settings page.', 'unsupported');
    return this.submit({ printerId: id, name: CHORES[chore], source: { type: 'raw', bytes }, settings: { copies: 1 } });
  }

  async identify(id) { await new IppClient(this.#printer(id).connection).identify(); }

  /** The printer's own settings page, if it has one. */
  webPage(id) {
    const p = this.#printer(id);
    if (p.web) return p.web;
    const host = p.connection.socketPath ? null : hostOf(p.connection);
    return host ? `http://${host.includes(':') ? `[${host}]` : host}/` : null;
  }

  // ——— Documents on screen ———

  /** @param {{path?: string, bytes?: Uint8Array, name?: string}} file */
  async openFile({ path, bytes, name }) {
    if (path) {
      if ((await stat(path)).isDirectory()) throw new PlainError('That’s a folder. Drop the files inside it instead.', 'folder');
      bytes = await readFile(path);
      name = basename(path);
    }
    const paper = this.#printer(this.store.data.selected, true);
    const source = await convert({ bytes: Buffer.from(bytes), name: name ?? 'Document', path }, { htmlToPdf: this.host.htmlToPdf, paper: (paper?.caps.kind === 'page' && (paper.media ?? paper.caps.defaultMedia)) || localPaper() });
    const id = newId();
    const doc = { id, name: name ?? 'Document', source, handle: null, pages: 0 };
    this.#documents.set(id, doc);
    try {
      return await this.#unlock(doc);
    } catch (e) {
      if (e.code === 'password') return { id, name: doc.name, locked: true, pages: 0 };
      this.#documents.delete(id);
      throw e;
    }
  }

  async #unlock(doc, password) {
    const old = doc.handle;
    const { id: handle, pages } = await this.#screen.open({ ...doc.source, password });
    if (password) doc.source.password = password;
    Object.assign(doc, { handle, pages: pages.length, sizes: pages });
    if (old) this.#screen.close(old).catch(() => {});
    return this.#about(doc);
  }

  /** What the window needs to know about a document. */
  about(id) { return this.#about(this.#document(id)); }
  #about({ id, name, source, sizes }) {
    return { id, name, locked: false, pages: sizes.length, sizes, scan: source.type === 'scan', photos: sizes.every((p) => p.photo), pdf: source.type === 'pdf' };
  }

  /** Several pictures, opened as one document. */
  async openPhotos(files) {
    const parts = [];
    for (const { path, bytes, name } of files) {
      const source = await convert({ bytes: path ? await readFile(path) : Buffer.from(bytes), name: name ?? basename(path), path }, { htmlToPdf: this.host.htmlToPdf });
      if (source.type !== 'image' && source.type !== 'heic') throw new PlainError(`${name ?? basename(path)} isn’t a photo.`, 'mixed');
      parts.push(source);
    }
    const doc = { id: newId(), name: `${files.length} photos`, source: { type: 'photos', parts }, handle: null, pages: 0 };
    const about = await this.#unlock(doc);
    this.#documents.set(doc.id, doc);
    return about;
  }

  /** Turn, move or remove a page. @param {'turn'|'remove'|{to: number}} what */
  async edit(id, page, what) {
    const d = this.#document(id);
    const order = (d.source.order ?? Array.from({ length: d.pages }, (_, i) => ({ page: i, turn: 0 }))).map((o) => ({ ...o }));
    if (!order[page]) throw new PlainError('That page isn’t there any more.', 'gone');
    if (what === 'turn') order[page].turn = (order[page].turn + 90) % 360;
    else if (what === 'remove') { if (order.length > 1) order.splice(page, 1); } else order.splice(Math.max(0, Math.min(order.length - 1, what.to)), 0, ...order.splice(page, 1));
    d.source.order = order;
    try { d.sizes = await this.#screen.arrange(d.handle, order); d.pages = d.sizes.length; } catch (e) {
      if (!/no longer open/.test(e.message)) throw e;
      return this.#unlock(d, d.source.password);
    }
    return this.#about(d);
  }

  /** Write a document to a file, or one file per page for pictures. */
  async save(id, { format, path }) {
    const d = this.#document(id);
    const { id: handle } = await this.#desk.open(d.source);
    try { return await this.#desk.save(handle, { format, path }); } finally { this.#desk.close(handle).catch(() => {}); }
  }

  // ——— Scanning ———

  #scansDir() { return join(this.host.dataDir, 'scans'); }

  /** Delete scanned pages once nothing on screen or in the queue needs them. */
  #tidy(dir) {
    if (!dir || [...this.#documents.values(), ...this.#sources.values()].some((x) => x.source.dir === dir) || this.#scan?.dir === dir) return;
    rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  /** Scan into {pages}, telling `onPage` as each arrives. */
  async #collect(key, want, { copy = false, dir, onPage }) {
    if (this.#scan) throw new PlainError('The scanner is already working.', 'busy');
    const scanner = this.#scanners.get(key);
    if (!scanner) throw new PlainError('That scanner has gone away. Search again.', 'gone');
    const abort = new AbortController();
    this.#scan = { page: 1, copy, name: scanner.name, abort, dir };
    this.store.data.scanner = key;
    this.store.save();
    this.#changed();
    await mkdir(dir, { recursive: true });
    const size = parseMedia(want.paper);
    try {
      for await (const { bytes, dpi } of this.#scanners.scan(key, { ...want, photo: Boolean(want.photos), width: size?.width ?? 0, height: size?.height ?? 0 }, { signal: abort.signal })) {
        const path = join(dir, `${newId()}.scan`);
        await writeFile(path, bytes);
        let pages = [{ path, dpi, photo: Boolean(want.photos) }];
        if (want.photos && want.separate) {
          const found = await this.#desk.separate(path, dpi).catch(() => []);
          if (found.length) {
            pages = await Promise.all(found.map(async (b) => { const file = join(dir, `${newId()}.jpg`); await writeFile(file, b); return { path: file, dpi, photo: true }; }));
            rm(path, { force: true }).catch(() => {});
          }
        }
        await onPage(pages);
        this.#scan.page++;
        this.#changed();
      }
    } catch (e) {
      if (!abort.signal.aborted) throw e instanceof PlainError ? e : new PlainError(explain(e, scanner.name).replace('while printing', 'while scanning'), e.code ?? 'scan-failed', { cause: e });
    } finally {
      this.#scan = null;
      this.#changed();
    }
    return !abort.signal.aborted;
  }

  /**
   * Scan onto the screen. Pages show up as they're scanned, through 'document' events.
   * @param {{source: 'auto'|'glass'|'feeder', duplex: boolean, color: 'color'|'gray', dpi: number, paper: string|null, photos: boolean, separate: boolean}} want
   * @param {string} [into] a scan to add to
   */
  async scan(key, want, into) {
    let doc = this.#documents.get(into);
    if (doc?.source.type !== 'scan') doc = null;
    const dir = doc?.source.dir ?? join(this.#scansDir(), newId());
    try {
      await this.#collect(key, want, { dir, onPage: async (pages) => {
        if (doc && !this.#documents.has(doc.id)) doc = null; // closed while the next page was coming
        if (!doc) {
          doc = { id: newId(), name: `${want.photos ? 'Photos' : 'Scan'} ${stamp()}`, source: { type: 'scan', dir, pages: [] }, handle: null, pages: 0 };
          this.#documents.set(doc.id, doc);
        }
        const { source } = doc;
        if (source.order) source.order = [...source.order, ...pages.map((_, i) => ({ page: source.pages.length + i, turn: 0 }))];
        source.pages = [...source.pages, ...pages];
        this.emit('document', await this.#unlock(doc));
      } });
    } finally { this.#tidy(dir); }
    return doc?.id ?? null;
  }

  /** Scan and print in one go. */
  async copy(key, printerId, want, settings) {
    const dir = join(this.#scansDir(), newId());
    const pages = [];
    try {
      if (!(await this.#collect(key, { ...want, photos: false }, { copy: true, dir, onPage: async (p) => { pages.push(...p); } })) || !pages.length) return;
      this.submit({ printerId, name: 'Copy', source: { type: 'scan', dir, pages }, settings });
    } finally { this.#tidy(dir); }
  }

  cancelScan() { this.#scan?.abort.abort(new Error('Stopped')); this.#changed(); }
  scannerCaps(key) { return this.#scanners.caps(key).then(scanCaps); }

  /** Look for a scanner at an address someone typed. */
  async addScanner(text) {
    const at = parseAddress(text);
    if (!at) throw new PlainError('That doesn’t look like an address. It’s usually four numbers, like 192.168.1.20.', 'address');
    const s = await this.#scanners.lookAt(at.host, at.hints.ippPort ? { ports: [at.hints.ippPort] } : {});
    if (!s) throw new PlainError(`Nothing at ${at.host} answers like a scanner. Older ones have to be found by searching.`, 'silent');
    this.store.data.scanHosts = [...new Set([...(this.store.data.scanHosts ?? []), at.host])];
    this.store.data.scanner = s.key;
    this.store.save();
    this.#changed();
    return s.key;
  }

  unlock(id, password) { return this.#unlock(this.#document(id), password); }

  #document(id) {
    const d = this.#documents.get(id);
    if (!d) throw new PlainError('That document has been closed.', 'gone');
    return d;
  }

  closeFile(id) {
    const d = this.#documents.get(id);
    this.#documents.delete(id);
    if (d?.handle) this.#screen.close(d.handle).catch(() => {});
    this.#tidy(d?.source.dir);
  }

  async preview(id, page, settings, printerId, maxPixels) {
    const d = this.#document(id);
    const p = settings.bare ? null : this.#printer(printerId, true);
    let caps = p?.caps ?? { ...assumedCaps('pcl5'), color: true };
    if (settings.bare) { // the page itself, not how a printer would treat it
      const { width, height } = d.sizes[page] ?? { width: 612, height: 792 };
      const own = `custom_page_${(width / 72).toFixed(3)}x${(height / 72).toFixed(3)}in`;
      caps = { ...caps, media: [own], defaultMedia: own, margins: { top: 0, right: 0, bottom: 0, left: 0 }, mediaMargins: {} };
    }
    try {
      return await this.#screen.preview({ id: d.handle, page, settings: { media: p?.media, ...settings }, caps, maxPixels });
    } catch (e) {
      if (!/no longer open/.test(e.message)) throw e;
      await this.#unlock(d, d.source.password); // the renderer restarted
      return this.#screen.preview({ id: d.handle, page, settings: { media: p?.media, ...settings }, caps, maxPixels });
    }
  }

  // ——— Jobs ———

  print(docId, printerId, settings) {
    const d = this.#document(docId);
    return this.submit({ printerId, name: d.name, source: { ...d.source }, settings });
  }

  fax(docId, printerId, number, settings) {
    const d = this.#document(docId);
    const digits = String(number).replace(/[\s().-]/g, '');
    if (!/^\+?[\d*#,]{3,40}$/.test(digits)) throw new PlainError('Check the fax number. Use digits only, with any prefix needed for an outside line.', 'number');
    if (!this.#printer(printerId).fax) throw new PlainError('This printer has no fax line PrintAnything can use.', 'unsupported');
    return this.submit({ printerId, name: d.name, source: { ...d.source }, settings, fax: digits });
  }

  async printTest(printerId) {
    const p = this.#printer(printerId);
    return this.submit({ printerId, name: 'Test page', source: { type: 'test', printer: { name: p.name, media: p.media, caps: p.caps } }, settings: { copies: 1 } });
  }

  submit({ printerId, name, source, bytes, settings, from, fax }) {
    const p = this.#printer(printerId);
    if (bytes) {
      const type = sniff(bytes, name);
      source = { type, bytes };
    }
    const job = { id: newId(), printerId, name, state: 'waiting', sheet: 0, sheets: 0, message: '', warn: false, from: from ?? null, fax };
    this.#jobs.set(job.id, job);
    this.#sources.set(job.id, { source, settings: { ...DEFAULT_SETTINGS, media: p.media, ...definedOnly(settings) } });
    // Keep the list short: forget the oldest finished jobs.
    const finished = [...this.#jobs.values()].filter((j) => DONE.has(j.state));
    for (const j of finished.slice(0, Math.max(0, finished.length - 30))) this.#forget(j);
    this.#changed();
    this.#advance(printerId);
    return job;
  }

  #drop(job) { const s = this.#sources.get(job.id); this.#sources.delete(job.id); this.#tidy(s?.source.dir); }
  #forget(job) { this.#jobs.delete(job.id); this.#drop(job); }

  /** One job at a time per printer, in order. */
  #advance(printerId) {
    if ([...this.#running.values()].some((r) => r.printerId === printerId)) return;
    const job = [...this.#jobs.values()].find((j) => j.printerId === printerId && j.state === 'waiting');
    if (!job) return;
    const abort = new AbortController();
    this.#running.set(job.id, { printerId, abort });
    this.#run(job, abort.signal).then(
      () => this.#finish(job, abort.signal.aborted ? 'canceled' : 'done', ''),
      (e) => {
        if (abort.signal.aborted) return this.#finish(job, 'canceled', '');
        if (process.env.PRINTANYTHING_DEBUG) console.error(e);
        return this.#finish(job, 'failed', explain(e, this.#printer(printerId, true)?.name), e);
      },
    ).finally(() => { this.#running.delete(job.id); this.#advance(printerId); });
  }

  #finish(job, state, message, error) {
    const p = this.#printer(job.printerId, true);
    if (p && state !== 'canceled') { p.unreachable = isUnreachable(error); this.#refresh(p).catch(() => {}); }
    Object.assign(job, { state, message, warn: false });
    if (state === 'done') this.#drop(job);
    this.#changed();
  }

  #set(job, patch) { Object.assign(job, patch); this.#changed(); }

  async #run(job, signal) {
    const own = this.#printer(job.printerId);
    // A fax line is a printer of its own, at the same address.
    const p = job.fax ? { ...own, ...own.fax, connection: { type: 'ipp', url: own.fax.url }, firmware: null } : own;
    const { source, settings } = this.#sources.get(job.id);
    this.#set(job, { state: 'preparing', message: '', sheet: 0, sheets: 0 });
    if (source.type === 'raw') return this.#deliver(job, p, settings, () => [source.bytes], signal);
    const ready = ['pdf', 'image', 'heic', 'urf', 'pwg', 'test', 'scan', 'photos'].includes(source.type) ? source : await convert({ bytes: source.bytes, name: job.name }, { htmlToPdf: this.host.htmlToPdf });
    const { id } = await this.#press.open(ready);
    let lastMove = Date.now();
    const watch = setInterval(() => {
      if (job.state === 'sending' && Date.now() - lastMove > 20_000 && !job.warn) this.#set(job, { warn: true, message: 'The printer has paused. Check its paper and ink.' });
    }, 2000);
    const bytes = (language, options, replies) => this.#press.encode({ id, settings, caps: p.caps, language, options, replies }, (sheet, sheets) => {
      lastMove = Date.now();
      this.#set(job, { state: 'sending', sheet, sheets, warn: false, message: '' });
    });
    try { await this.#deliver(job, p, settings, bytes, signal); } finally {
      clearInterval(watch);
      this.#press.close(id).catch(() => {});
    }
  }

  async #deliver(job, p, settings, bytes, signal) {
    const c = p.connection;
    if (p.firmware) await this.#wake(job, p, signal);
    if (signal.aborted) return;
    if (c.type === 'ipp') await this.#runIpp(job, p, settings, bytes, signal);
    else if (c.type === 'raw') await sendRaw(c, bytes(p.language), { signal });
    else if (c.type === 'lpd') await sendLpd(c, bytes(p.language), { name: job.name, signal });
    else if (c.type === 'usb') {
      await sendUsb(c, (link) => bytes(p.language, { deviceId: link.deviceId }, p.caps.twoWay ? link.replies : undefined), { signal });
    } else if (c.type === 'windows') await this.host.windows.print({ queue: c.queue, pages: bytes('jpeg'), job: resolveJob(settings, p.caps), name: job.name, signal });
  }

  /** Give a forgetful LaserJet its start-up software, if it has been switched off since the last job. */
  async #wake(job, p, signal) {
    const c = p.connection;
    if (c.type !== 'usb' && !c.uri) return;
    const now = async () => (c.type === 'usb' ? (await usbPrinters()).find((d) => sameDevice(d.deviceId, c.deviceId)) : (await usbDevices()).find((d) => d.uri === c.uri))?.deviceId;
    if (!needsFirmware(await now())) return;
    if (!p.firmware.file) throw new PlainError(`${p.name} needs its start-up file after being switched on. Add it once in Printer settings and PrintAnything will take care of it from then on.`, 'firmware');
    this.#set(job, { message: 'Waking the printer up' });
    const file = Buffer.from(p.firmware.file, 'base64');
    if (c.type === 'usb') await sendUsb(c, () => [file], { signal });
    else await new IppClient(c).print({ name: 'Start-up file', format: 'application/vnd.cups-raw', job: [], body: () => [file], signal });
    for (let i = 0; i < 40 && !signal.aborted; i++) {
      await sleep(500, signal);
      const id = await now().catch(() => null);
      if (id && !needsFirmware(id)) return;
    }
    if (!signal.aborted) throw new PlainError(`${p.name} didn’t accept its start-up file. Check that the file is for this exact model, then switch the printer off and on.`, 'firmware');
  }

  async #runIpp(job, p, settings, bytes, signal) {
    const client = new IppClient(p.connection);
    const wanted = resolveJob(settings, p.caps);
    const nativeCopies = wanted.copies > 1 && (p.caps.maxCopies ?? 1) >= wanted.copies && ['urf', 'pdf', 'jpeg', 'postscript'].includes(p.language);
    const format = p.connection.rawQueue ? 'application/vnd.cups-raw' : p.connection.octets ? 'application/octet-stream' : FORMATS[p.language];
    const attrs = p.connection.octets ? [] : jobAttributes(wanted, p.caps, p.language, { nativeCopies });
    if (job.fax) attrs.push(['collection', 'destination-uris', [['uri', 'destination-uri', `tel:${job.fax}`]]]);
    const send = async (body) => {
      for (let tries = 0; ; tries++) {
        try { return await client.print({ name: job.name, format, job: attrs, body, signal }); } catch (e) {
          if (e.status !== 0x0507 || tries >= 60) throw e; // busy: someone else is printing
          this.#set(job, { state: 'waiting', message: 'Waiting for the printer to finish another job' });
          await sleep(5000, signal);
        }
      }
    };
    if (p.language === 'jpeg') {
      // JPEG holds a single page, so each sheet is its own job.
      for await (const sheet of bytes('jpeg')) await this.#watchIpp(job, p, client, await send(() => [sheet]), signal);
      return;
    }
    await this.#watchIpp(job, p, client, await send(() => bytes(p.language, { nativeCopies })), signal);
  }

  /** The data's gone; stay with the job until paper comes out. */
  async #watchIpp(job, p, client, jobId, signal) {
    this.#set(job, { state: 'printing', message: '' });
    if (!jobId) return;
    let misses = 0;
    for (let wait = 400; ; wait = Math.min(2000, wait * 1.3)) {
      if (signal.aborted) { await client.cancel(jobId).catch(() => {}); return; }
      let s;
      try { s = await client.jobState(jobId); misses = 0; } catch (e) {
        if (e.status === 0x0406 || e.status === 0x0407) return; // finished and forgotten
        if (++misses > 10) throw e;
        await sleep(wait, signal);
        continue;
      }
      if (s.state === 9) return;
      if (s.state === 7) throw new PlainError('The job was canceled at the printer.', 'canceled');
      if (s.state === 8) throw new PlainError(`${p.name} gave up on this job. Check its screen.`, 'aborted');
      const status = await this.#refresh(p);
      const trouble = status.level === 'stop' ? status.text : s.state === 4 ? 'On hold in the print queue. Cancel it and try again' : '';
      if (job.message !== trouble) this.#set(job, { warn: Boolean(trouble), message: trouble });
      await sleep(wait, signal);
    }
  }

  cancel(id) {
    const job = this.#jobs.get(id);
    if (!job || DONE.has(job.state)) return;
    const running = this.#running.get(id);
    if (running) running.abort.abort(); else this.#finish(job, 'canceled', '');
  }

  retry(id) {
    const job = this.#jobs.get(id);
    if (!job || !this.#sources.has(id) || !DONE.has(job.state)) return;
    this.#set(job, { state: 'waiting', message: '', sheet: 0 });
    this.#advance(job.printerId);
  }

  clearJobs() {
    for (const j of this.#jobs.values()) if (DONE.has(j.state)) this.#forget(j);
    this.#changed();
  }

  get busy() { return this.#running.size > 0; }
}

const stamp = (d = new Date()) => { const n = (v) => String(v).padStart(2, '0'); return `${d.getFullYear()}-${n(d.getMonth() + 1)}-${n(d.getDate())} ${n(d.getHours())}.${n(d.getMinutes())}`; };

/** A scanner's abilities as the window shows them, with the paper sizes that fit. */
function scanCaps(caps) {
  const about = (s) => s && { dpis: s.dpis, color: s.colors.includes('color'), duplex: Boolean(s.duplex), papers: PAPER_SIZES.filter((n) => { const m = parseMedia(n); return m.width <= s.width + 100 && m.height <= s.height + 100 && !/number-10|iso_dl/.test(n); }).map((name) => ({ name, label: mediaLabel(name) })) };
  return { glass: about(caps.glass), feeder: about(caps.feeder), senses: Boolean(caps.senses) };
}

/** Is this scanner the top half of that printer? */
function belongs(scanner, printer) {
  if (scanner.uuid && scanner.uuid === printer.uuid) return true;
  const host = printer.connection.socketPath ? null : hostOf(printer.connection);
  return host && scanner.host ? host === scanner.host : !host && !scanner.host && (alike(scanner.name, printer.model) || alike(scanner.name, printer.name));
}

/** What someone picked by hand: a sort of printer, or {model} from the catalog. */
async function chosen(kind) {
  const known = kind.model && entry(kind.model);
  if (!known) { const language = KINDS[kind] ?? KINDS.office; return { language, caps: assumedCaps(language) }; }
  return { model: known.name, ...(await setUpFor(fromDriver(known.drivers[0], { ...known, exact: true }), { about: known.name })) };
}
const sameDevice = (a, b) => { const [x, y] = [a, b].map(parseDeviceId); return Boolean(x.model) && x.make === y.make && x.model === y.model && x.serial === y.serial; };
const squash = (s) => (s ?? '').toLowerCase().replace(/\b(hewlett-packard|series|printer)\b/g, '').replace(/[^a-z0-9]/g, '');
const alike = (a, b) => { const [x, y] = [squash(a), squash(b)]; return x.length > 4 && y.length > 4 && (x.includes(y) || y.includes(x)); };
const safe = (s) => { try { decodeURIComponent(s); return s; } catch { return encodeURIComponent(s); } };
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => k in o).map((k) => [k, o[k]]));
const definedOnly = (o = {}) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));
const hostOf = (c) => c.host ?? (c.type === 'ipp' && !c.socketPath ? new URL(c.url.replace(/^ipp/, 'http')).hostname : null);
const via = (c) => (c.socketPath ? decodeURIComponent(c.url.split('/').pop()) : c.type === 'ipp' ? c.url : c.type === 'raw' ? `socket://${c.host}:${c.port}` : c.type === 'lpd' ? `lpd://${c.host}/${c.queue}` : c.type === 'usb' ? `USB ${c.deviceId}` : c.queue);
