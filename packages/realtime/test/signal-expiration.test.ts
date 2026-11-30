import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExpiryScheduler } from '../src/engine/expiry-scheduler';
import { SubscriptionRegistry, type TopicListener } from '../src/engine/subscriptions';
import { memoryCursorStore } from '../src/engine/cursor-store';
import { silentLogger } from '../src/shared/logger';
import { Code } from '../src/shared/codes';
import { RealtimeError } from '../src/shared/errors';
import { resolveOptions } from '../src/api/options';
import { DeliveryClass, OnGap, StartAt, type WireEvent } from '../src/transport';

const spec = { start: StartAt.Latest, lastN: 0, onGap: OnGap.FromOldest, snapshot: true, resume: false };
const event = (publisher: string, extra: Partial<WireEvent> = {}): WireEvent => ({
  topicId: 1n, epoch: 1n, seq: 0n, serverTsMs: Date.now(), clientTsMs: 0,
  publisher, name: 'typing', tombstone: false, contentType: 0, headers: [],
  payload: new Uint8Array(1024), delivery: DeliveryClass.Ephemeral, ...extra,
});
const frame = (...events: WireEvent[]) => ({
  topicId: 1n, delivery: DeliveryClass.Unspecified, replayed: false, events,
});
function listener(extra: Partial<TopicListener> = {}): TopicListener {
  return {
    onActive() {}, onEvent() {}, onSnapshot() {}, onGap() {},
    onResync() {}, onFailed() {}, onEnded() {}, ...extra,
  };
}
function registry(signalTtlMs = 100) {
  return new SubscriptionRegistry({
    cursorStore: memoryCursorStore(), logger: silentLogger, onChange() {},
    signalTtlMs, now: Date.now,
  });
}
function fakeClock() {
  vi.useFakeTimers();
  vi.setSystemTime(0);
}
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('signal expiry', () => {
  it('replaces deadlines in place without rearming the timer on each refresh', () => {
    fakeClock();
    const timer = vi.spyOn(globalThis, 'setTimeout');
    const expired: string[] = [];
    const scheduler = new ExpiryScheduler<string>(Date.now, (keys) => expired.push(...keys));
    for (let i = 0; i < 100_000; i++) scheduler.set('same', 100 + i);
    expect(scheduler.size).toBe(1);
    expect(timer).toHaveBeenCalledTimes(1);
    scheduler.set('other', 50);
    expect(scheduler.size).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(50);
    expect(expired).toEqual(['other']);
    scheduler.delete('same');
    expect(scheduler.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles earlier deadlines, arbitrary deletion and a large batch of expirations', () => {
    fakeClock();
    const expired = new Set<number>();
    const scheduler = new ExpiryScheduler<number>(Date.now, (keys) => {
      for (const key of keys) {
        expect(expired.has(key)).toBe(false);
        expired.add(key);
      }
    });
    for (let i = 0; i < 10_000; i++) scheduler.set(i, 100 + (i % 10));
    for (let i = 0; i < 10_000; i += 2) scheduler.delete(i);
    scheduler.set(9999, 10);
    vi.advanceTimersByTime(10);
    expect(expired).toEqual(new Set([9999]));
    vi.advanceTimersByTime(100);
    expect(expired.size).toBe(5_000);
    expect(scheduler.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    expect(() => scheduler.set(1, Infinity)).toThrow(RangeError);
  });

  it('removes idle signals, preserves refreshed values and clears on unsubscribe', async () => {
    fakeClock();
    const changed = vi.fn();
    const l = listener({ onValuesChanged: changed });
    const r = registry();
    const entry = r.add('chat/1', spec, l);
    r.onDeliver(entry, frame(event('alice'), event('bob')));
    await entry.chain;
    changed.mockClear();
    vi.advanceTimersByTime(50);
    r.onDeliver(entry, frame(event('alice')));
    await entry.chain;
    changed.mockClear();
    vi.advanceTimersByTime(50);
    await Promise.resolve();
    expect([...entry.signals.get('typing')!.keys()]).toEqual(['alice']);
    expect(r.currentValues(entry).map((v) => v.event.publisher)).toEqual(['alice']);
    expect(changed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(50);
    await Promise.resolve();
    expect(entry.signals.size).toBe(0);
    expect(r.currentValues(entry)).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
    r.onDeliver(entry, frame(event('charlie')));
    r.remove(entry, l);
    vi.advanceTimersByTime(1);
    expect(entry.signals.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await entry.chain;
  });

  it('refreshes shared state only once per turn even with several listeners', async () => {
    fakeClock();
    const changed = vi.fn();
    const r = registry();
    const entry = r.add('chat/1', spec, listener({ onValuesChanged: changed }));
    r.add('chat/1', spec, listener({ onValuesChanged: changed }));
    r.onDeliver(entry, frame(event('alice'), event('bob')));
    r.onDeliver(entry, frame(event('charlie')));
    await entry.chain;
    expect(changed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(100);
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(2);
    expect(entry.signals.size).toBe(0);
  });

  it('filters expired late-join snapshots after a blocked handler without dropping KV', async () => {
    fakeClock();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const r = registry();
    const entry = r.add('chat/1', spec, listener({ onEvent: () => gate }));
    r.onSubAck(entry, { topicId: 1n, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows: false, deliveries: [DeliveryClass.LastValue, DeliveryClass.Ephemeral] });
    await entry.chain;
    r.onDeliver(entry, frame(event('alice'), event('bob', { delivery: DeliveryClass.LastValue, name: 'location' })));
    await Promise.resolve();
    const snapshot = vi.fn();
    r.add('chat/1', spec, listener({ onSnapshot: snapshot }));
    vi.advanceTimersByTime(100);
    release();
    await entry.chain;
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(snapshot.mock.calls[0]![0]).toEqual([expect.objectContaining({ delivery: DeliveryClass.LastValue })]);
    expect(entry.signals.size).toBe(0);
  });

  it('ages snapshot chunks from receipt and clears incomplete snapshots on close', async () => {
    fakeClock();
    const snapshot = vi.fn();
    const r = registry();
    const entry = r.add('chat/1', spec, listener({ onSnapshot: snapshot }));
    r.onSnapshot(entry, { topicId: 1n, snapshotId: 1n, chunk: 0, lastChunk: false, events: [event('old')] });
    vi.advanceTimersByTime(101);
    r.onSnapshot(entry, { topicId: 1n, snapshotId: 1n, chunk: 1, lastChunk: true, events: [event('new')] });
    await entry.chain;
    expect(r.currentValues(entry).map((v) => v.event.publisher)).toEqual(['new']);
    expect(snapshot.mock.calls[0]![0]).toEqual([expect.objectContaining({ event: expect.objectContaining({ publisher: 'new' }) })]);
    r.onSnapshot(entry, { topicId: 1n, snapshotId: 2n, chunk: 0, lastChunk: false, events: [event('unfinished')] });
    r.close(new RealtimeError(Code.ClientClosed));
    expect(entry.snapshotBuf).toBeUndefined();
    expect(entry.signals.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await entry.chain;
  });

  it('invalidates current state on tombstone, empty snapshot and terminal failure before a handler finishes', async () => {
    fakeClock();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const r = registry();
    const changed = vi.fn();
    const entry = r.add('chat/1', spec, listener({ onEvent: () => gate, onValuesChanged: changed }));
    r.onDeliver(entry, frame(event('alice')));
    await Promise.resolve();
    changed.mockClear();
    r.onDeliver(entry, frame(event('alice', { tombstone: true })));
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(entry.signals.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    r.onDeliver(entry, frame(event('bob')));
    await Promise.resolve();
    changed.mockClear();
    r.onSnapshot(entry, { topicId: 1n, snapshotId: 1n, chunk: 0, lastChunk: true, events: [] });
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(entry.signals.size).toBe(0);
    r.onDeliver(entry, frame(event('charlie')));
    await Promise.resolve();
    changed.mockClear();
    r.onSubEnded(entry, Code.Forbidden, 'ended');
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(1);
    expect(r.currentValues(entry)).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    release();
    await entry.chain;
  });

  it('uses elapsed time across wall-clock jumps and reconnects', async () => {
    fakeClock();
    const r = new SubscriptionRegistry({
      cursorStore: memoryCursorStore(), logger: silentLogger, onChange() {}, signalTtlMs: 100,
    });
    const entry = r.add('chat/1', spec, listener());
    r.onDeliver(entry, frame(event('alice')));
    vi.advanceTimersByTime(40);
    vi.setSystemTime(-60_000);
    r.sessionLost();
    expect(r.currentValues(entry)).toHaveLength(1);
    vi.advanceTimersByTime(60);
    expect(r.currentValues(entry)).toEqual([]);
    expect(entry.signals.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await entry.chain;
  });

  it('rechecks a wire snapshot when it finally reaches a blocked callback chain', async () => {
    fakeClock();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const snapshot = vi.fn();
    const r = registry();
    const entry = r.add('chat/1', spec, listener({ onEvent: () => gate, onSnapshot: snapshot }));
    r.onDeliver(entry, frame(event('first')));
    await Promise.resolve();
    r.onSnapshot(entry, { topicId: 1n, snapshotId: 1n, chunk: 0, lastChunk: true, events: [
      event('expired'), event('kv', { delivery: DeliveryClass.LastValue, name: 'location' }),
    ] });
    vi.advanceTimersByTime(100);
    release();
    await entry.chain;
    expect(snapshot.mock.calls[0]![0]).toEqual([expect.objectContaining({ delivery: DeliveryClass.LastValue })]);
    expect(entry.signals.size).toBe(0);
  });

  it('honors server deadlines longer and shorter than the fallback, and ignores expired state', async () => {
    fakeClock();
    const r = registry(5_000);
    const entry = r.add('chat/1', spec, listener());
    const serverTimeMs = 1_700_000_000_000n;
    r.onDeliver(entry, { ...frame(
      event('long', { expiresAtMs: serverTimeMs + 30_000n }),
      event('short', { expiresAtMs: serverTimeMs + 1_000n }),
      event('old', { expiresAtMs: serverTimeMs - 1n }),
      event('legacy'),
    ), signalClock: { serverTimeMs, receivedAt: 0 } });
    const publishers = () => r.currentValues(entry).map((v) => v.event.publisher).sort();
    expect(publishers()).toEqual(['legacy', 'long', 'short']);
    vi.advanceTimersByTime(1_000);
    expect(publishers()).toEqual(['legacy', 'long']);
    vi.advanceTimersByTime(4_000);
    expect(publishers()).toEqual(['long']);
    vi.advanceTimersByTime(25_000);
    expect(publishers()).toEqual([]);
    expect(entry.signals.size).toBe(0);
    await entry.chain;
  });

  it('handles no-expiry sentinel and both directions of refresh, with no timer for indefinite state', async () => {
    fakeClock();
    const r = registry(0);
    const entry = r.add('chat/1', spec, listener());
    const serverTimeMs = 1_700_000_000_000n;
    const deliver = (expiresAtMs: bigint, tombstone = false) =>
      r.onDeliver(entry, { ...frame(event('alice', { expiresAtMs, tombstone })), signalClock: { serverTimeMs, receivedAt: Date.now() } });
    deliver(serverTimeMs + 100n);
    expect(vi.getTimerCount()).toBe(1);
    deliver(0xffff_ffff_ffff_ffffn);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(r.currentValues(entry)).toHaveLength(1);
    deliver(serverTimeMs + 100n);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(100);
    expect(r.currentValues(entry)).toEqual([]);
    deliver(0xffff_ffff_ffff_ffffn);
    deliver(0n, true);
    expect(entry.signals.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await entry.chain;
  });

  it('uses each snapshot chunk packet clock and does not renew an existing server deadline', async () => {
    fakeClock();
    const snapshot = vi.fn();
    const r = registry(5_000);
    const entry = r.add('chat/1', spec, listener({ onSnapshot: snapshot }));
    const serverTimeMs = 1_700_000_000_000n;
    r.onSnapshot(entry, { topicId: 1n, snapshotId: 1n, chunk: 0, lastChunk: false,
      signalClock: { serverTimeMs, receivedAt: 0 }, events: [event('old', { expiresAtMs: serverTimeMs + 100n })] });
    vi.advanceTimersByTime(200);
    r.onSnapshot(entry, { topicId: 1n, snapshotId: 1n, chunk: 1, lastChunk: true,
      signalClock: { serverTimeMs: serverTimeMs + 200n, receivedAt: 200 },
      events: [event('new', { expiresAtMs: serverTimeMs + 300n })] });
    await entry.chain;
    expect(snapshot.mock.calls[0]![0]).toEqual([expect.objectContaining({ event: expect.objectContaining({ publisher: 'new' }) })]);
    vi.advanceTimersByTime(50);
    r.onDeliver(entry, { ...frame(event('new', { expiresAtMs: serverTimeMs + 300n })),
      signalClock: { serverTimeMs: serverTimeMs + 250n, receivedAt: 250 } });
    vi.advanceTimersByTime(50);
    expect(r.currentValues(entry)).toEqual([]);
    await entry.chain;
  });

  it('falls back when a finite expiry has no packet clock, and ages a delayed dispatch from decode', async () => {
    fakeClock();
    const r = registry(100);
    const entry = r.add('chat/1', spec, listener());
    const serverTimeMs = 1_700_000_000_000n;
    r.onDeliver(entry, frame(event('legacy', { expiresAtMs: serverTimeMs + 10_000n })));
    vi.advanceTimersByTime(50);
    r.onDeliver(entry, { ...frame(event('delayed', { expiresAtMs: serverTimeMs + 40n })),
      signalClock: { serverTimeMs, receivedAt: 0 } });
    expect(r.currentValues(entry).map((v) => v.event.publisher)).toEqual(['legacy']);
    vi.advanceTimersByTime(50);
    expect(entry.signals.size).toBe(0);
    await entry.chain;
  });

  it('allows zero TTL without retaining signals or suppressing live events, rejects infinite TTL', async () => {
    fakeClock();
    const onEvent = vi.fn();
    const r = registry(0);
    const entry = r.add('chat/1', spec, listener({ onEvent }));
    r.onDeliver(entry, frame(event('alice')));
    expect(entry.signals.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await entry.chain;
    expect(onEvent).toHaveBeenCalledTimes(1);
    expect(() => registry(Infinity)).toThrow(RangeError);
    expect(() => resolveOptions({ url: 'https://example.com', token: 'token', signalTtlMs: Infinity })).toThrow(/signalTtlMs/);
  });
});
