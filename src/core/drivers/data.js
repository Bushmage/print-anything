// The drivers' reference data: printer descriptions, model tables, the catalog.
import { readFileSync } from 'node:fs';
import { brotliDecompressSync } from 'node:zlib';

const kept = new Map();
export function load(name) {
  if (!kept.has(name)) kept.set(name, JSON.parse(brotliDecompressSync(readFileSync(new URL(`./data/${name}.json.br`, import.meta.url)))));
  return kept.get(name);
}

/** What Gutenprint needs around it to run. */
export function gutenprintFiles() {
  return { env: { STP_DATA_PATH: '/gp' }, files: Object.fromEntries(Object.entries(load('gutenprint')).map(([path, text]) => [`/gp/${path}`, text])) };
}
