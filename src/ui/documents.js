// The table: documents, their pages, and drawing them quickly.
import { parsePages } from '../core/document/pages.js';
import { app, ask, call, current, notice, pathOf, plural } from './app-state.js';
import { $, calm, glide, h, icon } from './dom.js';

export const { docs } = app;
export const open = () => docs.filter((d) => !d.locked);
let look = () => ({}); // the options that change how pages look
let changed = () => {};
export function setUpDocuments({ options, onChange }) { look = options; changed = onChange; }

// ——— Opening ———

const PICTURE = /\.(jpe?g|png|webp|gif|avif|hei[cf]|tiff?|bmp)$/i;

/** @param {{path?: string, file?: File, name: string}[]} files */
async function openAll(files) {
  if (!files.length) return;
  // A handful of photos belongs together.
  if (files.length > 1 && files.every((f) => PICTURE.test(f.name))) {
    const sent = await Promise.all(files.map(async (f) => (f.path ? { path: f.path } : { bytes: new Uint8Array(await f.file.arrayBuffer()), name: f.name })));
    const { value, error } = await working(call('openPhotos', sent));
    if (value) return show(value);
    if (error.code !== 'mixed') notice(error.message);
    if (error.code !== 'mixed' && error.code !== 'damaged') return undefined;
  }
  for (const f of files) {
    const { value, error } = await working(f.path ? call('openPath', f.path) : f.file.arrayBuffer().then((b) => call('openBytes', new Uint8Array(b), f.name)));
    if (error) notice(error.message); else show(value);
  }
  return undefined;
}
const nameOf = (path) => path.split(/[\\/]/).pop();
export const openPaths = (paths) => openAll(paths.map((path) => ({ path, name: nameOf(path) })));
export const openFiles = (files) => openAll([...files].map((file) => ({ path: pathOf(file), file, name: file.name || 'Pasted picture.png' })));
export async function chooseFiles() { openPaths((await ask('chooseFiles')) ?? []); }

let busy = 0;
/** Say a file is opening at once, so a slow one never looks like a missed click. */
async function working(promise) {
  busy++;
  $('opening').hidden = false;
  try { return await promise; } finally { if (!--busy) $('opening').hidden = true; }
}

/** Put a document on the table, or bring the one there up to date. */
export function show(about) {
  document.querySelector('[data-passing]')?.remove();
  let doc = docs.find((d) => d.id === about.id);
  const before = doc?.sheets.length ?? 0;
  if (!doc) {
    doc = { ...about, sheets: [], el: h('article.doc'), rev: 0, work: Promise.resolve() };
    docs.push(doc);
    $('documents').append(doc.el);
  } else Object.assign(doc, about);
  drawDoc(doc);
  changed();
  if (docs.length > 1 || before) (before ? doc.sheets.at(-1)?.el : doc.el)?.scrollIntoView({ behavior: calm.matches ? 'auto' : 'smooth', block: 'start' });
  return doc;
}

export function closeDoc(doc) {
  docs.splice(docs.indexOf(doc), 1);
  for (const s of doc.sheets) watcher.unobserve(s.el);
  for (const [key, url] of pictures) if (key.startsWith(doc.id)) { URL.revokeObjectURL(url); pictures.delete(key); }
  glide([...$('documents').children].filter((el) => el !== doc.el), () => doc.el.remove());
  call('closeFile', doc.id);
  if (!docs.length) { $('pages').value = ''; $('copies').value = '1'; }
  changed();
}

function header(doc) {
  const save = h('button.plain.wide', { type: 'button', 'aria-haspopup': 'true', onclick: (e) => saveMenu(doc, e.currentTarget) }, icon('save'), 'Save');
  return h('header', {}, h('h2', { title: doc.name }, doc.name), !doc.locked && h('span', {}, plural(doc.pages, doc.photos ? 'photo' : 'page')), !doc.locked && save,
    h('button.plain', { type: 'button', 'aria-label': `Close ${doc.name}`, title: 'Close', onclick: () => closeDoc(doc) }, icon('close')));
}

function drawDoc(doc) {
  if (doc.locked) return drawLock(doc);
  const need = sheetCount(doc);
  while (doc.sheets.length > need) { const s = doc.sheets.pop(); watcher.unobserve(s.el); s.el.remove(); }
  while (doc.sheets.length < need) doc.sheets.push(newSheet(doc));
  doc.sheets.forEach((s, i) => { s.page = i; s.el.setAttribute('aria-label', `Page ${i + 1}`); shape(s); });
  const old = doc.el.querySelector('header');
  if (old && doc.el.contains(doc.sheets[0]?.el)) { old.replaceWith(header(doc)); for (const s of doc.sheets) if (!s.el.isConnected) doc.el.append(s.el); } else doc.el.replaceChildren(header(doc), ...doc.sheets.map((s) => s.el));
  return undefined;
}

function drawLock(doc) {
  const input = h('input', { type: 'password', 'aria-label': 'Password', placeholder: 'Password' });
  const problem = h('p.problem', { role: 'alert' });
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    const { value, error } = await call('unlock', doc.id, input.value);
    if (error) { problem.textContent = error.message; input.select(); return; }
    doc.el.replaceChildren();
    show(value);
  } }, input, h('button.button', { type: 'submit' }, 'Unlock'));
  doc.el.replaceChildren(header(doc), h('div.sheet.locked', {}, h('p', {}, 'This PDF is locked with a password.'), form, problem));
}

// ——— Changing pages ———

function newSheet(doc) {
  const s = { doc, page: 0, key: '', shown: '' };
  const tool = (name, label, act) => h('button', { type: 'button', 'aria-label': label, title: label, onclick: act }, icon(name));
  s.tools = h('div.tools', {},
    tool('turn', 'Turn', () => { s.turned = ((s.turned ?? 0) + 90); const img = s.el.querySelector('img'); if (img) img.style.transform = `rotate(${s.turned}deg) scale(${Math.min(1, s.el.clientHeight / s.el.clientWidth, s.el.clientWidth / s.el.clientHeight)})`; edit(doc, s, 'turn'); }),
    tool('earlier', 'Move earlier', () => move(doc, s, -1)), tool('later', 'Move later', () => move(doc, s, 1)),
    tool('remove', 'Remove', () => { if (doc.sheets.length === 1) return closeDoc(doc); const at = s.page; doc.sheets.splice(at, 1); watcher.unobserve(s.el); glide(doc.sheets.map((x) => x.el), () => s.el.remove()); return edit(doc, s, 'remove', at); }));
  s.el = h('div.sheet.page', { role: 'group' }, s.tools);
  sheets.set(s.el, s);
  watcher.observe(s.el);
  return s;
}

function move(doc, s, by) {
  const [at, to] = [s.page, s.page + by];
  if (to < 0 || to >= doc.sheets.length) return;
  const other = doc.sheets[to];
  [doc.sheets[at], doc.sheets[to]] = [other, s];
  glide([s.el, other.el], () => (by < 0 ? other.el.before(s.el) : other.el.after(s.el)));
  edit(doc, s, { to }, at);
  s.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

/** The screen has already changed; tell the engine, one edit at a time. */
function edit(doc, s, what, at = s.page) {
  doc.sheets.forEach((x, i) => { x.page = i; });
  // Each page's picture belongs to the page, not its position.
  const kept = new Map(doc.sheets.map((x) => [x, x.shown]));
  doc.rev++;
  const { rev } = doc;
  doc.editing = (doc.editing ?? 0) + 1;
  doc.work = doc.work.then(async () => {
    const { value, error } = await call('edit', doc.id, at, what);
    doc.editing--;
    if (error) { notice(error.message); if (docs.includes(doc)) { for (const x of doc.sheets) x.shown = ''; drawDoc(doc); drawSoon(); } return; }
    Object.assign(doc, value);
    if (doc.rev !== rev || !docs.includes(doc)) return; // more to come
    for (const [x, was] of kept) if (what !== 'turn' || x !== s) x.shown = x.key = was && keyFor(x);
    drawDoc(doc);
    changed();
  });
}

let menu = null;
export function closeSaveMenu() { menu?.remove(); menu = null; }
function saveMenu(doc, button) {
  if (menu) { closeSaveMenu(); return; }
  const many = doc.pages > 1;
  const choice = (format, title, text) => h('button.item', { type: 'button', onclick: async () => {
    closeSaveMenu();
    const { value, error } = await call('save', doc.id, format);
    if (error) notice(error.message);
    else if (value?.count) notice(value.count > 1 ? `Saved ${value.count} pictures.` : `Saved ${value.name}.`, { label: 'Show it', run: () => call('showSaved') });
  } }, h('span.who', {}, h('b', {}, title), h('small', {}, text)));
  const pdf = choice('pdf', 'PDF', many ? 'All pages in one file' : 'One file');
  const jpeg = choice('jpeg', many ? 'JPEG pictures' : 'JPEG picture', many ? 'One file per page' : 'Best for photos');
  menu = h('div.menu.saving', { role: 'menu' }, ...(doc.photos ? [jpeg, pdf] : [pdf, jpeg]), choice('png', many ? 'PNG pictures' : 'PNG picture', 'Larger, with nothing lost'));
  button.parentElement.append(menu);
  menu.querySelector('button').focus();
}

// ——— Drawing pages ———

const sheets = new WeakMap();
const visible = new Set();
const pictures = new Map(); // finished pictures, newest last
const watcher = new IntersectionObserver((entries) => {
  for (const e of entries) { const s = sheets.get(e.target); if (e.isIntersecting) visible.add(s); else visible.delete(s); }
  drawSoon();
}, { root: $('table'), rootMargin: '500px' });

const perSheet = () => Number(look().perSheet) || 1;
function chosenPages(doc) { try { return parsePages(open().length === 1 ? $('pages').value : '', doc.pages).length; } catch { return doc.pages; } }
const sheetCount = (doc) => (perSheet() > 1 ? Math.ceil(chosenPages(doc) / perSheet()) : doc.pages);

/** Give a page its final shape before it's drawn, so nothing jumps. */
function shape(s) {
  const p = current();
  const own = s.doc.sizes?.[s.page];
  if (look().bare && own) { s.el.style.aspectRatio = `${own.width} / ${own.height}`; return; }
  const m = /_([\d.]+)x([\d.]+)(in|mm)$/.exec(look().media ?? p?.media ?? '') ?? [0, 8.5, 11];
  if (p?.caps.kind === 'receipt') { s.el.style.aspectRatio = s.ratio ?? ''; return; }
  let [w, h2] = [Number(m[1]), Number(m[2])];
  const size = s.doc.sizes?.[s.page];
  if (perSheet() > 1) { if (s.ratio && s.shown) return; } else if (size && size.width !== size.height && size.width > size.height !== w > h2) [w, h2] = [h2, w];
  s.el.style.aspectRatio = `${w} / ${h2}`;
}

const keyFor = (s) => { const { bare, color, media, scale, tone, perSheet: n, pages } = look(); return `${s.doc.id}|${s.doc.rev}|${s.page}|${JSON.stringify([bare ? 'bare' : current()?.id ?? null, color, media, scale, tone, n > 1 ? [n, pages] : 1, s.doc.sizes?.[s.page]])}`; };

let scheduled = false;
let drawing = 0;
export function drawSoon() { if (!scheduled) { scheduled = true; requestAnimationFrame(() => { scheduled = false; fill(); }); } }

/** Draw what's on screen, nearest the middle first. Anything overtaken by a newer choice is never drawn. */
function fill() {
  const todo = [];
  for (const s of visible) {
    if (!s.el.isConnected || !s.doc.sheets.includes(s)) { visible.delete(s); continue; }
    if (s.doc.editing) continue; // its pages are on the move; wait until they've settled
    const key = keyFor(s);
    if (s.shown === key || s.busy === key) continue;
    const kept = pictures.get(key);
    if (kept) { place(s, key, kept); continue; }
    // Black ink can be shown straight away; the exact version follows.
    s.el.classList.toggle('gray', look().color === false);
    todo.push([s, key]);
  }
  if (!todo.length) return;
  const table = $('table').getBoundingClientRect();
  const middle = table.top + table.height / 2;
  const far = (s) => { const r = s.el.getBoundingClientRect(); return Math.abs((r.top + r.bottom) / 2 - middle); };
  todo.sort((a, b) => far(a[0]) - far(b[0]));
  for (const [s, key] of todo) { if (drawing >= 2) return; if (!s.busy) render(s, key); }
}

async function render(s, key) {
  s.busy = key;
  drawing++;
  const wait = setTimeout(() => s.el.classList.add('stale'), 400);
  const full = Math.round(700 * Math.min(2, window.devicePixelRatio));
  const { pages, ...settings } = look();
  const get = (max) => call('preview', s.doc.id, s.page, settings.perSheet > 1 ? { ...settings, pages } : settings, current()?.id ?? null, max);
  try {
    if (!s.shown) { // something to look at first
      const { value } = await get(220);
      if (value && s.busy === key && keyFor(s) === key) await place(s, '', toUrl(value), true);
    }
    if (keyFor(s) !== key) return;
    const { value, error } = await get(full);
    if (error) { if (keyFor(s) === key) { s.shown = key; s.el.replaceChildren(s.tools, h('p.fault', {}, error.message)); } return; }
    const url = toUrl(value);
    pictures.set(key, url);
    while (pictures.size > 80) { const [old, u] = pictures.entries().next().value; pictures.delete(old); if (![...visible].some((v) => v.shown === old)) URL.revokeObjectURL(u); }
    if (keyFor(s) === key) await place(s, key, url);
  } finally {
    clearTimeout(wait);
    s.busy = null;
    drawing--;
    drawSoon();
  }
}
const toUrl = (value) => URL.createObjectURL(new Blob([value.image], { type: value.type }));

async function place(s, key, url, rough = false) {
  s.shown = key;
  const img = h('img', { src: url, alt: '', draggable: false });
  await img.decode().catch(() => {});
  if (s.shown !== key) return;
  const first = !s.el.querySelector('img');
  s.el.querySelectorAll('img, .fault').forEach((x) => x.remove());
  s.tools.after(img);
  s.turned = 0;
  s.ratio = `${img.naturalWidth} / ${img.naturalHeight}`;
  if (!look().bare && (current()?.caps.kind === 'receipt' || perSheet() > 1)) s.el.style.aspectRatio = s.ratio;
  s.el.classList.add('loaded');
  s.el.classList.toggle('rough', rough);
  if (!rough) s.el.classList.remove('stale', 'gray');
  if (first && !calm.matches) img.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 120 });
  if (rough) setTimeout(() => URL.revokeObjectURL(url), 5000);
}

/** After an option changes: the right number of sheets, the right shape, then fresh pictures. */
export function refreshDocs() {
  for (const d of open()) { if (d.sheets.length !== sheetCount(d)) drawDoc(d); else d.sheets.forEach(shape); d.el.classList.toggle('grouped', perSheet() > 1); }
  drawSoon();
}

/** The next page, on its way from the scanner. */
export function drawIncoming(scan, into, media) {
  let el = $('incoming');
  if (!scan || scan.copy) { el?.remove(); return; }
  if (!el) el = h('div.sheet.page.incoming', { id: 'incoming', role: 'status' }, h('i'), h('span'));
  const m = /_([\d.]+)x([\d.]+)/.exec(media ?? '') ?? [0, 8.5, 11];
  el.style.aspectRatio = `${m[1]} / ${m[2]}`;
  el.lastChild.textContent = scan.stopping ? 'Stopping' : `Scanning page ${scan.page}`;
  const home = docs.find((d) => d.id === into)?.el ?? $('documents');
  if (home.lastElementChild !== el) { home.append(el); el.scrollIntoView({ block: 'center', behavior: calm.matches ? 'auto' : 'smooth' }); }
}
