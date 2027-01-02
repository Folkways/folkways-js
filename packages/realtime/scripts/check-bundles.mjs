import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const outputs = ['index.global.js', 'index.mjs', 'index.js'];
const forbidden = /permessage-deflate|Sec-WebSocket-Key|from\s*["']ws["']|require\s*\(\s*["']ws["']\s*\)|import\s*\(\s*["']ws["']\s*\)/i;

for (const name of outputs) {
  const source = readFileSync(new URL(name, dist), 'utf8');
  assert(!forbidden.test(source), `${name} contains bundled ws code or a ws import`);
}

const iife = readFileSync(new URL('index.global.js', dist));
const rawBytes = iife.byteLength;
const gzipBytes = gzipSync(iife).byteLength;
const baseRawBytes = 188_658;
const baseGzipBytes = 47_225;
// Of these, 1 KiB raw is for resuming after a token refresh, 26 KiB raw and 7 KiB gzip are for recoverable publishes and duplicate skipping.
const maxRawBytes = baseRawBytes + 36 * 1024;
const maxGzipBytes = baseGzipBytes + 11 * 1024;

assert(rawBytes <= maxRawBytes, `IIFE raw size is ${rawBytes} bytes; expected at most ${maxRawBytes}`);
assert(gzipBytes <= maxGzipBytes, `IIFE gzip size is ${gzipBytes} bytes; expected at most ${maxGzipBytes}`);

console.log(
  `Bundle guard passed (IIFE: ${(rawBytes / 1024).toFixed(1)} KiB raw, ${(gzipBytes / 1024).toFixed(1)} KiB gzip; no ws code in published bundles).`,
);
