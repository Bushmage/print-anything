// On Windows, printers with a driver installed are reached through that driver.
// Pages arrive fully drawn; the driver only has to put pictures on paper.
import { BrowserWindow } from 'electron';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PlainError } from '../core/errors.js';
import { LABEL_SIZES, localPaper, PAPER_SIZES } from '../core/media.js';

const NOT_PRINTERS = /^(microsoft (print to pdf|xps document writer)|fax|onenote.*|send to onenote.*|adobe pdf)$/i;

export function windowsPrinting(getWindow) {
  return {
    async list() {
      // The first search starts just before the window exists.
      for (let i = 0; i < 50 && !getWindow(); i++) await new Promise((r) => setTimeout(r, 100));
      const all = (await getWindow()?.webContents.getPrintersAsync()) ?? [];
      return all.filter((p) => !NOT_PRINTERS.test(p.name)).map((p) => ({
        name: p.name, displayName: p.displayName, description: p.options?.['printer-make-and-model'] ?? '',
        caps: {
          kind: 'page', color: true, duplex: true, media: [...PAPER_SIZES, ...LABEL_SIZES.slice(1)], defaultMedia: localPaper(), dpis: [300], maxCopies: 1, sheetBack: 'normal',
          margins: { top: 423, right: 423, bottom: 423, left: 423 },
        },
      }));
    },

    async print({ queue, pages, job, name, signal }) {
      const dir = await mkdtemp(join(tmpdir(), 'printanything-'));
      const window = new BrowserWindow({ show: false, webPreferences: { javascript: false, sandbox: true } });
      try {
        const images = [];
        for await (const jpeg of pages) {
          if (signal.aborted) return;
          images.push(`${images.length + 1}.jpg`);
          await writeFile(join(dir, images.at(-1)), jpeg);
        }
        const mm = (v) => `${v / 100}mm`;
        const title = name.replace(/[&<>]/g, '');
        await writeFile(join(dir, 'job.html'), `<!doctype html><meta charset="utf-8"><title>${title}</title><style>
          @page{margin:0;size:${mm(job.media.width)} ${mm(job.media.height)}} html,body{margin:0}
          img{display:block;width:${mm(job.media.width)};height:${mm(job.media.height - 10)};break-after:page} img:last-child{break-after:auto}
        </style>${images.map((i) => `<img src="${i}">`).join('')}`);
        await window.loadFile(join(dir, 'job.html'));
        if (signal.aborted) return;
        await new Promise((resolve, reject) => {
          window.webContents.print({
            silent: true, printBackground: true, deviceName: queue, color: job.color, copies: 1, margins: { marginType: 'none' }, dpi: { horizontal: job.dpi, vertical: job.dpi },
            duplexMode: { off: 'simplex', long: 'longEdge', short: 'shortEdge' }[job.duplex], pageSize: { width: job.media.width * 10, height: job.media.height * 10 },
          }, (ok, reason) => (ok ? resolve() : reject(new PlainError(`The computer’s print system refused the job (${reason || 'no reason given'}).`, 'system'))));
        });
      } finally {
        window.destroy();
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}
