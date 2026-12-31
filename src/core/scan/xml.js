// Just enough XML for scanners: a tree of elements, with namespaces dropped.
const TOKEN = /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<[?!][^>]*>|<(\/?)([^\s<>/]+)((?:"[^"]*"|'[^']*'|[^<>"'])*)>|([^<]+)/g;
const ENTITIES = { lt: '<', gt: '>', amp: '&', quot: '"', apos: '\'' };
const plain = (s) => s.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (all, hex, dec, name) => {
  const code = hex ? parseInt(hex, 16) : dec ? Number(dec) : null;
  return code === null ? ENTITIES[name] ?? all : code <= 0x10ffff ? String.fromCodePoint(code) : '';
});

/** @typedef {{name: string, text: string, kids: Node[]}} Node */

/** @returns {Node} */
export function parseXml(source) {
  const text = Buffer.isBuffer(source) ? source.toString('utf8') : String(source);
  const top = { name: '', text: '', kids: [] };
  const stack = [top];
  for (const [, cdata, closing, name, rest, run] of text.matchAll(TOKEN)) {
    const here = stack.at(-1);
    if (cdata !== undefined) here.text += cdata;
    else if (run !== undefined) here.text += plain(run);
    else if (name && closing) { if (stack.length > 1) stack.pop().text = here.text.trim(); } else if (name) {
      const node = { name: name.slice(name.indexOf(':') + 1), text: '', kids: [] };
      here.kids.push(node);
      if (!rest.endsWith('/')) stack.push(node);
      if (stack.length > 64) throw new Error('XML is nested too deeply');
    }
  }
  return top;
}

/** Every element with this name, however deep. */
export function all(node, name) {
  const out = [];
  const walk = (n) => { for (const k of n?.kids ?? []) { if (k.name === name) out.push(k); walk(k); } };
  walk(node);
  return out;
}
export const one = (node, name) => all(node, name)[0];
/** The text of the first element with this name, or ''. */
export const say = (node, name) => one(node, name)?.text ?? '';
export const number = (node, name) => { const n = parseInt(say(node, name), 10); return Number.isFinite(n) ? n : 0; };
export const xmlEscape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]);
