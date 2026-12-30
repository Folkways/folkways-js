import { afterEach, describe, expect, it, vi } from 'vitest';

import { FakeRequestTransport } from '../../test/support/fake-transport';
import { event } from '../../test/support/server-codec';
import { mintToken } from '../../test/support/token';
import { parseCursor } from '../shared/cursor';
import { Code } from '../shared/codes';
import { RealtimeError, localError } from '../shared/errors';
import { silentLogger } from '../shared/logger';
import { AckMode, DeliveryClass, FlowAction, GapReason, OnGap, StartAt, type SubAck } from '../transport';
import { Backoff, PollPacer } from './backoff';
import { memoryCursorStore } from './cursor-store';
import { Outbox } from './outbox';
import { KEYS, ScopedStore, memoryStore, scopePrefix } from './store';
import { MessageCache } from './cache';
import { packetize } from './packets';
import { httpReachable } from './poll-session';
import { TransportError } from '../transport';
import { type FlowState, type OutboundPublish, PublishQueue } from './publish-queue';
import { type SubscribeSpec, SubscriptionRegistry, type TopicListener } from './subscriptions';
import { TokenManager, authUrlProvider, peekJwt, publishableKeyProvider } from './token';
import { resolveOptions } from '../api/options';

describe('Backoff', () => {
  it('spreads 10,000 simultaneous disconnects across the entire first second', () => {
    let seed = 358;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const counts = Array<number>(10).fill(0);
    for (let i = 0; i < 10_000; i++) {
      const delay = new Backoff({ initialDelayMs: 1_000, maxDelayMs: 30_000 }, random).next();
      counts[Math.floor(delay / 100)]!++;
    }
    expect(counts).toHaveLength(10);
    for (const count of counts) expect(count).toBeGreaterThan(850);
    for (const count of counts) expect(count).toBeLessThan(1150);
  });
  it('grows exponentially with full jitter, capped, floored at retry_after', () => {
    const b = new Backoff({ initialDelayMs: 100, maxDelayMs: 1_000 }, () => 0.999);
    expect([b.next(), b.next(), b.next(), b.next(), b.next()]).toEqual([99, 199, 399, 799, 999]);
    expect(new Backoff({ initialDelayMs: 100, maxDelayMs: 1_000 }, () => 0).next(250)).toBe(250);
    b.reset();
    expect(b.next()).toBe(99);
  });

  it('waits at least retry_after and grows jitter above the floor without exceeding the delay budget', () => {
    const half = new Backoff({ initialDelayMs: 100, maxDelayMs: 1_000 }, () => 0.5);
    // Caps 100, 200, 400, 800; the available room above the floor is 600 ms.
    expect([half.next(400), half.next(400), half.next(400), half.next(400)]).toEqual([450, 500, 600, 700]);
    const most = new Backoff({ initialDelayMs: 500, maxDelayMs: 30_000 }, () => 0.999);
    expect(most.next(5_000)).toBe(5_499);
    const many = Array.from({ length: 200 }, () => new Backoff({ initialDelayMs: 500, maxDelayMs: 30_000 }).next(5_000));
    expect(Math.min(...many)).toBeGreaterThanOrEqual(5_000);
    expect(Math.max(...many)).toBeLessThan(5_500);
    expect(new Set(many).size).toBeGreaterThan(50);
  });

  it('grows jitter above a small server retry hint over repeated attempts', () => {
    const backoff = new Backoff({ initialDelayMs: 100, maxDelayMs: 10_000 }, () => 0.999);
    const waits = Array.from({ length: 10 }, () => backoff.next(50));
    expect(waits[0]).toBe(149);
    expect(waits[9]).toBeGreaterThanOrEqual(8_000);
    expect(waits.every((wait) => wait >= 50 && wait <= 10_050)).toBe(true);
  });
});

describe('PollPacer', () => {
  it('waits before repeating a poll that came back at once with nothing new, growing to about 2 s', () => {
    const p = new PollPacer(undefined, () => 0.5);
    // waitMs 25 s asked, answered in 3 ms: the node did not hold it.
    expect([p.next(false, 3, 25_000), p.next(false, 3, 25_000), p.next(false, 3, 25_000), p.next(false, 3, 25_000), p.next(false, 3, 25_000)]).toEqual([
      250, 500, 1_000, 2_000, 2_000,
    ]);
  });

  it('jitters by ±20%, so a herd spreads out', () => {
    expect(new PollPacer(undefined, () => 0).next(false, 0, 25_000)).toBe(200);
    expect(new PollPacer(undefined, () => 0.999).next(false, 0, 25_000)).toBe(300);
    const caps = Array.from({ length: 200 }, () => {
      const p = new PollPacer();
      for (let i = 0; i < 10; i++) p.next(false, 0, 25_000);
      return p.next(false, 0, 25_000);
    });
    expect(Math.min(...caps)).toBeGreaterThanOrEqual(1_600);
    expect(Math.max(...caps)).toBeLessThanOrEqual(2_400);
    expect(new Set(caps).size).toBeGreaterThan(50);
  });

  it('resets on real data, a page with more, or a poll the node really held', () => {
    const p = new PollPacer(undefined, () => 0.5);
    p.next(false, 0, 25_000);
    p.next(false, 0, 25_000);
    expect(p.next(true, 2, 25_000)).toBe(0);
    expect(p.next(false, 0, 25_000)).toBe(250);
    // Held for 25 s and timed out: a normal long poll, no wait.
    expect(p.next(false, 25_000, 25_000)).toBe(0);
    expect(p.attempts).toBe(0);
    // The 1 s empty-topic wait counts as held.
    p.next(false, 0, 1_000);
    expect(p.next(false, 1_000, 1_000)).toBe(0);
  });

  it('never lets a poll that asks for no wait, or a tiny one, repeat at once', () => {
    const p = new PollPacer(undefined, () => 0.5);
    // waitMs 0 (the empty-topic recheck, or waitMs: 0 in the options) is never "held".
    expect(p.next(false, 0, 0)).toBe(250);
    // waitMs 1 answered after 1 ms: shorter than 250 ms, so not held either.
    expect(p.next(false, 1, 1)).toBe(500);
    // Over a minute of back-to-back empty answers, a few polls at most.
    let t = 0;
    let polls = 0;
    const q = new PollPacer();
    while (t < 60_000) {
      polls++;
      t += 1 + q.next(false, 1, 0);
    }
    expect(polls).toBeLessThan(70);
  });
});

describe('httpReachable', () => {
  const reply = (status: number) => new FakeRequestTransport(() => ({ status, frames: [] }));

  it('counts any answer from the node below 5xx, and nothing else', async () => {
    for (const status of [200, 401, 429]) expect(await httpReachable(reply(status), 'http://x', 't', 1_000)).toBe(true);
    for (const status of [500, 503]) expect(await httpReachable(reply(status), 'http://x', 't', 1_000)).toBe(false);
    const down = new FakeRequestTransport(() => {
      throw new TransportError('connection refused');
    });
    expect(await httpReachable(down, 'http://x', 't', 1_000)).toBe(false);
  });

  it('sends nothing when the signal is already aborted', async () => {
    const t = reply(200);
    const ac = new AbortController();
    ac.abort();
    expect(await httpReachable(t, 'http://x', 't', 1_000, ac.signal)).toBe(false);
    expect(t.calls).toHaveLength(0);
  });

  it('gives up at once when the signal aborts mid-request, and after timeoutMs otherwise', async () => {
    const hang = new FakeRequestTransport(
      (_p, _t, _f, signal) => new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new TransportError('aborted', true)), { once: true })),
    );
    const ac = new AbortController();
    const t0 = Date.now();
    const pending = httpReachable(hang, 'http://x', 't', 10_000, ac.signal);
    setTimeout(() => ac.abort(), 20);
    expect(await pending).toBe(false);
    expect(Date.now() - t0).toBeLessThan(500);
    const t1 = Date.now();
    expect(await httpReachable(hang, 'http://x', 't', 50)).toBe(false);
    expect(Date.now() - t1).toBeGreaterThanOrEqual(45);
  });
});

describe('TokenManager', () => {
  it('reads exp, sub, presence and API key id from a JWT', () => {
    const t = mintToken('carol', { ttlSecs: 300, now: 1_700_000_000_000, presence: false, akid: 'api-key-1' });
    expect(peekJwt(t)).toMatchObject({
      exp: 1_700_000_300_000,
      sub: 'carol',
      presence: false,
      akid: 'api-key-1',
    });
    expect(peekJwt('garbage')).toEqual({});
  });

  it('caches, refreshes near expiry, and shares one provider call', async () => {
    let now = 1_700_000_000_000;
    let n = 0;
    const provider = vi.fn(async (_ctx: { reason: string }) => mintToken(`u${++n}`, { ttlSecs: 120, now }));
    const tm = new TokenManager(provider, () => now);
    const a = await tm.get();
    expect(await tm.get()).toBe(a);
    now += 61_000; // within 60 s of exp
    const [b, c] = await Promise.all([tm.get(), tm.refresh('expiring')]);
    expect(b).toBe(c);
    expect(b).not.toBe(a);
    expect(provider).toHaveBeenCalledTimes(2);
    expect(provider.mock.calls.map((c) => c[0].reason)).toEqual(['initial', 'expiring']);
    tm.invalidate();
    await tm.get();
    expect(provider.mock.calls[2]![0]).toEqual({ reason: 'rejected' });
  });

  it('does not let an obsolete refresh overwrite explicitly replaced credentials', async () => {
    let resolve!: (token: string) => void;
    const tm = new TokenManager(() => new Promise<string>((r) => { resolve = r; }));
    const pending = expect(tm.refresh('initial')).rejects.toMatchObject({ code: Code.Aborted });
    const fresh = mintToken('alice');
    tm.setSource(fresh);
    resolve(mintToken('bob'));
    await pending;
    expect(tm.current).toBe(fresh);
  });

  it('blocks a refresh that completes after revocation', async () => {
    let resolve!: (token: string) => void;
    const tm = new TokenManager(() => new Promise<string>((r) => { resolve = r; }));
    const token = mintToken('alice');
    tm.adopt(token);
    const pending = expect(tm.refresh('expiring')).rejects.toMatchObject({ code: Code.AuthRevoked });
    tm.blockRevocation(new RealtimeError(Code.AuthRevoked), token);
    resolve(mintToken('alice', { ttlSecs: 900 }));
    await pending;
    await expect(tm.get()).rejects.toMatchObject({ code: Code.AuthRevoked });
    expect(tm.isRevoked(token)).toBe(true);
    expect(tm.current).toBe(token);
  });

  it('reads seg, kind and cap without verifying', () => {
    const t = mintToken('dan', { seg: 'seg-1', cap: [{ topic: 'chat/*', ops: ['publish', 'subscribe'] }] });
    expect(peekJwt(t)).toMatchObject({ sub: 'dan', seg: 'seg-1', cap: [{ topic: 'chat/*', ops: ['publish', 'subscribe'] }] });
  });

  it('fetches tokens from authUrl as JSON or text, with extra headers', async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    const reply = (status: number, type: string, body: string) => ({
      status,
      headers: { get: (n: string) => (n === 'content-type' ? type : null) },
      arrayBuffer: async () => new TextEncoder().encode(body).buffer as ArrayBuffer,
    });
    let next = reply(200, 'application/json', JSON.stringify({ token: 'tok-json' }));
    const fetchFn = async (url: string, init: { headers: Record<string, string>; body: Uint8Array }) => {
      calls.push({ url, headers: init.headers, body: new TextDecoder().decode(init.body) });
      return next;
    };
    const p = authUrlProvider('/api/realtime-token', { 'x-app': 'yes' }, fetchFn);
    expect(await p({ reason: 'initial' })).toBe('tok-json');
    expect(calls[0]).toMatchObject({ url: '/api/realtime-token', headers: { 'x-app': 'yes' }, body: '{"reason":"initial"}' });
    next = reply(200, 'text/plain', ' tok-text\n');
    expect(await p({ reason: 'expiring' })).toBe('tok-text');
    next = reply(403, 'text/plain', 'no');
    await expect(p({ reason: 'rejected' })).rejects.toMatchObject({ code: Code.AuthRequired, local: true });
  });

  it('trades a publishable key at the node for anonymous tokens, keeping the node\'s refusal code', async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    let next = { status: 200, body: { token: 'anon-tok', kind: 'anonymous', identity: null } as Record<string, unknown> };
    const fetchFn = async (url: string, init: { headers: Record<string, string>; body: Uint8Array }) => {
      calls.push({ url, headers: init.headers, body: new TextDecoder().decode(init.body) });
      return {
        status: next.status,
        headers: { get: () => 'application/json' },
        arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(next.body)).buffer as ArrayBuffer,
      };
    };
    const p = publishableKeyProvider('https://realtime.example.com/', 'rte_pk_web.abc', fetchFn);
    expect(await p({ reason: 'initial' })).toBe('anon-tok');
    expect(calls[0]).toMatchObject({ url: 'https://realtime.example.com/v1/token', headers: { authorization: 'Bearer rte_pk_web.abc' }, body: '{}' });
    next = { status: 403, body: { code: Code.Suspended, error: 'Suspended', message: 'api key paused' } };
    await expect(p({ reason: 'expiring' })).rejects.toMatchObject({ code: Code.Suspended, message: expect.stringContaining('api key paused') });
    next = { status: 429, body: { code: Code.RateLimited, error: 'RateLimited', message: 'too many failed authentications', retry_after_ms: 42_000 } };
    await expect(p({ reason: 'rejected' })).rejects.toMatchObject({ code: Code.RateLimited, retry: 'backoff', retryAfterMs: 42_000 });
  });

  it('takes the wait from Retry-After when a 429 body has no retry_after_ms', async () => {
    const fetchFn = async () => ({
      status: 429,
      headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? '7' : null) },
      arrayBuffer: async () => new TextEncoder().encode('Too Many Requests').buffer as ArrayBuffer,
    });
    const p = publishableKeyProvider('https://realtime.example.com', 'rte_pk_web.abc', fetchFn);
    await expect(p({ reason: 'initial' })).rejects.toMatchObject({ code: Code.AuthRequired, retryAfterMs: 7_000 });
  });

  it('takes one token source, and never a secret API key', () => {
    const base = { url: 'https://realtime.example.com' };
    expect(resolveOptions({ ...base, publishableKey: 'rte_pk_web.abc' }).engine.token).toBeTypeOf('function');
    expect(() => resolveOptions({ ...base, publishableKey: 'rte_sk_backend.abc' })).toThrow(/sign tokens on your server/);
    expect(() => resolveOptions({ ...base, publishableKey: 'nope' })).toThrow(/must be a publishable key/);
    expect(() => resolveOptions({ ...base, publishableKey: 'rte_pk_web.abc', token: 't' })).toThrow(/one of/);
    expect(() => resolveOptions({ ...base, authUrl: '/t', token: 't' })).toThrow(/one of/);
    expect(() => resolveOptions({ endpoints: { websocket: 'wss://realtime.example.com/v1/ws' }, publishableKey: 'rte_pk_web.abc' })).toThrow(/HTTP endpoint/);
  });

  it('reports provider failures as AuthRequired', async () => {
    const tm = new TokenManager(() => {
      throw new Error('backend down');
    });
    await expect(tm.get()).rejects.toMatchObject({ code: Code.AuthRequired, local: true });
  });
});

describe('ScopedStore', () => {
  it('keeps active cursors while bounding inactive cursor history', async () => {
    const raw = memoryStore();
    const s = new ScopedStore(raw, silentLogger);
    s.setScope('fw/s/u/');
    const cursors = s.cursors();
    cursors.retain?.('active');
    await cursors.set('active', { epoch: 1n, seq: 1n });
    for (let i = 0; i < 1100; i++) await cursors.set('t/' + i, { epoch: 1n, seq: 1n });
    expect(s.inactiveCursorCount).toBe(1024);
    expect(await cursors.get('active')).toEqual({ epoch: 1n, seq: 1n });
    expect(await cursors.get('t/0')).toBeUndefined();
    expect((await raw.keys('fw/s/u/c/')).length).toBe(1025);
  });

  it('keeps in one record that the epoch after a cursor was empty, and removes both together', async () => {
    const raw = memoryStore();
    const s = new ScopedStore(raw, silentLogger);
    s.setScope('fw/s/u/');
    const cursors = s.cursors();
    const at = { epoch: 1n, seq: 5n };
    const gone = { ...at, epochGone: true };
    cursors.retain?.('chat/a');
    await cursors.set('chat/a', at);
    await cursors.set('chat/a', gone);
    await cursors.set('chat/a', at); // the same position again, as another tab saves it
    expect(await cursors.get('chat/a')).toEqual(gone);
    // Older versions of the SDK read the record as the plain cursor.
    expect(parseCursor(await raw.get('fw/s/u/c/chat%2Fa'))).toEqual(at);
    await cursors.set('chat/a', { epoch: 1n, seq: 3n, epochGone: true }); // behind: another tab is ahead
    expect(await cursors.get('chat/a')).toEqual(gone);
    // Unsubscribing keeps it for the next subscriber, the next position replaces it.
    cursors.release?.('chat/a');
    expect(await cursors.get('chat/a')).toEqual(gone);
    await cursors.set('chat/a', { epoch: 2n, seq: 1n });
    expect(await cursors.get('chat/a')).toEqual({ epoch: 2n, seq: 1n });

    await cursors.set('chat/deleted', gone);
    await cursors.delete?.('chat/deleted');
    await cursors.set('chat/evicted', gone);
    for (let i = 0; i < 1024; i++) await cursors.set('t/' + i, at);
    expect((await raw.keys('fw/s/u/')).filter((k) => !k.includes('/t%2F'))).toEqual([]);
    expect((await raw.keys('fw/s/u/')).length).toBe(1024);
  });

  it('waits for the scope, keeps cursors forward-only and prunes topics no longer granted', async () => {
    const raw = memoryStore();
    const s = new ScopedStore(raw, silentLogger);
    const cursors = s.cursors();
    const pending = cursors.set('chat/a', { epoch: 1n, seq: 5n });
    s.setScope(scopePrefix('seg', 'user:7', false));
    await pending;
    expect(await raw.get('fw/seg/user%3A7/c/chat%2Fa')).toBe('1:5');
    await cursors.set('chat/a', { epoch: 1n, seq: 3n }); // behind: another tab is ahead
    expect(await cursors.get('chat/a')).toEqual({ epoch: 1n, seq: 5n });
    await cursors.set('chat/a', { epoch: 2n, seq: 1n }); // a new epoch always wins
    expect(await cursors.get('chat/a')).toEqual({ epoch: 2n, seq: 1n });
    await cursors.set('secret/x', { epoch: 1n, seq: 1n });
    await s.prune([{ topic: 'chat/*', ops: ['subscribe'] }]);
    expect(await s.keys(KEYS.cursor)).toEqual(['c/chat%2Fa']);
    expect(scopePrefix('seg', undefined, true)).toBe('fw/seg/~anon/');
    await s.wipe();
    expect(await raw.keys('fw/')).toEqual([]);
  });
});

describe('MessageCache', () => {
  it('deletes evicted persisted cache topics without touching cursors or outbox', async () => {
    const raw = { ...memoryStore(), persistent: true };
    const scoped = new ScopedStore(raw, silentLogger);
    scoped.setScope('fw/s/u/');
    const cache = new MessageCache(scoped, { messagesPerTopic: 100, maxBytes: 4000 }, silentLogger);
    await raw.set('fw/s/u/c/keep', '1:1');
    await raw.set('fw/s/u/o/keep', 'pending');
    for (let i = 0; i < 20; i++) {
      cache.addMessage('chat/' + i, event(1n, 1n, 1n, 'x'.repeat(700)));
      await cache.flush();
    }
    const keys = await raw.keys('fw/s/u/m/');
    expect(keys.length).toBeLessThan(10);
    expect(await raw.get('fw/s/u/c/keep')).toBe('1:1');
    expect(await raw.get('fw/s/u/o/keep')).toBe('pending');
    cache.reset();
  });
});

describe('Outbox', () => {
  it('round-trips publish bodies through the store, encrypted with the cipher', async () => {
    const raw = { ...memoryStore(), persistent: true };
    const scoped = new ScopedStore(raw, silentLogger);
    scoped.setScope('fw/s/u/');
    const cipher = { encrypt: (v: string) => `enc:${btoa(v)}`, decrypt: (v: string) => atob(v.slice(4)) };
    const ob = new Outbox(scoped, 600_000, silentLogger, cipher);
    const body = {
      topic: { name: 'chat/1' },
      name: 'message',
      payload: new Uint8Array([0, 255, 7]),
      delivery: DeliveryClass.Durable,
      ack: AckMode.Accepted,
      idempotencyKey: { hi: 1n << 63n, lo: 9n },
      headers: [['k', 'v']] as const,
      clientTsMs: 5,
    };
    const key = ob.keyFor(body, 1_000);
    await ob.put({ key, topic: 'chat/1', body, createdAt: 1_000 });
    expect((await raw.get(`fw/s/u/${key}`))!.startsWith('enc:')).toBe(true);
    await raw.set('fw/s/u/o/garbage', 'not json');
    const [item, ...rest] = await ob.load();
    expect(rest).toEqual([]);
    expect(item).toEqual({ key, topic: 'chat/1', createdAt: 1_000, body: { ...body, headers: [['k', 'v']] } });
    expect(await raw.get('fw/s/u/o/garbage')).toBeUndefined();
    expect(ob.enabled).toBe(true);
    expect(new Outbox(new ScopedStore(memoryStore(), silentLogger), 1, silentLogger).enabled).toBe(false);
  });
});

describe('packetize', () => {
  const ping = (i: number) => ({ corr: BigInt(i), msg: { type: 'pong', nonce: 1n, tsMs: 0 } as const });

  it('respects the frame count and byte limits and isolates frames that never fit', () => {
    const frames = Array.from({ length: 130 }, (_, i) => ping(i + 1));
    const { packets } = packetize(frames, { maxFrameBytes: 65_536, maxFramesPerPacket: 64 });
    expect(packets.map((p) => p.frames.length)).toEqual([64, 64, 2]);
    const big = { corr: 999n, msg: { type: 'reauth', token: 'x'.repeat(500) } as const };
    const small = packetize([ping(1), big, ping(2)], { maxFrameBytes: 200, maxFramesPerPacket: 64 });
    expect(small.oversize).toEqual([big]);
    expect(small.packets.flatMap((p) => p.frames)).toEqual([ping(1), ping(2)]);
    expect(small.packets.every((p) => p.bytes.length <= 200)).toBe(true);
  });
});

describe('PublishQueue', () => {
  const body = { topic: { name: 't/x' }, payload: new Uint8Array(1), ack: AckMode.Accepted };

  function queue(opts: { online?: boolean; maxQueued?: number; maxPending?: number; maxPendingBytes?: number; timeoutMs?: number } = {}) {
    const sent: OutboundPublish[][] = [];
    const flows: string[] = [];
    let online = opts.online ?? true;
    const q = new PublishQueue(
      { canSend: () => online, send: (items) => sent.push(items), refusal: () => undefined },
      {
        maxQueued: opts.maxQueued ?? 10,
        maxPending: opts.maxPending,
        maxPendingBytes: opts.maxPendingBytes,
        timeoutMs: opts.timeoutMs ?? 1_000,
        retries: 2,
        logger: silentLogger,
        onFlow: (state: FlowState, ms: number) => flows.push(`${state}:${ms}`),
      },
    );
    return { q, sent, flows, setOnline: (v: boolean) => (online = v) };
  }

  const ack = { topicId: 1n, level: AckMode.Accepted, cursor: { epoch: 1n, seq: 1n }, duplicate: false, serverTsMs: 1 };
  const ids = (batches: OutboundPublish[][]) => batches.map((b) => b.map((p) => p.id));

  it('batches submits of one tick into one send', async () => {
    const { q, sent } = queue();
    void q.submit('t/x', body, true);
    void q.submit('t/x', body, true);
    await Promise.resolve();
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toHaveLength(2);
  });

  it('puts in-flight publishes back in order when the session drops', async () => {
    const { q, sent } = queue();
    void q.submit('t/x', body, true);
    void q.submit('t/x', body, true);
    await new Promise((r) => setTimeout(r, 0));
    q.sessionLost();
    q.flush();
    expect(sent[1]!.map((p) => p.id)).toEqual(sent[0]!.map((p) => p.id));
  });

  it('bounds connected, in-flight and queued publishes and frees capacity after settlement', async () => {
    const { q, sent } = queue({ maxPending: 1 });
    const first = q.submit('t/x', body, true);
    await Promise.resolve();
    expect(sent[0]).toHaveLength(1);
    await expect(q.submit('t/x', body, true)).rejects.toMatchObject({ code: Code.QueueFull });
    await expect(q.submit('t/x', body, false)).resolves.toBeUndefined();
    q.acked(sent[0]![0]!, ack);
    await first;
    expect(q.bytes).toBe(0);
    const second = q.submit('t/x', body, true);
    await Promise.resolve();
    q.acked(sent[1]![0]!, ack);
    await second;
    expect(q.size).toBe(0);
  });

  it('accounts for backing allocations, and releases the byte budget on timeout', async () => {
    const { q } = queue({ online: false, maxPendingBytes: 1024, timeoutMs: 20 });
    const data = { ...body, payload: new Uint8Array(700) };
    const first = q.submit('t/x', data, true);
    await expect(q.submit('t/x', data, true)).rejects.toMatchObject({ code: Code.QueueFull });
    await expect(q.submit('t/x', { ...body, payload: new Uint8Array(2048).subarray(0, 1) }, true)).rejects.toMatchObject({ code: Code.QueueFull });
    await expect(first).rejects.toMatchObject({ code: Code.Timeout });
    expect(q.bytes).toBe(0);
  });

  it('does not charge a tiny publish for an entire pooled backing buffer', async () => {
    const { q, sent } = queue({ maxPendingBytes: 1024 });
    const p = q.submit('t/x', { ...body, payload: new Uint8Array(8192).subarray(10, 11) }, true);
    await Promise.resolve();
    expect(sent[0]![0]!.body.payload.buffer.byteLength).toBe(1);
    q.acked(sent[0]![0]!, ack);
    await p;
    expect(q.bytes).toBe(0);
  });

  it('bounds the offline queue and times out', async () => {
    const { q } = queue({ online: false, maxQueued: 1, timeoutMs: 20 });
    const a = q.submit('t/x', body, true);
    await expect(q.submit('t/x', body, true)).rejects.toMatchObject({ code: Code.QueueFull });
    await expect(a).rejects.toMatchObject({ code: Code.Timeout, local: true });
    await expect(q.submit('t/x', body, false)).resolves.toBeUndefined();
  });

  it('does not retry local or non-retryable errors', async () => {
    const { q, sent } = queue();
    const p = q.submit('t/x', body, true);
    await new Promise((r) => setTimeout(r, 0));
    q.failed(sent[0]![0]!, new RealtimeError(Code.Forbidden));
    await expect(p).rejects.toMatchObject({ code: Code.Forbidden, topic: 't/x' });
    const p2 = q.submit('t/x', body, true);
    await new Promise((r) => setTimeout(r, 0));
    q.failed(sent[1]![0]!, localError(Code.PayloadTooLarge));
    await expect(p2).rejects.toMatchObject({ code: Code.PayloadTooLarge });
  });

  describe('retries and Flow', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('retries RateLimited after retry_after_ms without using up retries, until the deadline', async () => {
      vi.useFakeTimers();
      const rng = vi.spyOn(Math, 'random').mockReturnValue(0.999);
      try {
        const { q, sent } = queue({ timeoutMs: 10_000 });
        const p = q.submit('t/x', body, true);
        await vi.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 5; i++) {
          q.failed(sent[i]![0]!, new RealtimeError(Code.RateLimited, { retryAfterMs: 300 }));
          await vi.advanceTimersByTimeAsync(299);
          expect(sent).toHaveLength(i + 1); // never before retry_after_ms
          const cap = Math.min(5_000, 250 * 2 ** i);
          await vi.advanceTimersByTimeAsync(cap + 1); // floor + growing jitter, bounded by maxDelayMs
          expect(sent).toHaveLength(i + 2);
        }
        // Same publish (and so the same idempotency key) every time; 5 retries > retries: 2.
        expect(new Set(sent.flat())).toEqual(new Set([sent[0]![0]]));
        q.acked(sent[5]![0]!, ack);
        await expect(p).resolves.toEqual(ack);
      } finally {
        rng.mockRestore();
      }
    });

    it('still bounds other backoff codes by retries, and RateLimited by the deadline', async () => {
      vi.useFakeTimers();
      const rng = vi.spyOn(Math, 'random').mockReturnValue(0.999);
      try {
        const { q, sent } = queue({ timeoutMs: 2_000 });
        const p = q.submit('t/x', body, true);
        const pe = expect(p).rejects.toMatchObject({ code: Code.QuotaExceeded, topic: 't/x' });
        await vi.advanceTimersByTimeAsync(0);
        for (let i = 0; i < 3; i++) {
          q.failed(sent[i]![0]!, new RealtimeError(Code.QuotaExceeded, { retryAfterMs: 10 }));
          if (i < 2) await vi.advanceTimersByTimeAsync(10 + Math.min(5_000, 250 * 2 ** i));
        }
        await pe;
        expect(sent).toHaveLength(3); // the first send and retries: 2

        const r = q.submit('t/x', body, true);
        const re = expect(r).rejects.toMatchObject({ code: Code.Timeout, local: true });
        await vi.advanceTimersByTimeAsync(0);
        q.failed(sent[3]![0]!, new RealtimeError(Code.RateLimited, { retryAfterMs: 5_000 }));
        await vi.advanceTimersByTimeAsync(2_000);
        await re;
        expect(sent).toHaveLength(4);
      } finally {
        rng.mockRestore();
      }
    });

    it('sends in one batch per interval while throttled, and at once again on Resume', async () => {
      vi.useFakeTimers();
      const { q, sent, flows } = queue({ timeoutMs: 10_000 });
      q.flowControl(FlowAction.Throttle, 200, false);
      expect(q.flow).toBe('throttled');
      q.submit('t/x', body, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(1); // the first batch goes at once
      q.submit('t/x', body, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      q.submit('t/x', body, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(199);
      expect(sent).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(ids(sent)).toEqual([[1], [2, 3]]);
      // A new interval, clamped to [50, 1000] ms, starts after the batch already due.
      q.flowControl(FlowAction.Throttle, 60_000, false);
      q.submit('t/x', body, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(200);
      expect(sent).toHaveLength(3);
      q.submit('t/x', body, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(999);
      expect(sent).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(4);
      q.submit('t/x', body, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(0);
      q.flowControl(FlowAction.Resume, 0, false);
      expect(ids(sent)[sent.length - 1]).toEqual([6]);
      expect(q.flow).toBe('normal');
      expect(flows).toEqual(['throttled:200', 'normal:0']); // changes only
    });

    it('holds publishes while paused, drops fire-and-forget, and sends the held ones in order on Resume', async () => {
      vi.useFakeTimers();
      const { q, sent, flows } = queue({ maxQueued: 3, timeoutMs: 10_000 });
      q.submit('t/x', body, false).catch(() => {}); // a queued signal, dropped by the pause
      q.flowControl(FlowAction.Pause, 1_500, false);
      const held = [q.submit('t/x', body, true), q.submit('t/x', body, true), q.submit('t/x', body, true)];
      await expect(q.submit('t/x', body, false)).resolves.toBeUndefined();
      await expect(q.submit('t/x', body, true)).rejects.toMatchObject({ code: Code.QueueFull, message: expect.stringContaining('paused') });
      // The node sends Resume on its own: on WebSocket a pause has no expiry of its own.
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent).toHaveLength(0);
      q.flowControl(FlowAction.Resume, 0, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(ids(sent)).toEqual([[2, 3, 4]]);
      for (const p of sent[0]!) q.acked(p, ack);
      await expect(Promise.all(held)).resolves.toHaveLength(3);
      expect(flows).toEqual(['paused:1500', 'normal:0']);
    });

    it('rejects acknowledged publishes while paused when the offline queue is disabled', async () => {
      vi.useFakeTimers();
      const { q, sent } = queue({ maxQueued: 0, timeoutMs: 10_000 });
      q.flowControl(FlowAction.Pause, 1_500, false);
      await expect(q.submit('t/x', body, true)).rejects.toMatchObject({ code: Code.QueueFull, local: true, message: expect.stringContaining('disabled') });
      await expect(q.submit('t/x', body, false)).resolves.toBeUndefined();
      expect(q.size).toBe(0);
      q.flowControl(FlowAction.Resume, 0, false);
      const p = q.submit('t/x', body, true);
      await vi.advanceTimersByTimeAsync(0);
      expect(ids(sent)).toEqual([[1]]); // refused publishes never took an id
      q.acked(sent[0]![0]!, ack);
      await expect(p).resolves.toEqual(ack);
    });

    it('holds at most offlineQueue.maxSize publishes while paused', async () => {
      vi.useFakeTimers();
      const { q, sent } = queue({ maxQueued: 2, timeoutMs: 10_000 });
      q.flowControl(FlowAction.Pause, 1_500, false);
      const held = [q.submit('t/x', body, true), q.submit('t/x', body, true)];
      await expect(q.submit('t/x', body, true)).rejects.toMatchObject({ code: Code.QueueFull, message: expect.stringContaining('paused') });
      expect(q.size).toBe(2);
      q.flowControl(FlowAction.Resume, 0, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(ids(sent)).toEqual([[1, 2]]);
      for (const p of sent[0]!) q.acked(p, ack);
      await expect(Promise.all(held)).resolves.toHaveLength(2);
    });

    it('never holds more than the limit through a long pause; deadlines free room for new publishes', async () => {
      vi.useFakeTimers();
      const { q, sent } = queue({ maxQueued: 2, timeoutMs: 1_000 });
      q.flowControl(FlowAction.Pause, 60_000, false);
      const outcomes: string[] = [];
      for (let t = 0; t < 30; t++) {
        q.submit('t/x', body, true).then(
          () => outcomes.push('ok'),
          (e: RealtimeError) => outcomes.push(e.codeName),
        );
        await vi.advanceTimersByTimeAsync(100);
        expect(q.size).toBeLessThanOrEqual(2);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sent).toHaveLength(0);
      expect(q.size).toBe(0);
      // Every publish settled loudly: refused at once, or timed out while held.
      expect(outcomes).toHaveLength(30);
      expect(outcomes.filter((o) => o === 'Timeout').length).toBeGreaterThanOrEqual(4);
      expect(outcomes.filter((o) => o === 'QueueFull').length).toBeGreaterThanOrEqual(20);
      expect(outcomes).not.toContain('ok');
    });

    it('takes publishes again once a full pause queue is sent on Resume', async () => {
      vi.useFakeTimers();
      const { q, sent } = queue({ maxQueued: 2, timeoutMs: 10_000 });
      q.flowControl(FlowAction.Pause, 1_500, false);
      q.submit('t/x', body, true).catch(() => {});
      q.submit('t/x', body, true).catch(() => {});
      await expect(q.submit('t/x', body, true)).rejects.toMatchObject({ code: Code.QueueFull });
      q.flowControl(FlowAction.Resume, 0, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(ids(sent)).toEqual([[1, 2]]);
      // In flight no longer counts as held: the queue has room again.
      const more = [q.submit('t/x', body, true), q.submit('t/x', body, true), q.submit('t/x', body, true)];
      await vi.advanceTimersByTimeAsync(0);
      expect(ids(sent)).toEqual([[1, 2], [3, 4, 5]]);
      for (const p of sent.flat()) q.acked(p, ack);
      await expect(Promise.all(more)).resolves.toHaveLength(3);
    });

    it('keeps the deadline running while paused', async () => {
      vi.useFakeTimers();
      const { q, sent } = queue({ timeoutMs: 1_000 });
      q.flowControl(FlowAction.Pause, 5_000, false);
      const p = q.submit('t/x', body, true);
      const pe = expect(p).rejects.toMatchObject({ code: Code.Timeout, local: true });
      await vi.advanceTimersByTimeAsync(1_000);
      await pe;
      q.flowControl(FlowAction.Resume, 0, false);
      expect(sent).toHaveLength(0);
    });

    it('resends a publish the node refused during a pause once it resumes, after Pause → Throttle → Resume', async () => {
      vi.useFakeTimers();
      const { q, sent, flows } = queue({ timeoutMs: 10_000 });
      const p = q.submit('t/x', body, true);
      await vi.advanceTimersByTimeAsync(0);
      q.flowControl(FlowAction.Pause, 1_200, false);
      q.failed(sent[0]![0]!, new RealtimeError(Code.RateLimited, { message: 'publishing paused', retryAfterMs: 1_200 }));
      await vi.advanceTimersByTimeAsync(3_000); // the retry is due, but the pause holds it
      expect(sent).toHaveLength(1);
      q.flowControl(FlowAction.Throttle, 300, false);
      await vi.advanceTimersByTimeAsync(0);
      expect(sent).toHaveLength(2);
      expect(sent[1]![0]).toBe(sent[0]![0]);
      q.flowControl(FlowAction.Resume, 0, false);
      q.acked(sent[1]![0]!, ack);
      await expect(p).resolves.toEqual(ack);
      expect(flows).toEqual(['paused:1200', 'throttled:300', 'normal:0']);
    });

    it('lets an HTTP Flow lapse after its wait, since every request starts unthrottled', async () => {
      vi.useFakeTimers();
      const { q, sent, flows } = queue({ timeoutMs: 10_000 });
      q.flowControl(FlowAction.Pause, 1_500, true);
      q.submit('t/x', body, true).catch(() => {});
      await vi.advanceTimersByTimeAsync(1_499);
      expect(sent).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(sent).toHaveLength(1);
      expect(q.flow).toBe('normal');
      // A repeated Throttle restarts the wait.
      q.flowControl(FlowAction.Throttle, 400, true);
      await vi.advanceTimersByTimeAsync(300);
      q.flowControl(FlowAction.Throttle, 400, true);
      await vi.advanceTimersByTimeAsync(300);
      expect(q.flow).toBe('throttled');
      await vi.advanceTimersByTimeAsync(100);
      expect(q.flow).toBe('normal');
      expect(flows).toEqual(['paused:1500', 'normal:0', 'throttled:400', 'normal:0']);
    });

    it('forgets the flow state when the session drops', async () => {
      vi.useFakeTimers();
      const { q, flows } = queue();
      q.flowControl(FlowAction.Pause, 2_000, false);
      q.sessionLost();
      expect(q.flow).toBe('normal');
      q.flowControl(42 as FlowAction, 0, false); // an action from a newer node is ignored
      expect(q.flow).toBe('normal');
      expect(flows).toEqual(['paused:2000', 'normal:0']);
    });
  });
});

describe('SubscriptionRegistry', () => {
  const spec = { start: StartAt.Latest, lastN: 0, onGap: OnGap.FromOldest, snapshot: true, resume: true };

  function listener(types?: DeliveryClass[]) {
    const calls: string[] = [];
    const l: TopicListener = {
      types,
      onActive: () => void calls.push('active'),
      onEvent: (e) => void calls.push(`event:${e.event.seq}`),
      onSnapshot: (es) => void calls.push(`snapshot:${es.length}`),
      onGap: () => void calls.push('gap'),
      onResync: () => void calls.push('resync'),
      onFailed: (e) => void calls.push(`failed:${e.codeName}`),
      onEnded: (e) => void calls.push(`ended:${e.codeName}`),
    };
    return { l, calls };
  }

  it('builds resume bodies from the received or stored cursor', async () => {
    const store = memoryCursorStore();
    await store.set('chat/a', { epoch: 5n, seq: 9n });
    const r = new SubscriptionRegistry({ cursorStore: store, logger: silentLogger, onChange: () => {} });
    const e = r.add('chat/a', spec, listener().l);
    await e.loading;
    expect(e.subscribeBody()).toMatchObject({ start: StartAt.After, cursor: { epoch: 5n, seq: 9n } });
    const e2 = r.add('chat/b', { ...spec, resume: false }, listener().l);
    await e2.loading;
    expect(e2.subscribeBody()).toMatchObject({ start: StartAt.Latest });
  });

  it('recovers from InvalidCursor once by dropping the cursor', async () => {
    const store = memoryCursorStore();
    await store.set('chat/a', { epoch: 5n, seq: 9n });
    const r = new SubscriptionRegistry({ cursorStore: store, logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    const e = r.add('chat/a', spec, l);
    await e.loading;
    expect(r.onSubscribeError(e, new RealtimeError(Code.InvalidCursor))).toBe(true);
    expect(e.subscribeBody()).toMatchObject({ start: StartAt.Latest });
    expect(r.onSubscribeError(e, new RealtimeError(Code.Forbidden))).toBe(false);
    await e.chain;
    expect(calls).toEqual(['failed:Forbidden']);
  });

  it('fails explicitly on inbound overflow and releases queued work behind a blocked callback', async () => {
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    l.onEvent = () => blocked;
    const e = r.add('chat/overflow', spec, l);
    const deliver = (seq: bigint) => ({ topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, 1n, seq, 'x')] });
    r.onDeliver(e, deliver(1n));
    await Promise.resolve();
    for (let i = 2; i <= 4200; i++) r.onDeliver(e, deliver(BigInt(i)));
    expect(calls).toContain('failed:QueueFull');
    expect(r.entries()).toHaveLength(0);
    expect(r.inboundCount).toBe(1);
    release();
    await e.chain;
    expect(r.inboundCount).toBe(0);
    expect(r.inboundBytes).toBe(0);
    expect(e.processed).toBeUndefined();
  });

  it('releases state bytes on overwrite, tombstone and terminal close', async () => {
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const e = r.add('chat/state', spec, listener().l);
    const deliver = (payload: string, tombstone = false) => r.onDeliver(e, {
      topicId: 1n, delivery: DeliveryClass.LastValue, replayed: false,
      events: [event(1n, 1n, 0n, payload, { key: 'a', tombstone })],
    });
    deliver('abc');
    const before = r.retainedStateBytes;
    expect(before).toBeGreaterThan(0);
    deliver('abc');
    expect(r.retainedStateBytes).toBe(before);
    deliver('', true);
    expect(r.retainedStateBytes).toBe(0);
    deliver('xyz');
    r.close(new RealtimeError(Code.ClientClosed));
    expect(r.retainedStateBytes).toBe(0);
    await e.chain;
  });

  it('isolates a healthy topic from a slow topic backlog', async () => {
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const slow = listener(), fast = listener();
    slow.l.onEvent = () => gate;
    const a = r.add('chat/a', spec, slow.l), b = r.add('chat/b', spec, fast.l);
    const frame = (id: bigint, n: number) => ({ topicId: id, delivery: DeliveryClass.Durable, replayed: false, events: [event(id, 1n, BigInt(n), 'x')] });
    for (let n = 1; n <= 4095; n++) r.onDeliver(a, frame(1n, n));
    r.onDeliver(b, frame(2n, 1)); r.onDeliver(b, frame(2n, 2));
    await b.chain;
    expect(fast.calls).toEqual(['event:1', 'event:2']);
    r.onDeliver(a, frame(1n, 4096)); r.onDeliver(a, frame(1n, 4097));
    expect(slow.calls).toContain('failed:QueueFull');
    expect(r.get('chat/b')).toBe(b);
    release();
    await a.chain;
  });

  it('drains accepted events before server termination', async () => {
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    const e = r.add('chat/drain', spec, l);
    r.onDeliver(e, { topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, 1n, 1n, 'one'), event(1n, 1n, 2n, 'two'), event(1n, 1n, 3n, 'three')] });
    r.onSubEnded(e, Code.Forbidden, 'ended');
    await e.chain;
    expect(calls).toEqual(['event:1', 'event:2', 'event:3', 'ended:Forbidden']);
    expect(e.processed).toEqual({ epoch: 1n, seq: 3n });
  });

  it('resumes after what a from-latest gap skipped, so a drop right after it loses nothing', async () => {
    const latest = { epoch: 2n, seq: 4n };
    const gap = { topicId: 1n, reason: GapReason.EpochLost, oldest: { epoch: 2n, seq: 1n }, latest, resumed: true };
    const seen = { topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, 1n, 1n, 'one')] };
    for (const [onGap, cursor] of [[OnGap.FromLatest, latest], [OnGap.FromOldest, { epoch: 1n, seq: 1n }]] as const) {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const { l, calls } = listener();
      const e = r.add('chat/skip', { ...spec, onGap }, l);
      e.subscribeBody();
      r.onDeliver(e, seen);
      expect(r.onGap(e, gap)).toBe(true);
      r.sessionLost();
      // With from-oldest the events up to `latest` follow the gap: they are not skipped.
      expect(e.subscribeBody()).toMatchObject({ start: StartAt.After, cursor });
      r.onDeliver(e, { ...seen, events: [event(1n, 2n, 5n, 'five')] });
      await e.chain;
      expect(calls).toEqual(['event:1', 'gap', 'event:5']);
    }
  });

  it('asks for everything after a from-latest gap that found the new epoch empty, and reports it once while it stays empty', async () => {
    const seen = { topicId: 1n, delivery: DeliveryClass.Durable, replayed: false };
    const at = { epoch: 1n, seq: 1n };
    const lost = { topicId: 1n, reason: GapReason.EpochLost, requested: at, resumed: true };
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    const e = r.add('chat/empty', { ...spec, onGap: OnGap.FromLatest }, l);
    r.onDeliver(e, { ...seen, events: [event(1n, 1n, 1n, 'one')] });
    e.subscribeBody();
    r.onGap(e, lost);
    // Still empty at the next session, then two events, then another crash.
    r.sessionLost();
    expect(e.subscribeBody()).toMatchObject({ start: StartAt.After, cursor: at, onGap: OnGap.FromOldest });
    r.onGap(e, lost);
    r.sessionLost();
    expect(e.subscribeBody()).toMatchObject({ start: StartAt.After, cursor: at, onGap: OnGap.FromOldest });
    r.onGap(e, { ...lost, oldest: { epoch: 2n, seq: 1n }, latest: { epoch: 2n, seq: 2n } });
    r.onDeliver(e, { ...seen, events: [event(1n, 2n, 1n, 'b1'), event(1n, 2n, 2n, 'b2')] });
    r.onGap(e, { ...lost, requested: { epoch: 2n, seq: 2n }, oldest: { epoch: 3n, seq: 1n }, latest: { epoch: 3n, seq: 1n } });
    r.onDeliver(e, { ...seen, events: [event(1n, 3n, 1n, 'c1')] });
    await e.chain;
    expect(calls.filter((c) => c !== 'resync')).toEqual(['event:1', 'gap', 'gap', 'event:1', 'event:2', 'gap', 'event:1']);
    // From here on its own policy applies again.
    r.sessionLost();
    expect(e.subscribeBody()).toMatchObject({ start: StartAt.After, cursor: { epoch: 3n, seq: 1n }, onGap: OnGap.FromLatest });
  });

  it('reports the gap again when events of the new epoch expired meanwhile', async () => {
    const at = { epoch: 1n, seq: 1n };
    const lost = { topicId: 1n, reason: GapReason.EpochLost, requested: at, resumed: true };
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    const e = r.add('chat/late', { ...spec, onGap: OnGap.FromLatest }, l);
    r.onDeliver(e, { topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, 1n, 1n, 'one')] });
    e.subscribeBody();
    r.onGap(e, lost);
    r.sessionLost();
    e.subscribeBody();
    r.onGap(e, { ...lost, oldest: { epoch: 2n, seq: 7n }, latest: { epoch: 2n, seq: 7n } });
    r.onDeliver(e, { topicId: 1n, delivery: DeliveryClass.Durable, replayed: true, events: [event(1n, 2n, 7n, 'b7')] });
    await e.chain;
    expect(calls.filter((c) => c !== 'resync')).toEqual(['event:1', 'gap', 'gap', 'event:7']);
  });

  it('saves what a from-latest gap skipped once the gap was handled, so a reload does not repeat it', async () => {
    const latest = { epoch: 2n, seq: 4n };
    for (const [onGap, saved] of [[OnGap.FromLatest, latest], [OnGap.FromOldest, { epoch: 1n, seq: 1n }]] as const) {
      const store = memoryCursorStore();
      const r = new SubscriptionRegistry({ cursorStore: store, logger: silentLogger, onChange: () => {} });
      let duringGap: unknown;
      const l = { ...listener().l, onGap: async () => { duringGap = await store.get('chat/skip'); } };
      const e = r.add('chat/skip', { ...spec, onGap }, l);
      await e.loading;
      e.subscribeBody();
      r.onDeliver(e, { topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, 1n, 1n, 'one')] });
      r.onGap(e, { topicId: 1n, reason: GapReason.EpochLost, oldest: { epoch: 2n, seq: 1n }, latest, resumed: true });
      await e.chain;
      expect(duringGap).toEqual({ epoch: 1n, seq: 1n });
      expect(await store.get('chat/skip')).toEqual(saved);
    }
  });

  it('reports the gap again after a reload when saving that it was handled failed', async () => {
    const at = { epoch: 1n, seq: 1n };
    const raw = memoryStore();
    let full = false;
    const store = () => {
      const s = new ScopedStore({ ...raw, set: (k, v) => { if (full) throw new Error('quota'); return raw.set(k, v); } }, silentLogger);
      s.setScope('fw/s/u/');
      return s.cursors();
    };
    const load = async () => {
      const r = new SubscriptionRegistry({ cursorStore: store(), logger: silentLogger, onChange: () => {} });
      const { l, calls } = listener();
      const e = r.add('chat/full', { ...spec, onGap: OnGap.FromLatest }, l);
      await e.loading;
      return { r, e, calls, asked: e.subscribeBody() };
    };
    const first = await load();
    first.r.onDeliver(first.e, { topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, 1n, 1n, 'one')] });
    await first.e.chain;
    full = true;
    first.r.onGap(first.e, { topicId: 1n, reason: GapReason.EpochLost, requested: at, resumed: true });
    await first.e.chain;
    // The record is as it was: nothing half saved.
    expect(await raw.get('fw/s/u/c/chat%2Ffull')).toBe('1:1');
    const second = await load();
    expect(second.asked).toMatchObject({ start: StartAt.After, cursor: at, onGap: OnGap.FromLatest });
    second.r.onGap(second.e, { topicId: 1n, reason: GapReason.EpochLost, requested: at, oldest: { epoch: 2n, seq: 1n }, latest: { epoch: 2n, seq: 2n }, resumed: true });
    await second.e.chain;
    expect(second.calls).toEqual(['gap']);
  });

  describe('a subscriber that lost its connection before its first event', () => {
    const at = { epoch: 3n, seq: 10n };
    const STREAM = [DeliveryClass.Durable];
    const KV = [DeliveryClass.LastValue];
    const ack = (over: Partial<SubAck> = {}): SubAck => ({ topicId: 1n, delivery: DeliveryClass.Durable, deliveries: STREAM, catchingUp: false, snapshotFollows: false, latest: at, epoch: at.epoch, ...over });
    /** Subscribes, gets `acked`, loses the session: what it asks for next. */
    const after = (acked: SubAck, start: Partial<SubscribeSpec> = {}, types?: DeliveryClass[]) => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const e = r.add('chat/quiet', { ...spec, ...start }, listener(types).l);
      e.subscribeBody();
      r.onSubAck(e, acked);
      const { pollCursor } = e;
      r.sessionLost();
      return { r, e, pollCursor, body: e.subscribeBody() };
    };

    it('continues from where it joined, whatever it started from', () => {
      const start = { epoch: 3n, seq: 0n };
      for (const from of [{ start: StartAt.Latest }, { start: StartAt.Oldest }, { start: StartAt.LastN, lastN: 5 }]) {
        expect(after(ack(), from)).toMatchObject({ pollCursor: at, body: { start: StartAt.After, cursor: at } });
        // The topic was empty: the start of its epoch is the position, or all it holds by now if that has no name.
        expect(after(ack({ latest: undefined }), from)).toMatchObject({ pollCursor: start, body: { start: StartAt.After, cursor: start } });
        for (const epoch of [undefined, 0n]) {
          const { pollCursor, body } = after(ack({ latest: undefined, epoch }), from);
          expect(pollCursor).toBeUndefined();
          expect(body).toMatchObject({ start: StartAt.Oldest, cursor: undefined });
        }
      }
    });

    it('keeps the first position over the sessions that follow, and drops it for a received event', () => {
      const { r, e } = after(ack());
      r.onSubAck(e, ack({ latest: { epoch: 3n, seq: 12n }, catchingUp: true }));
      r.sessionLost();
      expect(e.subscribeBody()).toMatchObject({ cursor: at });
      r.onSubAck(e, ack({ latest: { epoch: 3n, seq: 12n }, catchingUp: true }));
      r.onDeliver(e, { topicId: 1n, delivery: DeliveryClass.Durable, replayed: true, events: [event(1n, 3n, 11n, 'x')] });
      r.sessionLost();
      expect(e.subscribeBody()).toMatchObject({ cursor: { seq: 11n } });
    });

    it('starts over when a replay was on its way, or for what has no stream position', () => {
      expect(after(ack({ catchingUp: true }), { start: StartAt.Oldest }).body).toMatchObject({ start: StartAt.Oldest });
      expect(after(ack({ catchingUp: true }), { start: StartAt.LastN, lastN: 5 }).body).toMatchObject({ start: StartAt.LastN, lastN: 5 });
      expect(after(ack({ delivery: DeliveryClass.LastValue, deliveries: KV })).body).toMatchObject({ start: StartAt.Latest });
      // Reads no stream events yet: a stream listener added later starts at its own time.
      const { r, e, body } = after(ack({ deliveries: [...STREAM, ...KV] }), {}, KV);
      expect(body).toMatchObject({ start: StartAt.Latest });
      r.onSubAck(e, ack({ deliveries: [...STREAM, ...KV] }));
      r.add('chat/quiet', spec, listener(STREAM).l);
      expect(e.subscribeBody()).toMatchObject({ start: StartAt.Latest });
      const later = { epoch: 3n, seq: 20n };
      r.onSubAck(e, ack({ deliveries: [...STREAM, ...KV], latest: later }));
      r.sessionLost();
      expect(e.subscribeBody()).toMatchObject({ start: StartAt.After, cursor: later });
    });

    it('forgets the position once no listener reads stream events', () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const both = ack({ deliveries: [...STREAM, ...KV] });
      const stream = listener(STREAM).l;
      const e = r.add('chat/quiet', spec, stream);
      r.add('chat/quiet', spec, listener(KV).l);
      e.subscribeBody();
      r.onSubAck(e, both);
      r.remove(e, stream);
      r.sessionLost();
      e.subscribeBody();
      r.onSubAck(e, both);
      r.sessionLost();
      expect(e.subscribeBody()).toMatchObject({ start: StartAt.Latest });
    });

    it('starts over once when the node rejects the position', () => {
      const { r, e } = after(ack());
      expect(r.onSubscribeError(e, new RealtimeError(Code.InvalidCursor))).toBe(true);
      expect(e.subscribeBody()).toMatchObject({ start: StartAt.Latest });
    });
  });

  it('drains accepted stream work before reporting a terminal gap', async () => {
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    const e = r.add('chat/gap', { ...spec, onGap: OnGap.Fail }, l);
    r.onDeliver(e, { topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, 1n, 1n, 'one'), event(1n, 1n, 2n, 'two')] });
    expect(r.onGap(e, { topicId: 1n, reason: GapReason.EpochLost, resumed: false })).toBe(false);
    await e.chain;
    expect(calls).toEqual(['event:1', 'event:2', 'gap', 'failed:InvalidCursor']);
    expect(e.processed).toEqual({ epoch: 1n, seq: 2n });
  });

  it('applies large presence snapshot chunks without consuming ordinary queue slots', async () => {
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    const e = r.add('$presence/chat', spec, l);
    for (let chunk = 0; chunk < 5; chunk++) r.onSnapshot(e, { topicId: 1n, snapshotId: 1n, chunk, lastChunk: chunk === 4,
      events: Array.from({ length: 1000 }, (_, i) => event(1n, 1n, 0n, 'x', { delivery: DeliveryClass.LastValue, key: String(chunk * 1000 + i) })) });
    await e.chain;
    expect(calls).toEqual(['snapshot:5000']);
    expect(r.currentValues(e)).toHaveLength(5000);
    expect(r.inboundCount).toBe(0);
  });

  it('runs callbacks in order and dedups by cursor across epochs', async () => {
    const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
    const { l, calls } = listener();
    const e = r.add('chat/a', spec, l);
    r.onSubAck(e, { topicId: 1n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    const d = (epoch: bigint, ...seqs: bigint[]) => ({
      topicId: 1n,
      delivery: DeliveryClass.Durable,
      replayed: false,
      events: seqs.map((s) => event(1n, epoch, s, 'x')),
    });
    r.onDeliver(e, d(1n, 1n, 2n));
    r.onDeliver(e, d(1n, 2n, 3n));
    r.onDeliver(e, d(2n, 1n));
    await e.chain;
    expect(calls).toEqual(['active', 'event:1', 'event:2', 'event:3', 'event:1']);
    expect(e.processed).toEqual({ epoch: 2n, seq: 1n });
  });

  describe('events of several types in one topic (ADR-001)', () => {
    const { Durable: S, LastValue: KV, Ephemeral: SIG } = DeliveryClass;
    const deliver = (...events: ReturnType<typeof event>[]) => ({ topicId: 1n, delivery: DeliveryClass.Unspecified, replayed: false, events });

    it('takes the event\'s own type, scopes kv keys by event name and skips unnumbered events in dedup', async () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const { l, calls } = listener();
      const e = r.add('chat/a', spec, l);
      r.onSubAck(e, { topicId: 1n, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows: false, deliveries: [S, KV, SIG] });
      r.onDeliver(
        e,
        deliver(
          event(1n, 1n, 1n, 'hi', { delivery: S, name: 'message' }),
          event(1n, 0n, 0n, '{}', { delivery: KV, name: 'read', key: 'user:7' }),
          event(1n, 0n, 0n, '{}', { delivery: KV, name: 'location', key: 'user:7' }),
          event(1n, 0n, 0n, '{}', { delivery: SIG, name: 'typing', publisher: 'user:8' }),
          event(1n, 0n, 0n, '{}', { delivery: SIG, name: 'typing', publisher: 'user:8' }),
          event(1n, 1n, 2n, 'again', { delivery: S, name: 'message' }),
        ),
      );
      await e.chain;
      expect(calls).toEqual(['active', 'event:1', 'event:0', 'event:0', 'event:0', 'event:0', 'event:2']);
      expect(e.received).toEqual({ epoch: 1n, seq: 2n });
      expect(e.processed).toEqual({ epoch: 1n, seq: 2n });
      expect([...e.kv.keys()].sort()).toEqual(['location', 'read']);
      expect(e.kv.get('read')!.has('user:7')).toBe(true);
      expect(e.signals.get('typing')!.size).toBe(1);
      r.onDeliver(e, deliver(event(1n, 0n, 0n, '', { delivery: KV, name: 'read', key: 'user:7', tombstone: true })));
      expect(e.kv.has('read')).toBe(false);
      expect(e.kv.get('location')!.has('user:7')).toBe(true);
    });

    it('falls back to the frame and topic class for nodes before mixed delivery support', async () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const types: number[] = [];
      const l: TopicListener = { ...listener().l, onEvent: (d) => void types.push(d.delivery) };
      const e = r.add('fleet/1', spec, l);
      r.onSubAck(e, { topicId: 1n, delivery: KV, catchingUp: false, snapshotFollows: false, deliveries: [] });
      r.onDeliver(e, { ...deliver(event(1n, 1n, 1n, '{}', { key: 'car-1' })), delivery: KV });
      await e.chain;
      expect(types).toEqual([KV]);
      expect(e.kv.get('')!.has('car-1')).toBe(true);
      expect(e.processed).toBeUndefined(); // state topics on old nodes resume from snapshots
    });

    it('asks the wire for the union of every listener\'s types and filters each listener locally', async () => {
      let changes = 0;
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => changes++ });
      const inbox = listener([S]);
      const e = r.add('chat/a', spec, inbox.l);
      await e.loading;
      expect(e.subscribeBody().types).toEqual([S]);
      r.onSubAck(e, { topicId: 1n, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows: false, deliveries: [S, SIG] });
      const room = listener();
      const before = changes;
      r.add('chat/a', spec, room.l);
      expect(e.retype).toBe(true);
      expect(changes).toBe(before + 1);
      expect(e.subscribeBody().types).toEqual([]);
      expect(e.retype).toBe(false);
      r.onDeliver(
        e,
        deliver(event(1n, 1n, 1n, 'hi', { delivery: S, name: 'message' }), event(1n, 0n, 0n, '{}', { delivery: SIG, name: 'typing' })),
      );
      await e.chain;
      expect(inbox.calls).toEqual(['active', 'event:1']);
      expect(room.calls).toEqual(['active', 'snapshot:0', 'event:1', 'event:0']);
    });

    it('does not resubscribe when the wire already carries the newcomer\'s types', async () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const e = r.add('chat/a', spec, listener().l);
      await e.loading;
      e.subscribeBody();
      r.onSubAck(e, { topicId: 1n, delivery: S, catchingUp: false, snapshotFollows: false, deliveries: [] });
      r.add('chat/a', spec, listener([S]).l);
      expect(e.retype).toBe(false);
    });
  });

  describe('snapshots of state-only topics', () => {
    const { Durable: S, Ephemeral: SIG, LastValue: KV } = DeliveryClass;
    const OLD = 11n;
    const NEW = 22n;
    const snap = (events: ReturnType<typeof event>[], fence?: { epoch: bigint; seq: bigint }) => ({
      topicId: 1n,
      snapshotId: 1n,
      chunk: 0,
      lastChunk: true,
      fence,
      events,
    });

    it('takes the cursor of a snapshot, even one behind the stored cursor', async () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const e = r.add('$online/bob', spec, listener().l);
      r.onSubAck(e, { topicId: 1n, delivery: SIG, catchingUp: false, snapshotFollows: true, deliveries: [SIG] });
      r.onSnapshot(e, snap([event(1n, OLD, 5n, 'on', { delivery: SIG })]));
      expect(e.received).toEqual({ epoch: OLD, seq: 5n });
      r.onSnapshot(e, snap([event(1n, NEW, 1n, 'on', { delivery: SIG })]));
      expect(e.received).toEqual({ epoch: NEW, seq: 1n });
      r.onSnapshot(e, snap([], { epoch: NEW, seq: 3n }));
      expect(e.received).toEqual({ epoch: NEW, seq: 3n });
    });

    it('clears the cursor on a snapshot without one, so the topic polls as empty', async () => {
      const store = memoryCursorStore();
      await store.set('$online/bob', { epoch: OLD, seq: 4n });
      const r = new SubscriptionRegistry({ cursorStore: store, logger: silentLogger, onChange: () => {} });
      const e = r.add('$online/bob', spec, listener().l);
      await e.loading;
      expect(e.resumeCursor).toEqual({ epoch: OLD, seq: 4n });
      r.onSubAck(e, { topicId: 1n, delivery: SIG, catchingUp: false, snapshotFollows: true, deliveries: [SIG] });
      r.onSnapshot(e, snap([event(1n, OLD, 5n, 'on', { delivery: SIG })]));
      await e.chain;
      expect(await store.get('$online/bob')).toEqual({ epoch: OLD, seq: 5n });
      // The node restarted: a fresh, empty $online with no position.
      r.onSnapshot(e, snap([]));
      await e.chain;
      expect(e.received).toBeUndefined();
      expect(e.resumeCursor).toBeUndefined();
      expect(e.processed).toBeUndefined();
      expect(await store.get('$online/bob')).toBeUndefined();
      expect(e.subscribeBody()).toMatchObject({ start: StartAt.Latest });
      expect(e.subscribeBody().cursor).toBeUndefined();
    });

    it('drops every old position on an empty snapshot: cursor, stored cursor, state version, processed and hinted', async () => {
      const store = memoryCursorStore();
      await store.set('$online/bob', { epoch: OLD, seq: 4n });
      const r = new SubscriptionRegistry({ cursorStore: store, logger: silentLogger, onChange: () => {} });
      const e = r.add('$online/bob', spec, listener().l);
      await e.loading;
      // The old node: a cursor, a latest, a state version from SubAck and from the event.
      r.onSubAck(e, { topicId: 1n, delivery: SIG, catchingUp: false, snapshotFollows: true, deliveries: [SIG], latest: { epoch: OLD, seq: 5n }, stateLatest: { epoch: OLD, seq: 8n } });
      r.onSnapshot(e, snap([event(1n, OLD, 5n, 'on', { delivery: SIG, version: 9n })]));
      await e.chain;
      e.hinted = e.processed;
      expect(e.stateLatest).toEqual({ epoch: OLD, seq: 9n });
      expect(e.processed).toEqual({ epoch: OLD, seq: 5n });
      // The new node answers with no position at all.
      r.onSubAck(e, { topicId: 1n, delivery: SIG, catchingUp: false, snapshotFollows: true, deliveries: [SIG] }, true);
      r.onSnapshot(e, snap([]));
      // All gone at once, before any callback runs.
      expect(e.received).toBeUndefined();
      expect(e.stored).toBeUndefined();
      expect(e.latest).toBeUndefined();
      expect(e.stateLatest).toBeUndefined();
      expect(e.processed).toBeUndefined();
      expect(e.hinted).toBeUndefined();
      expect(r.takeCursorHints()).toEqual([]);
      await e.chain;
      expect(await store.get('$online/bob')).toBeUndefined();
      expect(e.processed).toBeUndefined();
    });

    it('does not let a callback queued before the empty snapshot write the old cursor back', async () => {
      const store = memoryCursorStore();
      const r = new SubscriptionRegistry({ cursorStore: store, logger: silentLogger, onChange: () => {} });
      let release!: () => void;
      const slow = listener().l;
      const gate = new Promise<void>((res) => (release = res));
      const e = r.add('$online/bob', spec, { ...slow, onSnapshot: () => gate });
      r.onSubAck(e, { topicId: 1n, delivery: SIG, catchingUp: false, snapshotFollows: true, deliveries: [SIG] });
      r.onSnapshot(e, snap([event(1n, OLD, 5n, 'on', { delivery: SIG })]));
      // The listener is still busy with the old snapshot when the empty one lands.
      r.onSnapshot(e, snap([]));
      release();
      await e.chain;
      expect(e.received).toBeUndefined();
      expect(e.processed).toBeUndefined();
      expect(await store.get('$online/bob')).toBeUndefined();
    });

    it('keeps the new node\'s positions from the SubAck of the same answer', async () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const e = r.add('$online/bob', spec, listener().l);
      r.onSubAck(e, { topicId: 1n, delivery: SIG, catchingUp: false, snapshotFollows: true, deliveries: [SIG], latest: { epoch: OLD, seq: 5n }, stateLatest: { epoch: OLD, seq: 9n } });
      r.onSnapshot(e, snap([event(1n, OLD, 5n, 'on', { delivery: SIG, version: 9n })]));
      r.onSubAck(e, { topicId: 1n, delivery: SIG, catchingUp: false, snapshotFollows: true, deliveries: [SIG], latest: { epoch: NEW, seq: 2n }, stateLatest: { epoch: NEW, seq: 3n } }, true);
      r.onSnapshot(e, snap([]));
      expect(e.latest).toEqual({ epoch: NEW, seq: 2n });
      expect(e.stateLatest).toEqual({ epoch: NEW, seq: 3n });
      expect(e.received).toBeUndefined();
    });

    it('treats a kv-only topic, and an old node\'s state topic, as state-only', async () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const kv = r.add('rides/1', spec, listener().l);
      r.onSubAck(kv, { topicId: 1n, delivery: KV, catchingUp: false, snapshotFollows: true, deliveries: [KV, SIG] });
      r.onSnapshot(kv, snap([event(1n, OLD, 2n, 'x', { delivery: KV, key: 'k' })]));
      r.onSnapshot(kv, snap([]));
      expect(kv.received).toBeUndefined();
      const old = r.add('rides/2', spec, listener().l);
      r.onSubAck(old, { topicId: 2n, delivery: KV, catchingUp: false, snapshotFollows: true, deliveries: [] });
      r.onSnapshot(old, { ...snap([event(2n, OLD, 2n, 'x', { key: 'k' })]), topicId: 2n });
      r.onSnapshot(old, { ...snap([]), topicId: 2n });
      expect(old.received).toBeUndefined();
    });

    it('keeps the stream cursor of a topic with stream events when its state snapshot is empty', async () => {
      const r = new SubscriptionRegistry({ cursorStore: memoryCursorStore(), logger: silentLogger, onChange: () => {} });
      const e = r.add('rooms/1', spec, listener().l);
      r.onSubAck(e, { topicId: 1n, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows: true, deliveries: [S, KV, SIG] });
      r.onDeliver(e, { topicId: 1n, delivery: DeliveryClass.Unspecified, replayed: false, events: [event(1n, OLD, 7n, 'hi', { delivery: S })] });
      r.onSnapshot(e, snap([]));
      expect(e.received).toEqual({ epoch: OLD, seq: 7n });
    });
  });
});
