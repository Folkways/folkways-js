// Development-only bundle accounting; never imported by the SDK.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync, brotliCompressSync } from 'node:zlib';

const [base, head] = process.argv.slice(2);
if (!base || !head) throw new Error('Usage: report-browser-size.mjs BASE_DIST HEAD_DIST');
const sizes = (path) => {
  const buf = readFileSync(path);
  return [buf.length, gzipSync(buf, { level: 9 }).length, brotliCompressSync(buf).length];
};
console.log('### Browser bundle sizes (bytes)');
console.log('| Entry | Format | Base | PR | Delta |');
console.log('| --- | --- | ---: | ---: | ---: |');
for (const entry of ['index.mjs', 'index.global.js']) {
  const a = sizes(join(base, entry)), b = sizes(join(head, entry));
  for (const [i, format] of ['raw', 'gzip', 'brotli'].entries()) {
    const delta = b[i] - a[i];
    console.log(`| ${entry} | ${format} | ${a[i]} | ${b[i]} | ${delta >= 0 ? '+' : ''}${delta} |`);
  }
}
