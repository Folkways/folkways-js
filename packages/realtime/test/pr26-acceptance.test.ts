import { afterEach, describe, expect, it } from 'vitest';
import { Code, type Message, Realtime, type RealtimeOptions, type Store } from '../src';
import { DeliveryClass } from '../src/transport/wire/model';
import { FakeStreamTransport, until } from './support/fake-transport';
import { event } from './support/server-codec';
import { mintToken } from './support/token';

const EPOCH = 1879046969544933376n;
const clients: Realtime[] = [];
afterEach(async () => { await Promise.all(clients.splice(0).map((c) => c.close())); });

async function connected(opts: Partial<RealtimeOptions> = {}, fake = new FakeStreamTransport()) {
  const c = new Realtime({
    endpoints: { websocket: 'ws://fake/v1/ws' }, transports: ['websocket'], token: mintToken('alice'),
    reconnect: { initialDelayMs: 1, maxDelayMs: 5 }, connectTimeoutMs: 0, transportOverrides: { stream: fake }, ...opts,
  });
  c.connect().catch(() => {});
  clients.push(c);
  const conn = await fake.nextConn();
  await conn.welcome();
  await c.connect();
  return { fake, c, conn };
}
const durableAck = (topicId: bigint) => ({ type: 'subAck', topicId, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [] }) as const;
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe('PR 26 acceptance (handover)', () => {
  it('N1: subscribe() does not throw while an ended topic is still draining a slow handler', async () => {
    const { c, conn } = await connected();
    let release!: () => void;
    const blocked = new Promise<void>((r) => { release = r; });
    const sub = c.topic('room/n1').subscribe(async () => { await blocked; });
    const s = await conn.next('subscribe');
    conn.reply(s.corr, durableAck(31n));
    await sub.ready;
    conn.reply(0n, { type: 'deliver', topicId: 31n, delivery: DeliveryClass.Durable, replayed: false, events: [event(31n, EPOCH, 1n, 'x')] });
    await tick();
    conn.reply(0n, { type: 'subEnded', topicId: 31n, code: Code.Forbidden, message: 'x' });
    await tick();
    let thrown: unknown;
    try { c.topic('room/n1').subscribe(() => {}); } catch (e) { thrown = e; }
    let setThrown: unknown;
    try { c.topic(['room/n1', 'room/other']).subscribe(); } catch (e) { setThrown = e; }
    release();
    expect(thrown).toBeUndefined();
    expect(setThrown).toBeUndefined();
  });

  it('N2: steady-state cache flushes do not re-read persisted cache values', async () => {
    const map = new Map<string, string>();
    let gets = 0, keyScans = 0, getBytes = 0;
    const store: Store = {
      persistent: true,
      get: (k) => { if (k.includes('/m/') || k.includes('/v/')) { gets++; getBytes += map.get(k)?.length ?? 0; } return map.get(k); },
      set: (k, v) => { map.set(k, v); }, delete: (k) => { map.delete(k); },
      keys: (p) => { keyScans++; return [...map.keys()].filter((k) => k.startsWith(p)); },
      clear: (p) => { for (const k of [...map.keys()]) if (k.startsWith(p)) map.delete(k); },
    };
    const { c, conn } = await connected({ store });
    for (let t = 0; t < 50; t++) {
      const sub = c.topic(`room/q${t}`).subscribe();
      const s = await conn.next('subscribe');
      conn.reply(s.corr, durableAck(BigInt(200 + t)));
      await sub.ready;
      conn.reply(0n, { type: 'deliver', topicId: BigInt(200 + t), delivery: DeliveryClass.Durable, replayed: false,
        events: Array.from({ length: 20 }, (_, i) => event(BigInt(200 + t), EPOCH, BigInt(i + 1), 'z'.repeat(300))) });
    }
    await tick(200);
    gets = 0; keyScans = 0; getBytes = 0;
    for (let i = 0; i < 20; i++) {
      conn.reply(0n, { type: 'deliver', topicId: 200n, delivery: DeliveryClass.Durable, replayed: false, events: [event(200n, EPOCH, BigInt(100 + i), 'hello')] });
      await tick(60);
    }
    expect(gets).toBeLessThanOrEqual(20);
    expect(getBytes).toBeLessThan(64 * 1024);
    expect(keyScans).toBe(0);
  });

  it('N3: a topic overflow surfaces QueueFull to its iterators instead of ending silently', async () => {
    const { c, conn } = await connected({ inbound: { perTopicCount: 4 } });
    let release!: () => void;
    const blocked = new Promise<void>((r) => { release = r; });
    const sub = c.topic<{ '': string }>('room/n3').subscribe(async (m) => { if (m.data === 'm1') await blocked; });
    const s = await conn.next('subscribe');
    conn.reply(s.corr, durableAck(41n));
    await sub.ready;
    const iterator = sub[Symbol.asyncIterator]();
    const firstPull = iterator.next().then((x) => ({ value: x.done ? 'DONE' : (x.value as Message).data }), (e) => ({ error: (e as { codeName?: string }).codeName }));
    conn.reply(0n, { type: 'deliver', topicId: 41n, delivery: DeliveryClass.Durable, replayed: false,
      events: Array.from({ length: 8 }, (_, i) => event(41n, EPOCH, BigInt(i + 1), `m${i + 1}`)) });
    await tick();
    release();
    expect(await firstPull).toEqual({ error: 'QueueFull' });
  });

  it('N4: a multi-chunk re-snapshot replaces values atomically (no partial state)', async () => {
    const { fake, c, conn } = await connected();
    const view = c.topic('$presence/room').values().open();
    const sub = c.topic('$presence/room').subscribe();
    const kvAck = (corr: bigint) => ({ corr, msg: { type: 'subAck', topicId: 3n, delivery: DeliveryClass.LastValue, catchingUp: false, snapshotFollows: true, deliveries: [] } }) as const;
    const chunk = (id: bigint, n: number, last: boolean, keys: string[]) => ({ corr: 0n, msg: { type: 'snapshot', topicId: 3n, snapshotId: id, chunk: n, lastChunk: last, fence: last ? { epoch: EPOCH, seq: 10n } : undefined, events: keys.map((k, i) => event(3n, EPOCH, BigInt(i + 1), '{}', { key: k })) } }) as const;
    const s = await conn.next('subscribe');
    conn.push(kvAck(s.corr), chunk(1n, 0, false, ['a', 'b']), chunk(1n, 1, true, ['c', 'd']));
    await until(() => view.getSnapshot().size === 4);
    const sizes: number[] = [];
    view.subscribe(() => sizes.push(view.getSnapshot().size));
    conn.drop();
    const conn2 = await fake.nextConn();
    await conn2.welcome();
    const s2 = await conn2.next('subscribe');
    conn2.push(kvAck(s2.corr), chunk(2n, 0, false, ['a', 'b']));
    await tick(30);
    const mid = view.getSnapshot().size;
    conn2.push(chunk(2n, 1, true, ['c', 'd']));
    await tick(30);
    expect(mid).toBe(4);
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((n) => n === 4)).toBe(true);
    expect(sub.status).toBe('active');
  });

  it('N5: a memoized message view keeps updating after an identity change', async () => {
    const fake = new FakeStreamTransport();
    const { c, conn } = await connected({}, fake);
    const room = c.topic('room/n5');
    const view = room.messages;
    let notified = 0;
    view.subscribe(() => { notified++; });
    const old = room.subscribe();
    conn.reply((await conn.next('subscribe')).corr, durableAck(50n));
    await old.ready;
    conn.reply(0n, { type: 'deliver', topicId: 50n, delivery: DeliveryClass.Durable, replayed: false, events: [event(50n, EPOCH, 1n, 'for alice')] });
    await until(() => view.getSnapshot().length === 1);
    await c.updateToken(mintToken('bob'));
    expect(view.getSnapshot()).toHaveLength(0);
    expect(c.topic('room/n5').messages).toBe(view);
    const conn2 = await fake.nextConn();
    await conn2.welcome({ identity: 'bob' });
    await until(() => c.session?.identity === 'bob');
    const sub = room.subscribe();
    const s = await conn2.next('subscribe');
    conn2.reply(s.corr, durableAck(51n));
    await sub.ready;
    const before = notified;
    conn2.reply(0n, { type: 'deliver', topicId: 51n, delivery: DeliveryClass.Durable, replayed: false, events: [event(51n, EPOCH, 1n, 'for bob')] });
    await tick(50);
    expect(notified - before).toBeGreaterThan(0);
    expect(view.getSnapshot()).toHaveLength(1);
    expect(view.getSnapshot()[0]!.data).toBe('for bob');
  });
});
