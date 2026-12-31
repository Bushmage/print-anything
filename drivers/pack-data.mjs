// Packs a folder of small text files into one compressed JSON file: pack-data.mjs FOLDER OUTPUT SUFFIX…
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { brotliCompressSync, constants as c } from 'node:zlib';
const [from, to, ...suffixes] = process.argv.slice(2);
const files = {};
for (const e of readdirSync(from, { recursive: true, withFileTypes: true }).sort((a, b) => (join(a.parentPath, a.name) < join(b.parentPath, b.name) ? -1 : 1))) {
  if (e.isFile() && suffixes.some((s) => e.name.endsWith(s))) files[relative(from, join(e.parentPath, e.name))] = readFileSync(join(e.parentPath, e.name), 'latin1').replace(/<!--[\s\S]*?-->/g, '').replace(/^[ \t]+/gm, '');
}
const raw = Buffer.from(JSON.stringify(files));
const packed = brotliCompressSync(raw, { params: { [c.BROTLI_PARAM_QUALITY]: 11, [c.BROTLI_PARAM_LGWIN]: 24, [c.BROTLI_PARAM_SIZE_HINT]: raw.length } });
writeFileSync(to, packed);
console.log(`${Object.keys(files).length} files, ${raw.length} → ${packed.length} bytes`);
