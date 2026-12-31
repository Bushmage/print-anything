// Rendering runs in a process of its own: it's heavy, and a malformed file must not
// be able to take the app down. The app pulls chunks one at a time, which keeps
// memory flat however long the document is.
import './portable-images.js'; // must come first
import { arrange, openDocument } from './open.js';
import { produce, preview } from './job.js';
import { separatePhotos } from './photos.js';
import { saveDocument } from './save.js';

const docs = new Map();
const streams = new Map();
const ears = new Map(); // where to put what a printer says back
let nextId = 1;

const doc = (id) => { const d = docs.get(id); if (!d) throw new Error('Document is no longer open'); return d; };

function mailbox() {
  const waiting = [];
  let wake = () => {};
  return {
    post(data) { waiting.push(data); wake(); },
    letters: (async function* () {
      for (;;) {
        if (!waiting.length) await new Promise((r) => { wake = r; });
        else { const data = waiting.shift(); if (!data) return; yield data; }
      }
    })(),
  };
}

const ops = {
  async open(source) {
    const d = await openDocument(source);
    const id = nextId++;
    docs.set(id, d);
    return { id, pages: d.pages };
  },
  close({ id }) { docs.get(id)?.close(); docs.delete(id); },
  arrange({ id, order }) { const d = arrange(doc(id), order); docs.set(id, d); return d.pages; },
  save: ({ id, ...how }) => saveDocument(doc(id), how),
  separate: ({ path, dpi }) => separatePhotos(path, dpi),
  preview: ({ id, page, settings, caps, maxPixels }) => preview(doc(id), page, settings, caps, maxPixels),
  start({ id, settings, caps, language, options }) {
    const stream = nextId++;
    const { twoWay, ...rest } = options ?? {};
    if (twoWay) ears.set(stream, mailbox());
    streams.set(stream, produce(doc(id), settings, caps, language, { ...rest, replies: ears.get(stream)?.letters }));
    return stream;
  },
  async next({ stream }) {
    const { value, done } = (await streams.get(stream)?.next()) ?? { done: true };
    if (done) streams.delete(stream);
    return done ? null : value;
  },
  /** The printer said something; `null` means it has hung up. */
  reply({ stream, data }) { ears.get(stream)?.post(data); },
  async stop({ stream }) { const s = streams.get(stream); streams.delete(stream); ears.get(stream)?.post(null); ears.delete(stream); await s?.return(); },
};

process.on('message', async ({ call, op, args }) => {
  let reply;
  try {
    reply = { call, result: await ops[op](args) };
  } catch (e) {
    reply = { call, error: { message: e.message, code: e.code, plain: e.constructor.name === 'PlainError' } };
  }
  if (process.connected) process.send(reply);
});
process.on('disconnect', () => process.exit()); // the app has gone
