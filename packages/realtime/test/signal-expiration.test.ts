import { afterEach, describe, expect, it, vi } from 'vitest';
import { ExpiryScheduler } from '../src/engine/expiry-scheduler';
import { SubscriptionRegistry, type TopicListener } from '../src/engine/subscriptions';
import { memoryCursorStore } from '../src/engine/cursor-store';
import { silentLogger } from '../src/shared/logger';
import { DeliveryClass, OnGap, StartAt, type WireEvent } from '../src/transport';

afterEach(() => { vi.useRealTimers(); });

describe('signal expiry', () => {
  it('replaces deadlines in place and keeps only one timer', () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const expired: string[] = [];
    const scheduler = new ExpiryScheduler<string>(Date.now, (keys) => expired.push(...keys));
    for (let i = 0; i < 100_000; i++) scheduler.set('same', 100 + i);
    scheduler.set('other', 50);
    expect(scheduler.size).toBe(2);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(50);
    expect(expired).toEqual(['other']);
    scheduler.delete('same');
    expect(scheduler.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('removes idle signals, preserves refreshed values and clears on unsubscribe', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const changed = vi.fn();
    const listener: TopicListener = {
      onActive() {}, onEvent() {}, onSnapshot() {}, onGap() {},
      onResync() {}, onFailed() {}, onEnded() {}, onValuesChanged: changed,
    };
    const registry = new SubscriptionRegistry({
      cursorStore: memoryCursorStore(), logger: silentLogger, onChange() {},
      signalTtlMs: 100,
    });
    const entry = registry.add('chat/1', {
      start: StartAt.Latest, lastN: 0, onGap: OnGap.FromOldest,
      snapshot: true, resume: false,
    }, listener);
    const event = (publisher: string): WireEvent => ({
      topicId: 1n, epoch: 1n, seq: 0n, serverTsMs: Date.now(), clientTsMs: 0,
      publisher, name: 'typing', tombstone: false, contentType: 0, headers: [],
      payload: new Uint8Array(1024), delivery: DeliveryClass.Ephemeral,
    });
    const deliver = (publisher: string) => registry.onDeliver(entry, {
      topicId: 1n, delivery: DeliveryClass.Ephemeral, replayed: false,
      events: [event(publisher)],
    });
    deliver('alice');
    deliver('bob');
    vi.advanceTimersByTime(50);
    deliver('alice');
    vi.advanceTimersByTime(50);
    expect([...entry.signals.get('typing')!.keys()]).toEqual(['alice']);
    expect(registry.currentValues(entry).map((v) => v.event.publisher)).toEqual(['alice']);
    expect(changed).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(50);
    expect(entry.signals.size).toBe(0);
    expect(registry.currentValues(entry)).toEqual([]);
    expect(changed).toHaveBeenCalledTimes(2);
    deliver('charlie');
    registry.remove(entry, listener);
    vi.advanceTimersByTime(1);
    expect(entry.signals.size).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await entry.chain;
  });
});
