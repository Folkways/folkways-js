import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';

const dist = new URL('../dist/', import.meta.url);
const outputs = ['index.global.js', 'index.mjs', 'index.js'];
const forbidden = /permessage-deflate|Sec-WebSocket-Key|from\s*["']ws["']|require\s*\(\s*["']ws["']\s*\)|import\s*\(\s*["']ws["']\s*\)/i;

for (const name of outputs) {
  const source = readFileSync(new URL(name, dist), 'utf8');
  assert(!forbidden.test(source), `${name} contains bundled ws code or a ws import`);
}

const iifeBytes = statSync(new URL('index.global.js', dist)).size;
const maxIifeBytes = 188_658 + 5 * 1024; // Base-commit raw size plus a 5 KiB allowance.
assert(
  iifeBytes <= maxIifeBytes,
  `IIFE bundle is ${(iifeBytes / 1024).toFixed(1)} KiB; expected at most ${(maxIifeBytes / 1024).toFixed(0)} KiB`,
);

console.log(`Bundle guard passed (IIFE: ${(iifeBytes / 1024).toFixed(1)} KiB; no ws code in published bundles).`);
