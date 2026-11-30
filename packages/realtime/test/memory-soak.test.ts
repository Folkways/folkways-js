import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import { Realtime, type ResourceDiagnostics } from '../src';
import { mintToken } from './support/token';
import { FakeStreamTransport, until } from './support/fake-transport';

const env = process.env;
const enabled = env.FOLKWAYS_MEMORY_SOAK === '1';
const duration = Number(env.FOLKWAYS_SOAK_DURATION_MS ?? 300_000);
const mode = env.FOLKWAYS_SOAK_MODE ?? 'local';
const count = Number(env.FOLKWAYS_SOAK_CLIENTS ?? 1);
const interval = Number(env.FOLKWAYS_SOAK_INTERVAL_MS ?? 1_000);
const transport = env.FOLKWAYS_SOAK_TRANSPORT === 'http' ? 'http' : 'websocket';
function required(name: string): string {
  const value = env[name];
  if (!value) throw new Error('Missing soak setting: ' + name);
  return value;
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sample(clients: Realtime[], latencies: number[], phase: string) {
  global.gc?.();
  const memory = process.memoryUsage();
  const totals: Record<string, number> = {};
  for (const c of clients) for (const [key, value] of Object.entries(c.diagnostics())) totals[key] = (totals[key] ?? 0) + value;
  const sorted = [...latencies].sort((a, b) => a - b);
  console.log(JSON.stringify({ phase, ...memory, gc: !!global.gc, totals, publishP50Ms: sorted[Math.floor(sorted.length * 0.5)] ?? null, publishP99Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] ?? null }));
  latencies.length = 0;
}

describe.skipIf(!enabled)('memory soak', () => {
  it('maintains headless ownership and reports heap and latency', async () => {
    if (!Number.isSafeInteger(duration) || duration < 1000 || !Number.isSafeInteger(count) || count < 1 || !Number.isFinite(interval) || interval < 0) throw new Error('Invalid soak settings');
    const clients: Realtime[] = [];
    const baseline: ResourceDiagnostics[] = [];
    const latencies: number[] = [];
    const prefix = 'soak-' + Date.now().toString(36);
    try {
      if (mode === 'local') {
        const fake = new FakeStreamTransport();
        const c = new Realtime({ endpoints: { websocket: 'ws://fake/v1/ws' }, transports: ['websocket'], token: mintToken('soak'), transportOverrides: { stream: fake } });
        clients.push(c);
        const opening = c.connect();
        const conn = await fake.nextConn();
        await conn.welcome();
        await opening;
        baseline.push(c.diagnostics());
        const end = performance.now() + duration;
        let i = 0, nextSample = performance.now();
        while (performance.now() < end) {
          // Avoid retaining test transport records in this handle-churn workload.
          for (let j = 0; j < 1000; j++) c.topic('chat/' + prefix + '-' + i++);
          const view = c.topic('chat/' + prefix).messages.open();
          view.dispose();
          expect(c.diagnostics()).toEqual(baseline[0]);
          if (performance.now() >= nextSample) {
            sample(clients, latencies, 'local');
            nextSample = performance.now() + 30_000;
          }
          await sleep(10);
        }
      } else if (mode === 'staging') {
        const subs = [];
        // A bounded connection ramp; use a dedicated test segment and tester.
        for (let base = 0; base < count; base += 32) {
          const batch = await Promise.all(Array.from({ length: Math.min(32, count - base) }, async (_, offset) => {
            const index = base + offset;
            const c = new Realtime({
              endpoints: { websocket: required('FOLKWAYS_TEST_WS_URL'), http: required('FOLKWAYS_TEST_HTTP_URL') },
              transports: [transport],
              token: () => mintToken(prefix + '-' + index, {
                seg: required('FOLKWAYS_TEST_SEGMENT_ID'), kid: required('FOLKWAYS_TEST_KEY_ID'),
                privateKey: required('FOLKWAYS_TEST_PRIVATE_KEY').replace(/\\n/g, '\n'),
              }),
            });
            clients.push(c);
            await c.connect();
            return { c, index };
          }));
          for (const { c, index } of batch) subs.push(c.topic('chat/' + prefix + '-' + Math.floor(index / 20)).subscribe(() => {}));
          await Promise.all(subs.slice(-batch.length).map((s) => s.ready));
        }
        for (const c of clients) baseline.push(c.diagnostics());
        const end = performance.now() + duration;
        let nextSample = performance.now();
        while (performance.now() < end) {
          for (let i = 0; i < clients.length; i += 64) {
            await Promise.all(clients.slice(i, i + 64).map(async (c, offset) => {
              const start = performance.now();
              await c.topic('chat/' + prefix + '-' + Math.floor((i + offset) / 20)).publish('message', 'x'.repeat(300));
              if (latencies.length < 10_000) latencies.push(performance.now() - start);
            }));
          }
          await until(() => clients.every((c) => c.diagnostics().pendingPublishes === 0));
          for (const c of clients) expect(c.diagnostics().viewTopics).toBe(0);
          if (performance.now() >= nextSample) {
            sample(clients, latencies, 'staging');
            nextSample = performance.now() + 30_000;
          }
          await sleep(interval);
        }
        for (const sub of subs) await sub.unsubscribe();
      } else throw new Error('Unknown soak mode');
      sample(clients, latencies, 'before-close');
    } finally {
      await Promise.all(clients.map((c) => c.close()));
      sample(clients, latencies, 'after-close');
      for (const c of clients) {
        expect(c.diagnostics()).toMatchObject({ activeTopics: 0, subscriptions: 0, viewTopics: 0, viewLeases: 0, pendingPublishes: 0, retainedStateBytes: 0 });
      }
    }
  }, duration + 20 * 60_000);
});
