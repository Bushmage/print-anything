import { parsePages } from '../core/document/pages.js';
import { app, ask, call, current, notice, on, plural } from './app-state.js';
import { chooseFiles, closeSaveMenu, docs, open, openFiles, openPaths, refreshDocs, setUpDocuments, show } from './documents.js';
import { $, calm, h, icon, paint } from './dom.js';
import { addDialog, drawDialog, finder, finderSign, printerDialog, setUpFinder, supplies } from './finder.js';
import { copy, drawScan, drawScanner, joined, lastScan, newScan, scan, scanner, scanning, setUpScanning, stopScan } from './scan.js';

let started = false;
const f = $('options').elements;

// ——— Options ———

function settings() {
  const p = current();
  const { mode } = app;
  return {
    copies: mode === 'fax' ? 1 : Math.max(1, Math.min(999, parseInt(f.copies.value, 10) || 1)),
    color: mode !== 'fax' && p?.caps.color !== false && f.color.value !== 'no',
    duplex: mode !== 'fax' && f.duplex.checked && p?.caps.duplex && p.caps.kind === 'page' ? f.edge.value : 'off',
    media: f.media.value || null, scale: mode === 'fax' ? 'fit' : f.scale.value, quality: f.quality.value,
    perSheet: mode !== 'fax' && (p?.caps.kind ?? 'page') === 'page' ? Number(f.perSheet.value) : 1, tone: Number(f.tone.value), paperType: f.paperType.value || 'plain',
    pages: mode !== 'copy' && open().length === 1 ? f.pages.value : '',
  };
}
/** The options that change how pages look. A scan is shown as it was scanned. */
function look() {
  const { color, media, scale, perSheet, tone, pages } = settings();
  return app.mode === 'scan' ? { bare: true, color: true, media: null, scale: 'fit', perSheet: 1, tone: 0, pages: '' } : { color, media, scale, perSheet, tone, pages };
}

const TYPES = { plain: 'Plain', glossy: 'Glossy photo', matte: 'Matte photo', thick: 'Thick paper or card', envelope: 'Envelope', labels: 'Label sheets' };
let shownPrinter = null;
/** Bring the options in line with the chosen printer, restoring what was used last time. */
function syncOptions(p) {
  if (shownPrinter !== p.id) {
    shownPrinter = p.id;
    f.color.value = p.settings.color === false ? 'no' : 'yes';
    f.duplex.checked = Boolean(p.settings.duplex && p.settings.duplex !== 'off');
    f.edge.value = p.settings.duplex === 'short' ? 'short' : 'long';
    printScale = p.settings.scale ?? 'fit';
    f.scale.value = app.mode === 'copy' ? 'actual' : printScale;
    f.quality.value = p.settings.quality ?? 'normal';
    f.perSheet.value = '1'; f.tone.value = '0'; f.paperType.value = 'plain';
  }
  const papers = p.papers.map((x) => x.name).join();
  if (f.media.dataset.papers !== papers) { f.media.dataset.papers = papers; f.media.replaceChildren(...p.papers.map((x) => h('option', { value: x.name }, x.label))); }
  if (document.activeElement !== f.media && media !== p.media) { f.media.value = p.media; media = p.media; }
  const types = ['plain', ...p.types].join();
  if (f.paperType.dataset.types !== types) { const was = f.paperType.value; f.paperType.dataset.types = types; f.paperType.replaceChildren(...types.split(',').map((t) => h('option', { value: t }, TYPES[t]))); f.paperType.value = p.types.includes(was) ? was : 'plain'; }
}
let media = null;

function showRows(p) {
  const { mode } = app;
  const fax = mode === 'fax';
  const sheet = p.caps.kind === 'page';
  const hide = (id, yes) => { $(id).hidden = Boolean(yes); };
  hide('rowFax', !fax); hide('rowCopies', fax); hide('rowMedia', fax); hide('rowScale', fax); hide('rowQuality', fax);
  hide('rowColor', fax || !p.caps.color);
  hide('rowDuplex', fax || !p.caps.duplex || !sheet);
  hide('rowEdge', $('rowDuplex').hidden || !f.duplex.checked);
  hide('byHand', $('rowEdge').hidden || !p.caps.byHand);
  hide('rowType', fax || !p.types.length);
  hide('rowPer', fax || !sheet);
  hide('rowPages', mode === 'copy' || open().length !== 1);
}

let remember;
function optionsChanged(e) {
  const p = current();
  if (e?.target.name === 'media' && p) { p.media = media = e.target.value; ask('update', p.id, { media: p.media }); }
  if (p && app.mode === 'print') {
    clearTimeout(remember);
    const s = settings();
    p.settings = { color: p.caps.color ? s.color : undefined, duplex: s.duplex, scale: s.scale, quality: s.quality };
    remember = setTimeout(() => call('update', p.id, { settings: p.settings }), 400);
  }
  layout();
}

/** Everything that depends on documents and options together. */
function layout() {
  const p = current();
  const { mode } = app;
  const ready = open();
  if (p) showRows(p);
  $('table').classList.toggle('receipt', p?.caps.kind === 'receipt');
  const busy = scanning();
  const incoming = busy && !busy.copy;
  const empty = mode === 'copy' || (!docs.length && !incoming); // copying has nothing to do with what's open
  $('blank').hidden = !empty;
  $('documents').hidden = mode === 'copy';
  $('table').classList.toggle('empty', empty);
  $('addmore').hidden = !docs.length || mode === 'scan' || mode === 'copy';
  const invite = { print: ['Drop something to print', 'PDFs, photos, documents, web pages. Or paste a picture.'], scan: ['Ready to scan', 'Pages show up here. Then save, print or fax them.'], copy: busy?.copy ? ['Copying', `Page ${busy.page}. It prints when the scan is done.`] : ['Ready to copy', 'Put the original on the glass or in the feeder.'], fax: ['Drop something to fax', 'Or scan it first.'] }[mode];
  paint($('invite'), invite, () => { $('invite').querySelector('h1').textContent = invite[0]; $('invite').querySelector('p').textContent = invite[1]; });
  $('choose').hidden = mode === 'scan' || mode === 'copy';

  const paper = /_([\d.]+)x([\d.]+)(in|mm)$/.exec(f.media.value || p?.media || 'x_8.5x11in') ?? [0, 8.5, 11];
  document.documentElement.style.setProperty('--paper', p?.caps.kind === 'receipt' ? '72 / 110' : `${paper[1]} / ${paper[2]}`);

  let chosen = null;
  let problem = '';
  if (ready.length === 1 && mode !== 'scan') { try { chosen = parsePages(f.pages.value, ready[0].pages); } catch (e) { problem = e.message; } }
  const s = settings();
  for (const d of ready) d.sheets.forEach((x) => x.el.classList.toggle('skipped', chosen !== null && s.perSheet === 1 && !chosen.includes(x.page)));
  $('pagesHelp').textContent = problem;
  $('pagesHelp').hidden = !problem || $('rowPages').hidden;

  const pages = ready.map((d) => (chosen && d === ready[0] ? chosen.length : d.pages));
  const sides = pages.reduce((n, k) => n + Math.ceil(k / s.perSheet), 0) * s.copies;
  const go = {
    print: () => [!p || !ready.length || problem, !ready.length || problem ? 'Print' : `Print ${plural(sides, 'page')}`],
    scan: () => [!scanner()?.caps || busy, busy ? (busy.stopping ? 'Stopping' : 'Scanning') : lastScan() ? 'Scan another page' : 'Scan'],
    copy: () => [!p || !scanner()?.caps || busy, busy ? 'Copying' : s.copies > 1 ? `Make ${s.copies} copies` : 'Copy'],
    fax: () => [!p?.fax || !ready.length || problem || !/\d{3}/.test(f.number.value.replace(/\D/g, '')), 'Send fax'],
  }[mode]();
  $('print').disabled = Boolean(go[0]);
  $('print').textContent = go[1];
  $('again').hidden = mode !== 'scan' || !lastScan() || Boolean(busy);
  drawScan();
  refreshDocs();
}
setUpDocuments({ options: look, onChange: () => layout() });

// ——— Doing it ———

function go() {
  if ($('print').disabled) return;
  const p = current();
  const s = settings();
  if (app.mode === 'scan') scan();
  else if (app.mode === 'copy') copy(s);
  else {
    feed();
    if (app.mode === 'fax') for (const d of open()) ask('fax', d.id, p.id, f.number.value, s);
    else for (const d of open()) ask('print', d.id, p.id, s);
  }
}

let printScale = 'fit';
function setMode(mode) {
  if (app.mode === mode) return;
  // A copy should come out the size it went in, whatever photos are set to.
  if (mode === 'copy') { printScale = f.scale.value; f.scale.value = 'actual'; f.perSheet.value = '1'; } else if (app.mode === 'copy') f.scale.value = printScale;
  app.mode = mode;
  for (const b of $('tabs').children) { b.setAttribute('aria-selected', String(b.dataset.mode === mode)); b.tabIndex = b.dataset.mode === mode ? 0 : -1; }
  if ((mode === 'scan' || mode === 'copy') && !scanner() && !app.state.looking) ask('search');
  menu(false);
  $('scroll').scrollTop = 0;
  draw();
}

/** The top sheet slides into the roller. */
function feed() {
  if (calm.matches) return;
  const top = $('table').getBoundingClientRect().top;
  const sheet = [...document.querySelectorAll('.page.loaded:not(.skipped)')].find((el) => el.getBoundingClientRect().bottom > top + 80);
  if (!sheet) return;
  const r = sheet.getBoundingClientRect();
  const ghost = sheet.cloneNode(true);
  ghost.querySelector('.tools')?.remove();
  ghost.classList.add('feeding');
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  ghost.style.setProperty('--drop', `${window.innerHeight - r.top}px`);
  $('stage').append(ghost);
  ghost.addEventListener('animationend', () => ghost.remove());
}

const ACTIVE = new Set(['waiting', 'preparing', 'sending', 'printing']);
const printerName = (id) => app.state.printers.find((p) => p.id === id)?.name ?? 'Removed printer';
const ended = (j) => ({ done: j.fax ? 'Sent to the fax line' : 'Printed', failed: j.fax ? 'Didn’t send' : 'Didn’t print', canceled: 'Canceled' })[j.state];
function describeJob(j) {
  if (j.message) return j.message;
  const page = j.sheets > 1 ? `page ${j.sheet} of ${j.sheets}` : '';
  return { waiting: 'Waiting its turn', preparing: 'Getting ready', sending: page ? `Sending ${page}` : 'Sending', printing: j.fax ? 'Dialing and sending' : 'Printing' }[j.state] ?? ended(j);
}

const put = (el, text) => { if (el.textContent !== text) el.textContent = text; };
let hadFailed = new Set();
function drawJobs() {
  const { jobs } = app.state;
  const live = jobs.filter((j) => ACTIVE.has(j.state));
  const j = live.at(-1); // oldest active job is the one printing
  const s = scanning();
  const bar = $('roller');
  bar.classList.toggle('idle', !j && !s);
  bar.classList.toggle('scanning', Boolean(s));
  bar.classList.toggle('warned', Boolean(!s && j?.warn));
  const recent = jobs[0];
  put($('nowText'), s ? `${s.stopping ? 'Stopping' : `Scanning page ${s.page}`} · ${s.name}` : j ? `${describeJob(j)} · ${j.name}${live.length > 1 ? ` · ${live.length - 1} more waiting` : ''}` : recent ? `${ended(recent)} · ${recent.name}` : 'Nothing printing');
  $('nowCancel').hidden = !(s ? !s.stopping : j);
  $('nowCancel').onclick = () => (s ? stopScan() : ask('cancel', j.id));
  const done = !j ? 0 : j.state === 'printing' ? 100 : j.sheets ? Math.round((j.sheet / j.sheets) * 90) : 4;
  $('ink').style.setProperty('--done', `${done}%`);
  $('ink').setAttribute('aria-valuenow', done);
  $('now').disabled = !jobs.length;
  if (!jobs.length) toggleJobs(false);

  paint($('joblist'), [jobs, app.state.printers.map((p) => p.name)], () => $('joblist').replaceChildren(...jobs.map((job) => h(`div.job${job.state === 'failed' ? '.failed' : ''}${job.warn ? '.warned' : ''}`, {},
    h('b', { title: job.name }, job.name), h('small', {}, `${describeJob(job)} · ${printerName(job.printerId)}${job.from ? ` · from ${job.from}` : ''}`),
    ACTIVE.has(job.state) ? h('button.onroller', { type: 'button', 'data-key': job.id, onclick: () => ask('cancel', job.id) }, 'Cancel')
      : job.state !== 'done' ? h('button.onroller', { type: 'button', 'data-key': job.id, onclick: () => ask('retry', job.id) }, 'Try again') : null)),
  ...(jobs.some((x) => !ACTIVE.has(x.state)) ? [h('div.job', {}, h('button.onroller', { type: 'button', onclick: () => ask('clearJobs') }, 'Clear finished'))] : [])));

  for (const job of jobs) if (job.state === 'failed' && !hadFailed.has(job.id)) notice(job.message, { label: 'Try again', run: () => ask('retry', job.id) });
  hadFailed = new Set(jobs.filter((x) => x.state === 'failed').map((x) => x.id));
}
function toggleJobs(open_) { $('joblist').hidden = !open_; $('now').setAttribute('aria-expanded', String(open_)); }

// ——— Printers ———

function drawPrinter() {
  const { mode } = app;
  const p = current();
  const needs = mode !== 'scan';
  $('setup').hidden = Boolean(p) || !needs;
  $('ready').hidden = !p || !needs;
  $('options').hidden = !p || !needs || (mode === 'copy' && !scanner());
  $('go').hidden = needs ? !p || (mode === 'copy' && !scanner()) : !scanner();
  $('tabs').querySelector('[data-mode=fax]').hidden = !p?.fax;
  if (mode === 'fax' && p && !p.fax) { setMode('print'); return; }
  if (!p) { shownPrinter = null; if (needs) paint($('setup'), finderSign(), () => $('setup').replaceChildren(finder({ heading: 'Pick your printer' }))); return; }
  paint($('printer'), [p.name, p.model, p.location, p.status, p.caps.kind], () => $('printer').replaceChildren(icon(p.caps.kind), h('span.who', {}, h('b', {}, p.name), p.status.text ? h(`small.state.${p.status.level}`, {}, p.status.text) : h('small', {}, (p.model !== p.name && p.model) || p.location)), icon('down')));
  paint($('supplies'), p.supplies, () => $('supplies').replaceChildren(...supplies(p)));
  if (!$('menu').hidden) drawMenu();
  syncOptions(p);
}

function drawMenu() {
  const p = current();
  paint($('menu'), [p.id, app.state.printers.map((x) => [x.id, x.name, x.status, x.caps.kind])], () => $('menu').replaceChildren(
    ...app.state.printers.map((x) => h('button.item', { type: 'button', 'data-key': x.id, 'aria-current': String(x.id === p.id), onclick: () => { menu(false); app.state = { ...app.state, selected: x.id }; draw(); ask('select', x.id); } }, icon(x.caps.kind), h('span.who', {}, h('b', {}, x.name), x.status.text ? h(`small.state.${x.status.level}`, {}, x.status.text) : null))),
    h('hr'),
    h('button.item', { type: 'button', onclick: () => { menu(false); printerDialog(p.id); } }, icon('gear'), 'Printer settings'),
    h('button.item', { type: 'button', onclick: () => { menu(false); addDialog(); } }, icon('plus'), 'Add a printer'),
  ));
}
function menu(open_) {
  if (open_) drawMenu();
  $('menu').hidden = !open_;
  $('printer').setAttribute('aria-expanded', String(open_));
  if (open_) $('menu').querySelector('button').focus();
}

function draw() {
  if (!started) return;
  drawPrinter();
  drawScanner();
  drawDialog();
  drawJobs();
  layout();
}
setUpFinder(draw);
setUpScanning(draw);

// ——— Wiring ———

$('choose').onclick = $('addmore').onclick = chooseFiles;
$('print').onclick = go;
$('again').onclick = newScan;
$('printer').onclick = () => menu($('menu').hidden);
$('now').onclick = () => toggleJobs($('joblist').hidden);
$('tabs').addEventListener('click', (e) => { const { mode } = e.target.dataset; if (mode) setMode(mode); });
$('tabs').addEventListener('keydown', (e) => {
  const by = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!by) return;
  const shown = [...$('tabs').children].filter((b) => !b.hidden);
  const next = shown[(shown.findIndex((b) => b.dataset.mode === app.mode) + by + shown.length) % shown.length];
  setMode(next.dataset.mode);
  next.focus();
});
$('options').addEventListener('change', optionsChanged);
$('options').addEventListener('input', (e) => { if (['pages', 'copies', 'number'].includes(e.target.name)) layout(); });
$('options').addEventListener('submit', (e) => { e.preventDefault(); go(); });
$('copies').addEventListener('blur', () => { $('copies').value = Math.max(1, Math.min(999, parseInt($('copies').value, 10) || 1)); });
for (const b of document.querySelectorAll('[data-step]')) b.onclick = () => { $('copies').value = Math.max(1, Math.min(999, settings().copies + Number(b.dataset.step))); layout(); };

addEventListener('click', (e) => {
  if (!$('menu').hidden && !e.target.closest('#menu, #printer')) menu(false);
  if (!$('joblist').hidden && !e.target.closest('#roller') && e.target.isConnected) toggleJobs(false);
  if (!e.target.closest('.doc header')) closeSaveMenu();
});
addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('menu').hidden) { menu(false); $('printer').focus(); }
  closeSaveMenu();
  toggleJobs(false);
});
addEventListener('dragover', (e) => { e.preventDefault(); if (e.dataTransfer.types.includes('Files')) $('dropping').hidden = false; });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) $('dropping').hidden = true; });
addEventListener('drop', (e) => { e.preventDefault(); $('dropping').hidden = true; if (app.mode === 'scan' || app.mode === 'copy') setMode('print'); openFiles(e.dataTransfer.files); });
addEventListener('paste', (e) => { if (e.clipboardData.files.length && !e.target.closest?.('input')) { if (app.mode === 'scan' || app.mode === 'copy') setMode('print'); openFiles(e.clipboardData.files); } });

on.onState((s) => { app.state = s; draw(); });
on.onOpen((paths) => { if (app.mode !== 'fax') setMode('print'); openPaths(paths); });
on.onDocument((d) => { joined(d); show(d); });
on.onIdentify((id) => notice(`Another device is asking for ${printerName(id)}.`));
on.onCommand((c) => ({ open: chooseFiles, print: () => { if (app.mode === 'print') go(); else setMode('print'); }, scan: () => setMode('scan'), add: () => (current() ? addDialog() : null) })[c]?.());

app.state = (await ask('state')) ?? app.state;
started = true;
draw();
openPaths((await ask('ready')) ?? []);
