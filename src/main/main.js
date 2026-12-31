import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, session, shell, Tray } from 'electron';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Engine } from '../core/engine.js';
import { OPENABLE } from '../core/document/convert.js';
import { explain } from '../core/friendly.js';
import { htmlToPdf } from './html-to-pdf.js';
import { windowsPrinting } from './windows-print.js';

const here = fileURLToPath(new URL('.', import.meta.url));
const page = pathToFileURL(join(here, '../ui/index.html')).href;
const icon = join(here, '../../build/icon.png');

let window = null;
let tray = null;
let engine = null;
let starting = null;
let quitting = false;
let lastSaved = null;
const early = []; // files handed to us before the window was ready

if (process.env.PRINTANYTHING_DATA) app.setPath('userData', process.env.PRINTANYTHING_DATA);
if (!app.requestSingleInstanceLock()) app.quit();
else run();

function run() {
  app.on('second-instance', (_e, argv, cwd) => { show(); openPaths(filesIn(argv, cwd)); });
  app.on('open-file', (e, path) => { e.preventDefault(); openPaths([path]); });
  app.on('activate', show);
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !tray) app.quit(); });
  app.on('before-quit', async (e) => {
    if (quitting || !engine) return;
    e.preventDefault();
    quitting = true;
    // Say goodbye on the network so shared printers vanish from other devices at once.
    await Promise.race([engine.stop(), new Promise((r) => setTimeout(r, 2000))]);
    app.quit();
  });
  app.whenReady().then(start);
}

const filesIn = (argv, cwd = process.cwd()) => argv.slice(app.isPackaged ? 1 : 2).filter((a) => !a.startsWith('-')).map((a) => resolve(cwd, a)).filter((a) => a !== app.getAppPath() && existsSync(a));

async function start() {
  session.defaultSession.setPermissionRequestHandler((_w, _p, allow) => allow(false));
  bringOldSettings();
  engine = new Engine({
    dataDir: app.getPath('userData'), htmlToPdf,
    windows: process.platform === 'win32' || process.env.PRINTANYTHING_DRIVER_PRINTING ? windowsPrinting(() => window) : undefined,
  });
  engine.on('state', (state) => { window?.webContents.send('state', state); updateTray(state); });
  engine.on('document', (doc) => window?.webContents.send('document', doc));
  engine.on('identify', (id) => { show(); window?.webContents.send('identify', id); });
  buildMenu();
  early.push(...filesIn(process.argv));
  // The window opens at once and asks for its state, which waits until saved printers are in.
  starting = engine.start();
  createWindow();
  await starting;
  updateTray(engine.state());
}

/** The app used to be called Platen. Whoever set up a printer then shouldn't have to again. */
function bringOldSettings() {
  const now = join(app.getPath('userData'), 'printanything.json');
  const before = join(app.getPath('appData'), 'Platen', 'platen.json');
  try { if (!existsSync(now) && existsSync(before)) { mkdirSync(app.getPath('userData'), { recursive: true }); copyFileSync(before, now); } } catch (e) { console.error(e); }
}

function createWindow() {
  window = new BrowserWindow({
    width: 1080, height: 760, minWidth: 380, minHeight: 480, show: false, title: 'PrintAnything', icon, autoHideMenuBar: true, backgroundColor: nativeTheme.shouldUseDarkColors ? '#121518' : '#dfe4e8',
    webPreferences: { preload: join(here, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: false },
  });
  window.once('ready-to-show', () => window.show());
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', (e) => e.preventDefault());
  window.on('close', (e) => {
    // Other devices are relying on this computer to print, so keep running quietly.
    if (!quitting && tray) { e.preventDefault(); window.hide(); }
  });
  window.on('closed', () => { window = null; });
  window.loadURL(page);
}

function show() {
  if (!app.isReady()) return;
  if (!window) createWindow();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function openPaths(paths) {
  if (!paths.length) return;
  if (window && !window.webContents.isLoading()) window.webContents.send('open', paths);
  else early.push(...paths);
}

function updateTray(state) {
  const serving = state.printers.filter((p) => p.shared || p.inSystem);
  if (serving.length && !tray) {
    tray = new Tray(nativeImage.createFromPath(icon).resize({ width: 18, height: 18 }));
    tray.on('click', show);
  } else if (!serving.length && tray) { tray.destroy(); tray = null; }
  if (!tray) return;
  tray.setToolTip(`PrintAnything is sharing ${serving.length === 1 ? serving[0].name : `${serving.length} printers`}`);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open PrintAnything', click: show },
    { label: 'Start with this computer', type: 'checkbox', visible: process.platform !== 'linux', checked: app.getLoginItemSettings().openAtLogin, click: (i) => app.setLoginItemSettings({ openAtLogin: i.checked }) },
    { type: 'separator' }, { label: 'Quit and stop sharing', click: () => app.quit() },
  ]));
}

function buildMenu() {
  const mac = process.platform === 'darwin';
  const send = (what) => () => window?.webContents.send('command', what);
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(mac ? [{ role: 'appMenu' }] : []),
    { label: 'File', submenu: [
      { label: 'Open…', accelerator: 'CmdOrCtrl+O', click: send('open') }, { label: 'Print', accelerator: 'CmdOrCtrl+P', click: send('print') }, { label: 'Scan', accelerator: 'CmdOrCtrl+Shift+S', click: send('scan') }, { type: 'separator' }, { role: mac ? 'close' : 'quit' },
    ] },
    { role: 'editMenu' }, { label: 'Printers', submenu: [{ label: 'Add a printer…', click: send('add') }, { label: 'Search again', click: () => engine.search() }] },
    { role: 'windowMenu' },
  ]));
}

// ——— What the window may ask for ———

const api = {
  state: async () => { await starting; return engine.state(); },
  ready: () => early.splice(0),
  search: () => { engine.search(); },
  searchHarder: () => engine.searchHarder(),
  add: (key, kind) => engine.add(key, kind),
  addAddress: (text, kind) => engine.addAddress(text, kind),
  models: (text) => engine.models(text),
  chooseFirmware: async (id) => {
    const { filePaths } = await dialog.showOpenDialog(window, { properties: ['openFile'], filters: [{ name: 'Printer start-up files', extensions: ['dl', 'img', 'fw'] }, { name: 'All files', extensions: ['*'] }] });
    if (filePaths[0]) await engine.setFirmware(id, filePaths[0]);
    return Boolean(filePaths[0]);
  },
  select: (id) => engine.select(id),
  update: (id, patch) => engine.update(id, patch),
  remove: (id) => engine.remove(id),
  setInSystem: (id, on) => engine.setInSystem(id, on),
  printTest: (id) => engine.printTest(id).then(() => {}),
  openPath: (path) => engine.openFile({ path }),
  openBytes: (bytes, name) => engine.openFile({ bytes, name: basename(String(name)) }),
  openPhotos: (files) => engine.openPhotos(files.map(({ path, bytes, name }) => (path ? { path } : { bytes, name: basename(String(name)) }))),
  edit: (id, page, what) => engine.edit(id, page, what),
  save: async (id, format) => {
    const { name, pages, photos } = engine.about(id);
    const ext = { pdf: 'pdf', jpeg: 'jpg', png: 'png' }[format];
    if (!ext) return null;
    const folder = app.getPath(photos || format !== 'pdf' ? 'pictures' : 'documents');
    const { filePath } = await dialog.showSaveDialog(window, { title: pages > 1 && ext !== 'pdf' ? 'Save pictures' : 'Save', defaultPath: join(folder, `${name.replace(/\.(?=[a-z])[a-z0-9]{2,5}$/i, '').replace(/[\\/:*?"<>|]/g, '-')}.${ext}`), filters: [{ name: ext.toUpperCase(), extensions: ext === 'jpg' ? ['jpg', 'jpeg'] : [ext] }] });
    if (!filePath) return null;
    const saved = await engine.save(id, { format, path: filePath });
    [lastSaved] = saved;
    return { count: saved.length, name: basename(saved[0]) };
  },
  showSaved: () => { if (lastSaved) shell.showItemInFolder(lastSaved); },
  scan: (key, want, into) => engine.scan(key, want, into),
  copy: (key, printer, want, settings) => engine.copy(key, printer, want, settings),
  cancelScan: () => engine.cancelScan(),
  scannerCaps: async (key) => { await engine.scannerCaps(key); },
  addScanner: (text) => engine.addScanner(text),
  fax: (doc, printer, number, settings) => { engine.fax(doc, printer, number, settings); },
  care: (id, chore) => { engine.care(id, chore); },
  identify: (id) => engine.identify(id),
  openWebPage: async (id) => { const u = engine.webPage(id); if (/^https?:\/\//i.test(u ?? '')) await shell.openExternal(u); },
  unlock: (id, password) => engine.unlock(id, password),
  closeFile: (id) => engine.closeFile(id),
  preview: (id, n, settings, printer, max) => engine.preview(id, n, settings, printer, Math.min(2400, max)),
  print: (doc, printer, settings) => { engine.print(doc, printer, settings); },
  cancel: (id) => engine.cancel(id),
  retry: (id) => engine.retry(id),
  clearJobs: () => engine.clearJobs(),
  chooseFiles: async () => {
    const { filePaths } = await dialog.showOpenDialog(window, { properties: ['openFile', 'multiSelections'], filters: [{ name: 'Documents and pictures', extensions: OPENABLE }, { name: 'All files', extensions: ['*'] }] });
    return filePaths;
  },
};

ipcMain.handle('call', async (event, method, args) => {
  if (event.senderFrame?.url !== page || !Object.hasOwn(api, method)) return { error: { message: 'Not allowed' } };
  try {
    return { value: await api[method](...args) };
  } catch (e) {
    if (process.env.PRINTANYTHING_DEBUG) console.error(method, e);
    return { error: { message: explain(e, 'the printer'), code: e.code } };
  }
});
