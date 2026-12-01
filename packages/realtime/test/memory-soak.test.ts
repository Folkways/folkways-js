import { performance } from 'node:perf_hooks';
import { runInNewContext } from 'node:vm';
import { setFlagsFromString } from 'node:v8';
import { AckMode, DeliveryClass } from '../src/transport/wire/model';
import { event } from './support/server-codec';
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

// Vitest workers do not always inherit --expose-gc. Explicitly expose it in this test-only runtime.
const collect = enabled ? (global.gc ?? (() => { setFlagsFromString('--expose_gc'); return runInNewContext('gc') as () => void; })()) : undefined;
function sample(clients: Realtime[], latencies: number[], phase: string) {
  collect?.(); collect?.();
  const memory = process.memoryUsage();
  const totals: Record<string, number> = {};
  for (const c of clients) for (const [key, value] of Object.entries(c.diagnostics())) totals[key] = (totals[key] ?? 0) + value;
  const sorted = [...latencies].sort((a, b) => a - b);
  console.log(JSON.stringify({ phase, ...memory, gc: !!collect, totals, publishP50Ms: sorted[Math.floor(sorted.length * 0.5)] ?? null, publishP99Ms: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))] ?? null }));
  latencies.length = 0;
  return memory;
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
        const c = new Realtime({ endpoints: { websocket: 'ws://fake/v1/ws' }, transports: ['websocket'],
          token: mintToken('soak', { ttlSecs: Math.ceil(duration / 1000) + 3600 }),
          transportOverrides: { stream: fake } });
        clients.push(c);
        const opening = c.connect();
        const conn = await fake.nextConn();
        await conn.welcome({ expiresAtMs: Date.now() + duration + 3_600_000, limits: { heartbeatMs: duration + 60_000 } });
        await opening;
        const start = performance.now(), end = start + duration;
        const warmupEnd = start + Math.min(20_000, duration / 3);
        let i = 0, nextSample = warmupEnd;
        let warm: NodeJS.MemoryUsage | undefined;
        while (performance.now() < end) {
          const n = ++i, id = BigInt(n), epoch = 1n;
          const room = c.topic('chat/' + prefix + '-' + n);
          const messages = room.messages.open();
          const values = room.values('read').open();
          let handled = 0;
          const sub = room.subscribe(() => { handled++; });
          const subscribe = await conn.next('subscribe');
          conn.reply(subscribe.corr, { type: 'subAck', topicId: id, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows: true, deliveries: [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral] });
          await sub.ready;
          conn.reply(0n, { type: 'snapshot', topicId: id, snapshotId: id, chunk: 0, lastChunk: true,
            events: Array.from({ length: 32 }, (_, k) => event(id, epoch, 0n, 'x'.repeat(300), { delivery: DeliveryClass.LastValue, name: 'read', key: String(k) })) });
          await until(() => handled === 32 && values.getSnapshot().size === 32);
          const iterator = sub[Symbol.asyncIterator]();
          const first = iterator.next();
          conn.reply(0n, { type: 'deliver', topicId: id, delivery: DeliveryClass.Durable, replayed: false,
            events: Array.from({ length: 32 }, (_, k) => event(id, epoch, BigInt(k + 1), 'x'.repeat(300), { delivery: DeliveryClass.Durable })) });
          expect((await first).done).toBe(false);
          for (let k = 1; k < 32; k++) expect((await iterator.next()).done).toBe(false);
          await iterator.return?.();
          await until(() => handled === 64 && c.diagnostics().inboundCount === 0);
          for (let k = 0; k < 8; k++) {
            const started = performance.now();
            const pending = room.publish('message', 'x'.repeat(300));
            const f = await conn.next('publish');
            conn.reply(f.corr, { type: 'pubAck', topicId: id, level: AckMode.Accepted, cursor: { epoch, seq: BigInt(33 + k) }, duplicate: false, serverTsMs: Date.now() });
            await pending;
            if (latencies.length < 10000) latencies.push(performance.now() - started);
          }
          messages.dispose(); values.dispose();
          await sub.unsubscribe();
          await conn.next('unsubscribe');
          await until(() => c.diagnostics().activeTopics === 0 && c.diagnostics().viewTopics === 0);
          // The fake's observation history is test-owned and must not contaminate SDK retention measurements.
          conn.discardRecords();
          for (let k = 0; k < 100; k++) c.topic('churn/' + n + '/' + k);
          expect(c.diagnostics()).toMatchObject({ activeTopics: 0, subscriptions: 0, viewTopics: 0, viewLeases: 0, pendingPublishes: 0, inboundCount: 0, retainedStateBytes: 0 });
          if (performance.now() >= nextSample) {
            const memory = sample(clients, latencies, 'local');
            if (!warm) warm = memory;
            else {
              expect(memory.heapUsed - warm.heapUsed).toBeLessThan(16 * 1024 * 1024);
              expect(memory.arrayBuffers - warm.arrayBuffers).toBeLessThan(8 * 1024 * 1024);
              expect(memory.external - warm.external).toBeLessThan(16 * 1024 * 1024);
            }
            nextSample = performance.now() + 10_000;
          }
        }
        expect(i).toBeGreaterThan(0);
        if (warm) {
          const final = sample(clients, latencies, 'local-final');
          expect(final.heapUsed - warm.heapUsed).toBeLessThan(16 * 1024 * 1024);
          expect(final.arrayBuffers - warm.arrayBuffers).toBeLessThan(8 * 1024 * 1024);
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
