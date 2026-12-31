// What the window knows, and how it asks for things.
import { $, h, icon } from './dom.js';

const { printanything: engine } = window;
export const app = { state: { printers: [], found: [], jobs: [], scanners: [], selected: null, scanner: null, scan: null, looking: true }, docs: [], mode: 'print' };
export const current = () => app.state.printers.find((p) => p.id === app.state.selected) ?? app.state.printers[0] ?? null;
export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const { pathOf } = engine;
export const on = engine;

/** Ask the engine, getting back {value} or {error}. */
export const call = (method, ...args) => engine.call(method, ...args);
/** Ask the engine. Failures become a notice. */
export async function ask(method, ...args) {
  const { value, error } = await call(method, ...args);
  if (error) { notice(error.message); return undefined; }
  return value;
}

export function notice(text, action) {
  const same = [...$('notices').children].find((n) => n.firstChild.textContent === text);
  same?.remove();
  const el = h('div.notice', { 'data-passing': action?.passing }, h('span', {}, text), action?.run && h('button.link', { type: 'button', onclick: () => { el.remove(); action.run(); } }, action.label), h('button.plain', { type: 'button', 'aria-label': 'Dismiss', onclick: () => el.remove() }, icon('close')));
  $('notices').append(el);
  while ($('notices').children.length > 3) $('notices').firstChild.remove();
  setTimeout(() => el.remove(), action?.run ? 15_000 : 9000);
  return el;
}
