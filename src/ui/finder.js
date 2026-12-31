// Adding a printer, and everything in its settings.
import { app, ask, call, current, notice } from './app-state.js';
import { $, forget, h, icon, paint } from './dom.js';

let draw = () => {};
export const setUpFinder = (redraw) => { draw = redraw; };
const refresh = async () => { app.state = (await ask('state')) ?? app.state; draw(); };

// The finder is the whole of setup: a live list, and one click.
const finding = { busy: null, kindFor: null, address: false, addressText: '', error: '', tried: false };
/** What the finder's look depends on. */
export const finderSign = () => [app.state.found, app.state.looking, finding, picking.found, picking.asked];

export function finder({ heading, id }) {
  if (finding.kindFor) return kindQuestion();
  const { found: list, looking } = app.state;
  const add = async (key) => {
    finding.busy = key; finding.error = ''; draw();
    await added(await call('add', key), (kind) => call('add', key, kind));
  };
  const where = { network: 'On your network', usb: 'Plugged in by USB', system: 'Set up on this computer' };
  const input = h('input', { id: 'addressInput', placeholder: '192.168.1.20', 'aria-label': 'Printer address', value: finding.addressText, spellcheck: false, oninput: (e) => { finding.addressText = e.target.value; } });
  return h('div.finder', {},
    h('h2', { id }, heading),
    list.length ? h('div.found', {}, list.map((f) => h('button.item', { type: 'button', disabled: finding.busy !== null, 'data-key': f.key, onclick: () => add(f.key) }, icon('page'), h('span.who', {}, h('b', {}, f.name), h('small', {}, finding.busy === f.key ? 'Setting up' : [f.model, f.location].filter(Boolean).join(' · ') || where[f.from]))))) : null,
    looking ? h('p.searching', { role: 'status' }, h('i'), list.length ? 'Still looking' : 'Looking for printers near you')
      : !list.length ? h('p', {}, 'No printers yet. Check that yours is switched on and on the same Wi‑Fi as this computer, or plug it in by USB.') : null,
    finding.error ? h('p.problem', { role: 'alert' }, finding.error) : null,
    h('div.actions', {},
      looking ? null : h('button.link', { type: 'button', onclick: () => { ask(finding.tried || !list.length ? 'searchHarder' : 'search'); finding.tried = true; } }, list.length && !finding.tried ? 'Search again' : 'Search every address on the network'),
      finding.address ? h('form.address', { onsubmit: async (e) => {
        e.preventDefault();
        const text = finding.addressText;
        finding.busy = 'address'; finding.error = ''; draw();
        await added(await call('addAddress', text), (kind) => call('addAddress', text, kind));
      } }, input, h('button.button', { type: 'submit', disabled: finding.busy !== null }, finding.busy === 'address' ? 'Checking' : 'Add'))
        : h('button.link', { type: 'button', onclick: () => { finding.address = true; draw(); $('addressInput')?.focus(); } }, 'I know its address')),
  );
}

async function added({ value, error }, again) {
  finding.busy = null;
  finding.error = error?.message ?? '';
  finding.kindFor = value?.needsKind ? { name: value.name, stranger: value.stranger, again } : null;
  if (value?.printer) {
    Object.assign(finding, { address: false, addressText: '', tried: false });
    if ($('dialog').open) $('dialog').close();
    app.state = (await ask('state')) ?? app.state;
    notice(`${current()?.name ?? 'Your printer'} is ready.`, { label: 'Print a test page', passing: true, run: () => ask('printTest', value.printer) });
  }
  draw();
}

function kindQuestion() {
  const { name, stranger, again } = finding.kindFor;
  const choose = (kind) => async () => { finding.busy = kind; draw(); await added(await again(kind)); };
  const option = (kind, symbol, title, text) => h('button.item', { type: 'button', disabled: finding.busy !== null, onclick: choose(kind) }, icon(symbol), h('span.who', {}, h('b', {}, title), h('small', {}, text)));
  return h('div.finder', {}, h('h2', { id: 'dialogTitle' }, 'Which printer is it?'),
    h('p', {}, stranger ? `PrintAnything doesn’t know ${name} yet. If a similar model is listed, try that one. Otherwise install the maker’s driver, and the printer will show up here by itself.` : `${name} is answering but didn’t say what it is.`),
    modelPicker((key) => choose({ model: key })(), finding.busy !== null),
    finding.error ? h('p.problem', { role: 'alert' }, finding.error) : null,
    stranger ? null : h('h3', {}, 'Not listed? What does it print?'),
    stranger ? null : h('div.found', {}, option('office', 'page', 'Ordinary pages', 'Letter or A4 paper'), option('receipt', 'receipt', 'Receipts', 'A narrow paper roll'), option('label', 'label', 'Labels, Zebra', 'Or any that speaks ZPL'), option('label-tspl', 'label', 'Labels, other makes', 'Rollo, Munbyn, TSC and similar')),
    h('button.link', { type: 'button', onclick: () => { finding.kindFor = null; draw(); } }, 'Back'));
}

// Thousands of models, narrowed as you type.
const picking = { text: '', found: [], asked: '' };
const unpick = () => Object.assign(picking, { text: '', found: [], asked: '' });
function modelPicker(choose, busy) {
  const search = async (e) => {
    picking.text = e.target.value;
    const asked = picking.asked = picking.text.trim();
    const found = asked.length > 1 ? (await ask('models', asked)) ?? [] : [];
    if (picking.asked === asked) { picking.found = found; draw(); }
  };
  return h('div.models', {},
    h('input', { id: 'modelSearch', type: 'search', placeholder: 'Model, like LaserJet 1020', 'aria-label': 'Printer model', value: picking.text, spellcheck: false, oninput: search }),
    picking.found.length ? h('div.found.matches', {}, picking.found.map((m) => h('button.item', { type: 'button', disabled: busy, 'data-key': m.key, onclick: () => { unpick(); choose(m.key); } }, h('b', {}, m.name))))
      : picking.asked.length > 1 ? h('p.hint', {}, 'No model by that name.') : null);
}

export function addDialog() {
  Object.assign(finding, { kindFor: null, error: '', address: false, tried: false });
  ask('search');
  showDialog(() => [h('header', {}, h('span'), closeButton()), finder({ heading: 'Add a printer', id: 'dialogTitle' })]);
}

export function printerDialog(id) {
  unpick();
  const local = { choosing: false, flipping: {} };
  showDialog(() => {
    const p = app.state.printers.find((x) => x.id === id);
    if (!p) { $('dialog').close(); return []; }
    // Switches move the moment they're touched, and move back if it didn't work.
    const toggle = (name, on, change) => h('input.switch', { type: 'checkbox', role: 'switch', checked: local.flipping[name] ?? on, id: name, onchange: async (e) => { local.flipping[name] = e.target.checked; await change(e.target.checked); delete local.flipping[name]; await refresh(); } });
    const act = (label, run) => h('button.button', { type: 'button', onclick: run }, label);
    return [
      h('header', {}, h('h2', { id: 'dialogTitle' }, 'Printer settings'), closeButton()),
      h('div.setting', {}, h('label', { htmlFor: 'pname' }, 'Name'), h('input', { id: 'pname', value: p.name, maxLength: 60, onchange: (e) => ask('update', id, { name: e.target.value }) })),
      h('div.setting', {}, h('label', { htmlFor: 'pshare' }, 'Print from phones and other devices'), toggle('pshare', p.shared, (on) => ask('update', id, { shared: on })),
        h('p.hint', {}, p.shared ? 'It’s now in the print menu of phones, tablets and computers on this network. PrintAnything needs to stay open.' : 'Anyone on your network will see it in their normal print menu. No app needed.')),
      h('div.setting', {}, h('label', { htmlFor: 'psystem' }, 'Print from other apps on this computer'), toggle('psystem', p.inSystem, (on) => ask('setInSystem', id, on)),
        h('p.hint', {}, 'Adds it to the usual Print window in every app.')),
      p.supplies.length ? h('div.setting.levels', {}, h('span', {}, 'Ink and toner'), h('div.supplies', {}, supplies(p, true))) : null,
      p.chores.length || p.identify || p.web ? h('div.setting.care', {}, h('span', {}, 'Look after it'),
        h('div.buttons', {}, p.chores.includes('check') && act('Print head test', () => { $('dialog').close(); ask('care', id, 'check'); }), p.chores.includes('clean') && act('Clean print heads', () => { $('dialog').close(); ask('care', id, 'clean'); }),
          p.identify && act('Make it blink', () => ask('identify', id)), p.web && act('Open its settings page', () => ask('openWebPage', id))),
        h('p.hint', {}, p.chores.length ? 'If lines are missing, print the test, then clean. Cleaning uses ink, so clean only when the test shows gaps.' : p.web ? 'Its own page has things like Wi‑Fi, cleaning and updates. Not every printer has one.' : 'Handy when there’s more than one.')) : null,
      p.caps.kind === 'label' && p.caps.assumed ? h('div.setting', {}, h('label', { htmlFor: 'pdpi' }, 'Print head'), h('select', { id: 'pdpi', onchange: (e) => ask('update', id, { dpi: Number(e.target.value) }) }, [203, 300, 600].map((d) => h('option', { value: d, selected: p.caps.dpis[0] === d }, `${d} dpi`))), h('p.hint', {}, 'If labels come out the wrong size, try another.')) : null,
      p.caps.assumed ? h('div.setting', {}, h('label', { htmlFor: 'pkind' }, 'Type'), h('select', { id: 'pkind', onchange: (e) => ask('update', id, { kind: e.target.value }) },
        [['office', 'pcl5', 'Ordinary pages'], ['postscript', 'postscript', 'Ordinary pages, PostScript'], ['receipt', 'escpos', 'Receipts'], ['label', 'zpl', 'Labels, Zebra'], ['label-tspl', 'tspl', 'Labels, other makes']].map(([v, lang, t]) => h('option', { value: v, selected: p.language === lang }, t))), h('p.hint', {}, 'If it prints gibberish, try another.')) : null,
      p.canChoose ? h('div.setting', {}, h('span', {}, 'Model'), h('button.button', { type: 'button', id: 'pmodel', 'aria-expanded': String(local.choosing), onclick: () => { local.choosing = !local.choosing; draw(); if (local.choosing) $('modelSearch')?.focus(); } }, local.choosing ? 'Cancel' : 'Change'),
        h('p.hint', {}, p.likeModel ? `PrintAnything doesn’t know this exact model, so it’s printing the way a ${p.likeModel} does.` : p.language === 'driver' ? 'If pages come out wrong, choose the closest model.' : 'If pages come out wrong, choose the model by name.'),
        local.choosing ? modelPicker(async (key) => { local.choosing = false; await ask('update', id, { model: key }); await refresh(); }) : null) : null,
      p.firmware ? h('div.setting', {}, h('span', {}, 'Start-up file'), h('button.button', { type: 'button', id: 'pfirmware', onclick: async () => { await ask('chooseFirmware', id); await refresh(); } }, p.firmware.have ? 'Replace' : 'Choose file'),
        h('p.hint', {}, p.firmware.have ? 'Sent to the printer whenever it has been switched off.' : 'This printer forgets its software when it’s switched off. HP’s own driver includes it, usually named like sihp1020.img.')) : null,
      h('p.hint.technical', {}, `Speaks ${p.speaks} at ${p.via}`),
      h('footer', {}, h('button.button', { type: 'button', onclick: () => { $('dialog').close(); ask('printTest', id); } }, 'Print a test page'), h('button.button.danger', { type: 'button', onclick: async () => { $('dialog').close(); await ask('remove', id); } }, 'Remove printer')),
    ];
  }, () => [app.state.printers.find((x) => x.id === id), local]);
}

export function supplies(p, named) {
  return p.supplies.slice(0, named ? 20 : 6).map((s) => {
    const tone = /cyan/i.test(s.name) ? '.cyan' : /magenta/i.test(s.name) ? '.magenta' : /yellow/i.test(s.name) ? '.yellow' : '';
    return h(`span.supply${tone}`, { title: s.name }, h('progress', { max: 100, value: s.level, 'aria-label': s.name }), named ? `${s.name} ${s.level}%` : `${s.level}%`);
  });
}

const closeButton = () => h('button.plain', { type: 'button', 'aria-label': 'Close', onclick: () => $('dialog').close() }, icon('close'));
let dialogBody = null;
let dialogSign = null;
function showDialog(body, sign = () => null) { dialogBody = body; dialogSign = sign; forget($('dialog')); drawDialog(true); $('dialog').showModal(); }
export function drawDialog(force) {
  if (!dialogBody || (!force && !$('dialog').open)) return;
  paint($('dialog'), [dialogSign(), finderSign()], () => { const top = $('dialog').scrollTop; $('dialog').replaceChildren(...dialogBody().filter(Boolean)); $('dialog').scrollTop = top; });
}
$('dialog').addEventListener('close', () => { dialogBody = null; finding.kindFor = null; unpick(); });
$('dialog').addEventListener('click', (e) => { if (e.target === $('dialog')) $('dialog').close(); });
