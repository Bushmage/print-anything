// The app's handle on the rendering process.
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PlainError } from '../errors.js';

const WORKER = fileURLToPath(new URL('./worker.js', import.meta.url));

export class Renderer {
  #process = null;
  #calls = new Map();
  #next = 1;

  #start() {
    if (this.#process) return this.#process;
    const child = fork(WORKER, [], { serialization: 'advanced', execArgv: [], stdio: ['ignore', 'ignore', process.env.PRINTANYTHING_DEBUG ? 'inherit' : 'ignore', 'ipc'] });
    child.on('message', ({ call, result, error }) => {
      const pending = this.#calls.get(call);
      this.#calls.delete(call);
      if (!pending) return;
      if (!error) pending.resolve(result);
      else pending.reject(error.plain ? new PlainError(error.message, error.code) : Object.assign(new Error(error.message), { code: error.code }));
    });
    const gone = () => {
      if (this.#process !== child) return;
      this.#process = null; // the next call starts a fresh one
      for (const { reject } of this.#calls.values()) reject(new PlainError('This document was too much to handle. Try fewer pages or draft quality.', 'crashed'));
      this.#calls.clear();
    };
    child.on('error', gone);
    child.on('exit', gone);
    this.#idle(child);
    return (this.#process = child);
  }

  /** An idle renderer shouldn't keep the program running. */
  #idle(child) { child.unref(); child.channel?.unref(); }

  call(op, args) {
    const child = this.#start();
    const call = this.#next++;
    child.channel?.ref();
    return new Promise((resolve, reject) => {
      this.#calls.set(call, { resolve, reject });
      child.send({ call, op, args }, (e) => { if (e && this.#calls.delete(call)) reject(e); });
    }).finally(() => { if (!this.#calls.size && this.#process === child) this.#idle(child); });
  }

  open(source) { return this.call('open', source); }
  close(id) { return this.call('close', { id }); }
  arrange(id, order) { return this.call('arrange', { id, order }); }
  /** Write pages to files. Returns the paths written. */
  save(id, how) { return this.call('save', { id, ...how }); }
  /** Cut the separate photos out of a scan of the whole glass. */
  separate(path, dpi) { return this.call('separate', { path, dpi }); }
  preview(args) { return this.call('preview', args); }

  /**
   * Stream encoded print data; reports progress as sheets are rendered.
   * `replies`, for drivers that hold a conversation, is whatever the printer sends back.
   */
  async* encode({ id, settings, caps, language, options, replies }, onSheet = () => {}) {
    const stream = await this.call('start', { id, settings, caps, language, options: replies ? { ...options, twoWay: true } : options });
    if (replies) {
      (async () => { for await (const data of replies) await this.call('reply', { stream, data }); })().catch(() => {}).finally(() => this.call('reply', { stream, data: null }).catch(() => {}));
    }
    try {
      for (;;) {
        const part = await this.call('next', { stream });
        if (!part) return;
        onSheet(part.sheet, part.sheets);
        yield Buffer.from(part.chunk.buffer, part.chunk.byteOffset, part.chunk.byteLength);
      }
    } finally {
      this.call('stop', { stream }).catch(() => {});
    }
  }

  async destroy() { const p = this.#process; this.#process = null; p?.kill(); }
}
