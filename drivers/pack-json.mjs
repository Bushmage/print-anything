// Compresses every JSON file in one folder into another: pack-json.mjs FROM TO
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { brotliCompressSync, constants as c } from 'node:zlib';
const [from, to] = process.argv.slice(2);
let total = 0;
for (const f of readdirSync(from)) {
  const raw = readFileSync(`${from}/${f}`);
  const packed = brotliCompressSync(raw, { params: { [c.BROTLI_PARAM_QUALITY]: raw.length > 2e7 ? 9 : 11, [c.BROTLI_PARAM_LGWIN]: 24, [c.BROTLI_PARAM_SIZE_HINT]: raw.length } });
  writeFileSync(`${to}/${f}.br`, packed);
  total += packed.length;
}
console.log(`data: ${total} bytes`);
