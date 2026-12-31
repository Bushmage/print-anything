export const $ = (id) => document.getElementById(id);

/** h('button.item', {onclick}, 'text', child) — text is always inserted as text, never markup. */
export function h(spec, props = {}, ...children) {
  const [tag, ...classes] = spec.split('.');
  const el = document.createElement(tag || 'div');
  if (classes.length) el.className = classes.join(' ');
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'form' && !k.startsWith('aria')) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

const ICONS = {
  page: 'M6 8V3h12v5M6 17H4a1 1 0 0 1-1-1v-6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v6a1 1 0 0 1-1 1h-2M6 14h12v7H6zM17.5 11h.01',
  receipt: 'M5 9V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v4M3 9h18v5h-3M6 14H3V9M7 12h10v9l-2-1.5-1.7 1.5-1.3-1.5-1.3 1.5L9 19.500 7 21z',
  label: 'M4 4h9l7 7.500-7 8.500H4zM8 9h4M8 12h6M8 15h4',
  scanner: 'M3 14h18v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM4 14 19 5M7 17h5',
  close: 'M6 6l12 12M18 6L6 18', plus: 'M12 5v14M5 12h14', down: 'M7 10l5 5 5-5', gear: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 4.500v5M9 14.500v5',
  turn: 'M20 12a8 8 0 1 1-2.500-5.800M20 3v4h-4', earlier: 'M12 19V5M6 11l6-6 6 6', later: 'M12 5v14M6 13l6 6 6-6',
  remove: 'M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13', save: 'M12 4v11M7 11l5 5 5-5M4 20h16',
};
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.page);
  svg.append(path);
  return svg;
}

/** Lists redraw as things change; don't yank the keyboard away from whoever's using it. */
function keepFocus(root, redraw) {
  const a = root.contains(document.activeElement) ? document.activeElement : null;
  const [id, key] = [a?.id, a?.dataset.key];
  const caret = a && 'selectionStart' in a && a.type !== 'checkbox' ? a.selectionStart : null;
  const typed = a?.matches('input:not([type=checkbox])') ? a.value : null;
  redraw();
  const next = key ? root.querySelector(`[data-key="${CSS.escape(key)}"]`) : id ? document.getElementById(id) : null;
  if (!next) return;
  if (typed !== null) next.value = typed;
  next.focus({ preventScroll: true });
  if (caret !== null) next.setSelectionRange?.(caret, caret);
}

const shown = new WeakMap();
const waiting = new Map();
let held = false;
addEventListener('pointerdown', () => { held = true; }, true);
for (const e of ['pointerup', 'pointercancel', 'blur']) addEventListener(e, () => { held = false; setTimeout(settle); }, true);
function settle() { for (const [root, run] of [...waiting]) { waiting.delete(root); run(); } }

/**
 * Redraw part of the window, but only when what it shows has changed, and never
 * under a finger that's already pressing something: that's how clicks get lost.
 */
export function paint(root, about, redraw) {
  const sign = JSON.stringify(about);
  if (shown.get(root) === sign) { waiting.delete(root); return; }
  const run = () => { shown.set(root, sign); keepFocus(root, redraw); };
  if (held && root.matches(':active')) waiting.set(root, run); else { waiting.delete(root); run(); }
}
export const forget = (root) => { shown.delete(root); waiting.delete(root); };

export const calm = matchMedia('(prefers-reduced-motion: reduce)');
/** Let things that moved glide from where they were. */
export function glide(els, change) {
  const from = new Map([...els].map((el) => [el, el.getBoundingClientRect()]));
  change();
  if (calm.matches) return;
  for (const [el, a] of from) {
    if (!el.isConnected) continue;
    const b = el.getBoundingClientRect();
    if (Math.abs(a.top - b.top) < 1 && Math.abs(a.left - b.left) < 1) continue;
    el.animate([{ transform: `translate(${a.left - b.left}px, ${a.top - b.top}px)` }, { transform: 'none' }], { duration: 200, easing: 'cubic-bezier(.2, .8, .2, 1)' });
  }
}
