import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** A small JSON file, written whole and swapped in so a crash can't corrupt it. */
export class Store {
  #file;
  #writing = Promise.resolve();
  data;

  constructor(file, defaults) { this.#file = file; this.data = structuredClone(defaults); }

  async load() {
    try {
      Object.assign(this.data, JSON.parse(await readFile(this.#file, 'utf8')));
    } catch (e) {
      // Unreadable settings shouldn't stop anyone printing; keep the bad file for inspection.
      if (e.code !== 'ENOENT') await rename(this.#file, `${this.#file}.damaged`).catch(() => {});
    }
    return this.data;
  }

  save() {
    const text = JSON.stringify(this.data, null, 2);
    this.#writing = this.#writing.then(async () => {
      await mkdir(dirname(this.#file), { recursive: true });
      await writeFile(`${this.#file}.new`, text, { mode: 0o600 });
      await rename(`${this.#file}.new`, this.#file);
    }).catch((e) => console.error('Could not save settings:', e.message));
    return this.#writing;
  }
}
