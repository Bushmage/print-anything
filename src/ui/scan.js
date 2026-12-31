// The scan and copy side of the panel.
import { app, ask, call, current, notice } from './app-state.js';
import { docs, drawIncoming } from './documents.js';
import { $, h, icon, paint } from './dom.js';

const f = $('scanner').elements;
const DETAIL = [[75, 'Rough'], [100, 'Rough'], [150, 'Small file'], [200, 'Small file'], [300, 'Normal'], [600, 'Fine, to enlarge'], [1200, 'Very fine, slow'], [2400, 'Very fine, slow']];
let redraw = () => {};
export const setUpScanning = (draw) => { redraw = draw; };

// What was used last time, for next time.
const kept = (() => { try { return JSON.parse(localStorage.getItem('scan')) ?? {}; } catch { return {}; } })();
if (kept.what) f.what.value = kept.what;
if (kept.color) f.scancolor.value = kept.color;
f.separate.checked = kept.separate ?? true;
const remember = () => { try { localStorage.setItem('scan', JSON.stringify({ what: f.what.value, color: f.scancolor.value, separate: f.separate.checked, size: f.size.value, detail: f.detail.value })); } catch { /* private storage is off */ } };

let chosen = null;
/** The scanner in use: the one picked, else the top half of this printer, else any. */
export function scanner() {
  const { scanners } = app.state;
  const by = (key) => scanners.find((s) => s.key === key);
  return by(chosen) ?? scanners.find((s) => s.of.includes(current()?.id)) ?? by(app.state.scanner) ?? scanners[0] ?? null;
}

// Shown from the moment of the click, before the scanner has even answered.
let pending = null;
export const scanning = () => app.state.scan ?? pending;
let into = null; // the document new pages are joining
let started = null;
export const lastScan = () => docs.find((d) => d.id === into && d.scan) ?? null;
export const newScan = () => { into = null; redraw(); };

const asked = new Set();
function options(select, list, wanted) {
  const sign = JSON.stringify(list);
  if (select.dataset.list !== sign) { const was = select.value; select.dataset.list = sign; select.replaceChildren(...list.map(([value, label]) => h('option', { value }, label))); if (list.some(([v]) => String(v) === was)) select.value = was; else if (list.some(([v]) => String(v) === String(wanted))) select.value = wanted; }
}

/** Where the paper will come from, as far as anyone can tell. */
function source(caps) { return caps?.feeder && (f.source.value === 'feeder' || !caps.glass) ? caps.feeder : caps?.glass ?? caps?.feeder; }

export function drawScanner() {
  const { mode, state } = app;
  const on = mode === 'scan' || mode === 'copy';
  const s = scanner();
  $('scanner').hidden = !on || !s;
  $('noscanner').hidden = !on || Boolean(s) || (mode === 'copy' && !current());
  if (!on) return;
  if (!s) { drawNone(); return; }
  if (!s.caps && !asked.has(s.key)) { asked.add(s.key); ask('scannerCaps', s.key).then(() => setTimeout(() => asked.delete(s.key), 5000)); }
  options(f.scanwith, state.scanners.map((x) => [x.key, x.name]));
  f.scanwith.value = s.key;
  const { caps } = s;
  const copy = mode === 'copy';
  const photos = !copy && f.what.value === 'photos';
  $('scanChecking').hidden = Boolean(caps);
  $('rowWhat').hidden = copy;
  options(f.source, [...(caps?.senses ? [['auto', 'Automatic']] : []), ['glass', 'Glass'], ['feeder', 'Feeder']]);
  const src = source(caps);
  const fed = Boolean(caps?.feeder) && (!caps.glass || f.source.value !== 'glass');
  $('rowSource').hidden = !(caps?.glass && caps.feeder) || photos;
  $('rowBoth').hidden = !fed || !caps.feeder.duplex || photos;
  $('rowSeparate').hidden = !photos || !caps?.glass;
  $('rowScanColor').hidden = copy || !src?.color;
  $('rowSize').hidden = copy || !src;
  $('rowDetail').hidden = copy || !src;
  if (!src) return;
  const sheets = photos ? caps.glass ?? src : src;
  options(f.size, [...(caps.glass ? [['', 'Whole glass']] : []), ...sheets.papers.map((p) => [p.name, p.label])], kept.size);
  options(f.detail, sheets.dpis.map((d) => [d, `${DETAIL.find(([n]) => n >= d)?.[1] ?? 'Very fine, slow'} · ${d} dpi`]), kept.detail ?? sheets.dpis.filter((d) => d <= 300).at(-1) ?? sheets.dpis[0]);
}

const typing = { on: false, busy: false, error: '' };
function drawNone() {
  const { looking } = app.state;
  const p = current();
  paint($('noscanner'), [looking, typing, p?.name, p?.web], () => {
    $('noscanner').replaceChildren(h('div.finder', {},
      h('h2', {}, looking ? 'Looking for a scanner' : 'No scanner found'),
      looking ? h('p.searching', { role: 'status' }, h('i'), 'This takes a few seconds')
        : h('p', {}, 'Check that it’s switched on and on the same network as this computer, or plugged in by USB. Some printers have scanning turned off in their own settings: look for AirScan, eSCL or WSD.'),
      typing.error && h('p.problem', { role: 'alert' }, typing.error),
      h('div.actions', {},
        !looking && h('button.button', { type: 'button', onclick: () => ask('search') }, 'Search again'),
        !looking && p?.web && h('button.link', { type: 'button', onclick: () => ask('openWebPage', p.id) }, 'Open the printer’s own settings page'),
        typing.on ? h('form.address', { onsubmit: async (e) => {
          e.preventDefault();
          Object.assign(typing, { busy: true, error: '' });
          const text = e.target.elements[0].value;
          redraw();
          const { value, error } = await call('addScanner', text);
          Object.assign(typing, { busy: false, error: error?.message ?? '', on: Boolean(error) });
          if (value) chosen = value;
          redraw();
        } }, h('input', { id: 'scanAddress', placeholder: '192.168.1.20', 'aria-label': 'Scanner address', spellcheck: false }), h('button.button', { type: 'submit', disabled: typing.busy }, typing.busy ? 'Checking' : 'Add'))
          : h('button.link', { type: 'button', onclick: () => { typing.on = true; redraw(); $('scanAddress')?.focus(); } }, 'I know its address'))));
  });
}

$('scanner').addEventListener('submit', (e) => e.preventDefault());
$('scanner').addEventListener('change', (e) => { if (e.target.name === 'scanwith') chosen = e.target.value; remember(); redraw(); });

function want({ copy, color, media }) {
  const s = scanner();
  const photos = !copy && f.what.value === 'photos';
  const row = (id) => !$(id).hidden;
  return {
    source: photos && s.caps?.glass ? 'glass' : row('rowSource') ? f.source.value : s.caps?.glass ? 'glass' : 'feeder',
    duplex: row('rowBoth') && f.both.checked, color: (copy ? color : !row('rowScanColor') || f.scancolor.value === 'yes') ? 'color' : 'gray',
    dpi: copy ? 300 : Number(f.detail.value) || 300, paper: copy ? media : f.size.value || null,
    photos, separate: photos && f.separate.checked,
  };
}

export async function scan() {
  const s = scanner();
  if (!s || scanning()) return;
  const joining = lastScan()?.id;
  pending = { page: 1, name: s.name, copy: false };
  started = joining ?? null;
  redraw();
  const { value, error } = await call('scan', s.key, want({}), joining);
  pending = null;
  app.state = { ...app.state, scan: null };
  if (value) into = value;
  redraw();
  if (error) notice(error.message, { label: 'Try again', run: scan });
}

export async function copy(settings) {
  const s = scanner();
  const p = current();
  if (!s || !p || scanning()) return;
  pending = { page: 1, name: s.name, copy: true };
  redraw();
  const { error } = await call('copy', s.key, p.id, want({ copy: true, color: settings.color, media: settings.media }), settings);
  pending = null;
  app.state = { ...app.state, scan: null };
  redraw();
  if (error) notice(error.message, { label: 'Try again', run: () => copy(settings) });
}

export function stopScan() { if (app.state.scan) app.state = { ...app.state, scan: { ...app.state.scan, stopping: true } }; call('cancelScan'); redraw(); }
/** A page has arrived. */
export function joined(about) { if (scanning() && !scanning().copy && about.scan) { started = about.id; into = about.id; } }
export const drawScan = () => drawIncoming(scanning(), started, f.size.value);
export const scannerIcon = () => icon('scanner');
