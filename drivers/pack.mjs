import { readdirSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs'; import z from 'node:zlib';
const [,, from, to, ...only] = process.argv;
for (const f of readdirSync(from)) { const n = f.replace(/\.\w+$/, ''); if (only.length && !only.includes(n)) continue;
 if (f.endsWith('.wasm')) writeFileSync(`${to}/${f}.br`, z.brotliCompressSync(readFileSync(`${from}/${f}`), { params: { [z.constants.BROTLI_PARAM_QUALITY]: 11 } }));
 else if (f.endsWith('.mjs')) copyFileSync(`${from}/${f}`, `${to}/${f}`); }
