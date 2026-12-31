// Talks IPP to a printer, or to the computer's own print system over its socket.
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import { PlainError } from '../errors.js';
import { decodeIpp, encodeIpp, first, NeedMoreData, OP } from './codec.js';

const WANTED = [
  'printer-name', 'printer-info', 'printer-location', 'printer-make-and-model', 'printer-uuid', 'printer-device-id', 'printer-state', 'printer-state-reasons',
  'printer-is-accepting-jobs', 'printer-type', 'printer-is-temporary', 'device-uri', 'document-format-supported', 'media-supported', 'media-default', 'media-ready',
  'media-left-margin-supported', 'media-right-margin-supported', 'media-top-margin-supported', 'media-bottom-margin-supported', 'color-supported', 'print-color-mode-supported',
  'sides-supported', 'copies-supported', 'printer-resolution-supported', 'printer-resolution-default', 'urf-supported', 'pwg-raster-document-resolution-supported',
  'pwg-raster-document-type-supported', 'pwg-raster-document-sheet-back', 'job-creation-attributes-supported', 'print-quality-supported', 'operations-supported',
  'marker-names', 'marker-levels', 'marker-colors', 'marker-types', 'print-scaling-supported', 'media-col-supported',
  'media-type-supported', 'printer-more-info', 'ipp-features-supported', 'destination-uri-schemes-supported',
];

export class IppError extends Error {
  constructor(status, detail) {
    super(`IPP status 0x${status.toString(16).padStart(4, '0')}${detail ? `: ${detail}` : ''}`);
    this.status = status;
  }
}

export class IppClient {
  #requestId = 1;

  /** @param {{url: string, socketPath?: string}} target */
  constructor({ url, socketPath }) {
    this.url = url;
    this.socketPath = socketPath;
  }

  async request(op, { attrs = [], job = [], body = null, timeout = 15_000, signal, anyStatus = false } = {}) {
    const head = encodeIpp({
      code: op, requestId: this.#requestId++,
      groups: [
        ['operation', [['charset', 'attributes-charset', 'utf-8'], ['language', 'attributes-natural-language', 'en'], ['uri', 'printer-uri', this.url], ['name', 'requesting-user-name', 'printanything'], ...attrs]],
        ...(job.length ? [['job', job]] : []),
      ],
    });
    const reply = await this.#send(head, body, timeout, signal);
    if (reply.code >= 0x0400 && !anyStatus) throw new IppError(reply.code, first(reply.groups[0]?.attrs, 'status-message'));
    return reply;
  }

  async #send(head, body, timeout, signal) {
    try {
      return await this.#post(head, body, timeout, signal);
    } catch (e) {
      // Some printers insist on encryption and answer plain requests with "upgrade required".
      if (e.upgrade && this.url.startsWith('ipp:') && !body) {
        this.url = this.url.replace(/^ipp:/, 'ipps:');
        return this.#post(head, body, timeout, signal);
      }
      throw e;
    }
  }

  #post(head, body, timeout, signal) {
    const u = new URL(this.url.replace(/^ipp/, 'http'));
    const secure = u.protocol === 'https:';
    return new Promise((resolve, reject) => {
      const req = (secure ? https : http).request({
        ...(this.socketPath ? { socketPath: this.socketPath } : { host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port) || 631 }),
        path: u.pathname + u.search, method: 'POST', signal, agent: false,
        // Printers ship self-signed certificates; there is no authority that could vouch for them.
        rejectUnauthorized: false,
        headers: { Host: this.socketPath ? 'localhost' : u.host, 'Content-Type': 'application/ipp', Accept: 'application/ipp', ...(body ? { 'Transfer-Encoding': 'chunked' } : { 'Content-Length': head.length }) },
      });
      let source = null;
      const fail = (e) => { source?.destroy(); req.destroy(); reject(e); };
      // While sending, the printer may legitimately pause for paper; only time out quiet requests.
      if (!body) req.setTimeout(timeout, () => fail(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })));
      else {
        const connecting = setTimeout(() => fail(Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })), timeout);
        req.on('socket', (s) => { if (!s.connecting) clearTimeout(connecting); else s.once('connect', () => clearTimeout(connecting)); });
        req.on('close', () => clearTimeout(connecting));
      }
      req.on('error', fail);
      req.on('response', (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('error', fail);
        res.on('end', () => {
          source?.destroy();
          if (res.statusCode === 426) return reject(Object.assign(new Error('Encryption required'), { upgrade: true }));
          if (res.statusCode === 401 || res.statusCode === 403) return reject(new PlainError('This printer asks for a password, which PrintAnything can’t send yet.', 'auth'));
          if (res.statusCode !== 200) return reject(Object.assign(new Error(`HTTP ${res.statusCode}`), { code: 'EHTTP', http: res.statusCode }));
          try { resolve(decodeIpp(Buffer.concat(chunks))); } catch (e) { reject(e instanceof NeedMoreData ? new Error('The printer’s reply was cut short') : e); }
        });
      });
      if (!body) { req.end(head); return; }
      req.write(head);
      source = Readable.from(body, { objectMode: false, highWaterMark: 1 << 20 });
      source.on('error', fail);
      source.pipe(req);
    });
  }

  async attributes(timeout) {
    const reply = await this.request(OP.getPrinterAttributes, { attrs: [['keyword', 'requested-attributes', WANTED]], timeout });
    return reply.groups.find((g) => g.tag === 4)?.attrs ?? {};
  }

  async jobState(jobId) {
    const reply = await this.request(OP.getJobAttributes, { attrs: [['integer', 'job-id', jobId], ['keyword', 'requested-attributes', ['job-state', 'job-state-reasons', 'job-impressions-completed']]] });
    const a = reply.groups.find((g) => g.tag === 2)?.attrs;
    return { state: first(a, 'job-state'), reasons: a?.['job-state-reasons'] ?? [], done: first(a, 'job-impressions-completed') };
  }

  cancel(jobId) { return this.request(OP.cancelJob, { attrs: [['integer', 'job-id', jobId]] }); }

  /** Blink, beep or show a message, to say "it's me". */
  identify() { return this.request(OP.identifyPrinter); }

  /** Every queue the computer already knows about. */
  async systemPrinters() {
    const reply = await this.request(OP.cupsGetPrinters, { attrs: [['keyword', 'requested-attributes', WANTED]], anyStatus: true });
    return reply.groups.filter((g) => g.tag === 4).map((g) => g.attrs);
  }

  /** @returns {Promise<number|undefined>} job id */
  async print({ name, format, job, body, signal }) {
    const attrs = [['name', 'job-name', name.slice(0, 200)], ['mimeType', 'document-format', format]];
    // Ask first, so a fussy printer rejects a setting before we send a hundred megabytes.
    const check = await this.request(OP.validateJob, { attrs, job, anyStatus: true, signal });
    if (check.code === 0x040b || check.code === 0x040e || check.code === 0x0400) job = job.filter(([, n]) => n === 'media' || n === 'sides' || n === 'destination-uris');
    else if (check.code === 0x0507) throw new IppError(check.code);
    const reply = await this.request(OP.printJob, { attrs, job, body: body(), signal, timeout: 15_000 });
    return first(reply.groups.find((g) => g.tag === 2)?.attrs, 'job-id');
  }
}
