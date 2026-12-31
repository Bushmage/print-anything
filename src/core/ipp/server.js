// The middleware half of PrintAnything: every printer it knows can appear as a modern
// driverless printer, so phones and other apps print to it whatever it really is.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { PlainError } from '../errors.js';
import { findMedia, mediaLabel, parseMedia } from '../media.js';
import { decodeIpp, encodeIpp, first, NeedMoreData, OP } from './codec.js';

const MAX_JOB = 1 << 30;
const FORMATS = ['application/pdf', 'image/urf', 'image/pwg-raster', 'image/jpeg', 'image/png', 'application/octet-stream'];
const STATE = { waiting: 3, preparing: 5, sending: 5, printing: 5, stopped: 6, canceled: 7, failed: 8, done: 9 };
const OK = 0x0000;
const ERR = { badRequest: 0x0400, notPossible: 0x0404, notFound: 0x0406, tooLarge: 0x0408, format: 0x040a, version: 0x0503, unsupportedOp: 0x0501, internal: 0x0500, compression: 0x040f, charset: 0x040d };

export const uuidFor = (id) => createHash('sha256').update(`printanything:${id}`).digest('hex').replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-5$3-a$4-$5');
export const pathFor = (id) => `/ipp/print/${id}`;

const isLocal = (a) => /^(::ffff:)?127\.|^::1$/.test(a ?? '');
const isPrivate = (a) => isLocal(a) || /^(::ffff:)?(10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)|^f[cde]/i.test(a ?? '');

export class ShareServer {
  #server = null;
  #pending = new Map(); // jobs created but still waiting for their document
  #nextId = 1;
  #jobs = new Map(); // IPP job number → engine job
  #started = Date.now();
  port = 0;

  /** @param {{printer(id): object|null, submit(o): object, job(id): object|null, cancel(id): void, identify(id): void}} engine */
  constructor(engine) { this.engine = engine; }

  async listen(port, everyone) {
    const host = everyone ? '0.0.0.0' : '127.0.0.1';
    if (this.#server && this.host === host) return this.port;
    await this.close();
    const open = (p) => new Promise((resolve, reject) => {
      const server = http.createServer((req, res) => this.#handle(req, res));
      server.requestTimeout = 0; // a slow phone sending a long document is fine
      server.once('error', reject);
      server.listen(p, host, () => { server.off('error', reject); server.on('error', () => {}); resolve(server); });
    });
    try { this.#server = await open(port); } catch (e) {
      if (e.code !== 'EADDRINUSE' && e.code !== 'EACCES') throw e;
      this.#server = await open(0);
    }
    this.host = host;
    return (this.port = this.#server.address().port);
  }

  async close() {
    const s = this.#server;
    this.#server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise((resolve) => s.close(resolve));
  }

  async #handle(req, res) {
    const id = /^\/ipp\/print\/([\w-]+)$/.exec(req.url ?? '')?.[1];
    const from = req.socket.remoteAddress;
    const printer = id && this.engine.printer(id);
    if (!printer || !isPrivate(from) || !(printer.shared || (printer.systemQueue && isLocal(from)))) { res.writeHead(404).end(); return; }
    if (req.method !== 'POST' || !/^application\/ipp/.test(req.headers['content-type'] ?? '')) {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(`${printer.name} is shared by PrintAnything.\n`);
      return;
    }
    let reply;
    try {
      const body = await readBody(req, res);
      if (!body) return;
      reply = await this.#answer(body, printer, req);
    } catch (e) {
      reply = { code: e.tooLarge ? ERR.tooLarge : e instanceof NeedMoreData || !e.ipp ? ERR.badRequest : e.ipp, requestId: 1, version: [2, 0], groups: [this.#operation()] };
    }
    const bytes = encodeIpp(reply);
    res.writeHead(200, { 'Content-Type': 'application/ipp', 'Content-Length': bytes.length }).end(bytes);
  }

  #operation(message) {
    return ['operation', [['charset', 'attributes-charset', 'utf-8'], ['language', 'attributes-natural-language', 'en'], ...(message ? [['text', 'status-message', message.slice(0, 250)]] : [])]];
  }

  async #answer(body, printer, req) {
    const msg = decodeIpp(body);
    const data = body.subarray(msg.length);
    const op = msg.groups.find((g) => g.tag === 1)?.attrs ?? {};
    const jobAttrs = msg.groups.find((g) => g.tag === 2)?.attrs ?? {};
    const base = { requestId: msg.requestId, version: msg.version[0] === 1 ? [1, 1] : [2, 0] };
    const answer = (code, groups = [], message) => ({ ...base, code, groups: [this.#operation(message), ...groups] });

    if (msg.version[0] < 1 || msg.version[0] > 2) return answer(ERR.version);
    if (msg.requestId === 0) return answer(ERR.badRequest);
    const names = Object.keys(op);
    if (msg.groups[0]?.tag !== 1 || names[0] !== 'attributes-charset' || names[1] !== 'attributes-natural-language') return answer(ERR.badRequest);
    if (!/^(utf-8|us-ascii)$/i.test(first(op, 'attributes-charset') ?? '')) return answer(ERR.charset);
    if (!first(op, 'printer-uri') && !first(op, 'job-uri')) return answer(ERR.badRequest);

    const uri = `ipp://${req.headers.host ?? `localhost:${this.port}`}${pathFor(printer.id)}`;
    const jobId = first(op, 'job-id') ?? Number(/\/(\d+)$/.exec(first(op, 'job-uri') ?? '')?.[1]);
    const format = first(op, 'document-format') ?? 'application/octet-stream';
    const badFormat = () => !FORMATS.includes(format.toLowerCase());
    const squeezed = () => (first(op, 'compression') ?? 'none') !== 'none';

    switch (msg.code) {
      case OP.getPrinterAttributes:
        return answer(OK, [['printer', select(this.printerAttributes(printer, uri), op['requested-attributes'])]]);
      case OP.validateJob:
        if (squeezed()) return answer(ERR.compression);
        return badFormat() ? answer(ERR.format) : answer(OK);
      case OP.printJob: {
        if (squeezed()) return answer(ERR.compression);
        if (badFormat()) return answer(ERR.format);
        if (!data.length) return answer(ERR.badRequest, [], 'No document was sent');
        const n = this.#nextId++;
        const job = { id: n, name: first(op, 'job-name') ?? 'Document', owner: first(op, 'requesting-user-name') ?? 'guest', printer: printer.id, settings: settingsFrom(jobAttrs, printer.caps), created: Date.now() };
        this.#jobs.set(n, job);
        this.#submit(job, data);
        return answer(OK, [['job', this.#jobAttributes(job, uri)]]);
      }
      case OP.createJob: {
        const n = this.#nextId++;
        const job = { id: n, name: first(op, 'job-name') ?? 'Document', owner: first(op, 'requesting-user-name') ?? 'guest', printer: printer.id, settings: settingsFrom(jobAttrs, printer.caps), created: Date.now() };
        this.#jobs.set(n, job);
        this.#pending.set(n, setTimeout(() => { this.#pending.delete(n); job.abandoned = true; }, 300_000).unref());
        return answer(OK, [['job', this.#jobAttributes(job, uri)]]);
      }
      case OP.sendDocument: {
        const job = this.#jobs.get(jobId);
        if (!job || job.printer !== printer.id) return answer(ERR.notFound);
        if (op['last-document'] === undefined) return answer(ERR.badRequest);
        if (!this.#pending.has(jobId)) return answer(ERR.notPossible);
        if (squeezed()) return answer(ERR.compression);
        if (badFormat()) return answer(ERR.format);
        if (!data.length) return answer(ERR.badRequest);
        clearTimeout(this.#pending.get(jobId));
        this.#pending.delete(jobId);
        this.#submit(job, data);
        return answer(OK, [['job', this.#jobAttributes(job, uri)]]);
      }
      case OP.closeJob: return this.#jobs.has(jobId) ? answer(OK) : answer(ERR.notFound);
      case OP.getJobAttributes: {
        const job = this.#jobs.get(jobId);
        if (!job || job.printer !== printer.id) return answer(ERR.notFound);
        return answer(OK, [['job', select(this.#jobAttributes(job, uri), op['requested-attributes'])]]);
      }
      case OP.getJobs: {
        const finished = first(op, 'which-jobs') === 'completed';
        const list = [...this.#jobs.values()].filter((j) => j.printer === printer.id && this.#state(j) >= 7 === finished && (!first(op, 'my-jobs') || j.owner === first(op, 'requesting-user-name'))).reverse().slice(0, first(op, 'limit') ?? 100);
        const wanted = op['requested-attributes'] ?? ['job-id', 'job-uri'];
        return answer(OK, list.map((j) => ['job', select(this.#jobAttributes(j, uri), wanted)]));
      }
      case OP.cancelJob: {
        const job = this.#jobs.get(jobId);
        if (!job || job.printer !== printer.id) return answer(ERR.notFound);
        if (this.#state(job) >= 7) return answer(ERR.notPossible);
        if (this.#pending.has(jobId)) { clearTimeout(this.#pending.get(jobId)); this.#pending.delete(jobId); job.abandoned = true; } else this.engine.cancel(job.engineId);
        return answer(OK);
      }
      case OP.cancelMyJobs:
        for (const j of this.#jobs.values()) if ((!op['job-ids'] || op['job-ids'].includes(j.id)) && j.printer === printer.id && j.owner === first(op, 'requesting-user-name') && this.#state(j) < 7 && j.engineId) this.engine.cancel(j.engineId);
        return answer(OK);
      case OP.identifyPrinter: this.engine.identify(printer.id); return answer(OK);
      default: return answer(ERR.unsupportedOp);
    }
  }

  #submit(job, data) {
    job.engineId = this.engine.submit({ printerId: job.printer, name: job.name, bytes: data, settings: job.settings, from: job.owner }).id;
    if (this.#jobs.size > 200) for (const [n, j] of this.#jobs) { if (this.#state(j) >= 7) { this.#jobs.delete(n); break; } }
  }

  #state(job) {
    if (job.abandoned) return 7;
    if (!job.engineId) return 4; // waiting for its document
    return STATE[this.engine.job(job.engineId)?.state] ?? 9;
  }

  #jobAttributes(job, uri) {
    const live = job.engineId ? this.engine.job(job.engineId) : null;
    const state = this.#state(job);
    const seconds = (t) => Math.max(1, Math.round((t - this.#started) / 1000));
    const reason = { 3: 'none', 4: 'job-incoming', 5: 'job-printing', 6: 'printer-stopped', 7: 'job-canceled-by-user', 8: 'aborted-by-system', 9: 'job-completed-successfully' }[state];
    if (state >= 7) job.finished ??= Date.now();
    if (state >= 5) job.processing ??= Date.now();
    const when = (name, t) => (t ? [['integer', `time-at-${name}`, seconds(t)], ['dateTime', `date-time-at-${name}`, new Date(t)]] : [['noValue', `time-at-${name}`, ''], ['noValue', `date-time-at-${name}`, '']]);
    return [
      ['integer', 'job-id', job.id], ['uri', 'job-uri', `${uri}/${job.id}`], ['uri', 'job-printer-uri', uri], ['uri', 'job-uuid', `urn:uuid:${uuidFor(`${job.printer}/${this.#started}/${job.id}`)}`],
      ['name', 'job-name', job.name], ['name', 'job-originating-user-name', job.owner], ['enum', 'job-state', state], ['keyword', 'job-state-reasons', reason],
      ['text', 'job-state-message', live?.message ?? ''], ['integer', 'job-impressions', live?.sheets ?? 0], ['integer', 'job-impressions-completed', live?.sheet ?? 0], ['integer', 'job-printer-up-time', seconds(Date.now())],
      ...when('creation', job.created), ...when('processing', job.processing), ...when('completed', job.finished),
    ];
  }

  printerAttributes(printer, uri) {
    const { caps } = printer;
    const status = printer.status ?? { level: 'ok' };
    const sizes = caps.media.map(parseMedia).filter(Boolean);
    const main = parseMedia(printer.media ?? caps.defaultMedia) ?? sizes[0];
    const m = caps.margins;
    const size = (s) => ['collection', 'media-size', [['integer', 'x-dimension', s.width], ['integer', 'y-dimension', s.height]]];
    const col = (s) => [size(s), ['integer', 'media-top-margin', m.top], ['integer', 'media-bottom-margin', m.bottom], ['integer', 'media-left-margin', m.left], ['integer', 'media-right-margin', m.right], ['keyword', 'media-type', 'stationery'], ['keyword', 'media-source', 'auto']];
    const sides = caps.duplex ? ['one-sided', 'two-sided-long-edge', 'two-sided-short-edge'] : ['one-sided'];
    const modes = caps.color ? ['auto', 'color', 'monochrome'] : ['auto', 'monochrome'];
    const dpis = [300, ...(caps.kind === 'page' ? [600] : [])];
    const up = Math.max(1, Math.round((Date.now() - this.#started) / 1000));
    const root = uri.replace(/^ipp:/, 'http:');
    const active = [...this.#jobs.values()].filter((j) => j.printer === printer.id && this.#state(j) < 7);
    const template = ['copies', 'media', 'media-col', 'orientation-requested', 'output-bin', 'page-ranges', 'print-color-mode', 'print-content-optimize', 'print-quality', 'print-rendering-intent', 'print-scaling', 'printer-resolution', 'sides', 'finishings'];
    return [
      ['uri', 'printer-uri-supported', uri], ['keyword', 'uri-authentication-supported', 'requesting-user-name'], ['keyword', 'uri-security-supported', 'none'],
      ['name', 'printer-name', printer.id], ['name', 'printer-dns-sd-name', printer.name.slice(0, 63)], ['text', 'printer-info', printer.name], ['text', 'printer-make-and-model', printer.model || printer.name],
      ['text', 'printer-location', printer.location || ''], ['uri', 'printer-geo-location', 'geo:0,0;u=40000000'], ['text', 'printer-organization', ''], ['text', 'printer-organizational-unit', ''],
      ['uri', 'printer-uuid', `urn:uuid:${uuidFor(printer.id)}`], ['text', 'printer-device-id', `MFG:PrintAnything;MDL:${printer.name.replace(/[;:,]/g, ' ')};CMD:PDF,URF,PWGRaster,JPEG;`],
      ['uri', 'printer-more-info', root], ['uri', 'printer-supply-info-uri', root], ['uri', 'printer-icons', root],
      ['enum', 'printer-state', status.level === 'stop' ? 5 : active.length ? 4 : 3], ['keyword', 'printer-state-reasons', status.level === 'stop' ? 'other-error' : 'none'], ['text', 'printer-state-message', status.level === 'ok' ? '' : status.text],
      ['integer', 'printer-state-change-time', up], ['dateTime', 'printer-state-change-date-time', new Date()], ['integer', 'printer-up-time', up], ['dateTime', 'printer-current-time', new Date()],
      ['integer', 'printer-config-change-time', 1], ['dateTime', 'printer-config-change-date-time', new Date(this.#started)],
      ['boolean', 'printer-is-accepting-jobs', true], ['integer', 'queued-job-count', active.length], ['keyword', 'pdl-override-supported', 'attempted'],
      ['charset', 'charset-configured', 'utf-8'], ['charset', 'charset-supported', ['us-ascii', 'utf-8']], ['language', 'natural-language-configured', 'en'], ['language', 'generated-natural-language-supported', 'en'],
      ['keyword', 'ipp-versions-supported', ['1.1', '2.0']], ['keyword', 'ipp-features-supported', ['ipp-everywhere', 'airprint-1.7']], ['keyword', 'compression-supported', 'none'],
      ['enum', 'operations-supported', [OP.printJob, OP.validateJob, OP.createJob, OP.sendDocument, OP.cancelJob, OP.getJobAttributes, OP.getJobs, OP.getPrinterAttributes, OP.cancelMyJobs, OP.closeJob, OP.identifyPrinter]],
      ['boolean', 'multiple-document-jobs-supported', false], ['integer', 'multiple-operation-time-out', 300], ['keyword', 'multiple-operation-time-out-action', 'abort-job'], ['keyword', 'which-jobs-supported', ['completed', 'not-completed']],
      ['keyword', 'identify-actions-supported', 'display'], ['keyword', 'identify-actions-default', 'display'], ['boolean', 'preferred-attributes-supported', false], ['boolean', 'job-ids-supported', true], ['integer', 'pages-per-minute', 20], ...(caps.color ? [['integer', 'pages-per-minute-color', 20]] : []),
      ['mimeType', 'document-format-default', 'application/octet-stream'], ['mimeType', 'document-format-supported', FORMATS],
      ['keyword', 'job-creation-attributes-supported', template], ['keyword', 'printer-get-attributes-supported', 'document-format'],
      ['integer', 'copies-default', 1], ['range', 'copies-supported', { lower: 1, upper: 99 }], ['boolean', 'page-ranges-supported', true],
      ['enum', 'finishings-default', 3], ['enum', 'finishings-supported', 3], ['enum', 'orientation-requested-default', 3], ['enum', 'orientation-requested-supported', [3, 4, 5, 6]],
      ['keyword', 'output-bin-default', 'face-down'], ['keyword', 'output-bin-supported', 'face-down'],
      ['keyword', 'media-default', main.name], ['keyword', 'media-ready', main.name], ['keyword', 'media-supported', sizes.map((s) => s.name)],
      ['collection', 'media-col-default', [col(main)]], ['collection', 'media-col-ready', [col(main)]], ['collection', 'media-col-database', sizes.map(col)],
      ['keyword', 'media-col-supported', ['media-size', 'media-top-margin', 'media-bottom-margin', 'media-left-margin', 'media-right-margin', 'media-type', 'media-source']],
      ['collection', 'media-size-supported', sizes.map((s) => size(s)[2])],
      ['integer', 'media-top-margin-supported', m.top], ['integer', 'media-bottom-margin-supported', m.bottom], ['integer', 'media-left-margin-supported', m.left], ['integer', 'media-right-margin-supported', m.right],
      ['keyword', 'media-type-supported', 'stationery'], ['keyword', 'media-source-supported', 'auto'],
      ['keyword', 'print-color-mode-default', 'auto'], ['keyword', 'print-color-mode-supported', modes], ['boolean', 'color-supported', caps.color],
      ['keyword', 'print-content-optimize-default', 'auto'], ['keyword', 'print-content-optimize-supported', 'auto'],
      ['enum', 'print-quality-default', 4], ['enum', 'print-quality-supported', [3, 4, 5]], ['keyword', 'print-rendering-intent-default', 'auto'], ['keyword', 'print-rendering-intent-supported', 'auto'],
      ['keyword', 'print-scaling-default', 'auto'], ['keyword', 'print-scaling-supported', ['auto', 'auto-fit', 'fit', 'fill', 'none']],
      ['resolution', 'printer-resolution-default', { x: 300, y: 300 }], ['resolution', 'printer-resolution-supported', dpis.map((d) => ({ x: d, y: d }))],
      ['keyword', 'sides-default', 'one-sided'], ['keyword', 'sides-supported', sides],
      ['resolution', 'pwg-raster-document-resolution-supported', dpis.map((d) => ({ x: d, y: d }))], ['keyword', 'pwg-raster-document-type-supported', caps.color ? ['sgray_8', 'srgb_8'] : ['sgray_8']], ['keyword', 'pwg-raster-document-sheet-back', 'normal'],
      ['keyword', 'urf-supported', urfFeatures(caps)],
      ...(printer.supplies?.length ? [['name', 'marker-names', printer.supplies.map((s) => s.name)], ['integer', 'marker-levels', printer.supplies.map((s) => s.level)], ['name', 'marker-colors', printer.supplies.map((s) => s.color)]] : []),
      ['octetString', 'printer-supply', [Buffer.from('type=other;maxcapacity=100;level=-2;class=supplyThatIsConsumed;unit=percent;colorantname=unknown;')]], ['text', 'printer-supply-description', 'Ink or toner'],
    ];
  }
}

export const urfFeatures = (caps) => ['V1.4', 'CP99', 'W8', ...(caps.color ? ['SRGB24'] : []), caps.kind === 'page' ? 'RS300-600' : 'RS300', 'PQ3-4-5', ...(caps.duplex ? ['DM1'] : [])];

/** The Bonjour record that makes iPhones, iPads, Macs and Android phones list the printer. */
export function announcement(printer, port) {
  const { caps } = printer;
  const yes = (b) => (b ? 'T' : 'F');
  return {
    id: printer.id, name: printer.name.replace(/\./g, ' ').slice(0, 60), port, subtypes: ['universal', 'print'],
    txt: {
      txtvers: '1', qtotal: '1', rp: pathFor(printer.id).slice(1), ty: printer.model || printer.name, note: printer.location || '', product: `(${printer.model || printer.name})`,
      pdl: FORMATS.slice(0, 4).join(','), URF: urfFeatures(caps).join(','), UUID: uuidFor(printer.id), Color: yes(caps.color), Duplex: yes(caps.duplex), kind: 'document', priority: '10', printanything: '1',
    },
  };
}

export function settingsFrom(attrs, caps) {
  const out = { copies: first(attrs, 'copies') ?? 1 };
  const mode = first(attrs, 'print-color-mode');
  if (mode) out.color = !/monochrome|bi-level/.test(mode);
  const sides = first(attrs, 'sides');
  if (sides) out.duplex = { 'two-sided-long-edge': 'long', 'two-sided-short-edge': 'short' }[sides] ?? 'off';
  const size = attrs['media-col']?.[0]?.['media-size']?.[0];
  const asked = size ? { width: size['x-dimension']?.[0], height: size['y-dimension']?.[0] } : parseMedia(first(attrs, 'media'));
  if (asked?.width) out.media = findMedia(caps.media, asked.width, asked.height);
  const quality = first(attrs, 'print-quality');
  if (quality) out.quality = { 3: 'draft', 5: 'best' }[quality] ?? 'normal';
  const scaling = first(attrs, 'print-scaling');
  if (scaling) out.scale = { fill: 'fill', none: 'actual' }[scaling] ?? 'fit';
  if (attrs['page-ranges']?.length) out.pages = attrs['page-ranges'].map((r) => `${r.lower}-${r.upper}`).join(',');
  return out;
}

const GROUPS = {
  'job-template': /^(copies|media|sides|print-(color|quality|scaling|content|rendering)|printer-resolution|finishings|orientation-requested|output-bin|page-ranges)/,
};
function select(attrs, wanted) {
  if (!wanted?.length || wanted.includes('all')) return attrs.filter(([, n]) => n !== 'media-col-database' || wanted?.includes('media-col-database'));
  return attrs.filter(([, n]) => wanted.includes(n) || (n !== 'media-col-database' && ((wanted.includes('job-template') && GROUPS['job-template'].test(n)) || (wanted.includes('printer-description') && !GROUPS['job-template'].test(n)) || wanted.includes('job-description'))));
}

function readBody(req, res) {
  return new Promise((resolve, reject) => {
    if (/100-continue/i.test(req.headers.expect ?? '')) res.writeContinue();
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_JOB) { chunks.length = 0; req.pause(); reject(Object.assign(new PlainError('Too large'), { tooLarge: true })); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('aborted', () => resolve(null));
    req.on('error', () => resolve(null));
  });
}
