import { afterEach, describe, expect, it, vi } from 'vitest';

import { Code, Folkways, type Message, Realtime, RealtimeError, type RealtimeOptions, defineTopic, formatCursor, memoryStore, parseCursor } from '../src';
import { AckMode, ContentType, DEFAULT_LIMITS, DeliveryClass, FlowAction, GapReason, OnGap, StartAt, type ServerFrame, type SubscribeBody, type WireEvent } from '../src/transport/wire/model';
import { TransportError } from '../src/transport/types';
import { type FakeConn, FakeRequestTransport, FakeStreamTransport, until } from './support/fake-transport';
import { encodeServerPacket, event } from './support/server-codec';
import { DEV_SEGMENT, mintToken } from './support/token';

const EPOCH = 1879046969544933376n;
const clients: Realtime[] = [];

/** A client that starts connecting at once, like an app calling connect() without awaiting it. */
function client(fake: FakeStreamTransport, opts: Partial<RealtimeOptions> = {}): Realtime {
  const c = new Realtime({
    endpoints: { websocket: 'ws://fake/v1/ws' },
    transports: ['websocket'],
    token: mintToken('alice'),
    reconnect: { initialDelayMs: 1, maxDelayMs: 5 },
    connectTimeoutMs: 0,
    transportOverrides: { stream: fake },
    ...opts,
  });
  c.connect().catch(() => {});
  clients.push(c);
  return c;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe('WebSocket session resume', () => {
  const ticket = Uint8Array.of(19, 211, 47, 108);
  const sessionId = { hi: 13n, lo: 57n };
  const ack = (topicId: bigint) => ({
    type: 'subAck', topicId, delivery: DeliveryClass.Durable, deliveries: [], catchingUp: false, snapshotFollows: false,
  } as const);
  const deliver = (topicId: bigint, ...seqs: bigint[]): ServerFrame => ({
    corr: 0n, msg: { type: 'deliver', topicId, delivery: DeliveryClass.Durable, replayed: true,
      events: seqs.map(seq => event(topicId, EPOCH, seq, String(seq))) },
  });

  it('batches named subscriptions and cursors, remaps ids, rotates credentials and accepts full authentication', async () => {
    const fake = new FakeStreamTransport();
    const log = vi.fn();
    const store = memoryStore();
    const writes = vi.spyOn(store, 'set');
    const c = client(fake, { store, logger: { debug: log, info: log, warn: log, error: log } });
    const reconnected = vi.fn();
    const errors = vi.fn();
    c.connection.on('reconnected', reconnected);
    c.connection.on('error', errors);
    const a = await fake.nextConn();
    await a.welcome({ resumeToken: ticket, sessionId });
    await c.connect();
    const seen: string[] = [];
    const ids: (string | null)[] = [];
    const room = c.topic<{ '': string }>('chat/one').subscribe(m => { seen.push(m.data); ids.push(c.connection.sessionId); });
    const other = c.topic('chat/two').subscribe();
    a.reply((await a.next('subscribe')).corr, ack(1n));
    a.reply((await a.next('subscribe')).corr, ack(2n));
    await Promise.all([room.ready, other.ready]);
    a.push(deliver(1n, 1n));
    await until(() => seen.length === 1);
    a.serverClose(Code.Draining, 'draining', 1);
    const b = await fake.nextConn();
    const hello = await b.next('hello');
    expect(hello.msg.hello).toMatchObject({ resumeToken: ticket, resumeSession: sessionId });
    const s1 = await b.next('subscribe'), s2 = await b.next('subscribe');
    expect(b.packets).toBe(1);
    expect(s1.msg.subscribe).toMatchObject({ topic: { name: 'chat/one' }, start: StartAt.After, cursor: { epoch: EPOCH, seq: 1n } });
    expect(s2.msg.subscribe.topic).toEqual({ name: 'chat/two' });
    const nextId = { hi: 41n, lo: 17n }, nextTicket = Uint8Array.of(47);
    b.push(
      { corr: hello.corr, msg: { type: 'welcome', protoMinor: 0, server: 'b', serverTimeMs: Date.now(),
        sessionId: nextId, resumed: true, resumeToken: nextTicket, expiresAtMs: Date.now() + 600_000,
        identity: 'alice', anonymous: false, limits: DEFAULT_LIMITS, features: [], capabilities: [], segmentId: '', environment: '' } },
      { corr: s1.corr, msg: ack(2n) }, { corr: s2.corr, msg: ack(1n) }, deliver(2n, 1n, 2n, 3n),
    );
    await until(() => seen.length === 3);
    expect(seen).toEqual(['1', '2', '3']);
    expect(ids.slice(1)).toEqual([c.session!.id, c.session!.id]);
    expect(reconnected.mock.calls).toEqual([[{ resumed: true, sessionId: c.session!.id }]]);
    expect(c.connection.getSnapshot()).toMatchObject({ resumed: true, sessionId: c.session!.id });
    b.drop();
    const d = await fake.nextConn();
    const dHello = await d.welcome({ resumed: false });
    expect(dHello.msg).toMatchObject({ hello: { resumeToken: nextTicket, resumeSession: nextId } });
    await until(() => reconnected.mock.calls.length === 2);
    expect(c.connection.resumed).toBe(false);
    expect(errors).not.toHaveBeenCalled();
    d.drop();
    const e = await fake.nextConn();
    expect((await e.next('hello')).msg.hello.resumeToken).toBeUndefined();
    expect(e.sent('subscribe')).toHaveLength(2);
    // The raw vector, its string rendering and the bearer token must stay out of diagnostics and storage.
    const surfaces = JSON.stringify([log.mock.calls, writes.mock.calls, c.diagnostics(), reconnected.mock.calls],
      (_, v) => typeof v === 'bigint' ? String(v) : v);
    expect(surfaces).not.toContain(hello.msg.hello.token);
    expect(surfaces).not.toContain('resumeToken');
    expect(surfaces).not.toContain(ticket.toString());
  });

  it('retains the Hello token across Reauth and uses the renewed token at the expiry margin', async () => {
    const now = Date.now();
    let time = now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const original = mintToken('alice'), renewed = mintToken('alice', { ttlSecs: 900 });
      const fake = new FakeStreamTransport(), c = client(fake, { token: original });
      const a = await fake.nextConn();
      await a.welcome({ sessionId, resumeToken: ticket, expiresAtMs: now + 120_000 });
      await c.connect();
      const updated = c.updateToken(renewed);
      a.reply((await a.next('reauth')).corr, { type: 'opOk' });
      await updated;
      a.drop();
      const b = await fake.nextConn();
      expect((await b.welcome({ resumeToken: ticket, resumed: true, expiresAtMs: now + 120_000 })).msg)
        .toMatchObject({ hello: { token: original, resumeToken: ticket } });
      const reapplied = await b.next('reauth');
      expect(reapplied.msg.token).toBe(renewed);
      b.reply(reapplied.corr, { type: 'opOk' });
      await c.connection.whenConnected();
      expect(c.session?.expiresAt).toBe(Math.floor(now / 1000) * 1_000 + 900_000);
      time += 91_000;
      b.drop();
      const d = await fake.nextConn();
      expect((await d.next('hello')).msg.hello).toMatchObject({ token: renewed, resumeToken: undefined, resumeSession: undefined });
    } finally { clock.mockRestore(); }
  });

  it('resumes with the renewed token once the original one has expired, when the node sends a credential for it', async () => {
    const now = Date.now();
    let time = now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const original = mintToken('alice', { ttlSecs: 120 }), renewed = mintToken('alice', { ttlSecs: 900 });
      const renewedTicket = Uint8Array.of(83, 2, 9);
      const fake = new FakeStreamTransport(), c = client(fake, { token: original });
      const a = await fake.nextConn();
      await a.welcome({ sessionId, resumeToken: ticket, expiresAtMs: now + 120_000 });
      await c.connect();
      // Past the margin, the original credential is gone: the session id must not go with it.
      time += 100_000;
      const updated = c.updateToken(renewed);
      a.reply((await a.next('reauth')).corr, { type: 'opOk', resumeToken: renewedTicket });
      await updated;
      time += 30_000;
      a.drop();
      const b = await fake.nextConn();
      expect((await b.welcome({ resumed: true, expiresAtMs: now + 900_000 })).msg)
        .toMatchObject({ hello: { token: renewed, resumeToken: renewedTicket, resumeSession: sessionId } });
      await c.connection.whenConnected();
      // The connection is on the renewed token already.
      expect(b.sent('reauth')).toHaveLength(0);
      expect(c.connection.resumed).toBe(true);
    } finally { clock.mockRestore(); }
  });

  it('stops resuming with a renewed token 30 seconds before it expires', async () => {
    const now = Math.floor(Date.now() / 1000) * 1000;
    let time = now;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const renewed = mintToken('alice', { ttlSecs: 300 });
      const fake = new FakeStreamTransport(), c = client(fake);
      const a = await fake.nextConn();
      await a.welcome({ sessionId, resumeToken: ticket, expiresAtMs: now + 600_000 });
      await c.connect();
      const updated = c.updateToken(renewed);
      a.reply((await a.next('reauth')).corr, { type: 'opOk', resumeToken: Uint8Array.of(5) });
      await updated;
      time += 271_000;
      a.drop();
      const b = await fake.nextConn();
      expect((await b.next('hello')).msg.hello).toMatchObject({ token: renewed, resumeToken: undefined, resumeSession: undefined });
    } finally { clock.mockRestore(); }
  });

  it('resumes with exactly the renewed token after a renewal changed the rights or signed in', async () => {
    const narrow = mintToken('alice', { cap: [{ topic: 'chat/one', ops: ['subscribe'] }] });
    for (const [first, anonymous] of [[mintToken('alice'), false], [mintToken(''), true]] as const) {
      const renewedTicket = Uint8Array.of(64, 1);
      const fake = new FakeStreamTransport(), c = client(fake, { token: first });
      const a = await fake.nextConn();
      await a.welcome({ sessionId, resumeToken: ticket, anonymous });
      await c.connect();
      const updated = c.updateToken(narrow);
      a.reply((await a.next('reauth')).corr, { type: 'opOk', resumeToken: renewedTicket });
      await updated;
      a.drop();
      const b = await fake.nextConn();
      expect((await b.next('hello')).msg.hello).toMatchObject({ token: narrow, resumeToken: renewedTicket, resumeSession: sessionId });
    }
  });

  it('keeps the original credential when a renewal is refused', async () => {
    const original = mintToken('alice');
    const fake = new FakeStreamTransport(), c = client(fake, { token: original });
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket });
    await c.connect();
    const updated = c.updateToken(mintToken('alice', { ttlSecs: 900 }));
    a.reply((await a.next('reauth')).corr, { type: 'opError', code: Code.QuotaExceeded, message: 'no', retryAfterMs: 0, topicId: 0n });
    await expect(updated).rejects.toMatchObject({ code: Code.QuotaExceeded });
    a.drop();
    const b = await fake.nextConn();
    expect((await b.next('hello')).msg.hello).toMatchObject({ token: original, resumeToken: ticket, resumeSession: sessionId });
  });

  it('never resumes a former identity whose renewal is answered late', async () => {
    const fake = new FakeStreamTransport(), c = client(fake);
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket });
    await c.connect();
    const renewal = c.updateToken(mintToken('alice', { ttlSecs: 900 })).catch(() => {});
    const reauth = await a.next('reauth');
    const bob = mintToken('bob');
    const switched = c.updateToken(bob).catch(() => {});
    a.reply(reauth.corr, { type: 'opOk', resumeToken: Uint8Array.of(77) });
    const b = await fake.nextConn();
    expect((await b.next('hello')).msg.hello).toMatchObject({ token: bob, resumeToken: undefined, resumeSession: undefined });
    void Promise.all([renewal, switched]);
  });

  it('does not keep a renewed credential when session resume is off', async () => {
    const fake = new FakeStreamTransport(), c = client(fake, { sessionResume: false });
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket });
    await c.connect();
    const updated = c.updateToken(mintToken('alice', { ttlSecs: 900 }));
    a.reply((await a.next('reauth')).corr, { type: 'opOk', resumeToken: Uint8Array.of(77) });
    await updated;
    a.drop();
    const b = await fake.nextConn();
    expect((await b.next('hello')).msg.hello).toMatchObject({ resumeToken: undefined, resumeSession: undefined });
  });

  it.each([Code.AuthRevoked, Code.AuthInvalid, Code.AuthExpired])('refreshes once after rejected reconnect (%s)', async code => {
    const old = mintToken('alice'), fresh = mintToken('alice', { ttlSecs: 800 });
    const provider = vi.fn(({ reason }: { reason: string }) => reason === 'initial' ? old : fresh);
    const fake = new FakeStreamTransport(), c = client(fake, { token: provider });
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket });
    await c.connect();
    a.drop();
    const b = await fake.nextConn();
    const hello = await b.next('hello');
    expect(hello.msg.hello.resumeToken).toEqual(ticket);
    b.reply(hello.corr, { type: 'opError', code, retryAfterMs: 5, message: 'rejected', topicId: 0n });
    const d = await fake.nextConn();
    expect((await d.next('hello')).msg.hello).toMatchObject({ token: fresh, resumeToken: undefined });
    d.serverClose(code);
    await until(() => c.connection.state === 'failed');
    expect(provider.mock.calls.map(([ctx]) => ctx.reason)).toEqual(['initial', 'rejected']);
    expect(fake.conns).toHaveLength(3);
  });

  it('never resends a revoked token even if the provider returns it again', async () => {
    const original = mintToken('alice'), provider = vi.fn(() => original);
    const fake = new FakeStreamTransport(), c = client(fake, { token: provider });
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket });
    await c.connect();
    a.drop();
    const b = await fake.nextConn();
    await b.next('hello');
    b.serverClose(Code.AuthRevoked);
    await until(() => c.connection.state === 'failed');
    expect(provider).toHaveBeenCalledTimes(2);
    expect(fake.conns).toHaveLength(2);
  });

  it('uses a full Hello after a renewal narrowed the original rights', async () => {
    const fake = new FakeStreamTransport(), c = client(fake);
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket });
    await c.connect();
    const narrow = mintToken('alice', { cap: [{ topic: 'chat/one', ops: ['subscribe'] }] });
    const updated = c.updateToken(narrow);
    a.reply((await a.next('reauth')).corr, { type: 'opOk' });
    await updated;
    a.drop();
    const b = await fake.nextConn();
    expect((await b.next('hello')).msg.hello).toMatchObject({ token: narrow, resumeToken: undefined });
  });

  it.each([
    {
      name: 'presence visibility',
      originalClaims: { presence: true, akid: 'api-key-a' },
      renewedClaims: { presence: false, akid: 'api-key-a' },
    },
    {
      name: 'API key id',
      originalClaims: { presence: true, akid: 'api-key-a' },
      renewedClaims: { presence: true, akid: 'api-key-b' },
    },
  ])('uses a full Hello when renewal changes $name', async ({ originalClaims, renewedClaims }) => {
    const original = mintToken('alice', originalClaims);
    const renewed = mintToken('alice', renewedClaims);
    const fake = new FakeStreamTransport(), c = client(fake, { token: original });
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket });
    await c.connect();
    const updated = c.updateToken(renewed);
    a.reply((await a.next('reauth')).corr, { type: 'opOk' });
    await updated;
    a.drop();
    const b = await fake.nextConn();
    const hello = (await b.next('hello')).msg.hello;
    expect(hello.token).toBe(renewed);
    expect(hello.resumeToken).toBeUndefined();
    expect(hello.resumeSession).toBeUndefined();
  });

  it('honours a subscription retry hint despite unrelated registry changes', async () => {
    vi.useFakeTimers();
    const rng = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const fake = new FakeStreamTransport(), c = client(fake);
      const a = await fake.nextConn();
      await a.welcome();
      await c.connect();
      const first = c.topic('chat/one').subscribe();
      const rejected = await a.next('subscribe');
      a.reply(rejected.corr, { type: 'opError', code: Code.RateLimited, retryAfterMs: 2_000, message: 'slow down', topicId: 0n });
      const other = c.topic('chat/two').subscribe();
      a.reply((await a.next('subscribe')).corr, ack(2n));
      await other.ready;
      await vi.advanceTimersByTimeAsync(2_499);
      expect(a.sent('subscribe')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      const retry = await a.next('subscribe');
      expect(retry.msg.subscribe.topic).toEqual({ name: 'chat/one' });
      a.reply(retry.corr, ack(1n));
      await first.ready;
    } finally { rng.mockRestore(); vi.useRealTimers(); }
  });

  it('grows per-topic subscription backoff and resets it after SubAck', async () => {
    vi.useFakeTimers();
    const rng = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const fake = new FakeStreamTransport(), c = client(fake);
      const a = await fake.nextConn();
      await a.welcome();
      await c.connect();
      const room = c.topic('chat/one');
      const first = room.subscribe({ types: ['stream'] });
      const reject = (corr: bigint, retryAfterMs = 0) => a.reply(corr, {
        type: 'opError',
        code: Code.RateLimited,
        retryAfterMs,
        message: 'slow down',
        topicId: 0n,
      });
      const waitForRetry = async (delayMs: number, currentCount: number) => {
        await vi.advanceTimersByTimeAsync(delayMs - 1);
        expect(a.sent('subscribe')).toHaveLength(currentCount);
        await vi.advanceTimersByTimeAsync(1);
        return a.next('subscribe');
      };

      let request = await a.next('subscribe');
      reject(request.corr, 2_000);
      request = await waitForRetry(2_500, 1);
      reject(request.corr);
      request = await waitForRetry(2_000, 2);
      reject(request.corr);
      request = await waitForRetry(3_000, 3);
      a.reply(request.corr, ack(1n));
      await first.ready;

      // Widening the filter forces a new Subscribe on the same TopicEntry.
      const second = room.subscribe({ types: ['kv'] });
      const unsubscribe = await a.next('unsubscribe');
      const retype = await a.next('subscribe');
      a.reply(unsubscribe.corr, { type: 'opOk' });
      reject(retype.corr);
      const retry = await waitForRetry(1_500, 5);
      a.reply(retry.corr, ack(1n));
      await second.ready;
    } finally { rng.mockRestore(); vi.useRealTimers(); }
  });

  it.each([
    { random: 0, delayMs: 12_000 },
    { random: 0.999, delayMs: 17_994 },
  ])('jitters the idle probe interval by ±20% ($delayMs ms)', async ({ random, delayMs }) => {
    vi.useFakeTimers();
    const rng = vi.spyOn(Math, 'random').mockReturnValue(random);
    try {
      const fake = new FakeStreamTransport(), c = client(fake);
      const a = await fake.nextConn();
      await a.welcome();
      await c.connect();
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(a.sent('ping')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(a.sent('ping')).toHaveLength(1);
    } finally { rng.mockRestore(); vi.useRealTimers(); }
  });

  it('sends two unanswered probes and starts failover at about 25 seconds of silence', async () => {
    vi.useFakeTimers();
    const rng = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const fake = new FakeStreamTransport(), c = client(fake);
      const a = await fake.nextConn();
      await a.welcome();
      await c.connect();
      await vi.advanceTimersByTimeAsync(14_999);
      expect(a.sent('ping')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(a.sent('ping')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(a.sent('ping')).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(a.closed).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(a.closed).toBe(true);
    } finally { rng.mockRestore(); vi.useRealTimers(); }
  });

  it('keeps the backoff across short-lived connections and resets it after 60 seconds', async () => {
    vi.useFakeTimers();
    const rng = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const fake = new FakeStreamTransport(), c = client(fake, { reconnect: { initialDelayMs: 100, maxDelayMs: 1000 }, pingIntervalMs: 120_000 });
      const open = async () => {
        const conn = await fake.nextConn();
        await conn.welcome({ limits: { heartbeatMs: 120_000 } });
        await c.connection.whenConnected();
        return conn;
      };
      (await open()).drop();
      await vi.advanceTimersByTimeAsync(49);
      expect(fake.conns).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      (await open()).drop();
      await vi.advanceTimersByTimeAsync(99);
      expect(fake.conns).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1);
      const stable = await open();
      await vi.advanceTimersByTimeAsync(60_000);
      stable.drop();
      await vi.advanceTimersByTimeAsync(50);
      expect(fake.conns).toHaveLength(4);
    } finally { rng.mockRestore(); vi.useRealTimers(); }
  });

  it('resubscribes without a ticket when resume is disabled and respects packet limits', async () => {
    const fake = new FakeStreamTransport(), c = client(fake, { sessionResume: false });
    const a = await fake.nextConn();
    await a.welcome({ sessionId, resumeToken: ticket, limits: { maxFramesPerPacket: 2 } });
    await c.connect();
    const subs = [c.topic('chat/1').subscribe(), c.topic('chat/2').subscribe()];
    for (const id of [1n, 2n]) a.reply((await a.next('subscribe')).corr, ack(id));
    await Promise.all(subs.map(s => s.ready));
    a.drop();
    const b = await fake.nextConn();
    await b.next('subscribe');
    expect(b.received.map(f => f.msg.type)).toEqual(['hello', 'subscribe']);
    expect(b.packets).toBe(1);
    expect((await b.welcome()).msg).toMatchObject({ hello: { resumeToken: undefined } });
    await b.next('subscribe');
    expect(b.sent('subscribe')).toHaveLength(2);
  });
});

describe('connection', () => {
  it('sends Hello first, with the token and client name, and connects on Welcome', async () => {
    const fake = new FakeStreamTransport();
    const token = mintToken('alice');
    const c = client(fake, { token, clientName: 'test-app/1.0' });
    const conn = await fake.nextConn();
    const hello = await conn.welcome({ identity: 'alice' });
    expect(conn.received[0]).toBe(hello);
    expect(hello.corr).not.toBe(0n);
    expect(hello.msg).toMatchObject({ type: 'hello', hello: { token, client: 'test-app/1.0' } });
    await c.connect();
    expect(c.connection.state).toBe('connected');
    expect(c.connection.transport).toBe('websocket');
    expect(c.session?.identity).toBe('alice');
  });

  it('sends the device label in Hello', async () => {
    const fake = new FakeStreamTransport();
    client(fake, { device: 'web-chrome' });
    const hello = await (await fake.nextConn()).welcome();
    expect(hello.msg).toMatchObject({ type: 'hello', hello: { device: 'web-chrome' } });
  });

  it('does not reconnect after Replaced (a newer connection took over)', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    conn.serverClose(Code.Replaced, 'replaced by a newer connection');
    await until(() => c.connection.state === 'failed');
    expect(c.connection.error?.code).toBe(Code.Replaced);
    expect(fake.conns).toHaveLength(1);
  });

  it('rejects a revoked handshake without refreshing or reconnecting', async () => {
    const fake = new FakeStreamTransport();
    const provider = vi.fn(() => mintToken('alice'));
    const c = client(fake, { token: provider });
    const conn = await fake.nextConn();
    await conn.next('hello');
    const failure = expect(c.connect()).rejects.toMatchObject({ code: Code.AuthRevoked, message: 'AuthRevoked: revoked' });
    conn.serverClose(Code.AuthRevoked, 'revoked');
    await failure;
    expect(c.connection.state).toBe('failed');
    await expect(c.connect()).rejects.toMatchObject({ code: Code.AuthRevoked });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(fake.conns).toHaveLength(1);
  });

  it('rejects in-flight publishes and requires an explicit new token after revocation', async () => {
    const fake = new FakeStreamTransport();
    const token = mintToken('alice');
    const c = client(fake, { token });
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const pending = expect(c.topic('chat/lobby').publish('message', 'hi')).rejects.toMatchObject({ code: Code.AuthRevoked });
    await conn.next('publish');
    conn.serverClose(Code.AuthRevoked, 'revoked');
    await pending;
    await until(() => c.connection.state === 'failed');
    await expect(c.updateToken(token)).rejects.toMatchObject({ code: Code.AuthRevoked });
    await expect(c.connect()).rejects.toMatchObject({ code: Code.AuthRevoked });
    expect(fake.conns).toHaveLength(1);
    await c.updateToken(mintToken('alice', { ttlSecs: 900 }));
    const connected = c.connect();
    const next = await fake.nextConn();
    await next.welcome();
    await connected;
    expect(c.connection.state).toBe('connected');
  });

  it('preserves revocation when explicit reauthentication is rejected', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const failed = expect(c.updateToken(mintToken('alice', { ttlSecs: 900 }))).rejects.toMatchObject({ code: Code.AuthRevoked, message: 'AuthRevoked: revoked' });
    const reauth = await conn.next('reauth');
    conn.reply(reauth.corr, { type: 'opError', code: Code.AuthRevoked, message: 'revoked', retryAfterMs: 0, topicId: 0n });
    await failed;
    await until(() => c.connection.state === 'failed');
    expect(fake.conns).toHaveLength(1);
  });

  it('ignores an automatic refresh completed after revocation', async () => {
    const fake = new FakeStreamTransport();
    const original = mintToken('alice');
    let resolve!: (token: string) => void;
    const provider = vi.fn(({ reason }: { reason: string }) => reason === 'initial' ? original : new Promise<string>((r) => { resolve = r; }));
    const c = client(fake, { token: provider });
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    conn.reply(0n, { type: 'tokenExpiring', expiresAtMs: Date.now() + 30_000 });
    await until(() => provider.mock.calls.length === 2);
    conn.serverClose(Code.AuthRevoked, 'revoked');
    await until(() => c.connection.state === 'failed');
    resolve(mintToken('alice', { ttlSecs: 900 }));
    await expect(c.updateToken(original)).rejects.toMatchObject({ code: Code.AuthRevoked });
    await expect(c.connect()).rejects.toMatchObject({ code: Code.AuthRevoked });
    expect(fake.conns).toHaveLength(1);
  });

  it('rejects connect and closes on AuthInvalid with a static token', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.next('hello');
    conn.serverClose(Code.AuthInvalid, 'authentication failed');
    const err = await c.connect().catch((e) => e);
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.code).toBe(Code.AuthInvalid);
    expect(c.connection.state).toBe('failed');
  });

  it('asks the provider for a fresh token once after AuthInvalid, then gives up', async () => {
    const fake = new FakeStreamTransport();
    const reasons: string[] = [];
    const c = client(fake, {
      token: ({ reason }) => {
        reasons.push(reason);
        return mintToken('alice');
      },
    });
    const conn1 = await fake.nextConn();
    await conn1.next('hello');
    conn1.serverClose(Code.AuthInvalid);
    const conn2 = await fake.nextConn();
    await conn2.next('hello');
    conn2.serverClose(Code.AuthInvalid);
    const err = await c.connect().catch((e) => e);
    expect(err.code).toBe(Code.AuthInvalid);
    expect(reasons).toEqual(['initial', 'rejected']);
    expect(fake.conns).toHaveLength(2);
  });

  it('reconnects after a drop and honours Draining', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const states: string[] = [];
    c.connection.on('change', ({ current }) => states.push(current));
    await (await fake.nextConn()).welcome();
    await c.connect();
    fake.conns[0]!.drop();
    await (await fake.nextConn()).welcome();
    await until(() => c.connection.state === 'connected' && fake.conns.length === 2);
    fake.conns[1]!.serverClose(Code.Draining, 'node draining', 20);
    const t0 = Date.now();
    await (await fake.nextConn()).welcome();
    await until(() => c.connection.state === 'connected' && fake.conns.length === 3);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(15);
    expect(states).toContain('reconnecting');
  });

  it('falls back to HTTP after repeated WebSocket failures', async () => {
    const fake = new FakeStreamTransport();
    fake.refuse = 10;
    const http = new FakeRequestTransport((_path, _token, frames) => ({
      frames: frames.map((f) => ({ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } as const })),
    }));
    const c = client(fake, {
      endpoints: { websocket: 'ws://fake/v1/ws', http: 'http://fake' },
      transports: ['websocket', 'http'],
      transportOverrides: { stream: fake, request: http },
    });
    await c.connect();
    expect(c.connection.transport).toBe('http');
    expect(fake.attempts).toBe(2);
    expect(http.calls[0]!.path).toBe('/v1/publish');
    expect(http.calls[0]!.frames[0]!.msg.type).toBe('ping');
  });

  it('pings at the heartbeat interval and reconnects when the node goes silent', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, { pongTimeoutMs: 100 });
    const conn = await fake.nextConn();
    await conn.welcome({ limits: { heartbeatMs: 100 } });
    await c.connect();
    const ping = await conn.next('ping', 1_000);
    expect(ping.msg.nonce).not.toBe(0n);
    // Never answer: after heartbeat + pongTimeout of silence the client reconnects.
    const conn2 = await fake.nextConn(2_000);
    expect(conn.closed).toBe(true);
    await conn2.welcome();
  });

  it('refreshes the token on TokenExpiring with Reauth', async () => {
    const fake = new FakeStreamTransport();
    const reasons: string[] = [];
    const c = client(fake, {
      token: ({ reason }) => {
        reasons.push(reason);
        return mintToken('alice');
      },
    });
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const refreshed = new Promise((r) => c.sessionView.subscribe(() => r(undefined)));
    conn.reply(0n, { type: 'tokenExpiring', expiresAtMs: Date.now() + 60_000 });
    const reauth = await conn.next('reauth');
    conn.reply(reauth.corr, { type: 'opOk' });
    await refreshed;
    expect(reasons).toEqual(['initial', 'expiring']);
  });

  it('ends with AuthExpired when a static token expires', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const failed = new Promise<RealtimeError>((r) => c.connection.on('change', ({ current, reason }) => current === 'failed' && r(reason!)));
    conn.serverClose(Code.AuthExpired, 'token expired');
    expect((await failed).code).toBe(Code.AuthExpired);
    expect(c.connection.state).toBe('failed');
  });
});

describe('session', () => {
  it('resolves connect() with the session from Welcome: identity, segment, permissions, limits', async () => {
    const fake = new FakeStreamTransport();
    const c = new Realtime({
      endpoints: { websocket: 'ws://fake/v1/ws' },
      transports: ['websocket'],
      token: mintToken('user:42'),
      connectTimeoutMs: 0,
      transportOverrides: { stream: fake },
    });
    clients.push(c);
    const connecting = c.connect();
    await (await fake.nextConn()).welcome({
      identity: 'user:42',
      segmentId: 'seg_8f2c',
      environment: 'production',
      capabilities: [
        { topic: 'chat/*', ops: ['publish', 'subscribe', 'set', 'signal'] },
        { topic: 'notes/>', ops: ['subscribe', 'not-an-op'] },
      ],
      limits: { maxSubscriptions: 50 },
      features: ['user-topics'],
    });
    const session = await connecting;
    expect(session).toBe(c.session);
    expect(session).toMatchObject({
      identity: 'user:42',
      anonymous: false,
      id: '00000000000000010000000000000002',
      segment: { id: 'seg_8f2c', environment: 'production' },
      transport: 'websocket',
      features: ['user-topics'],
      permissions: [
        { topics: 'chat/*', ops: ['publish', 'subscribe', 'set', 'signal'] },
        { topics: 'notes/>', ops: ['subscribe'] },
      ],
    });
    expect(session.limits.maxSubscriptions).toBe(50);
    expect(session.can('publish', 'chat/45')).toBe(true);
    expect(session.can('publish', 'chat/45/typing')).toBe(false);
    expect(session.can('subscribe', 'notes/a/b')).toBe(true);
    expect(session.can('subscribe', 'notes')).toBe(false);
    expect(session.can('presence', 'chat/45')).toBe(false);
    expect(Object.isFrozen(session)).toBe(true);
  });

  it('falls back to the token claims when the node does not send segment and permissions', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, { token: mintToken('alice', { seg: 'seg-from-token', cap: [{ topic: 'rooms/*', ops: ['subscribe'] }] }) });
    await (await fake.nextConn()).welcome();
    const session = await c.connect();
    expect(session.segment).toEqual({ id: 'seg-from-token', environment: null });
    expect(session.permissions).toEqual([{ topics: 'rooms/*', ops: ['subscribe'] }]);
  });

  it('checks connect({ segment }) locally and never sends a mismatching token', async () => {
    const fake = new FakeStreamTransport();
    const c = new Realtime({
      endpoints: { websocket: 'ws://fake/v1/ws' },
      transports: ['websocket'],
      token: mintToken('alice', { seg: 'staging' }),
      transportOverrides: { stream: fake },
    });
    clients.push(c);
    await expect(c.connect({ segment: 'production' })).rejects.toMatchObject({ code: Code.SegmentMismatch, local: true });
    expect(fake.attempts).toBe(0);
  });

  it('Folkways.connect() resolves with a connected client and closes it on failure', async () => {
    const fake = new FakeStreamTransport();
    const base = { endpoints: { websocket: 'ws://fake/v1/ws' }, transports: ['websocket' as const], transportOverrides: { stream: fake } };
    const ok = Folkways.connect({ ...base, token: mintToken('alice') });
    await (await fake.nextConn()).welcome();
    const c = await ok;
    clients.push(c);
    expect(c.connection.state).toBe('connected');
    expect(c.session?.identity).toBe('alice');

    const bad = Folkways.connect({ ...base, token: mintToken('alice') });
    const conn = await fake.nextConn();
    await conn.next('hello');
    conn.serverClose(Code.Suspended, 'segment suspended');
    await expect(bad).rejects.toMatchObject({ code: Code.Suspended });
  });

  it('reports state changes with their cause on client.connection', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const changes: string[] = [];
    let snapshots = 0;
    c.connection.subscribe(() => snapshots++);
    c.connection.on('change', ({ previous, current, reason }) => changes.push(`${previous}>${current}${reason ? `:${reason.codeName}` : ''}`));
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connection.whenConnected();
    conn.serverClose(Code.AuthInvalid);
    await until(() => c.connection.state === 'failed');
    expect(changes).toEqual(['connecting>connected', 'connected>failed:AuthInvalid']);
    expect(c.connection.getSnapshot()).toMatchObject({ state: 'failed', error: { code: Code.AuthInvalid } });
    expect(snapshots).toBeGreaterThanOrEqual(2);
  });
});

describe('updateToken', () => {
  async function connected(fake: FakeStreamTransport, identity = 'alice', opts: Partial<RealtimeOptions> = {}) {
    const c = client(fake, { token: mintToken(identity), ...opts });
    const conn = await fake.nextConn();
    await conn.welcome({ identity });
    await c.connect();
    return { c, conn };
  }

  it('sends Reauth for the same identity and keeps the connection and subscriptions', async () => {
    const fake = new FakeStreamTransport();
    const { c, conn } = await connected(fake);
    const sub = c.topic('chat/a').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    const fresh = mintToken('alice', { ttlSecs: 900 });
    const done = c.updateToken(fresh);
    const reauth = await conn.next('reauth');
    expect(reauth.msg.token).toBe(fresh);
    conn.reply(reauth.corr, { type: 'opOk' });
    await done;
    expect(fake.conns).toHaveLength(1);
    expect(sub.status).toBe('active');
  });

  it('rejects when the node refuses the Reauth', async () => {
    const fake = new FakeStreamTransport();
    const { c, conn } = await connected(fake);
    const done = c.updateToken(mintToken('alice'));
    const reauth = await conn.next('reauth');
    conn.reply(reauth.corr, { type: 'opError', code: Code.AuthInvalid, message: 'bad token', retryAfterMs: 0, topicId: 0n });
    await expect(done).rejects.toMatchObject({ code: Code.AuthInvalid });
  });

  it('reconnects for another identity and ends every subscription with IdentityChanged', async () => {
    const fake = new FakeStreamTransport();
    const { c, conn } = await connected(fake);
    const sub = c.topic('chat/a').subscribe();
    const ended = new Promise<RealtimeError>((r) => sub.on('ended', r));
    await conn.next('subscribe');
    await c.updateToken(mintToken('bob'));
    expect((await ended).code).toBe(Code.IdentityChanged);
    const conn2 = await fake.nextConn();
    const hello = await conn2.welcome({ identity: 'bob' });
    expect(hello.msg).toMatchObject({ hello: { token: expect.any(String) } });
    await until(() => c.session?.identity === 'bob');
    expect(conn.closed).toBe(true);
  });

  it('refuses a token for another segment and keeps the current one', async () => {
    const fake = new FakeStreamTransport();
    const { c } = await connected(fake);
    await expect(c.updateToken(mintToken('alice', { seg: 'another-segment' }))).rejects.toMatchObject({
      code: Code.SegmentMismatch,
      local: true,
    });
    expect(fake.conns).toHaveLength(1);
  });

  it('connects with a token from authUrl', async () => {
    const fake = new FakeStreamTransport();
    const token = mintToken('alice');
    const seen: string[] = [];
    const fetchFn = async (url: string) => {
      seen.push(url);
      return {
        status: 200,
        headers: { get: () => 'application/json' },
        arrayBuffer: async () => new TextEncoder().encode(JSON.stringify({ token })).buffer as ArrayBuffer,
      };
    };
    client(fake, { token: undefined, authUrl: 'https://app.example/api/realtime-token', fetch: fetchFn });
    const hello = await (await fake.nextConn()).welcome();
    expect(hello.msg).toMatchObject({ hello: { token } });
    expect(seen).toEqual(['https://app.example/api/realtime-token']);
  });
});

describe('connection states', () => {
  it('goes offline after offlineAfterMs of failed reconnecting, fails queued publishes, and recovers', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, { offlineAfterMs: 50, reconnect: { initialDelayMs: 5, maxDelayMs: 20 } });
    const states: string[] = [];
    c.connection.on('change', ({ current }) => states.push(current));
    await (await fake.nextConn()).welcome();
    await c.connect();
    fake.refuse = 1_000;
    fake.conns[0]!.drop();
    const queued = c.topic('chat/a').publish('message', 'queued while reconnecting').catch((e: RealtimeError) => e);
    await until(() => c.connection.state === 'offline', 2_000, 'offline');
    expect(await queued).toMatchObject({ code: Code.NotConnected });
    await expect(c.topic('chat/a').publish('message', 'while offline')).rejects.toMatchObject({ code: Code.NotConnected });
    fake.refuse = 0;
    await (await fake.nextConn(2_000)).welcome();
    await until(() => c.connection.state === 'connected', 2_000, 'connected');
    expect(states).toEqual(['connected', 'reconnecting', 'offline', 'connected']);
  });

  it('keeps subscriptions through failed and resumes them after connect() is called again', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const sub = c.topic('chat/a').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    conn.push({ corr: 0n, msg: { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false, events: [event(7n, EPOCH, 3n, 'x')] } });
    await until(() => sub.cursor?.seq === 3n);
    conn.serverClose(Code.AuthInvalid);
    await until(() => c.connection.state === 'failed');
    expect(sub.status).toBe('resyncing');
    await expect(c.topic('chat/a').publish('message', 'nope')).rejects.toMatchObject({ code: Code.AuthInvalid });

    const reconnected = c.connect();
    const conn2 = await fake.nextConn();
    await conn2.welcome();
    await reconnected;
    const s2 = await conn2.next('subscribe');
    expect(s2.msg.subscribe).toMatchObject({ start: StartAt.After, cursor: { epoch: EPOCH, seq: 3n } });
  });

  it('skips the remaining backoff when the tab becomes visible', async () => {
    const listeners: Record<string, () => void> = {};
    const doc = {
      visibilityState: 'hidden',
      addEventListener: (t: string, f: () => void) => (listeners[t] = f),
      removeEventListener: (t: string) => delete listeners[t],
    };
    vi.stubGlobal('document', doc);
    try {
      const fake = new FakeStreamTransport();
      const c = client(fake, { reconnect: { initialDelayMs: 60_000, maxDelayMs: 60_000 } });
      await (await fake.nextConn()).welcome();
      await c.connect();
      fake.conns[0]!.drop();
      await until(() => c.connection.state === 'reconnecting');
      await new Promise((r) => setTimeout(r, 20));
      expect(fake.attempts).toBe(1);
      doc.visibilityState = 'visible';
      listeners.visibilitychange!();
      await (await fake.nextConn(1_000)).welcome();
      await until(() => c.connection.state === 'connected');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('moves back to WebSocket once a probe opens while on the HTTP fallback', async () => {
    const fake = new FakeStreamTransport();
    fake.refuse = 2;
    const http = new FakeRequestTransport(async (path, _token, frames, signal) => {
      if (path === '/v1/poll') await new Promise((r) => signal?.addEventListener('abort', r, { once: true }));
      return { frames: frames.map((f) => ({ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } as const })) };
    });
    const c = client(fake, {
      endpoints: { websocket: 'ws://fake/v1/ws', http: 'http://fake' },
      transports: ['websocket', 'http'],
      transportOverrides: { stream: fake, request: http },
      webSocketRetryMs: 30,
    });
    await c.connect();
    expect(c.connection.transport).toBe('http');
    // The probe opens a socket and closes it; then the real WebSocket session follows.
    await until(() => fake.conns.length === 2, 2_000, 'websocket session');
    await fake.conns[1]!.welcome();
    await until(() => c.connection.transport === 'websocket', 2_000, 'websocket transport');
    expect(fake.conns[0]!.closed).toBe(true);
  });
});

describe('publish', () => {
  it('sends an Accepted publish with a fresh idempotency key and resolves with the receipt', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const p = c.topic('chat/lobby').publish('message', { text: 'hi' }, { headers: { trace: 't1' } });
    const f = await conn.next('publish');
    expect(f.msg.publish).toMatchObject({
      topic: { name: 'chat/lobby' },
      name: 'message',
      delivery: DeliveryClass.Durable,
      contentType: ContentType.Json,
      ack: AckMode.Accepted,
      headers: [['trace', 't1']],
    });
    expect(JSON.parse(new TextDecoder().decode(f.msg.publish.payload))).toEqual({ text: 'hi' });
    expect(f.msg.publish.idempotencyKey).toBeDefined();
    conn.reply(f.corr, {
      type: 'pubAck',
      topicId: 1n,
      level: AckMode.Accepted,
      cursor: { epoch: EPOCH, seq: 1n },
      duplicate: false,
      serverTsMs: 5,
      uid: { hi: 0n, lo: 255n },
    });
    await expect(p).resolves.toEqual({
      topic: 'chat/lobby',
      delivery: 'stream',
      uid: '000000000000000000000000000000ff',
      cursor: { epoch: EPOCH, seq: 1n },
      id: `${EPOCH}:1`,
      level: 'accepted',
      duplicate: false,
      serverTime: 5,
    });
  });

  it('queues while offline and sends after Welcome', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const p = c.topic('chat/lobby').publish('message', 'early');
    const conn = await fake.nextConn();
    await conn.welcome();
    const f = await conn.next('publish');
    conn.reply(f.corr, { type: 'pubAck', topicId: 1n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq: 1n }, duplicate: false, serverTsMs: 1 });
    await expect(p).resolves.toMatchObject({ id: `${EPOCH}:1` });
  });

  it('resends an in-flight publish with the same idempotency key after a reconnect', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn1 = await fake.nextConn();
    await conn1.welcome();
    await c.connect();
    const p = c.topic('chat/lobby').publish('message', 'once');
    const first = await conn1.next('publish');
    conn1.drop();
    const conn2 = await fake.nextConn();
    await conn2.welcome();
    const second = await conn2.next('publish');
    expect(second.msg.publish.idempotencyKey).toEqual(first.msg.publish.idempotencyKey);
    expect(second.msg.publish.clientTsMs).toBe(first.msg.publish.clientTsMs);
    conn2.reply(second.corr, { type: 'pubAck', topicId: 1n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq: 1n }, duplicate: true, serverTsMs: 1 });
    await expect(p).resolves.toMatchObject({ duplicate: true });
  });

  it('retries RateLimited after retry_after_ms and rejects non-retryable errors', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const p = c.topic('chat/lobby').publish('message', 'x');
    const a = await conn.next('publish');
    conn.reply(a.corr, { type: 'opError', code: Code.RateLimited, message: 'slow', retryAfterMs: 20, topicId: 0n });
    const b = await conn.next('publish');
    expect(b.msg.publish.idempotencyKey).toEqual(a.msg.publish.idempotencyKey);
    conn.reply(b.corr, { type: 'pubAck', topicId: 1n, level: AckMode.Accepted, cursor: { epoch: 1n, seq: 1n }, duplicate: false, serverTsMs: 1 });
    await expect(p).resolves.toBeDefined();

    const q = c.topic('other/x').publish('message', 'nope');
    const f = await conn.next('publish');
    conn.reply(f.corr, { type: 'opError', code: Code.Forbidden, message: 'not allowed', retryAfterMs: 0, topicId: 0n });
    await expect(q).rejects.toMatchObject({ code: Code.Forbidden, topic: 'other/x', local: false });
  });

  it('validates locally before sending', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome({ limits: { maxPayloadBytes: 4 } });
    await c.connect();
    await expect(c.topic('chat/lobby').publish('message', 'too long')).rejects.toMatchObject({ code: Code.PayloadTooLarge, local: true });
    expect(() => c.topic('bad topic')).toThrow(RealtimeError);
    await expect(c.topic('chat/lobby').publish('message', 'x', { idempotencyKey: 'nope' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    for (const name of ['', 'a'.repeat(65), 'é'.repeat(33), '😀'.repeat(17)]) {
      await expect(c.topic('chat/lobby').publish(name, 'x')).rejects.toMatchObject({ code: Code.InvalidArgument, local: true });
    }
    expect(conn.sent('publish')).toHaveLength(0);
    await c.topic('chat/lobby').publish('😀'.repeat(16), 'x', { delivery: 'signal' });
    expect((await conn.next('publish')).msg.publish.name).toBe('😀'.repeat(16));
  });

  it('sends signals fire-and-forget with NoAck, and drops them while not connected', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    await expect(c.topic('chat/1').publish('typing', { on: true }, { delivery: 'signal' })).resolves.toBeUndefined();
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    await c.topic('chat/1').publish('typing', { on: true }, { delivery: 'signal' });
    const f = await conn.next('publish');
    expect(f.msg.publish).toMatchObject({ name: 'typing', delivery: DeliveryClass.Ephemeral, ack: AckMode.NoAck });
    expect(f.msg.publish.idempotencyKey).toBeUndefined();
    expect(conn.sent('publish')).toHaveLength(1);
  });

  it('keys kv events by your identity unless given a key, and deletes with remove', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, { token: mintToken('user:7') });
    const conn = await fake.nextConn();
    await conn.welcome({ identity: 'user:7' });
    await c.connect();
    const room = c.topic('chat/45');
    room.publish('read', { upTo: 'abc' }, { delivery: 'kv', ttlMs: 60_000 }).catch(() => {});
    room.publish('title', 'Lunch', { delivery: 'kv', key: 'room' }).catch(() => {});
    room.publish('read', null, { delivery: 'kv', remove: true }).catch(() => {});
    const [a, b, d] = [await conn.next('publish'), await conn.next('publish'), await conn.next('publish')];
    expect(a.msg.publish).toMatchObject({ name: 'read', delivery: DeliveryClass.LastValue, key: 'user:7', ttlMs: 60_000 });
    expect(b.msg.publish).toMatchObject({ name: 'title', key: 'room' });
    expect(d.msg.publish).toMatchObject({ name: 'read', key: 'user:7', tombstone: true });
    expect(d.msg.publish.payload).toHaveLength(0);
    await expect(room.publish('message', 'x', { key: 'k' })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(room.publish('message', 'x', { remove: true })).rejects.toMatchObject({ code: Code.InvalidArgument });
    await expect(room.publish('', 'x')).rejects.toMatchObject({ code: Code.InvalidArgument });
  });

  it('rejects pending publishes on close', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const p = c.topic('chat/lobby').publish('message', 'x');
    const rejected = expect(p).rejects.toMatchObject({ code: Code.ClientClosed });
    const t0 = Date.now();
    await c.close();
    await rejected;
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('subscribe', () => {
  async function connected(opts: Partial<RealtimeOptions> = {}) {
    const fake = new FakeStreamTransport();
    const c = client(fake, opts);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    return { fake, c, conn };
  }

  it('subscribes, delivers in order with async handlers, and drops duplicates', async () => {
    const { c, conn } = await connected();
    const seen: string[] = [];
    const sub = c.topic<{ '': string }>('chat/lobby').subscribe(async (m) => {
      await new Promise((r) => setTimeout(r, m.data === 'one' ? 20 : 0));
      seen.push(m.data);
    });
    const s = await conn.next('subscribe');
    expect(s.msg.subscribe).toMatchObject({ topic: { name: 'chat/lobby' }, start: StartAt.Latest, onGap: OnGap.FromOldest });
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    expect(sub.deliveries).toEqual(['stream']);
    conn.reply(0n, {
      type: 'deliver',
      topicId: 7n,
      delivery: DeliveryClass.Durable,
      replayed: false,
      events: [event(7n, EPOCH, 1n, 'one'), event(7n, EPOCH, 2n, 'two')],
    });
    conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false, events: [event(7n, EPOCH, 2n, 'two')] });
    await until(() => seen.length >= 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(seen).toEqual(['one', 'two']);
    expect(sub.cursor).toEqual({ epoch: EPOCH, seq: 2n });
  });

  it('releases a pending subscription and rejects its ready promise on unsubscribe', async () => {
    const { c } = await connected();
    const sub = c.topic('chat/pending').subscribe();
    await sub.unsubscribe();
    await expect(sub.ready).rejects.toMatchObject({ code: Code.Aborted });
    expect(sub.status).toBe('closed');
  });

  it('does not advance a closed subscription cursor when its handler finishes late', async () => {
    const { c, conn } = await connected();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const sub = c.topic('chat/lobby').subscribe(async () => {
      started = true;
      await blocked;
    });
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false, events: [event(7n, EPOCH, 1n, 'one')] });
    try {
      await until(() => started);
      await sub.unsubscribe();
    } finally {
      release();
    }
    await new Promise((r) => setTimeout(r, 20));
    expect(sub.cursor).toBeUndefined();
  });

  it('does not pin a large delivery packet through a small retained message', async () => {
    const { c, conn } = await connected();
    const messages: Message[] = [];
    const sub = c.topic('chat/lobby').subscribe((m) => { messages.push(m); });
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false,
      events: [event(7n, EPOCH, 1n, 'small'), event(7n, EPOCH, 2n, 'x'.repeat(16384))] });
    await until(() => messages.length === 2);
    expect(messages[0]!.data).toBe('small');
    expect(messages[0]!.payload.buffer.byteLength).toBe(5);
  });

  it('resubscribes after a reconnect from the last cursor', async () => {
    const { fake, c, conn } = await connected();
    const got: Message[] = [];
    const sub = c.topic('chat/lobby').subscribe((m) => {
      got.push(m);
    });
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false, events: [event(7n, EPOCH, 5n, 'a')] });
    await until(() => got.length === 1);
    conn.drop();
    await until(() => sub.status === 'resyncing');
    const conn2 = await fake.nextConn();
    await conn2.welcome();
    const s2 = await conn2.next('subscribe');
    expect(s2.msg.subscribe).toMatchObject({ start: StartAt.After, cursor: { epoch: EPOCH, seq: 5n } });
    conn2.reply(s2.corr, { type: 'subAck', topicId: 8n, delivery: DeliveryClass.Durable, catchingUp: true, snapshotFollows: false, deliveries: [] });
    conn2.reply(0n, {
      type: 'deliver',
      topicId: 8n,
      delivery: DeliveryClass.Durable,
      replayed: true,
      events: [event(8n, EPOCH, 5n, 'a'), event(8n, EPOCH, 6n, 'b')],
    });
    await until(() => got.length === 2);
    expect(got.map((m) => m.data)).toEqual(['a', 'b']);
    expect(got[1]!.replayed).toBe(true);
    expect(sub.status).toBe('active');
  });

  it('correlates a Gap that takes the corr with the SubAck that follows on corr 0', async () => {
    const store = memoryStore();
    await store.set(`fw/${DEV_SEGMENT}/alice/c/chat%2Flobby`, '1:3');
    const { c, conn } = await connected({ store });
    const sub = c.topic('chat/lobby').subscribe();
    const gaps: unknown[] = [];
    sub.on('gap', (g) => gaps.push(g));
    const s = await conn.next('subscribe');
    expect(s.msg.subscribe).toMatchObject({ start: StartAt.After, cursor: { epoch: 1n, seq: 3n } });
    conn.push(
      {
        corr: s.corr,
        msg: {
          type: 'gap',
          topicId: 7n,
          reason: GapReason.EpochLost,
          requested: { epoch: 1n, seq: 3n },
          oldest: { epoch: EPOCH, seq: 1n },
          latest: { epoch: EPOCH, seq: 4n },
          resumed: true,
        },
      },
      { corr: 0n, msg: { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: true, snapshotFollows: false, deliveries: [] } },
    );
    await sub.ready;
    expect(gaps).toEqual([{ topic: 'chat/lobby', reason: 'epoch-lost', requested: { epoch: 1n, seq: 3n }, oldest: { epoch: EPOCH, seq: 1n }, latest: { epoch: EPOCH, seq: 4n }, resumed: true }]);
  });

  it('gets every event of a new epoch that was empty at its from-latest gap, over two drops', async () => {
    const { fake, c, conn } = await connected();
    const id = 7n;
    const NEXT = EPOCH + 1n;
    const ack = { type: 'subAck', topicId: id, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [DeliveryClass.Durable] } as const;
    const deliver = (epoch: bigint, seq: bigint, text: string): ServerFrame => ({
      corr: 0n,
      msg: { type: 'deliver', topicId: id, delivery: DeliveryClass.Durable, replayed: true, events: [event(id, epoch, seq, text)] },
    });
    const got: unknown[] = [];
    const sub = c.topic('chat/lobby').subscribe((m) => void got.push(m.data), { onGap: 'from-latest' });
    const gaps: unknown[] = [];
    sub.on('gap', (g) => gaps.push(g.latest));
    const first = await conn.next('subscribe');
    conn.push({ corr: first.corr, msg: ack }, deliver(EPOCH, 1n, 'before'));
    await until(() => got.length === 1);

    // The node crashed: a new epoch, empty so far.
    conn.drop();
    const again = await fake.nextConn();
    await again.welcome();
    const second = await again.next('subscribe');
    expect(second.msg.subscribe).toMatchObject({ start: StartAt.After, cursor: { epoch: EPOCH, seq: 1n } });
    again.push({ corr: second.corr, msg: { type: 'gap', topicId: id, reason: GapReason.EpochLost, requested: { epoch: EPOCH, seq: 1n }, resumed: true } }, { corr: 0n, msg: ack });
    await until(() => gaps.length === 1);

    // Two events are published before the client is back.
    again.drop();
    const last = await fake.nextConn();
    await last.welcome();
    const third = await last.next('subscribe');
    expect(third.msg.subscribe).toMatchObject({ start: StartAt.After, cursor: { epoch: EPOCH, seq: 1n }, onGap: OnGap.FromOldest });
    last.push({ corr: third.corr, msg: { type: 'gap', topicId: id, reason: GapReason.EpochLost, requested: { epoch: EPOCH, seq: 1n }, oldest: { epoch: NEXT, seq: 1n }, latest: { epoch: NEXT, seq: 2n }, resumed: true } }, { corr: 0n, msg: { ...ack, catchingUp: true } }, deliver(NEXT, 1n, 'one'), deliver(NEXT, 2n, 'two'));
    await until(() => got.length === 3);
    expect(got).toEqual(['before', 'one', 'two']);
    // The gap comes again with the first events: the node can't say that this is the epoch found empty.
    expect(gaps).toEqual([undefined, { epoch: NEXT, seq: 2n }]);
  });

  it('gets every event of a new epoch that was empty at its from-latest gap, after an app reload', async () => {
    const store = memoryStore();
    const id = 7n;
    const NEXT = EPOCH + 1n;
    const old = { epoch: EPOCH, seq: 1n };
    const ack = { type: 'subAck', topicId: id, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [DeliveryClass.Durable] } as const;
    const deliver = (epoch: bigint, seq: bigint, text: string): ServerFrame => ({
      corr: 0n,
      msg: { type: 'deliver', topicId: id, delivery: DeliveryClass.Durable, replayed: true, events: [event(id, epoch, seq, text)] },
    });
    /** A new instance of the app on the same store. */
    const load = async (onGap: 'from-latest' | 'from-oldest' = 'from-latest') => {
      const { c, conn } = await connected({ store });
      const got: unknown[] = [];
      const gaps: unknown[] = [];
      const sub = c.topic('chat/lobby').subscribe((m) => void got.push(m.data), { onGap });
      sub.on('gap', (g) => gaps.push(g.reason));
      const s = await conn.next('subscribe');
      return { c, got, gaps, asked: s.msg.subscribe, push: (...f: ServerFrame[]) => conn.push({ corr: s.corr, msg: f.length > 0 && f[0]!.msg.type === 'gap' ? f.shift()!.msg : ack }, ...f) };
    };
    const saved = () => store.get(`fw/${DEV_SEGMENT}/alice/c/chat%2Flobby`);

    const first = await load();
    first.push(deliver(EPOCH, 1n, 'before'));
    await until(() => saved() === formatCursor(old));
    await first.c.close();

    // The node crashed: a new epoch, empty so far. The app closes after the gap.
    const second = await load();
    expect(second.asked).toMatchObject({ start: StartAt.After, cursor: old });
    second.push({ corr: 0n, msg: { type: 'gap', topicId: id, reason: GapReason.EpochLost, requested: old, resumed: true } }, { corr: 0n, msg: ack });
    await until(() => second.gaps.length === 1);
    await new Promise((r) => setTimeout(r, 10));
    await second.c.close();
    // One record, which older versions of the SDK read as the same cursor.
    expect(saved()).toBe(`${formatCursor(old)} `);
    expect(parseCursor(saved() as string)).toEqual(old);
    expect(await store.keys(`fw/${DEV_SEGMENT}/alice/c/`)).toHaveLength(1);

    // An app that wants everything still asks after its cursor, and hears of the gap.
    const everything = await load('from-oldest');
    expect(everything.asked).toMatchObject({ start: StartAt.After, cursor: old, onGap: OnGap.FromOldest });
    await everything.c.close();

    // Two events were published while it was closed.
    const third = await load();
    expect(third.asked).toMatchObject({ start: StartAt.After, cursor: old, onGap: OnGap.FromOldest });
    third.push({ corr: 0n, msg: { type: 'gap', topicId: id, reason: GapReason.EpochLost, requested: old, oldest: { epoch: NEXT, seq: 1n }, latest: { epoch: NEXT, seq: 2n }, resumed: true } }, { corr: 0n, msg: ack }, deliver(NEXT, 1n, 'one'), deliver(NEXT, 2n, 'two'));
    await until(() => saved() === `${NEXT}:2`);
    expect([third.got, third.gaps]).toEqual([['one', 'two'], ['epoch-lost']]);
    await third.c.close();

    const last = await load();
    expect(last.asked).toMatchObject({ start: StartAt.After, cursor: { epoch: NEXT, seq: 2n } });
  });

  it("fails the subscription on a Gap with onGap: 'fail'", async () => {
    const { c, conn } = await connected();
    const sub = c.topic('chat/lobby').subscribe({ from: { after: '1:3' }, onGap: 'fail' });
    const s = await conn.next('subscribe');
    expect(s.msg.subscribe.onGap).toBe(OnGap.Fail);
    conn.reply(s.corr, { type: 'gap', topicId: 7n, reason: GapReason.Expired, resumed: false });
    await expect(sub.ready).rejects.toMatchObject({ code: Code.InvalidCursor });
    expect(sub.status).toBe('failed');
  });

  it('rejects ready when the node refuses the subscription', async () => {
    const { c, conn } = await connected();
    const sub = c.topic('secret/x').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'opError', code: Code.Forbidden, message: 'not allowed', retryAfterMs: 0, topicId: 0n });
    await expect(sub.ready).rejects.toMatchObject({ code: Code.Forbidden, topic: 'secret/x' });
  });

  it('assembles snapshot chunks, keeps values and applies tombstones', async () => {
    const { c, conn } = await connected();
    c.topic('rides/42/location').values().open();
    const sub = c.topic('rides/42/location').subscribe();
    const snapshots: Message[][] = [];
    sub.on('snapshot', (ms) => snapshots.push(ms));
    const s = await conn.next('subscribe');
    conn.push(
      { corr: s.corr, msg: { type: 'subAck', topicId: 3n, delivery: DeliveryClass.LastValue, catchingUp: false, snapshotFollows: true, deliveries: [] } },
      {
        corr: 0n,
        msg: { type: 'snapshot', topicId: 3n, snapshotId: 1n, chunk: 0, lastChunk: false, events: [event(3n, EPOCH, 1n, 'a', { key: 'd1' })] },
      },
      {
        corr: 0n,
        msg: {
          type: 'snapshot',
          topicId: 3n,
          snapshotId: 1n,
          chunk: 1,
          lastChunk: true,
          fence: { epoch: EPOCH, seq: 2n },
          events: [event(3n, EPOCH, 2n, 'b', { key: 'd2' })],
        },
      },
    );
    await until(() => snapshots.length === 1);
    expect(snapshots[0]!.map((m) => m.key)).toEqual(['d1', 'd2']);
    expect([...c.topic('rides/42/location').values().keys()]).toEqual(['d1', 'd2']);
    conn.reply(0n, {
      type: 'deliver',
      topicId: 3n,
      delivery: DeliveryClass.LastValue,
      replayed: false,
      events: [event(3n, EPOCH, 3n, '', { key: 'd1', tombstone: true })],
    });
    await until(() => c.topic('rides/42/location').values().size === 1);
    expect([...c.topic('rides/42/location').values().keys()]).toEqual(['d2']);

    // A second handle on the same topic shares the wire subscription and gets the current state.
    const late: Message[][] = [];
    const sub2 = c.topic('rides/42/location').subscribe();
    sub2.on('snapshot', (ms) => late.push(ms));
    await sub2.ready;
    await until(() => late.length === 1);
    expect(late[0]!.map((m) => m.key)).toEqual(['d2']);
    expect(conn.sent('subscribe')).toHaveLength(1);
  });

  it('receives named events of several types in one topic, filtered by types and events', async () => {
    const { c, conn } = await connected();
    const room: Message[] = [];
    const inbox: Message[] = [];
    const reads: Message[] = [];
    c.topic('chat/45').subscribe((m) => void room.push(m));
    c.topic('chat/45').subscribe((m) => void inbox.push(m), { types: ['stream'] });
    c.topic('chat/45').subscribe((m) => void reads.push(m), { events: ['read'] });
    const s = await conn.next('subscribe');
    expect(s.msg.subscribe.types).toEqual([]); // the first handle wants every type
    conn.reply(s.corr, {
      type: 'subAck',
      topicId: 9n,
      delivery: DeliveryClass.Unspecified,
      catchingUp: false,
      snapshotFollows: false,
      deliveries: [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral],
    });
    conn.reply(0n, {
      type: 'deliver',
      topicId: 9n,
      delivery: DeliveryClass.Unspecified,
      replayed: false,
      events: [
        event(9n, EPOCH, 1n, '{"text":"hi"}', { delivery: DeliveryClass.Durable, name: 'message', contentType: ContentType.Json, uid: { hi: 0n, lo: 1n } }),
        event(9n, 0n, 0n, '{"on":true}', { delivery: DeliveryClass.Ephemeral, name: 'typing', contentType: ContentType.Json }),
        event(9n, 0n, 0n, '{"upTo":"x"}', { delivery: DeliveryClass.LastValue, name: 'read', key: 'bob', contentType: ContentType.Json }),
      ],
    });
    await until(() => room.length === 3 && reads.length === 1);
    expect(room.map((m) => [m.name, m.delivery])).toEqual([
      ['message', 'stream'],
      ['typing', 'signal'],
      ['read', 'kv'],
    ]);
    expect(room[0]).toMatchObject({ uid: '00000000000000000000000000000001', cursor: { epoch: EPOCH, seq: 1n }, data: { text: 'hi' }, pending: false, fromCache: false });
    expect(room[1]).toMatchObject({ cursor: undefined, key: 'bob', publisher: 'bob' });
    expect(inbox.map((m) => m.name)).toEqual(['message']);
    expect(reads.map((m) => m.data)).toEqual([{ upTo: 'x' }]);
  });

  it('subscribes again with wider types when a handle needs types the wire filters out', async () => {
    const { c, conn } = await connected();
    const inbox = c.topic('chat/45').subscribe({ types: ['stream'] });
    const s = await conn.next('subscribe');
    expect(s.msg.subscribe.types).toEqual([DeliveryClass.Durable]);
    conn.reply(s.corr, { type: 'subAck', topicId: 9n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await inbox.ready;
    c.topic('chat/45').subscribe();
    const u = await conn.next('unsubscribe');
    expect(u.msg.topic).toEqual({ id: 9n });
    const s2 = await conn.next('subscribe');
    expect(s2.msg.subscribe.types).toEqual([]);
  });

  it('ends the subscription on SubEnded', async () => {
    const { c, conn } = await connected();
    const sub = c.topic('chat/lobby').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    const ended = new Promise<RealtimeError>((r) => sub.on('ended', r));
    conn.reply(0n, { type: 'subEnded', topicId: 7n, code: Code.Forbidden, message: 'rights changed' });
    expect((await ended).code).toBe(Code.Forbidden);
    expect(sub.status).toBe('ended');
  });

  it('unsubscribes on the wire only when the last handle leaves, after a tick', async () => {
    const { c, conn } = await connected();
    const a = c.topic('chat/lobby').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await a.ready;
    // StrictMode-style unmount/remount: no wire traffic.
    await a.unsubscribe();
    const b = c.topic('chat/lobby').subscribe();
    await b.ready;
    await new Promise((r) => setTimeout(r, 20));
    expect(conn.sent('unsubscribe')).toHaveLength(0);
    expect(conn.sent('subscribe')).toHaveLength(1);
    await b.unsubscribe();
    const u = await conn.next('unsubscribe');
    expect(u.msg.topic).toEqual({ id: 7n });
  });

  it('hints processed cursors with CursorAck', async () => {
    const { c, conn } = await connected({ cursorAckIntervalMs: 20 });
    c.topic('chat/lobby').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false, events: [event(7n, EPOCH, 9n, 'x')] });
    const ack = await conn.next('cursorAck', 1_000);
    expect(ack.msg.acks).toEqual([{ topicId: 7n, cursor: { epoch: EPOCH, seq: 9n } }]);
  });

  it('saves processed stream cursors in the store, under the segment and identity', async () => {
    const store = memoryStore();
    const set = vi.spyOn(store, 'set');
    const { c, conn } = await connected({ store });
    c.topic('chat/lobby').subscribe(() => {});
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false, events: [event(7n, EPOCH, 4n, 'x')] });
    await until(() => set.mock.calls.length === 1);
    expect(set).toHaveBeenCalledWith(`fw/${DEV_SEGMENT}/alice/c/chat%2Flobby`, `${EPOCH}:4`);
  });

  it('does not stall callback listeners behind an idle iterator', async () => {
    const { c, conn } = await connected();
    const room = c.topic('chat/iterator');
    const seen: unknown[] = [];
    const callback = room.subscribe((m) => { seen.push(m.data); });
    const pull = room.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await Promise.all([callback.ready, pull.ready]);
    const iterator = pull[Symbol.asyncIterator]();
    const first = iterator.next();
    conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false,
      events: [event(7n, EPOCH, 1n, 'one'), event(7n, EPOCH, 2n, 'two'), event(7n, EPOCH, 3n, 'three')] });
    expect((await first).value.data).toBe('one');
    await until(() => seen.length === 3);
    expect(seen).toEqual(['one', 'two', 'three']);
    expect((await iterator.next()).value.data).toBe('two');
    await iterator.return?.();
  });

  it('fails only an iterator that exceeds its buffer', async () => {
    const { c, conn } = await connected();
    const room = c.topic('chat/iterator-overflow');
    let seen = 0;
    const callback = room.subscribe(() => { seen++; });
    const pull = room.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await Promise.all([callback.ready, pull.ready]);
    const iterator = pull[Symbol.asyncIterator]();
    const first = iterator.next();
    for (let base = 0; base < 300; base += 32) conn.reply(0n, { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: false,
      events: Array.from({ length: Math.min(32, 300 - base) }, (_, i) => event(7n, EPOCH, BigInt(base + i + 1), 'x')) });
    expect((await first).done).toBe(false);
    await until(() => seen === 300);
    await expect(iterator.next()).rejects.toMatchObject({ code: Code.QueueFull });
    expect(callback.status).toBe('active');
    expect(pull.status).toBe('active');
  });

  it('supports for-await iteration', async () => {
    const { c, conn } = await connected();
    const sub = c.topic<{ '': string }>('chat/lobby').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    conn.reply(0n, {
      type: 'deliver',
      topicId: 7n,
      delivery: DeliveryClass.Durable,
      replayed: false,
      events: [event(7n, EPOCH, 1n, 'a'), event(7n, EPOCH, 2n, 'b')],
    });
    const out: string[] = [];
    for await (const m of sub) {
      out.push(m.data);
      if (out.length === 2) await sub.unsubscribe();
    }
    expect(out).toEqual(['a', 'b']);
  });
});

/**
 * Resolves on the first change notification of `view` after which `done`
 * holds (or at once if it already does). Views notify synchronously and their
 * signal expiry runs on their own timer, so this waits on the view itself
 * instead of polling on a separate timer, which a busy event loop can run
 * before the expiry timer and so miss the change.
 */
function whenView(view: { subscribe(listener: () => void): () => void }, done: () => boolean, what: string, ms = 5_000): Promise<void> {
  if (done()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`timed out waiting for ${what}`));
    }, ms);
    const off = view.subscribe(() => {
      if (!done()) return;
      clearTimeout(timer);
      off();
      resolve();
    });
  });
}

describe('topic views', () => {
  async function connected(opts: Partial<RealtimeOptions> = {}) {
    const fake = new FakeStreamTransport();
    const c = client(fake, { token: mintToken('alice'), ...opts });
    const conn = await fake.nextConn();
    await conn.welcome({ identity: 'alice' });
    await c.connect();
    return { c, conn };
  }
  const ack = (seq: bigint, uid?: bigint) =>
    ({ type: 'pubAck', topicId: 9n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq }, duplicate: false, serverTsMs: 7, uid: uid ? { hi: 0n, lo: uid } : undefined }) as const;

  it('shares active view state across lightweight handles and releases the last lease', async () => {
    const { c, conn } = await connected();
    const a = c.topic('chat/leases');
    const b = c.topic('chat/leases');
    expect(a).not.toBe(b);
    const sub = b.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 9n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    const headless = b.publish('message', 'headless');
    conn.reply((await conn.next('publish')).corr, ack(1n));
    await headless;
    expect(a.messages.getSnapshot()).toEqual([]);
    const one = a.messages.open();
    const two = b.messages.open();
    const sent = b.publish('message', 'visible');
    conn.reply((await conn.next('publish')).corr, ack(2n));
    await sent;
    expect(one.getSnapshot()).toBe(two.getSnapshot());
    expect(one.getSnapshot()).toHaveLength(1);
    one.dispose();
    expect(one.getSnapshot()).toEqual([]);
    expect(two.getSnapshot()).toHaveLength(1);
    two.dispose();
    two.dispose();
    expect(c.topic('chat/leases').messages).toBe(a.messages);
    const remount = b.messages.open();
    expect(remount.getSnapshot()).toHaveLength(1);
    remount.dispose();
    await until(() => c.diagnostics().viewTopics === 0);
    expect(a.messages.getSnapshot()).toEqual([]);
    expect(b.messages.open().getSnapshot()).toEqual([]);
  });

  it('does not throw when a reactive view subscribes after client close', async () => {
    const { c } = await connected();
    const view = c.topic('chat/closed').messages;
    await c.close();
    expect(() => view.subscribe(() => {})()).not.toThrow();
    expect(view.getSnapshot()).toEqual([]);
  });

  it('does not keep historical topic handles or create headless histories', async () => {
    const { c, conn } = await connected();
    const baseline = c.diagnostics();
    for (let i = 0; i < 100_000; i++) c.topic('churn/' + i);
    expect(c.diagnostics()).toEqual(baseline);
    const room = c.topic('chat/headless');
    const pub = room.publish('message', 'x');
    conn.reply((await conn.next('publish')).corr, ack(1n));
    await pub;
    expect(room.messages.getSnapshot()).toEqual([]);
    const lease = room.messages.open();
    expect(lease.getSnapshot()).toEqual([]);
    expect(c.diagnostics().viewLeases).toBe(1);
    lease.dispose();
    expect(c.diagnostics()).toEqual(baseline);
  });

  it('shows a send as pending, then sent, and replaces it with the delivered copy in place', async () => {
    const { c, conn } = await connected();
    const room = c.topic<{ message: { text: string } }>('chat/45');
    room.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 9n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    let notified = 0;
    room.messages.subscribe(() => notified++);
    const p = room.publish('message', { text: 'hi' });
    expect(room.messages.getSnapshot()).toMatchObject([{ status: 'pending', pending: true, data: { text: 'hi' }, publisher: 'alice', name: 'message' }]);
    const f = await conn.next('publish');
    conn.reply(f.corr, ack(1n, 5n));
    await p;
    expect(room.messages.getSnapshot()).toMatchObject([{ status: 'sent', pending: false, id: `${EPOCH}:1`, uid: '00000000000000000000000000000005' }]);
    expect(room.messages.getSnapshot()[0]!.retry).toBeUndefined();
    conn.reply(0n, {
      type: 'deliver',
      topicId: 9n,
      delivery: DeliveryClass.Durable,
      replayed: false,
      events: [
        event(9n, EPOCH, 1n, '{"text":"hi"}', { publisher: 'alice', name: 'message', contentType: ContentType.Json, uid: { hi: 0n, lo: 5n } }),
        event(9n, EPOCH, 2n, '{"text":"yo"}', { publisher: 'bob', name: 'message', contentType: ContentType.Json }),
      ],
    });
    await until(() => room.messages.getSnapshot().length === 2);
    expect(room.messages.getSnapshot().map((m) => [m.id, m.status, m.publisher])).toEqual([
      [`${EPOCH}:1`, 'sent', 'alice'],
      [`${EPOCH}:2`, 'sent', 'bob'],
    ]);
    expect(notified).toBeGreaterThanOrEqual(3);
    expect(Object.isFrozen(room.messages.getSnapshot())).toBe(true);
  });

  it('keeps one copy of a send whose delivered copy arrives before its receipt', async () => {
    const { c, conn } = await connected();
    const room = c.topic<{ message: { text: string } }>('chat/45');
    room.messages.open();
    room.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 9n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    const p = room.publish('message', { text: 'hi' });
    const f = await conn.next('publish');
    conn.reply(0n, {
      type: 'deliver',
      topicId: 9n,
      delivery: DeliveryClass.Durable,
      replayed: false,
      events: [
        event(9n, EPOCH, 1n, '{"text":"hi"}', { publisher: 'alice', name: 'message', contentType: ContentType.Json, uid: { hi: 0n, lo: 5n } }),
        event(9n, EPOCH, 2n, '{"text":"yo"}', { publisher: 'bob', name: 'message', contentType: ContentType.Json }),
      ],
    });
    await until(() => room.messages.getSnapshot().length === 3);
    conn.reply(f.corr, ack(1n, 5n));
    await p;
    expect(room.messages.getSnapshot().map((m) => [m.id, m.status, m.publisher])).toEqual([
      [`${EPOCH}:1`, 'sent', 'alice'],
      [`${EPOCH}:2`, 'sent', 'bob'],
    ]);
  });

  it('marks a failed send and retries it with the same idempotency key', async () => {
    const { c, conn } = await connected();
    const room = c.topic('chat/45');
    room.messages.open();
    const p = room.publish('message', 'x').catch((e: RealtimeError) => e);
    const f = await conn.next('publish');
    conn.reply(f.corr, { type: 'opError', code: Code.Forbidden, message: 'no', retryAfterMs: 0, topicId: 0n });
    expect(await p).toMatchObject({ code: Code.Forbidden });
    const failed = room.messages.getSnapshot()[0]!;
    expect(failed).toMatchObject({ status: 'failed', error: { code: Code.Forbidden } });
    const again = failed.retry!();
    expect(room.messages.getSnapshot()[0]!.status).toBe('pending');
    const f2 = await conn.next('publish');
    expect(f2.msg.publish.idempotencyKey).toEqual(f.msg.publish.idempotencyKey);
    conn.reply(f2.corr, ack(3n));
    await again;
    expect(room.messages.getSnapshot()[0]!.status).toBe('sent');
    expect(room.messages.getSnapshot()[0]!.retry).toBeUndefined();
  });

  it('keeps signal views current while an application handler is blocked', async () => {
    const { c, conn } = await connected({ signalTtlMs: 100 });
    const room = c.topic('chat/blocked');
    const typing = room.values('typing');
    typing.open();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let started = false;
    const sub = room.subscribe(async (m) => {
      if (m.delivery === 'stream') {
        started = true;
        await blocked;
      }
    });
    try {
      const s = await conn.next('subscribe');
      conn.reply(s.corr, {
        type: 'subAck', topicId: 9n, delivery: DeliveryClass.Unspecified,
        catchingUp: false, snapshotFollows: false,
        deliveries: [DeliveryClass.Durable, DeliveryClass.Ephemeral],
      });
      await sub.ready;
      conn.reply(0n, {
        type: 'deliver', topicId: 9n, delivery: DeliveryClass.Unspecified, replayed: false,
        events: [event(9n, EPOCH, 1n, 'blocked', { delivery: DeliveryClass.Durable, name: 'message' })],
      });
      await until(() => started);
      conn.reply(0n, {
        type: 'deliver', topicId: 9n, delivery: DeliveryClass.Unspecified, replayed: false,
        events: [event(9n, 0n, 0n, 'typing', { delivery: DeliveryClass.Ephemeral, name: 'typing', publisher: 'bob' })],
      });
      await until(() => typing.has('bob'));
      await until(() => !typing.has('bob'), 1_000, 'signal expiry during blocked handler');
      expect(sub.cursor).toBeUndefined();
      conn.reply(0n, {
        type: 'deliver', topicId: 9n, delivery: DeliveryClass.Unspecified, replayed: false,
        events: [event(9n, 0n, 0n, 'typing', { delivery: DeliveryClass.Ephemeral, name: 'typing', publisher: 'carol' })],
      });
      await until(() => typing.has('carol'));
      conn.reply(0n, {
        type: 'snapshot', topicId: 9n, snapshotId: 10n, chunk: 0, lastChunk: true, events: [],
      });
      await until(() => typing.size === 0, 1_000, 'empty snapshot clears signal view');
      expect(sub.cursor).toBeUndefined();
    } finally {
      release();
    }
    await until(() => sub.cursor?.seq === 1n);
  });

  it('uses server signal deadlines in public WebSocket views instead of the fallback', async () => {
    const { c, conn } = await connected({ signalTtlMs: 10 });
    const room = c.topic('chat/server-expiry');
    const sub = room.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 9n, delivery: DeliveryClass.Ephemeral, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    const serverTimeMs = 1_700_000_000_000n;
    conn.reply(0n, { type: 'deliver', topicId: 9n, delivery: DeliveryClass.Ephemeral, replayed: false,
      signalClock: { serverTimeMs, receivedAt: 0 },
      events: [
        event(9n, 0n, 0n, 'long', { delivery: DeliveryClass.Ephemeral, publisher: 'long', expiresAtMs: serverTimeMs + 500n }),
        event(9n, 0n, 0n, 'expired', { delivery: DeliveryClass.Ephemeral, publisher: 'expired', expiresAtMs: serverTimeMs }),
      ] });
    const values = room.values();
    values.open();
    await until(() => values.has('long'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(values.has('long')).toBe(true);
    expect(values.has('expired')).toBe(false);
    await until(() => values.size === 0, 2_000, 'server signal expiry');
  });

  it('keeps values per event name and expires signals after the TTL', async () => {
    const { c, conn } = await connected({ signalTtlMs: 60 });
    const room = c.topic('chat/45');
    room.values().open();
    room.values('location').open();
    room.values('read').open();
    room.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, {
      type: 'subAck',
      topicId: 9n,
      delivery: DeliveryClass.Unspecified,
      catchingUp: false,
      snapshotFollows: false,
      deliveries: [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral],
    });
    const typing = room.values('typing');
    typing.open();
    let typingChanges = 0;
    typing.subscribe(() => typingChanges++);
    // Subscribed before the delivery, so the 60 ms signal cannot expire unseen.
    const delivered = whenView(typing, () => typing.size === 1, 'signal');
    conn.reply(0n, {
      type: 'deliver',
      topicId: 9n,
      delivery: DeliveryClass.Unspecified,
      replayed: false,
      events: [
        event(9n, 0n, 0n, 'a', { delivery: DeliveryClass.LastValue, name: 'read', key: 'bob' }),
        event(9n, 0n, 0n, 'b', { delivery: DeliveryClass.LastValue, name: 'location', key: 'bob' }),
        event(9n, 0n, 0n, 'c', { delivery: DeliveryClass.Ephemeral, name: 'typing', publisher: 'carol' }),
      ],
    });
    await delivered;
    // Same turn as the notification: no timer, and so no expiry, can run in between.
    expect(room.values('read').get('bob')?.data).toBe('a');
    expect(room.values('location').get('bob')?.data).toBe('b');
    expect([...typing.keys()]).toEqual(['carol']);
    expect([...room.values().keys()].sort()).toEqual(['location/bob', 'read/bob', 'typing/carol']);
    await whenView(typing, () => typing.size === 0, 'signal expiry');
    expect(typingChanges).toBeGreaterThanOrEqual(2);
  });
  it('honors signal deadlines in live values and snapshots without renewing repeated signals', async () => {
    const { c, conn } = await connected({ signalTtlMs: 30 });
    const room = c.topic('chat/45');
    const sub = room.subscribe();
    const request = await conn.next('subscribe');
    conn.reply(request.corr, {
      type: 'subAck', topicId: 9n, delivery: DeliveryClass.Unspecified, catchingUp: false,
      snapshotFollows: false, deliveries: [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral],
    });
    await sub.ready;
    const clock = 1_800_000_000_000n;
    const finite = event(9n, EPOCH, 0n, 'on', { delivery: DeliveryClass.Ephemeral, version: 1n, name: 'typing', publisher: 'alice', expiresAtMs: clock + 350n });
    const indefinite = event(9n, EPOCH, 0n, 'on', { delivery: DeliveryClass.Ephemeral, version: 2n, name: 'typing', publisher: 'bob', expiresAtMs: (1n << 64n) - 1n });
    const expired = event(9n, EPOCH, 0n, 'old', { delivery: DeliveryClass.Ephemeral, version: 3n, name: 'typing', publisher: 'carol', expiresAtMs: clock - 1n });
    const snapshot = (id: bigint, events: WireEvent[], sample: bigint) => conn.onPacket(encodeServerPacket(
      [{ corr: 0n, msg: { type: 'snapshot', topicId: 9n, snapshotId: id, chunk: 0, lastChunk: true, events } }], 'RTES', sample,
    ));
    snapshot(1n, [finite, indefinite, expired], clock);
    // Snapshots are applied synchronously: the view is created after this one.
    const typing = room.values('typing');
    typing.open();
    expect([...typing.keys()].sort()).toEqual(['alice', 'bob']);
    await whenView(typing, () => !typing.has('alice'), 'authoritative expiry');
    expect(typing.has('bob')).toBe(true);
    // A repeated snapshot carrying the same event and an older clock sample
    // cannot resurrect the expired value.
    snapshot(2n, [finite, indefinite], clock);
    expect([...typing.keys()]).toEqual(['bob']);
    const replacement = { ...finite, version: 4n, expiresAtMs: clock + 500n };
    const replaced = whenView(typing, () => typing.has('alice'), 'replacement signal');
    conn.onPacket(encodeServerPacket([{ corr: 0n, msg: { type: 'deliver', topicId: 9n, delivery: DeliveryClass.Ephemeral, replayed: false, events: [replacement] } }], 'RTES', clock));
    await replaced;
    expect(typing.has('bob')).toBe(true);
  });
});

describe('topic sets', () => {
  async function connected(limits: Partial<import('../src').Session['limits']> = {}) {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome({ limits });
    await c.connect();
    return { c, conn };
  }
  const subAck = (topicId: bigint) =>
    ({ type: 'subAck', topicId, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] }) as const;

  it('subscribes 200 topics in 4 packets and settles ready once every topic answered', async () => {
    const { c, conn } = await connected();
    const names = Array.from({ length: 200 }, (_, i) => `chat/${i}`);
    const before = conn.packets;
    const sub = c.topic(names).subscribe({ types: ['stream'] });
    await until(() => conn.sent('subscribe').length === 200);
    expect(conn.packets - before).toBe(4);
    const frames = conn.sent('subscribe');
    expect(frames.every((f) => f.msg.type === 'subscribe' && f.msg.subscribe.types?.[0] === DeliveryClass.Durable)).toBe(true);
    frames.forEach((f, i) => (i === 7 ? conn.reply(f.corr, { type: 'opError', code: Code.Forbidden, message: 'no', retryAfterMs: 0, topicId: 0n }) : conn.reply(f.corr, subAck(BigInt(i + 1)))));
    const { ok, failed } = await sub.ready;
    expect(ok).toHaveLength(199);
    expect(failed).toEqual([{ topic: 'chat/7', error: expect.objectContaining({ code: Code.Forbidden }) }]);
  });

  it('continues set iteration when one member ends', async () => {
    const { c, conn } = await connected();
    const sub = c.topic(['chat/s1', 'chat/s2']).subscribe();
    const a = await conn.next('subscribe'), b = await conn.next('subscribe');
    conn.reply(a.corr, subAck(1n)); conn.reply(b.corr, subAck(2n));
    await sub.ready;
    const errors: Error[] = [];
    sub.on('error', (err) => errors.push(err));
    const iterator = sub[Symbol.asyncIterator]();
    const next = iterator.next();
    conn.reply(0n, { type: 'subEnded', topicId: 1n, code: Code.Forbidden, message: 'ended' });
    conn.reply(0n, { type: 'deliver', topicId: 2n, delivery: DeliveryClass.Durable, replayed: false, events: [event(2n, EPOCH, 1n, 'still active')] });
    expect((await next).value.data).toBe('still active');
    await until(() => errors.length === 1);
    expect(errors[0]).toMatchObject({ code: Code.Forbidden });
    await sub.unsubscribe();
    expect((await iterator.next()).done).toBe(true);
  });

  it('rejects ready with strict: true when a topic fails', async () => {
    const { c, conn } = await connected();
    const sub = c.topic(['a/1', 'a/2']).subscribe({ strict: true });
    const [f1, f2] = [await conn.next('subscribe'), await conn.next('subscribe')];
    conn.reply(f1.corr, subAck(1n));
    conn.reply(f2.corr, { type: 'opError', code: Code.Forbidden, message: 'no', retryAfterMs: 0, topicId: 0n });
    await expect(sub.ready).rejects.toMatchObject({ code: Code.Forbidden, topic: 'a/2' });
  });

  it('applies add and remove to the live subscription and delivers every topic to one handler', async () => {
    const { c, conn } = await connected();
    const got: string[] = [];
    const inbox = c.topic(['chat/a']);
    const sub = inbox.subscribe((m) => void got.push(`${m.topic}:${m.data}`));
    conn.reply((await conn.next('subscribe')).corr, subAck(1n));
    await sub.ready;
    inbox.add('chat/b');
    const sb = await conn.next('subscribe');
    expect(sb.msg.subscribe.topic).toEqual({ name: 'chat/b' });
    conn.reply(sb.corr, subAck(2n));
    conn.reply(0n, { type: 'deliver', topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, EPOCH, 1n, 'x')] });
    conn.reply(0n, { type: 'deliver', topicId: 2n, delivery: DeliveryClass.Durable, replayed: false, events: [event(2n, EPOCH, 1n, 'y')] });
    await until(() => got.length === 2);
    expect(got.sort()).toEqual(['chat/a:x', 'chat/b:y']);
    inbox.remove('chat/a');
    const u = await conn.next('unsubscribe');
    expect(u.msg.topic).toEqual({ id: 1n });
    expect(sub.topics).toEqual(['chat/b']);
    expect(inbox.get('chat/b').name).toBe(c.topic('chat/b').name);
    expect(inbox.get('chat/b')).not.toBe(c.topic('chat/b'));
  });

  it('fails topics beyond limits.maxSubscriptions locally, before sending', async () => {
    const { c, conn } = await connected({ maxSubscriptions: 2 });
    const sub = c.topic(['x/1', 'x/2', 'x/3']).subscribe();
    const frames = [await conn.next('subscribe'), await conn.next('subscribe')];
    frames.forEach((f, i) => conn.reply(f.corr, subAck(BigInt(i + 1))));
    const { ok, failed } = await sub.ready;
    expect(ok).toEqual(['x/1', 'x/2']);
    expect(failed).toEqual([{ topic: 'x/3', error: expect.objectContaining({ code: Code.QuotaExceeded, local: true }) }]);
    expect(conn.sent('subscribe')).toHaveLength(2);
  });

  it('publishes to every topic and resolves with one receipt each', async () => {
    const { c, conn } = await connected();
    const p = c.topic(['n/1', 'n/2']).publish('notice', 'hi');
    const [a, b] = [await conn.next('publish'), await conn.next('publish')];
    expect([a.msg.publish.topic, b.msg.publish.topic]).toEqual([{ name: 'n/1' }, { name: 'n/2' }]);
    conn.reply(a.corr, { type: 'pubAck', topicId: 1n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq: 1n }, duplicate: false, serverTsMs: 1 });
    conn.reply(b.corr, { type: 'pubAck', topicId: 2n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq: 4n }, duplicate: false, serverTsMs: 1 });
    expect((await p).map((r) => [r.topic, r.id])).toEqual([
      ['n/1', `${EPOCH}:1`],
      ['n/2', `${EPOCH}:4`],
    ]);
  });
});

describe('client.on and system topics', () => {
  async function connected(welcome: Parameters<import('./support/fake-transport').FakeConn['welcome']>[0] = {}) {
    const fake = new FakeStreamTransport();
    const c = client(fake, { token: mintToken('alice') });
    const conn = await fake.nextConn();
    await conn.welcome({ identity: 'alice', ...welcome });
    await c.connect();
    return { c, conn };
  }
  const subAck = (topicId: bigint) =>
    ({ type: 'subAck', topicId, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows: false, deliveries: [DeliveryClass.Durable, DeliveryClass.Ephemeral] }) as const;

  it('hears every received event, filtered by topic pattern, delivery, event, publisher and self', async () => {
    const { c, conn } = await connected();
    const all: string[] = [];
    const typing: string[] = [];
    const fromBob: string[] = [];
    const notMine: string[] = [];
    c.on((e) => void all.push(`${e.topic}:${e.name}`));
    c.on({ topic: 'chat/*', delivery: 'signal', event: 'typing' }, (e) => void typing.push(e.publisher));
    c.on({ publisher: ['bob'] }, (e) => void fromBob.push(e.name));
    const offNotMine = c.on({ self: false, event: ['message', 'read'] }, (e) => void notMine.push(e.publisher));
    c.topic('chat/1').subscribe();
    c.topic('dm/9').subscribe();
    const [s1, s2] = [await conn.next('subscribe'), await conn.next('subscribe')];
    conn.reply(s1.corr, subAck(1n));
    conn.reply(s2.corr, subAck(2n));
    conn.reply(0n, {
      type: 'deliver',
      topicId: 1n,
      delivery: DeliveryClass.Unspecified,
      replayed: false,
      events: [
        event(1n, EPOCH, 1n, 'm', { delivery: DeliveryClass.Durable, name: 'message', publisher: 'alice' }),
        event(1n, 0n, 0n, 't', { delivery: DeliveryClass.Ephemeral, name: 'typing', publisher: 'bob' }),
      ],
    });
    conn.reply(0n, {
      type: 'deliver',
      topicId: 2n,
      delivery: DeliveryClass.Unspecified,
      replayed: false,
      events: [event(2n, EPOCH, 1n, 'd', { delivery: DeliveryClass.Durable, name: 'message', publisher: 'bob' })],
    });
    await until(() => all.length === 3);
    // In order within a topic; no order across topics.
    expect(all.filter((x) => x.startsWith('chat/1'))).toEqual(['chat/1:message', 'chat/1:typing']);
    expect(all).toContain('dm/9:message');
    expect(typing).toEqual(['bob']);
    expect(fromBob.sort()).toEqual(['message', 'typing']);
    expect(notMine).toEqual(['bob']);
    offNotMine();
  });

  it('reports listener errors on client.connection and keeps delivering', async () => {
    const { c, conn } = await connected();
    const errors: unknown[] = [];
    c.connection.on('error', (e) => errors.push(e));
    c.on(() => {
      throw new Error('boom');
    });
    const got: string[] = [];
    c.topic('chat/1').subscribe((m) => void got.push(m.data as string));
    conn.reply((await conn.next('subscribe')).corr, subAck(1n));
    conn.reply(0n, { type: 'deliver', topicId: 1n, delivery: DeliveryClass.Durable, replayed: false, events: [event(1n, EPOCH, 1n, 'x')] });
    await until(() => got.length === 1);
    expect(errors).toHaveLength(1);
  });

  it('accepts the readable system topics and rejects other $ names', async () => {
    const { c } = await connected();
    expect(c.topic('$presence/chat/1').name).toBe('$presence/chat/1');
    expect(c.topic('$online/user:7').name).toBe('$online/user:7');
    expect(c.topic('$user/alice').name).toBe('$user/alice');
    expect(() => c.topic('$conn/1')).toThrow(/reserved/);
    expect(() => c.topic('$presence/')).toThrow(RealtimeError);
  });

  it('follows its own $user topic when the node offers user-topics', async () => {
    const { conn } = await connected({ features: ['user-topics'] });
    const s = await conn.next('subscribe');
    expect(s.msg.subscribe.topic).toEqual({ name: '$user/alice' });
  });

  it('does not follow $user without the feature, or when anonymous', async () => {
    const plain = await connected();
    const anon = await connected({ features: ['user-topics'], identity: 'anon:1', anonymous: true });
    expect(anon.c.session).toMatchObject({ identity: null, anonymous: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(plain.conn.sent('subscribe')).toHaveLength(0);
    expect(anon.conn.sent('subscribe')).toHaveLength(0);
  });
});

describe('local store', () => {
  it('wipes the old identity\'s data when the identity changes, and on close({ clear: true })', async () => {
    const store = memoryStore();
    await store.set(`fw/${DEV_SEGMENT}/alice/c/chat%2Fa`, '1:1');
    await store.set(`fw/${DEV_SEGMENT}/carol/c/chat%2Fa`, '1:1');
    const fake = new FakeStreamTransport();
    const c = client(fake, { store });
    await (await fake.nextConn()).welcome();
    await c.connect();
    await c.updateToken(mintToken('bob'));
    expect(await store.keys(`fw/${DEV_SEGMENT}/alice/`)).toEqual([]);
    await (await fake.nextConn()).welcome({ identity: 'bob' });
    await until(() => c.session?.identity === 'bob');
    await store.set(`fw/${DEV_SEGMENT}/bob/c/x`, '1:1');
    await c.close({ clear: true });
    expect(await store.keys(`fw/${DEV_SEGMENT}/bob/`)).toEqual([]);
    expect(await store.keys(`fw/${DEV_SEGMENT}/carol/`)).toHaveLength(1); // other identities untouched
  });

  it('drops stored data of topics the token no longer grants', async () => {
    const store = memoryStore();
    await store.set(`fw/${DEV_SEGMENT}/alice/c/chat%2Fa`, '1:1');
    await store.set(`fw/${DEV_SEGMENT}/alice/c/secret%2Fx`, '1:1');
    const fake = new FakeStreamTransport();
    const c = client(fake, { store, token: mintToken('alice', { cap: [{ topic: 'chat/*', ops: ['subscribe'] }] }) });
    await (await fake.nextConn()).welcome();
    await c.connect();
    for (let i = 0; i < 100 && (await store.keys(`fw/${DEV_SEGMENT}/alice/`)).length !== 1; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await store.keys(`fw/${DEV_SEGMENT}/alice/`)).toEqual([`fw/${DEV_SEGMENT}/alice/c/chat%2Fa`]);
  });
});

describe('persistent outbox', () => {
  const persistentStore = () => ({ ...memoryStore(), persistent: true });
  const outboxKeys = async (store: ReturnType<typeof persistentStore>) => store.keys(`fw/${DEV_SEGMENT}/alice/o/`);
  async function waitFor(fn: () => Promise<boolean>) {
    for (let i = 0; i < 200 && !(await fn()); i++) await new Promise((r) => setTimeout(r, 5));
  }

  it('sends a publish left by a reload exactly once after the next connect, with the same key', async () => {
    const store = persistentStore();
    const down = new FakeStreamTransport();
    down.refuse = 1_000_000;
    const before = client(down, { store });
    const lost = before.topic('chat/1').publish('message', 'sent during an outage').catch((e: RealtimeError) => e);
    await waitFor(async () => (await outboxKeys(store)).length === 1);
    expect(await outboxKeys(store)).toHaveLength(1);

    // The page reloads: a new client on the same store.
    const up = new FakeStreamTransport();
    const after = client(up, { store });
    const conn = await up.nextConn();
    await conn.welcome();
    const f = await conn.next('publish');
    expect(f.msg.publish).toMatchObject({ topic: { name: 'chat/1' }, name: 'message' });
    expect(new TextDecoder().decode(f.msg.publish.payload)).toBe('sent during an outage');
    conn.reply(f.corr, { type: 'pubAck', topicId: 1n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq: 1n }, duplicate: false, serverTsMs: 1 });
    await waitFor(async () => (await outboxKeys(store)).length === 0);
    expect(await outboxKeys(store)).toEqual([]);
    await new Promise((r) => setTimeout(r, 20));
    expect(conn.sent('publish')).toHaveLength(1);
    void after;
    void lost;
  });

  it('drops entries older than the idempotency window and reports them', async () => {
    const store = persistentStore();
    const down = new FakeStreamTransport();
    down.refuse = 1_000_000;
    const before = client(down, { store });
    before.topic('chat/1').publish('message', 'too old').catch(() => {});
    await waitFor(async () => (await outboxKeys(store)).length === 1);
    await new Promise((r) => setTimeout(r, 30));
    const up = new FakeStreamTransport();
    const after = client(up, { store, outbox: { maxAgeMs: 10 } });
    const errors: RealtimeError[] = [];
    after.connection.on('error', (e) => errors.push(e as RealtimeError));
    await (await up.nextConn()).welcome();
    await until(() => errors.length === 1);
    expect(errors[0]).toMatchObject({ code: Code.Timeout, topic: 'chat/1' });
    expect(await outboxKeys(store)).toEqual([]);
  });

  it('keeps publishes waiting while offline instead of failing them', async () => {
    const store = persistentStore();
    const fake = new FakeStreamTransport();
    const c = client(fake, { store, offlineAfterMs: 30, reconnect: { initialDelayMs: 5, maxDelayMs: 20 } });
    await (await fake.nextConn()).welcome();
    await c.connect();
    fake.refuse = 1_000;
    fake.conns[0]!.drop();
    await until(() => c.connection.state === 'offline', 2_000);
    const p = c.topic('chat/1').publish('message', 'while offline');
    fake.refuse = 0;
    const conn = await fake.nextConn(2_000);
    await conn.welcome();
    const f = await conn.next('publish');
    conn.reply(f.corr, { type: 'pubAck', topicId: 1n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq: 2n }, duplicate: false, serverTsMs: 1 });
    await expect(p).resolves.toMatchObject({ id: `${EPOCH}:2` });
  });
});

describe('message cache', () => {
  it('flushes a just-delivered cached message before closing', async () => {
    const store = { ...memoryStore(), persistent: true };
    const fake = new FakeStreamTransport();
    const c = client(fake, { store });
    const conn = await fake.nextConn();
    await conn.welcome(); await c.connect();
    const room = c.topic('chat/flush');
    room.messages.open();
    const sub = room.subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 9n, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] });
    await sub.ready;
    conn.reply(0n, { type: 'deliver', topicId: 9n, delivery: DeliveryClass.Durable, replayed: false, events: [event(9n, EPOCH, 1n, 'cached')] });
    await until(() => room.messages.getSnapshot().length === 1);
    await c.close();
    expect(await store.get(`fw/${DEV_SEGMENT}/alice/m/chat%2Fflush`)).toContain('Y2FjaGVk');
  });
  it('renders cached messages and values on reload, then confirms them when the node answers', async () => {
    const store = { ...memoryStore(), persistent: true };
    const fake = new FakeStreamTransport();
    const first = client(fake, { store });
    const conn = await fake.nextConn();
    await conn.welcome();
    await first.connect();
    first.topic('chat/45').messages.open();
    first.topic('chat/45').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, {
      type: 'subAck',
      topicId: 9n,
      delivery: DeliveryClass.Unspecified,
      catchingUp: false,
      snapshotFollows: false,
      deliveries: [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral],
    });
    conn.reply(0n, {
      type: 'deliver',
      topicId: 9n,
      delivery: DeliveryClass.Unspecified,
      replayed: false,
      events: [
        event(9n, EPOCH, 1n, 'one', { delivery: DeliveryClass.Durable, name: 'message' }),
        event(9n, EPOCH, 2n, 'two', { delivery: DeliveryClass.Durable, name: 'message' }),
        event(9n, 0n, 0n, 'r', { delivery: DeliveryClass.LastValue, name: 'read', key: 'bob' }),
        event(9n, 0n, 0n, 't', { delivery: DeliveryClass.Ephemeral, name: 'typing' }),
      ],
    });
    await until(() => first.topic('chat/45').messages.getSnapshot().length === 2);
    for (let i = 0; i < 100 && (await store.keys(`fw/${DEV_SEGMENT}/alice/v/`)).length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    expect(await store.keys(`fw/${DEV_SEGMENT}/alice/m/`)).toEqual([`fw/${DEV_SEGMENT}/alice/m/chat%2F45`]);

    // Reload: a new client renders from the cache before it is even connected.
    const fake2 = new FakeStreamTransport();
    const second = client(fake2, { store });
    const room = second.topic('chat/45');
    room.messages.open();
    room.values('typing').open();
    room.values('read').open();
    room.subscribe();
    await until(() => room.messages.getSnapshot().length === 2);
    expect(room.messages.getSnapshot().map((m) => [m.data, m.fromCache])).toEqual([
      ['one', true],
      ['two', true],
    ]);
    expect(room.values('read').get('bob')).toMatchObject({ data: 'r', fromCache: true });
    expect(room.values('typing').size).toBe(0); // signals are never stored

    const conn2 = await fake2.nextConn();
    await conn2.welcome();
    const s2 = await conn2.next('subscribe');
    expect(s2.msg.subscribe).toMatchObject({ start: StartAt.After, cursor: { epoch: EPOCH, seq: 2n } });
    conn2.reply(s2.corr, {
      type: 'subAck',
      topicId: 9n,
      delivery: DeliveryClass.Unspecified,
      catchingUp: false,
      snapshotFollows: true,
      deliveries: [DeliveryClass.Durable, DeliveryClass.LastValue],
    });
    conn2.reply(0n, {
      type: 'snapshot',
      topicId: 9n,
      snapshotId: 1n,
      chunk: 0,
      lastChunk: true,
      events: [event(9n, 0n, 0n, 'r2', { delivery: DeliveryClass.LastValue, name: 'read', key: 'bob' })],
    });
    await until(() => room.values('read').get('bob')?.data === 'r2');
    expect(room.values('read').get('bob')!.fromCache).toBe(false);
    expect(room.messages.getSnapshot().every((m) => !m.fromCache)).toBe(true);
  });
});

describe('defineTopic', () => {
  type Chat = { message: { text: string }; typing: { on: boolean }; read: { upTo: string } };
  const chatRoom = defineTopic<Chat>()('chat/{room}', {
    events: { message: 'stream', typing: { delivery: 'signal', ttlMs: 3_000 }, read: { delivery: 'kv', keyIsPublisher: true, ttlMs: 30 * 86_400_000 } },
    access: 'members',
    presence: true,
  });

  it('builds names, the topic rule and the member ops from one definition', () => {
    expect(chatRoom.topic({ room: '45' })).toBe('chat/45');
    expect(() => chatRoom.topic({ room: 'a/b' })).toThrow(RealtimeError);
    expect(() => chatRoom.topic({ room: 'with space' })).toThrow(RealtimeError);
    expect(chatRoom.rule()).toEqual({
      pattern: 'chat/*',
      types: ['kv', 'signal', 'stream'],
      events: {
        message: { delivery: 'stream' },
        typing: { delivery: 'signal', ttl_ms: 3_000 },
        read: { delivery: 'kv', key_is_publisher: true, ttl_ms: 30 * 86_400_000 },
      },
      strict_events: true,
      access: 'members',
      presence: true,
    });
    expect(chatRoom.memberOps()).toEqual(['subscribe', 'publish', 'signal', 'set', 'presence']);
    expect(JSON.parse(JSON.stringify(chatRoom.rule())).events.read).toEqual({ delivery: 'kv', key_is_publisher: true, ttl_ms: 30 * 86_400_000 });
    expect(() => defineTopic('chat/{room}', { events: { '': 'stream' } })).toThrow(/event name/);
    expect(() => defineTopic('chat/{room}', { events: { ['é'.repeat(33)]: 'stream' } })).toThrow(/64 UTF-8 bytes/);
    expect(defineTopic('chat/{room}', { events: { ['é'.repeat(32)]: 'stream' } }).rule().events['é'.repeat(32)]).toEqual({ delivery: 'stream' });
    const unusual = defineTopic('chat/{room}', { events: { ['__proto__']: 'stream', constructor: 'kv' } });
    expect(Object.keys(unusual.rule().events)).toEqual(['__proto__', 'constructor']);
    expect(JSON.parse(JSON.stringify(unusual.rule())).events['__proto__']).toEqual({ delivery: 'stream' });
    expect(Object.isFrozen(chatRoom.events.read)).toBe(true);
    expect(() => defineTopic('chat/{room}', { events: { message: { delivery: 'stream', ttlMs: 5 } } })).toThrow(/kv and signal/);
    expect(() => defineTopic('chat/{room}', { events: { typing: { delivery: 'signal', keyIsPublisher: true } } })).toThrow(/kv events only/);
    for (const delivery of ['kv', 'signal'] as const) {
      for (const ttlMs of [-1, 1.5, NaN, Infinity, 0x100000000]) {
        expect(() => defineTopic('chat/{room}', { events: { value: { delivery, ttlMs } } })).toThrow(/ttlMs must be an integer/);
      }
      for (const ttlMs of [0, 0xffffffff]) {
        expect(defineTopic('chat/{room}', { events: { value: { delivery, ttlMs } } }).rule().events.value).toEqual({ delivery, ttl_ms: ttlMs });
      }
    }
  });

  it('fills in each event\'s delivery and state TTL, and refuses events outside the map', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    const room = chatRoom.open(c, { room: '45' });
    expect(room.name).toBe(c.topic('chat/45').name);
    expect(room).not.toBe(c.topic('chat/45'));
    await expect(room.publish('typing', { on: true })).resolves.toBeUndefined();
    room.publish('read', { upTo: 'x' }).catch(() => {});
    const [typing, read] = [await conn.next('publish'), await conn.next('publish')];
    expect(typing.msg.publish).toMatchObject({ name: 'typing', delivery: DeliveryClass.Ephemeral, ack: AckMode.NoAck, ttlMs: 3_000 });
    expect(typing.msg.publish.idempotencyKey).toBeUndefined();
    expect(typing.msg.publish.key).toBeUndefined();
    expect(read.msg.publish).toMatchObject({ name: 'read', delivery: DeliveryClass.LastValue, ttlMs: 30 * 86_400_000 });
    for (const ttlMs of [800, 0, 0xffffffff]) {
      await expect(room.publish('typing', { on: true }, { ttlMs })).resolves.toBeUndefined();
      expect((await conn.next('publish')).msg.publish).toMatchObject({ ttlMs, ack: AckMode.NoAck });
    }
    const raw = c.topic('chat/raw');
    await expect(raw.publish('typing', true, { delivery: 'signal', ttlMs: 1_500 })).resolves.toBeUndefined();
    expect((await conn.next('publish')).msg.publish).toMatchObject({ ttlMs: 1_500, ack: AckMode.NoAck, delivery: DeliveryClass.Ephemeral });
    for (const ttlMs of [-1, 1.5, NaN, Infinity, 0x100000000]) {
      await expect(room.publish('typing', { on: true }, { ttlMs })).rejects.toMatchObject({ code: Code.InvalidArgument, local: true });
      await expect(room.publish('read', { upTo: 'x' }, { ttlMs })).rejects.toMatchObject({ code: Code.InvalidArgument, local: true });
    }
    await expect(room.publish('message', { text: 'x' }, { ttlMs: 1 })).rejects.toMatchObject({ code: Code.InvalidArgument, local: true });
    await expect(room.publish('typing', { on: true }, { key: 'user' })).rejects.toMatchObject({ code: Code.InvalidArgument, local: true });
    await expect(room.publish('typing', { on: true }, { remove: true })).rejects.toMatchObject({ code: Code.InvalidArgument, local: true });
    await expect(room.publish('message', { text: 'x' }, { delivery: 'signal' } as never)).rejects.toMatchObject({ code: Code.ClassMismatch, local: true });
    await expect((room as unknown as import('../src').Topic).publish('reads', {})).rejects.toMatchObject({ code: Code.InvalidArgument });
  });
});

describe('http long-poll', () => {
  it('probes a new topic, then long-polls after the last cursor, and publishes by POST', async () => {
    let published = 0;
    let polls = 0;
    const http = new FakeRequestTransport(async (path, _token, frames, signal) => {
      const f = frames[0]!;
      if (path === '/v1/publish') {
        return {
          frames: frames.map((fr) =>
            fr.msg.type === 'ping'
              ? { corr: fr.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } as const }
              : { corr: fr.corr, msg: { type: 'pubAck', topicId: 7n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq: BigInt(++published) }, duplicate: false, serverTsMs: 1 } as const },
          ),
        };
      }
      if (f.msg.type !== 'poll') throw new Error('expected poll');
      polls++;
      await new Promise((r) => setImmediate(r));
      const t = f.msg.poll.topics[0]!;
      if (f.msg.poll.waitMs === 0) {
        // The probe.
        expect(t).toMatchObject({ topic: { name: 'chat/lobby' }, start: StartAt.Oldest });
        return {
          frames: [
            { corr: f.corr, msg: { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, latest: { epoch: EPOCH, seq: 1n }, snapshotFollows: false, deliveries: [] } },
            { corr: f.corr, msg: { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: true, events: [event(7n, EPOCH, 1n, 'first')] } },
            { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } },
          ],
        };
      }
      if (polls === 2) {
        expect(t).toMatchObject({ start: StartAt.After, cursor: { epoch: EPOCH, seq: 1n } });
        return {
          frames: [
            { corr: f.corr, msg: { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Durable, catchingUp: false, latest: { epoch: EPOCH, seq: 2n }, snapshotFollows: false, deliveries: [] } },
            { corr: f.corr, msg: { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Durable, replayed: true, events: [event(7n, EPOCH, 2n, 'second')] } },
            { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } },
          ],
        };
      }
      expect(t).toMatchObject({ start: StartAt.After, cursor: { epoch: EPOCH, seq: 2n } });
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r()));
      return { frames: [] };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' },
      transports: ['http'],
      token: mintToken('alice'),
      connectTimeoutMs: 0,
      transportOverrides: { request: http },
    });
    clients.push(c);
    await c.connect();
    expect(c.session?.identity).toBe('alice');
    const got: Message<string>[] = [];
    const sub = c.topic<{ '': string }>('chat/lobby').subscribe((m) => {
      got.push(m);
    }, { from: 'oldest' });
    await sub.ready;
    await until(() => got.length === 2);
    expect(got.map((m) => [m.data, m.replayed])).toEqual([
      ['first', true],
      ['second', false],
    ]);
    const r = await c.topic('chat/lobby').publish('message', 'hello');
    expect(r.id).toBe(`${EPOCH}:1`);
    const call = http.calls.find((x) => x.frames[0]!.msg.type === 'publish')!;
    expect(call.token).toBe(c['engine'].tokens['token']);
  });

  it('uses server signal deadlines in HTTP snapshot views', async () => {
    let polls = 0;
    const serverTimeMs = 1_700_000_000_000n;
    const http = new FakeRequestTransport(async (_path, _token, frames, signal) => {
      const f = frames[0]!;
      if (f.msg.type !== 'poll') return { frames: frames.map((fr) => ({ corr: fr.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } as const })) };
      if (++polls === 1) {
        return { frames: [
          { corr: f.corr, msg: { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Ephemeral, catchingUp: false, snapshotFollows: true, deliveries: [] } },
          { corr: f.corr, msg: { type: 'snapshot', topicId: 7n, snapshotId: 1n, chunk: 0, lastChunk: true,
            signalClock: { serverTimeMs, receivedAt: 0 },
            events: [event(7n, 0n, 0n, 'long', { delivery: DeliveryClass.Ephemeral, publisher: 'long', expiresAtMs: serverTimeMs + 500n })] } },
          { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } },
        ] };
      }
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve()));
      return { frames: [] };
    });
    const c = new Realtime({ endpoints: { http: 'http://fake' }, transports: ['http'],
      token: mintToken('alice'), connectTimeoutMs: 0, signalTtlMs: 10, transportOverrides: { request: http } });
    clients.push(c);
    await c.connect();
    const room = c.topic('chat/server-expiry');
    const values = room.values();
    values.open();
    await room.subscribe().ready;
    await until(() => values.has('long'));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(values.has('long')).toBe(true);
    await until(() => values.size === 0, 2_000, 'server signal expiry in poll');
  });

  it('resumes kv and signal changes of a room from the state version', async () => {
    const ALL = [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral];
    const bodies: SubscribeBody[] = [];
    const http = new FakeRequestTransport(async (_path, _token, frames, signal) => {
      const f = frames[0]!;
      if (f.msg.type !== 'poll') return { frames: frames.map((fr) => ({ corr: fr.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } as const })) };
      const t = f.msg.poll.topics[0]!;
      bodies.push(t);
      const ack = (state: bigint) =>
        ({ corr: f.corr, msg: { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows: !t.stateAfter, deliveries: ALL, stateLatest: { epoch: EPOCH, seq: state } } }) as const;
      const end = { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } } as const;
      if (bodies.length === 1) {
        // The probe: a room with one read receipt and no messages yet.
        const read = event(7n, EPOCH, 0n, 'm0', { delivery: DeliveryClass.LastValue, name: 'read', key: 'bob', version: 1n });
        return { frames: [ack(1n), { corr: f.corr, msg: { type: 'snapshot', topicId: 7n, snapshotId: 1n, chunk: 0, lastChunk: true, events: [read] } }, end] };
      }
      if (bodies.length === 2) {
        const read = event(7n, EPOCH, 0n, 'm1', { delivery: DeliveryClass.LastValue, name: 'read', key: 'bob', version: 2n });
        return { frames: [ack(2n), { corr: f.corr, msg: { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Unspecified, replayed: false, events: [read] } }, end] };
      }
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r()));
      return { frames: [] };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' },
      transports: ['http'],
      token: mintToken('alice'),
      connectTimeoutMs: 0,
      transportOverrides: { request: http },
    });
    clients.push(c);
    await c.connect();
    const room = c.topic('rooms/1');
    room.values('read').open();
    await room.subscribe().ready;
    await until(() => bodies.length >= 3);
    expect(room.values('read').get('bob')?.data).toBe('m1');
    // No stream events yet, so the stream part starts from the oldest; state resumes from the version.
    expect(bodies[1]).toMatchObject({ start: StartAt.Oldest, stateAfter: { epoch: EPOCH, seq: 1n } });
    expect(bodies[2]).toMatchObject({ stateAfter: { epoch: EPOCH, seq: 2n } });
  });

  it('keeps independent stream and state cursors across an empty state epoch replacement over HTTP', async () => {
    const ALL = [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral];
    const STATE = EPOCH + 1n;
    const NEW_STATE = EPOCH + 2n;
    const bodies: SubscribeBody[] = [];
    const http = new FakeRequestTransport(async (_path, _token, frames, signal) => {
      const f = frames[0]!;
      if (f.msg.type !== 'poll') return { frames: [{ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } }] };
      bodies.push(f.msg.poll.topics[0]!);
      const end = { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } } as const;
      const ack = (seq: bigint, epoch: bigint, version: bigint, snapshotFollows: boolean) =>
        ({ corr: f.corr, msg: { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Unspecified, catchingUp: false, latest: { epoch: EPOCH, seq }, snapshotFollows, deliveries: ALL, stateLatest: { epoch, seq: version } } }) as const;
      const deliver = (...events: WireEvent[]): ServerFrame => ({ corr: f.corr, msg: { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Unspecified, replayed: false, events } });
      const snap = (id: bigint, seq: bigint, events: WireEvent[]): ServerFrame => ({ corr: f.corr, msg: { type: 'snapshot', topicId: 7n, snapshotId: id, chunk: 0, lastChunk: true, fence: { epoch: EPOCH, seq }, events } });
      const stream = (seq: bigint, payload: string) => event(7n, EPOCH, seq, payload, { delivery: DeliveryClass.Durable, name: 'message' });
      const state = (epoch: bigint, version: bigint, name: string, payload: string) => event(7n, epoch, 0n, payload, { delivery: DeliveryClass.LastValue, name, key: 'bob', version });
      if (bodies.length === 1) {
        return { frames: [ack(1n, STATE, 2n, true), deliver(stream(1n, 'one')), snap(1n, 1n, [state(STATE, 1n, 'read', 'r'), state(STATE, 2n, 'location', 'l')]), end] };
      }
      if (bodies.length === 2) {
        return { frames: [ack(2n, STATE, 3n, false), deliver({ ...state(STATE, 3n, 'read', ''), tombstone: true }, stream(2n, 'two')), end] };
      }
      if (bodies.length === 3) {
        return { frames: [ack(2n, NEW_STATE, 0n, true), snap(2n, 2n, []), end] };
      }
      if (bodies.length === 4) {
        return { frames: [ack(3n, NEW_STATE, 1n, false), deliver(stream(3n, 'three'), state(NEW_STATE, 1n, 'read', 'new')), end] };
      }
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
      return { frames: [] };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' }, transports: ['http'], token: mintToken('alice'),
      connectTimeoutMs: 0, transportOverrides: { request: http },
    });
    clients.push(c);
    await c.connect();
    const room = c.topic('rooms/1');
    room.values('read').open();
    room.values().open();
    const streams: string[] = [];
    const snapshots: Message[][] = [];
    const sub = room.subscribe((m) => { if (m.delivery === 'stream') streams.push(String(m.data)); }, { from: 'oldest' });
    sub.on('snapshot', (s) => snapshots.push(s));
    await sub.ready;
    await until(() => bodies.length >= 5 && streams.length === 3);
    expect(bodies.slice(1, 5).map((b) => [b.cursor, b.stateAfter])).toEqual([
      [{ epoch: EPOCH, seq: 1n }, { epoch: STATE, seq: 2n }],
      [{ epoch: EPOCH, seq: 2n }, { epoch: STATE, seq: 3n }],
      [{ epoch: EPOCH, seq: 2n }, { epoch: NEW_STATE, seq: 0n }],
      [{ epoch: EPOCH, seq: 3n }, { epoch: NEW_STATE, seq: 1n }],
    ]);
    expect(streams).toEqual(['one', 'two', 'three']);
    expect(snapshots.map((s) => s.map((m) => m.name))).toEqual([['read', 'location'], []]);
    expect([...room.values().keys()]).toEqual(['read/bob']);
    expect(room.values('read').get('bob')?.data).toBe('new');
  });

  it.each(['stream', 'kv'] as const)('refreshes current state when an HTTP %s filter widens during a held poll', async (initial) => {
    const ALL = [DeliveryClass.Durable, DeliveryClass.LastValue, DeliveryClass.Ephemeral];
    const STATE = EPOCH + 1n;
    const version = { epoch: STATE, seq: 2n };
    const cursor = { epoch: EPOCH, seq: 1n };
    const filter = initial === 'stream' ? DeliveryClass.Durable : DeliveryClass.LastValue;
    const polls: { body: SubscribeBody; waitMs: number }[] = [];
    let aborted = false;
    const read = event(7n, STATE, 0n, 'read', { delivery: DeliveryClass.LastValue, name: 'read', key: 'bob', version: 1n });
    const typing = event(7n, STATE, 0n, 'typing', { delivery: DeliveryClass.Ephemeral, name: 'typing', publisher: 'bob', version: 2n, expiresAtMs: (1n << 64n) - 1n });
    const stream = (seq: bigint) => event(7n, EPOCH, seq, String(seq), { delivery: DeliveryClass.Durable, name: 'message' });
    const http = new FakeRequestTransport(async (_path, _token, frames, signal) => {
      const f = frames[0]!;
      if (f.msg.type !== 'poll') return { frames: [{ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } }] };
      const body = f.msg.poll.topics[0]!;
      polls.push({ body, waitMs: f.msg.poll.waitMs ?? 0 });
      const ack = (snapshotFollows: boolean, latest = cursor) => ({ corr: f.corr, msg: { type: 'subAck', topicId: 7n, delivery: DeliveryClass.Unspecified, catchingUp: false, snapshotFollows, deliveries: ALL, latest, stateLatest: version } }) as const;
      const end = { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } } as const;
      const snapshot = (id: bigint, events: WireEvent[]): ServerFrame => ({ corr: f.corr, msg: { type: 'snapshot', topicId: 7n, snapshotId: id, chunk: 0, lastChunk: true, fence: cursor, events } });
      const delivery = (...events: WireEvent[]): ServerFrame => ({ corr: f.corr, msg: { type: 'deliver', topicId: 7n, delivery: DeliveryClass.Unspecified, replayed: false, events } });
      if (polls.length === 1) {
        return { frames: [ack(initial === 'kv'), initial === 'kv' ? snapshot(1n, [read]) : delivery(stream(1n)), end] };
      }
      if (polls.length === 2) {
        await new Promise<void>((resolve) => {
          if (signal?.aborted) { aborted = true; resolve(); }
          else signal?.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
        });
        return { frames: [] };
      }
      if (polls.length === 3) return { frames: [ack(true), snapshot(2n, [read, typing]), end] };
      if (polls.length === 4) return { frames: [ack(false, { epoch: EPOCH, seq: 2n }), delivery(stream(2n)), end] };
      await new Promise<void>((resolve) => {
        if (signal?.aborted) resolve();
        else signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return { frames: [] };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' }, transports: ['http'], token: mintToken('alice'),
      connectTimeoutMs: 0, transportOverrides: { request: http },
    });
    clients.push(c);
    await c.connect();
    const room = c.topic('rooms/1');
    room.values('typing').open();
    room.values('read').open();
    const narrow: string[] = [];
    const wide: string[] = [];
    await room.subscribe((m) => { if (m.delivery === 'stream') narrow.push(String(m.data)); }, { types: [initial], from: 'oldest' }).ready;
    await until(() => polls.length >= 2);
    expect(polls[0]!.body.types).toEqual([filter]);
    expect(polls[1]!.body.stateAfter).toEqual(version);
    expect(polls[1]!.waitMs).toBeGreaterThan(0);
    const widened = room.subscribe((m) => { if (m.delivery === 'stream') wide.push(String(m.data)); });
    await widened.ready;
    await until(() => polls.length >= 5 && wide.length === 1, 3_000, 'widened state and stream delta');
    expect(aborted).toBe(true);
    expect(polls[2]!.waitMs).toBe(0);
    expect(polls[2]!.body).toMatchObject({ start: StartAt.After, cursor, types: [], snapshot: true });
    expect(polls[2]!.body.stateAfter).toBeUndefined();
    expect(polls[3]!.body.stateAfter).toEqual(version);
    expect(polls[3]!.body.cursor).toEqual(cursor);
    expect(polls[4]!.body.cursor).toEqual({ epoch: EPOCH, seq: 2n });
    expect(room.values('read').get('bob')?.data).toBe('read');
    expect(room.values('typing').get('bob')?.data).toBe('typing');
    expect(wide).toEqual(['2']);
    expect(narrow).toEqual(initial === 'stream' ? ['1', '2'] : []);
  });

  it.each(['connect', 'publish', 'poll'] as const)('stops HTTP on revocation during %s without refreshing', async (phase) => {
    const provider = vi.fn(() => mintToken('alice'));
    const http = new FakeRequestTransport((path, _token, frames) => {
      if (phase === 'connect' || (phase === 'poll' && path === '/v1/poll') || frames.some((f) => f.msg.type === 'publish')) {
        return { status: 401, frames: [{ corr: 0n, msg: { type: 'close', code: Code.AuthRevoked, reason: 'revoked', retryAfterMs: 0 } }] };
      }
      return { frames: frames.map((f) => ({ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } as const })) };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' },
      transports: ['http'],
      token: provider,
      connectTimeoutMs: 0,
      transportOverrides: { request: http },
    });
    clients.push(c);
    if (phase === 'connect') {
      await expect(c.connect()).rejects.toMatchObject({ code: Code.AuthRevoked });
    } else {
      await c.connect();
      if (phase === 'publish') {
        await expect(c.topic('chat/lobby').publish('message', 'hi')).rejects.toMatchObject({ code: Code.AuthRevoked });
      } else {
        const sub = c.topic('chat/lobby').subscribe();
        void sub.ready.catch(() => {});
      }
      await until(() => c.connection.state === 'failed');
    }
    expect(c.connection.error?.code).toBe(Code.AuthRevoked);
    await expect(c.connect()).rejects.toMatchObject({ code: Code.AuthRevoked });
    expect(provider).toHaveBeenCalledTimes(1);
    expect(http.calls).toHaveLength(phase === 'connect' ? 1 : 2);
  });

  it('refreshes the token once on a 401 AuthExpired', async () => {
    const tokens = [mintToken('alice'), mintToken('alice', { ttlSecs: 900 })];
    let i = 0;
    const http = new FakeRequestTransport((_path, token, frames) => {
      if (token === tokens[0]) {
        return { status: 401, frames: [{ corr: 0n, msg: { type: 'close', code: Code.AuthExpired, reason: 'expired', retryAfterMs: 0 } }] };
      }
      return { frames: frames.map((f) => ({ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } as const })) };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' },
      transports: ['http'],
      token: () => tokens[i++]!,
      connectTimeoutMs: 0,
      transportOverrides: { request: http },
    });
    clients.push(c);
    await c.connect();
    expect(http.calls.map((x) => x.token)).toEqual(tokens);
  });
});

describe('rate limits and flow control', () => {
  const ack = (seq: bigint) => ({ type: 'pubAck', topicId: 1n, level: AckMode.Accepted, cursor: { epoch: EPOCH, seq }, duplicate: false, serverTsMs: 1 }) as const;
  const flow = (action: FlowAction, retryAfterMs: number) => ({ corr: 0n, msg: { type: 'flow', action, retryAfterMs, topicId: 0n } as const });

  async function connected(opts: Partial<RealtimeOptions> = {}) {
    const fake = new FakeStreamTransport();
    const c = client(fake, opts);
    const conn = await fake.nextConn();
    await conn.welcome();
    await c.connect();
    return { fake, c, conn };
  }

  it('exposes the rate limits announced in Welcome on session.limits, and none from an older node', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake);
    await (await fake.nextConn()).welcome({ limits: { publishPerSec: 20, publishBurst: 40, maxSubscribersPerTopic: 5_000, newConnectionsPerMin: 300 } });
    const session = await c.connect();
    expect(session.limits).toMatchObject({ publishPerSec: 20, publishBurst: 40, maxSubscribersPerTopic: 5_000, newConnectionsPerMin: 300, maxPayloadBytes: 61_440 });
    expect(session.limits.topicPublishPerSec).toBeUndefined();

    const old = new FakeStreamTransport();
    const o = client(old);
    await (await old.nextConn()).welcome();
    const s = await o.connect();
    expect(Object.keys(s.limits).sort()).toEqual(Object.keys(DEFAULT_LIMITS).sort());
  });

  it('resends a RateLimited publish with the same key after retry_after_ms, beyond publishRetries', async () => {
    const { c, conn } = await connected({ publishRetries: 1 });
    const p = c.topic('chat/lobby').publish('message', 'hi');
    let f = await conn.next('publish');
    const key = f.msg.publish.idempotencyKey;
    for (let i = 0; i < 3; i++) {
      const t0 = Date.now();
      conn.reply(f.corr, { type: 'opError', code: Code.RateLimited, message: 'publish rate exceeded', retryAfterMs: 30, topicId: 0n });
      f = await conn.next('publish');
      expect(Date.now() - t0).toBeGreaterThanOrEqual(28);
      expect(f.msg.publish.idempotencyKey).toEqual(key);
    }
    conn.reply(f.corr, ack(1n));
    await expect(p).resolves.toMatchObject({ id: `${EPOCH}:1` });
    expect(c.connection.state).toBe('connected');
  });

  it('gives up on QuotaExceeded after publishRetries, and fails a subscribe to a full topic, keeping the connection', async () => {
    const { fake, c, conn } = await connected({ publishRetries: 1 });
    const p = c.topic('chat/lobby').publish('message', 'hi');
    const a = await conn.next('publish');
    conn.reply(a.corr, { type: 'opError', code: Code.QuotaExceeded, message: 'topic limit reached', retryAfterMs: 5, topicId: 0n });
    const b = await conn.next('publish');
    expect(b.msg.publish.idempotencyKey).toEqual(a.msg.publish.idempotencyKey);
    conn.reply(b.corr, { type: 'opError', code: Code.QuotaExceeded, message: 'topic limit reached', retryAfterMs: 5, topicId: 0n });
    await expect(p).rejects.toMatchObject({ code: Code.QuotaExceeded, topic: 'chat/lobby', local: false });

    const sub = c.topic('live/scores').subscribe();
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'opError', code: Code.QuotaExceeded, message: 'too many subscribers', retryAfterMs: 0, topicId: 0n });
    await expect(sub.ready).rejects.toMatchObject({ code: Code.QuotaExceeded, topic: 'live/scores' });
    expect(c.connection.state).toBe('connected');
    expect(fake.conns).toHaveLength(1);
  });

  it('follows Flow Throttle → Pause → Resume: holds publishes while paused, drops signals, resends what the node refused', async () => {
    const { c, conn } = await connected();
    const flows: string[] = [];
    c.connection.on('flow', ({ state, retryAfterMs }) => flows.push(`${state}:${retryAfterMs}`));
    const room = c.topic('chat/lobby');

    conn.push(flow(FlowAction.Throttle, 100));
    await until(() => c.connection.flow === 'throttled');
    expect(c.connection.getSnapshot()).toMatchObject({ state: 'connected', flow: 'throttled' });
    const a = room.publish('message', 'a');
    const fa = await conn.next('publish'); // still accepted while throttled

    conn.push(flow(FlowAction.Pause, 1_500));
    await until(() => c.connection.flow === 'paused');
    // The node refuses publishes while paused; this one was already on the wire.
    conn.reply(fa.corr, { type: 'opError', code: Code.RateLimited, message: 'outbound pressure; publishing paused', retryAfterMs: 20, topicId: 0n });
    const b = room.publish('message', 'b');
    await expect(room.publish('typing', { on: true }, { delivery: 'signal' })).resolves.toBeUndefined();
    await new Promise((r) => setTimeout(r, 100));
    expect(conn.sent('publish')).toHaveLength(1);

    conn.push(flow(FlowAction.Resume, 0));
    const resent = [await conn.next('publish'), await conn.next('publish')];
    expect(resent.map((f) => new TextDecoder().decode(f.msg.publish.payload)).sort()).toEqual(['a', 'b']);
    const ra = resent.find((f) => new TextDecoder().decode(f.msg.publish.payload) === 'a')!;
    expect(ra.msg.publish.idempotencyKey).toEqual(fa.msg.publish.idempotencyKey);
    for (const [i, f] of resent.entries()) conn.reply(f.corr, ack(BigInt(i + 1)));
    await expect(Promise.all([a, b])).resolves.toHaveLength(2);
    expect(conn.sent('publish').filter((f) => f.msg.type === 'publish' && f.msg.publish.name === 'typing')).toHaveLength(0);
    expect(flows).toEqual(['throttled:100', 'paused:1500', 'normal:0']);
    expect(c.connection.flow).toBe('normal');
  });

  it('forgets a pause when the connection drops: the new connection starts unthrottled', async () => {
    const { fake, c, conn } = await connected();
    conn.push(flow(FlowAction.Pause, 5_000));
    await until(() => c.connection.flow === 'paused');
    const p = c.topic('chat/lobby').publish('message', 'held');
    conn.drop();
    const conn2 = await fake.nextConn();
    await conn2.welcome();
    const f = await conn2.next('publish');
    expect(c.connection.flow).toBe('normal');
    conn2.reply(f.corr, ack(1n));
    await expect(p).resolves.toBeDefined();
  });

  it('over HTTP, takes Flow from publish replies and lets it lapse after its wait', async () => {
    const sends: number[] = [];
    const http = new FakeRequestTransport((path, _token, frames) => {
      if (path !== '/v1/publish') return { frames: [] };
      const out = [];
      for (const f of frames) {
        if (f.msg.type === 'ping') out.push({ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } as const });
        if (f.msg.type !== 'publish') continue;
        sends.push(Date.now());
        if (sends.length === 1) {
          out.push(flow(FlowAction.Pause, 150));
          out.push({ corr: f.corr, msg: { type: 'opError', code: Code.RateLimited, message: 'outbound pressure; publishing paused', retryAfterMs: 150, topicId: 0n } as const });
        } else {
          out.push({ corr: f.corr, msg: ack(1n) });
        }
      }
      return { frames: out };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' },
      transports: ['http'],
      token: mintToken('alice'),
      connectTimeoutMs: 0,
      transportOverrides: { request: http },
    });
    clients.push(c);
    const flows: string[] = [];
    c.connection.on('flow', ({ state }) => flows.push(state));
    await c.connect();
    expect(c.session?.limits.publishPerSec).toBeUndefined(); // no Welcome over HTTP
    await expect(c.topic('chat/lobby').publish('message', 'x')).resolves.toMatchObject({ id: `${EPOCH}:1` });
    expect(sends).toHaveLength(2);
    expect(sends[1]! - sends[0]!).toBeGreaterThanOrEqual(145);
    expect(flows).toEqual(['paused', 'normal']);
  });

  it('waits at least retry_after_ms before reconnecting after Close{RateLimited} on Hello, without falling back to HTTP', async () => {
    const fake = new FakeStreamTransport();
    const http = new FakeRequestTransport(() => {
      throw new Error('must not fall back to HTTP');
    });
    const c = client(fake, {
      endpoints: { websocket: 'ws://fake/v1/ws', http: 'http://fake' },
      transports: ['websocket', 'http'],
      transportOverrides: { stream: fake, request: http },
    });
    for (let i = 0; i < 2; i++) {
      const conn = await fake.nextConn();
      await conn.next('hello');
      const t0 = Date.now();
      conn.serverClose(Code.RateLimited, 'too many new connections', 60);
      await until(() => fake.conns.length === i + 2);
      expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
    }
    await fake.conns[2]!.welcome();
    await c.connect();
    expect(c.connection.transport).toBe('websocket');
    expect(http.calls).toHaveLength(0);
  });
});

describe('node restart', () => {
  const NEW_EPOCH = EPOCH + 1n;
  const ONLINE = '$online/alice';
  const CHAT = 'chat/lobby';
  const ids: Record<string, bigint> = { [ONLINE]: 1n, [CHAT]: 2n };
  const nameOf = (b: SubscribeBody): string => ('name' in b.topic ? b.topic.name : '');

  /**
   * A node serving WebSocket and HTTP that can be stopped and started again.
   * Like the real one, a one-type state topic polled with a cursor from
   * another epoch is answered at once with a snapshot, which is empty on a
   * fresh node; anything else waits up to `waitMs`.
   */
  class Node {
    epoch = EPOCH;
    wsUp = true;
    httpUp = true;
    online: WireEvent[] = [event(1n, EPOCH, 1n, 'here', { delivery: DeliveryClass.Ephemeral, publisher: 'alice', version: 1n })];
    readonly polls: { at: number; waitMs: number; topics: SubscribeBody[] }[] = [];
    readonly conns: FakeConn[] = [];
    readonly ws: FakeStreamTransport;
    readonly http: FakeRequestTransport;

    constructor() {
      const node = this;
      this.ws = new (class extends FakeStreamTransport {
        override async connect() {
          if (!node.wsUp) {
            this.attempts++;
            throw new TransportError('connection refused');
          }
          const c = (await super.connect()) as FakeConn;
          node.conns.push(c);
          void node.serve(c);
          return c;
        }
      })();
      this.http = new FakeRequestTransport((path, _token, frames, signal) => this.onHttp(path, frames, signal));
    }

    stop(): void {
      this.wsUp = false;
      this.httpUp = false;
      for (const c of this.conns) c.drop();
    }

    /** Back with a new epoch and a fresh, empty `$online`. */
    start(opts: { ws: boolean }): void {
      this.epoch = NEW_EPOCH;
      this.online = [];
      this.httpUp = true;
      this.wsUp = opts.ws;
    }

    private ack(name: string): ServerFrame['msg'] {
      // The old node gives every position it has; the fresh one, none.
      const old = this.epoch === EPOCH;
      return name === ONLINE
        ? {
            type: 'subAck',
            topicId: ids[name]!,
            delivery: DeliveryClass.Ephemeral,
            catchingUp: false,
            snapshotFollows: true,
            deliveries: [DeliveryClass.Ephemeral],
            latest: old ? { epoch: EPOCH, seq: 1n } : undefined,
            stateLatest: old ? { epoch: EPOCH, seq: 1n } : undefined,
          }
        : { type: 'subAck', topicId: ids[name]!, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [DeliveryClass.Durable] };
    }

    private snapshot(): ServerFrame['msg'] {
      return { type: 'snapshot', topicId: ids[ONLINE]!, snapshotId: 1n, chunk: 0, lastChunk: true, events: this.online };
    }

    private async serve(c: FakeConn): Promise<void> {
      try {
        await c.welcome({ identity: 'alice' });
        for (;;) {
          const s = await c.next('subscribe', 10_000);
          const name = nameOf(s.msg.subscribe);
          c.reply(s.corr, this.ack(name));
          if (name === ONLINE) c.reply(0n, this.snapshot());
        }
      } catch {
        /* the connection ended */
      }
    }

    private async onHttp(path: string, frames: { corr: bigint; msg: { type: string } }[], signal?: AbortSignal) {
      // A real request yields to the event loop; without this a tight loop would starve the timers.
      await new Promise((r) => setImmediate(r));
      if (!this.httpUp) throw new TransportError('connection refused');
      const f = frames[0]! as (typeof frames)[0] & { msg: { type: 'poll'; poll: { topics: SubscribeBody[]; waitMs: number } } };
      if (path === '/v1/publish') return { frames: frames.map((fr) => ({ corr: fr.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } as const })) };
      const { topics, waitMs } = f.msg.poll;
      this.polls.push({ at: Date.now(), waitMs, topics });
      const stale = (c?: { epoch: bigint }) => !!c && c.epoch !== this.epoch;
      const snapshotNow = (t: SubscribeBody) =>
        nameOf(t) === ONLINE && (t.cursor || t.stateAfter ? stale(t.cursor) || stale(t.stateAfter) : t.snapshot !== false);
      const now = topics.some(snapshotNow);
      if (!now && waitMs > 0) {
        await new Promise<void>((r) => {
          const timer = setTimeout(r, waitMs);
          signal?.addEventListener('abort', () => (clearTimeout(timer), r()), { once: true });
        });
      }
      const out: ServerFrame[] = [];
      for (const t of topics) {
        out.push({ corr: f.corr, msg: this.ack(nameOf(t)) });
        if (snapshotNow(t)) out.push({ corr: f.corr, msg: this.snapshot() });
      }
      out.push({ corr: f.corr, msg: { type: 'pollEnd', timedOut: !now, more: false } });
      return { frames: out };
    }
  }

  async function subscribed(node: Node, opts: Partial<RealtimeOptions> = {}) {
    const c = client(node.ws, {
      endpoints: { websocket: 'ws://fake/v1/ws', http: 'http://fake' },
      transports: ['websocket', 'http'],
      transportOverrides: { stream: node.ws, request: node.http },
      reconnect: { initialDelayMs: 20, maxDelayMs: 100 },
      ...opts,
    });
    await c.connect();
    c.topic(ONLINE).values().open();
    const online = c.topic(ONLINE).subscribe();
    const chat = c.topic(CHAT).subscribe();
    await Promise.all([online.ready, chat.ready]);
    await until(() => c.topic(ONLINE).values().size === 1, 3_000, 'online snapshot');
    expect(c.connection.transport).toBe('websocket');
    return c;
  }

  it('stays on WebSocket when HTTP is down too, and resubscribes once the node is back', async () => {
    const node = new Node();
    const c = await subscribed(node);
    node.stop();
    await until(() => c.connection.state !== 'connected', 2_000, 'disconnect');
    // Down for longer than fallbackAfterFailures attempts take.
    await until(() => node.ws.attempts >= 6, 3_000, 'failed WebSocket attempts');
    node.start({ ws: true });
    await until(() => c.connection.state === 'connected', 3_000, 'reconnect');
    expect(c.connection.transport).toBe('websocket');
    await until(() => c.topic(ONLINE).values().size === 0, 3_000, 'empty online snapshot');
    expect(node.polls).toHaveLength(0);
  });

  it('paces empty-state polls on the HTTP fallback after a restart, then returns to WebSocket', async () => {
    const node = new Node();
    const store = memoryStore();
    const cursorKey = `fw/${DEV_SEGMENT}/alice/c/${encodeURIComponent(ONLINE)}`;
    const c = await subscribed(node, { webSocketRetryMs: 1_000, store });
    for (let i = 0; (await store.get(cursorKey)) !== `${EPOCH}:1`; i++) {
      if (i > 200) throw new Error('the $online cursor was never persisted');
      await new Promise((r) => setTimeout(r, 10));
    }
    node.stop();
    await until(() => c.connection.state !== 'connected', 2_000, 'disconnect');
    await new Promise((r) => setTimeout(r, 200));
    // HTTP is back first; the WebSocket listener lags behind.
    node.start({ ws: false });
    await until(() => c.connection.transport === 'http', 3_000, 'HTTP fallback');
    await until(() => c.topic(ONLINE).values().size === 0, 3_000, 'empty online snapshot');
    // Start at the first combined poll, after the individual topic probes.
    // Observe both held polls and immediate empty-state rechecks, rather
    // than counting requests across an arbitrary wall-clock window.
    const first = await until(() => node.polls.find((p) => p.topics.length === 2), 3_000, 'long poll');
    const firstIndex = node.polls.indexOf(first);
    await until(() => node.polls.length >= firstIndex + 5, 8_000, 'five recovery polls');
    const afterSnapshot = node.polls.slice(firstIndex);
    const polls = afterSnapshot.slice(0, 5);
    expect(polls.every((p) => p.topics.length === 2)).toBe(true);
    expect(polls.some((p) => p.waitMs === 0)).toBe(true);
    expect(polls.some((p) => p.waitMs > 0)).toBe(true);
    for (let i = 1; i < polls.length; i++) {
      const previous = polls[i - 1]!;
      const next = polls[i]!;
      // A held poll spends its requested wait on the service; a quiet
      // immediate recheck must spend at least the minimum pacer delay
      // (250 ms with -20% jitter). Allow small timer rounding only.
      const minimum = previous.waitMs > 0 ? previous.waitMs : 200;
      expect(next.at - previous.at, `recovery poll ${i}: previous wait=${previous.waitMs}ms`).toBeGreaterThanOrEqual(minimum - 20);
    }
    // The empty snapshot dropped every pre-restart position of $online, in memory and in the store.
    expect(afterSnapshot.length).toBeGreaterThan(0);
    for (const p of afterSnapshot) {
      for (const t of p.topics) {
        expect(t.cursor?.epoch).not.toBe(EPOCH);
        expect(t.stateAfter?.epoch).not.toBe(EPOCH);
      }
    }
    expect(await store.get(cursorKey)).toBeUndefined();
    node.wsUp = true;
    await until(() => c.connection.transport === 'websocket', 4_000, 'back on WebSocket');
    const after = node.polls.length;
    await new Promise((r) => setTimeout(r, 300));
    expect(node.polls.length).toBe(after);
  }, 15_000);

  it('paces polls even when the node answers every one at once with nothing new', async () => {
    let polls = 0;
    const http = new FakeRequestTransport((path, _token, frames) => {
      const f = frames[0]!;
      if (path === '/v1/publish') return { frames: frames.map((fr) => ({ corr: fr.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } as const })) };
      if (f.msg.type !== 'poll') throw new Error('expected poll');
      polls++;
      return {
        frames: [
          { corr: f.corr, msg: { type: 'subAck', topicId: 2n, delivery: DeliveryClass.Durable, catchingUp: false, latest: { epoch: EPOCH, seq: 1n }, snapshotFollows: false, deliveries: [] } },
          { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } },
        ],
      };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' },
      transports: ['http'],
      token: mintToken('alice'),
      connectTimeoutMs: 0,
      longPoll: { waitMs: 1 },
      transportOverrides: { request: http },
    });
    clients.push(c);
    await c.connect();
    await c.topic(CHAT).subscribe().ready;
    const from = polls;
    await new Promise((r) => setTimeout(r, 2_000));
    // 250 ms, 500, 1 s, 2 s...: a handful, never a tight loop.
    expect(polls - from).toBeLessThanOrEqual(5);
  }, 10_000);
});

describe('long-poll pacing', () => {
  type PollFrame = { corr: bigint; msg: { type: 'poll'; poll: { topics: SubscribeBody[]; waitMs: number } } };
  const nameOf = (b: SubscribeBody): string => ('name' in b.topic ? b.topic.name : '');
  const pong = (frames: { corr: bigint }[]) => ({ frames: frames.map((fr) => ({ corr: fr.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } as const })) });
  const STREAM = [DeliveryClass.Durable];
  const ROOM = [DeliveryClass.Durable, DeliveryClass.Ephemeral];
  const ids = new Map<string, bigint>();
  const idOf = (name: string) => ids.get(name) ?? (ids.set(name, BigInt(ids.size + 1)), ids.get(name)!);

  /**
   * An HTTP-only client against a node scripted per long poll: `answer(n)`
   * gives the extra frames and `more` flag of the n-th long poll (probes
   * are answered on their own). Every reply comes back at once.
   */
  async function polling(deliveries: DeliveryClass[], answer: (n: number, f: PollFrame) => { frames?: ServerFrame['msg'][]; more?: boolean; latest?: bigint }) {
    const longPolls: { at: number; names: string[] }[] = [];
    const http = new FakeRequestTransport(async (path, _token, frames) => {
      await new Promise((r) => setImmediate(r));
      if (path === '/v1/publish') return pong(frames);
      const f = frames[0] as unknown as PollFrame;
      const probe = f.msg.poll.waitMs === 0 && f.msg.poll.topics.length === 1 && !f.msg.poll.topics[0]!.cursor && longPolls.length === 0;
      if (!probe) longPolls.push({ at: Date.now(), names: f.msg.poll.topics.map(nameOf).sort() });
      const a = probe ? {} : answer(longPolls.length, f);
      const acks: ServerFrame[] = f.msg.poll.topics.map((t) => ({
        corr: f.corr,
        msg: {
          type: 'subAck',
          topicId: idOf(nameOf(t)),
          delivery: deliveries.length === 1 ? deliveries[0]! : DeliveryClass.Unspecified,
          catchingUp: false,
          snapshotFollows: false,
          deliveries,
          latest: a.latest ? { epoch: EPOCH, seq: a.latest } : undefined,
        },
      }));
      if (probe) return { frames: [...acks, { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } }] };
      return {
        frames: [...acks, ...(a.frames ?? []).map((msg) => ({ corr: f.corr, msg })), { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: a.more ?? false } }],
      };
    });
    const c = new Realtime({
      endpoints: { http: 'http://fake' },
      transports: ['http'],
      token: mintToken('alice'),
      connectTimeoutMs: 0,
      transportOverrides: { request: http },
    });
    clients.push(c);
    await c.connect();
    return { c, http, longPolls };
  }

  const gaps = (ps: { at: number }[]) => ps.slice(1).map((p, i) => p.at - ps[i]!.at);

  it('backs off further with every empty answer that came back at once', async () => {
    const { c, longPolls } = await polling(STREAM, () => ({}));
    await c.topic('chat/a').subscribe().ready;
    await until(() => longPolls.length >= 4, 3_000, 'four long polls');
    const [a, b, d] = gaps(longPolls);
    expect(a!).toBeGreaterThanOrEqual(190);
    expect(b!).toBeGreaterThan(a!);
    expect(d!).toBeGreaterThan(b!);
  }, 10_000);

  it('reports a lost epoch once and then waits for its first event', async () => {
    const id = idOf('chat/quiet');
    const NEXT = EPOCH + 1n;
    const old = { epoch: EPOCH, seq: 1n };
    const asked: SubscribeBody[] = [];
    let release!: () => void;
    const published = new Promise<void>((r) => (release = r));
    const http = new FakeRequestTransport(async (path, _token, frames, signal) => {
      if (path === '/v1/publish') return pong(frames);
      const f = frames[0] as unknown as PollFrame;
      const { topics, waitMs } = f.msg.poll;
      const topic = topics[0]!;
      const ack = (latest?: { epoch: bigint; seq: bigint }): ServerFrame => ({
        corr: f.corr,
        msg: { type: 'subAck', topicId: id, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: STREAM, latest },
      });
      const deliver = (epoch: bigint, text: string): ServerFrame => ({
        corr: f.corr,
        msg: { type: 'deliver', topicId: id, delivery: DeliveryClass.Durable, replayed: false, events: [event(id, epoch, 1n, text)] },
      });
      const end: ServerFrame = { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } };
      // Before the restart: one event, seen by the client.
      if (waitMs === 0) return { frames: [ack(old), deliver(EPOCH, 'before'), end] };
      asked.push(topic);
      if (asked.length > 20) throw new Error('the client polls in a loop');
      if (topic.cursor?.epoch === EPOCH) {
        const gap: ServerFrame = { corr: f.corr, msg: { type: 'gap', topicId: id, reason: GapReason.EpochLost, requested: topic.cursor, resumed: true } };
        return { frames: [gap, ack(), end] };
      }
      // Held until something is published, as a node does.
      if (!topic.cursor) {
        await published;
        return { frames: [ack({ epoch: NEXT, seq: 1n }), deliver(NEXT, 'after'), end] };
      }
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
      return { frames: [ack({ epoch: NEXT, seq: 1n }), end] };
    });
    const c = new Realtime({ endpoints: { http: 'http://fake' }, transports: ['http'], token: mintToken('alice'), connectTimeoutMs: 0, transportOverrides: { request: http } });
    clients.push(c);
    await c.connect();
    const gaps: string[] = [];
    const got: unknown[] = [];
    const sub = c.topic('chat/quiet').subscribe((m) => {
      got.push(m.data);
    }, { from: 'oldest' });
    sub.on('gap', (g) => gaps.push(g.reason));
    await sub.ready;
    await until(() => asked.length >= 2, 5_000, 'a poll after the gap');
    await new Promise((r) => setTimeout(r, 1_000));
    expect(gaps).toEqual(['epoch-lost']);
    expect(asked[0]).toMatchObject({ start: StartAt.After, cursor: old });
    expect(asked[1]).toMatchObject({ start: StartAt.Oldest });
    expect(asked[1]!.cursor).toBeUndefined();
    expect(asked).toHaveLength(2);

    release();
    await until(() => got.length === 2, 5_000, 'the first event of the new epoch');
    await until(() => asked.length >= 3, 5_000, 'the poll after it');
    expect(got).toEqual(['before', 'after']);
    expect(gaps).toEqual(['epoch-lost']);
    expect(asked[2]).toMatchObject({ start: StartAt.After, cursor: { epoch: NEXT, seq: 1n } });
  }, 15_000);

  it.each(['from-latest', 'from-oldest'] as const)('reports events that expired between two polls of an empty new epoch (onGap %s)', async (onGap) => {
    const id = idOf('chat/late');
    const NEXT = EPOCH + 1n;
    const old = { epoch: EPOCH, seq: 1n };
    const oldest = { epoch: NEXT, seq: 7n };
    const latest = { epoch: NEXT, seq: 8n };
    const asked: SubscribeBody[] = [];
    const http = new FakeRequestTransport(async (path, _token, frames, signal) => {
      if (path === '/v1/publish') return pong(frames);
      const f = frames[0] as unknown as PollFrame;
      const { topics, waitMs } = f.msg.poll;
      const topic = topics[0]!;
      const { corr } = f;
      const ack = (range: object): ServerFrame => ({
        corr,
        msg: { type: 'subAck', topicId: id, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: STREAM, ...range },
      });
      const deliver = (...events: WireEvent[]): ServerFrame => ({
        corr,
        msg: { type: 'deliver', topicId: id, delivery: DeliveryClass.Durable, replayed: false, events },
      });
      const end: ServerFrame = { corr, msg: { type: 'pollEnd', timedOut: false, more: false } };
      if (waitMs === 0) return { frames: [ack({ oldest: old, latest: old }), deliver(event(id, EPOCH, 1n, 'before')), end] };
      asked.push(topic);
      if (asked.length > 20) throw new Error('the client polls in a loop');
      if (topic.cursor?.epoch === EPOCH) {
        return { frames: [{ corr, msg: { type: 'gap', topicId: id, reason: GapReason.EpochLost, requested: topic.cursor, resumed: true } }, ack({}), end] };
      }
      // Eight events were published before this poll arrived, and six of them expired.
      if (!topic.cursor) return { frames: [ack({ oldest, latest }), deliver(event(id, NEXT, 7n, 'seven'), event(id, NEXT, 8n, 'eight')), end] };
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
      return { frames: [ack({ oldest, latest }), end] };
    });
    const c = new Realtime({ endpoints: { http: 'http://fake' }, transports: ['http'], token: mintToken('alice'), connectTimeoutMs: 0, transportOverrides: { request: http } });
    clients.push(c);
    await c.connect();
    const log: unknown[] = [];
    const sub = c.topic('chat/late').subscribe((m) => {
      log.push(m.data);
    }, { from: 'oldest', onGap });
    sub.on('gap', (g) => log.push([g.reason, g.requested, g.oldest, g.latest]));
    await sub.ready;
    await until(() => asked.length >= 3, 5_000, 'the poll after the events');
    expect(log).toEqual(['before', ['epoch-lost', old, undefined, undefined], ['epoch-lost', old, oldest, latest], 'seven', 'eight']);
    expect(asked[2]).toMatchObject({ start: StartAt.After, cursor: latest });
  }, 15_000);

  it('reports events of an empty new epoch that expired before an app reload over HTTP', async () => {
    const id = idOf('chat/reload');
    const NEXT = EPOCH + 1n;
    const old = { epoch: EPOCH, seq: 1n };
    const oldest = { epoch: NEXT, seq: 7n };
    const latest = { epoch: NEXT, seq: 8n };
    const store = memoryStore();
    /** What the node holds: the old epoch, a new one with no event yet, or one whose first six events expired. */
    let node: 'old' | 'empty' | 'expired' = 'old';
    /** A new instance of the app on the same store. */
    const load = async () => {
      const asked: SubscribeBody[] = [];
      const http = new FakeRequestTransport(async (path, _token, frames, signal) => {
        if (path === '/v1/publish') return pong(frames);
        const f = frames[0] as unknown as PollFrame;
        const { corr } = f;
        const topic = f.msg.poll.topics[0]!;
        asked.push(topic);
        const range = node === 'old' ? { oldest: old, latest: old } : node === 'expired' ? { oldest, latest } : {};
        const ack: ServerFrame = { corr, msg: { type: 'subAck', topicId: id, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: STREAM, ...range } };
        const end: ServerFrame = { corr, msg: { type: 'pollEnd', timedOut: false, more: false } };
        const deliver = (...events: WireEvent[]): ServerFrame => ({ corr, msg: { type: 'deliver', topicId: id, delivery: DeliveryClass.Durable, replayed: true, events } });
        if (node === 'old' && !topic.cursor) return { frames: [ack, deliver(event(id, EPOCH, 1n, 'before')), end] };
        if (node !== 'old' && topic.cursor?.epoch === EPOCH) {
          const gap: ServerFrame = { corr, msg: { type: 'gap', topicId: id, reason: GapReason.EpochLost, requested: topic.cursor, ...range, resumed: true } };
          // As a node does: nothing before the head for a client that asked to skip to live.
          const events = node === 'expired' && topic.onGap === OnGap.FromOldest ? [deliver(event(id, NEXT, 7n, 'seven'), event(id, NEXT, 8n, 'eight'))] : [];
          return { frames: [gap, ack, ...events, end] };
        }
        await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
        return { frames: [ack, end] };
      });
      const c = new Realtime({ endpoints: { http: 'http://fake' }, transports: ['http'], token: mintToken('alice'), store, connectTimeoutMs: 0, transportOverrides: { request: http } });
      clients.push(c);
      await c.connect();
      const log: unknown[] = [];
      const sub = c.topic('chat/reload').subscribe((m) => {
        log.push(m.data);
      }, { from: 'oldest', onGap: 'from-latest' });
      sub.on('gap', (g) => log.push([g.reason, g.requested, g.oldest]));
      return { c, asked, log };
    };
    const saved = () => store.get(`fw/${DEV_SEGMENT}/alice/c/chat%2Freload`);

    const first = await load();
    await until(() => saved() === formatCursor(old), 5_000, 'the first cursor');
    expect(first.log).toEqual(['before']);
    await first.c.close();

    node = 'empty';
    const second = await load();
    await until(() => saved() === `${formatCursor(old)} `, 5_000, 'the handled gap');
    expect(second.log).toEqual([['epoch-lost', old, undefined]]);
    await second.c.close();

    // Eight events were published while the app was closed, and six of them expired.
    node = 'expired';
    const third = await load();
    await until(() => third.log.length === 3, 5_000, 'the gap and the events left');
    expect(third.asked[0]).toMatchObject({ start: StartAt.After, cursor: old, onGap: OnGap.FromOldest });
    expect(third.log).toEqual([['epoch-lost', old, oldest], 'seven', 'eight']);
    await until(() => saved() === formatCursor(latest), 5_000, 'the last cursor');
  }, 15_000);

  it.each([GapReason.EpochLost, GapReason.Expired])('skips to live once after a gap with onGap from-latest (reason %i)', async (reason) => {
    const id = idOf('chat/live');
    const old = { epoch: EPOCH, seq: 1n };
    const head = reason === GapReason.EpochLost ? { epoch: EPOCH + 1n, seq: 3n } : { epoch: EPOCH, seq: 9n };
    const next = { ...head, seq: head.seq + 1n };
    const asked: SubscribeBody[] = [];
    let release!: () => void;
    const published = new Promise<void>((r) => (release = r));
    const http = new FakeRequestTransport(async (path, _token, frames, signal) => {
      if (path === '/v1/publish') return pong(frames);
      const f = frames[0] as unknown as PollFrame;
      const { topics, waitMs } = f.msg.poll;
      const topic = topics[0]!;
      const ack = (latest: { epoch: bigint; seq: bigint }): ServerFrame => ({
        corr: f.corr,
        msg: { type: 'subAck', topicId: id, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: STREAM, latest },
      });
      const deliver = (at: { epoch: bigint; seq: bigint }, text: string): ServerFrame => ({
        corr: f.corr,
        msg: { type: 'deliver', topicId: id, delivery: DeliveryClass.Durable, replayed: false, events: [event(id, at.epoch, at.seq, text)] },
      });
      const end: ServerFrame = { corr: f.corr, msg: { type: 'pollEnd', timedOut: false, more: false } };
      // Before the break: one event, seen by the client.
      if (waitMs === 0) return { frames: [ack(old), deliver(old, 'before'), end] };
      asked.push(topic);
      if (asked.length > 20) throw new Error('the client polls in a loop');
      const at = topic.cursor!;
      // The position is gone: the node skips to live and sends no event.
      if (at.epoch === old.epoch && at.seq === old.seq) {
        const gap: ServerFrame = { corr: f.corr, msg: { type: 'gap', topicId: id, reason, requested: at, latest: head, resumed: true } };
        return { frames: [gap, ack(head), end] };
      }
      if (at.seq === head.seq) {
        await published;
        return { frames: [ack(next), deliver(next, 'after'), end] };
      }
      await new Promise<void>((r) => signal?.addEventListener('abort', () => r(), { once: true }));
      return { frames: [ack(next), end] };
    });
    const c = new Realtime({ endpoints: { http: 'http://fake' }, transports: ['http'], token: mintToken('alice'), connectTimeoutMs: 0, transportOverrides: { request: http } });
    clients.push(c);
    await c.connect();
    const gaps: string[] = [];
    const got: unknown[] = [];
    const sub = c.topic('chat/live').subscribe((m) => {
      got.push(m.data);
    }, { from: 'oldest', onGap: 'from-latest' });
    sub.on('gap', (g) => gaps.push(g.reason));
    await sub.ready;
    await until(() => asked.length >= 2, 5_000, 'a poll after the gap');
    expect(asked.map((a) => a.cursor)).toEqual([old, head]);

    release();
    await until(() => got.length === 2, 5_000, 'the first event after the gap');
    await until(() => asked.length >= 3, 5_000, 'the poll after it');
    expect(got).toEqual(['before', 'after']);
    expect(gaps).toHaveLength(1);
    expect(asked[2]).toMatchObject({ start: StartAt.After, cursor: next });
  }, 15_000);

  it('polls again at once while each answer brings a new kv value', async () => {
    const KV = [DeliveryClass.LastValue];
    const { c, longPolls } = await polling(KV, (n) =>
      n <= 15
        ? { frames: [{ type: 'deliver', topicId: idOf('rides/1'), delivery: DeliveryClass.LastValue, replayed: false, events: [event(idOf('rides/1'), EPOCH, BigInt(n), `v${n}`, { delivery: DeliveryClass.LastValue, key: 'k' })] }] }
        : {},
    );
    await c.topic('rides/1').subscribe().ready;
    await until(() => longPolls.length >= 16, 2_000, 'sixteen long polls');
    // Fifteen answers with data: no pause between them (one pause alone is at least 200 ms).
    expect(longPolls[15]!.at - longPolls[0]!.at).toBeLessThan(200);
    await until(() => longPolls.length >= 17, 2_000, 'a paced long poll');
    expect(longPolls[16]!.at - longPolls[15]!.at).toBeGreaterThanOrEqual(190);
  });

  it('polls again at once while each answer brings a new signal (signals carry no cursor)', async () => {
    const { c, longPolls } = await polling(ROOM, (n) =>
      n <= 15
        ? { frames: [{ type: 'deliver', topicId: idOf('rooms/1'), delivery: DeliveryClass.Unspecified, replayed: false, events: [event(idOf('rooms/1'), 0n, 0n, 't', { delivery: DeliveryClass.Ephemeral, name: 'typing', publisher: `u${n}` })] }] }
        : {},
    );
    await c.topic('rooms/1').subscribe().ready;
    await until(() => longPolls.length >= 16, 2_000, 'sixteen long polls');
    expect(longPolls[15]!.at - longPolls[0]!.at).toBeLessThan(200);
  });

  it('polls again at once while SubAck.latest moves on, even with no event delivered', async () => {
    // A topic whose new events this client filters out still moves its latest position.
    const { c, longPolls } = await polling(STREAM, (n) => (n <= 10 ? { latest: BigInt(n) } : { latest: 10n }));
    await c.topic('chat/a').subscribe().ready;
    await until(() => longPolls.length >= 11, 2_000, 'eleven long polls');
    expect(longPolls[10]!.at - longPolls[0]!.at).toBeLessThan(200);
    // latest stays put from the 11th answer on: the next poll is paced.
    await until(() => longPolls.length >= 12, 2_000, 'a paced long poll');
    expect(longPolls[11]!.at - longPolls[10]!.at).toBeGreaterThanOrEqual(190);
  });

  it('keeps draining at once while the node says more follows', async () => {
    const { c, longPolls } = await polling(STREAM, (n) => ({ more: n <= 10 }));
    await c.topic('chat/a').subscribe().ready;
    await until(() => longPolls.length >= 11, 2_000, 'eleven long polls');
    expect(longPolls[10]!.at - longPolls[0]!.at).toBeLessThan(200);
  });

  it('sends nothing more when the client closes during a pause', async () => {
    const { c, http, longPolls } = await polling(STREAM, () => ({}));
    await c.topic('chat/a').subscribe().ready;
    await until(() => longPolls.length >= 3, 3_000, 'three long polls');
    // Now in a pause of about a second.
    const t0 = Date.now();
    await c.close();
    expect(Date.now() - t0).toBeLessThan(200);
    const calls = http.calls.length;
    await new Promise((r) => setTimeout(r, 1_500));
    expect(http.calls.length).toBe(calls);
  }, 10_000);

  it('gives a new group of topics its own pacing instead of inheriting another\'s', async () => {
    const { c, longPolls } = await polling(STREAM, () => ({}));
    await c.topic('chat/a').subscribe().ready;
    await until(() => longPolls.length >= 4, 4_000, 'four long polls');
    // chat/a alone is now paced by about 2 s; a group of chat/a and chat/b starts afresh.
    const t0 = Date.now();
    c.topic('chat/b').subscribe();
    const both = await until(() => longPolls.find((p) => p.at >= t0 && p.names.length === 2), 1_000, 'a long poll of both');
    expect(both.at - t0).toBeLessThan(500);
    const next = await until(() => longPolls.find((p) => p.at > both.at && p.names.length === 2), 1_000, 'the next one');
    // Its first pause is the initial one, not chat/a's.
    expect(next.at - both.at).toBeLessThan(400);
  }, 10_000);
});

describe('falling back to HTTP only when HTTP works', () => {
  const pong = (frames: { corr: bigint }[]) => ({ frames: frames.map((fr) => ({ corr: fr.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } as const })) });

  function setup(handler: ConstructorParameters<typeof FakeRequestTransport>[0], opts: Partial<RealtimeOptions> = {}) {
    const ws = new FakeStreamTransport();
    ws.refuse = 1_000_000;
    const http = new FakeRequestTransport(handler);
    const c = client(ws, {
      endpoints: { websocket: 'ws://fake/v1/ws', http: 'http://fake' },
      transports: ['websocket', 'http'],
      transportOverrides: { stream: ws, request: http },
      ...opts,
    });
    return { ws, http, c };
  }

  /** WebSocket keeps failing, HTTP is no use: the client never leaves WebSocket, and connects once it is back. */
  async function staysOnWebSocket(ws: FakeStreamTransport, c: Realtime) {
    await until(() => ws.attempts >= 6, 3_000, 'repeated WebSocket attempts');
    expect(c.connection.state).not.toBe('connected');
    expect(c.connection.state).not.toBe('failed');
    ws.refuse = 0;
    await (await ws.nextConn()).welcome();
    await until(() => c.connection.state === 'connected', 2_000, 'connected');
    expect(c.connection.transport).toBe('websocket');
  }

  for (const status of [500, 503]) {
    it(`does not fall back while HTTP answers ${status}`, async () => {
      const { ws, http, c } = setup(() => ({ status, frames: [] }));
      await staysOnWebSocket(ws, c);
      expect(http.calls.length).toBeGreaterThan(0);
    });
  }

  it('does not fall back while HTTP times out, and gives each check only requestTimeoutMs', async () => {
    const { ws, http, c } = setup(
      (_p, _t, _f, signal) => new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new TransportError('aborted', true)), { once: true })),
      { requestTimeoutMs: 50 },
    );
    const t0 = Date.now();
    await until(() => ws.attempts >= 4, 3_000, 'repeated WebSocket attempts');
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(http.calls.length).toBeGreaterThanOrEqual(3);
    await staysOnWebSocket(ws, c);
  });

  it('falls back when HTTP answers 429: the node is up, only busy', async () => {
    const { ws, http, c } = setup(() => ({ status: 429, frames: [{ corr: 0n, msg: { type: 'close', code: Code.RateLimited, reason: 'slow down', retryAfterMs: 20 } }] }));
    await until(() => ws.attempts === 2 && http.calls.length >= 4, 2_000, 'HTTP connection attempts');
    await new Promise((r) => setTimeout(r, 200));
    expect(ws.attempts).toBe(2);
    expect(c.connection.state).not.toBe('failed');
  });

  it('falls back when HTTP answers 401, so the normal auth handling decides (a static token fails)', async () => {
    const { ws, c } = setup(() => ({ status: 401, frames: [{ corr: 0n, msg: { type: 'close', code: Code.AuthExpired, reason: 'expired', retryAfterMs: 0 } }] }));
    const err = await c.connect().catch((e) => e);
    expect(err).toBeInstanceOf(RealtimeError);
    expect(err.code).toBe(Code.AuthExpired);
    expect(c.connection.state).toBe('failed');
    expect(ws.attempts).toBe(2);
  });

  it('falls back as before when HTTP works', async () => {
    const { ws, c } = setup((_p, _t, frames) => pong(frames));
    await c.connect();
    expect(c.connection.transport).toBe('http');
    expect(ws.attempts).toBe(2);
  });

  it('stops checking and sends nothing more when the client closes during a check', async () => {
    const { ws, http, c } = setup((_p, _t, _f, signal) => new Promise((_r, reject) => signal?.addEventListener('abort', () => reject(new TransportError('aborted', true)), { once: true })));
    await until(() => http.calls.length === 1, 2_000, 'a check under way');
    const t0 = Date.now();
    await c.close();
    expect(Date.now() - t0).toBeLessThan(200);
    const [calls, attempts] = [http.calls.length, ws.attempts];
    await new Promise((r) => setTimeout(r, 200));
    expect([http.calls.length, ws.attempts]).toEqual([calls, attempts]);
  });

  it('counts the failure, as before, when no token can be had for the check', async () => {
    const { http, c } = setup((_p, _t, frames) => pong(frames));
    const engine = c['engine'] as unknown as { tokens: { get: () => Promise<string> }; countsTowardFallback: (t: boolean, k: string) => Promise<boolean> };
    engine.tokens.get = () => Promise.reject(new Error('provider down'));
    const before = http.calls.length;
    await expect(engine.countsTowardFallback(true, 'websocket')).resolves.toBe(true);
    expect(http.calls.length).toBe(before);
    // Neither a protocol failure nor a failure on HTTP itself counts.
    await expect(engine.countsTowardFallback(false, 'websocket')).resolves.toBe(false);
    await expect(engine.countsTowardFallback(true, 'http')).resolves.toBe(false);
  });
});
