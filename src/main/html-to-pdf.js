// Text, web pages and simple Word files become PDFs using the browser engine that's
// already here. It has every language and font on the computer.
import { BrowserWindow, session } from 'electron';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseMedia } from '../core/media.js';

let isolated;
function offline() {
  if (isolated) return isolated;
  isolated = session.fromPartition('convert', { cache: false });
  // A document shouldn't phone home because someone printed it.
  isolated.webRequest.onBeforeRequest((d, done) => done({ cancel: !/^(file|data|blob|about):/.test(d.url) }));
  isolated.setPermissionRequestHandler((_w, _p, allow) => allow(false));
  return isolated;
}

export async function htmlToPdf(html, { path, paper, bare } = {}) {
  const window = new BrowserWindow({ show: false, webPreferences: { session: offline(), javascript: false, sandbox: true, contextIsolation: true } });
  let dir = null;
  try {
    let file = path;
    if (!file) {
      dir = await mkdtemp(join(tmpdir(), 'printanything-'));
      file = join(dir, 'document.html');
      await writeFile(file, html);
    }
    await window.loadFile(file);
    const size = parseMedia(paper) ?? parseMedia('iso_a4_210x297mm');
    const margin = bare ? 0 : 0.6;
    return await window.webContents.printToPDF({
      pageSize: { width: size.width / 2540, height: size.height / 2540 }, printBackground: true, preferCSSPageSize: true, margins: { top: margin, bottom: margin, left: margin, right: margin },
    });
  } finally {
    window.destroy();
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
