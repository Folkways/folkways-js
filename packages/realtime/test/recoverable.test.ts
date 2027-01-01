import { afterEach, describe, expect, it, vi } from 'vitest';

import { Code, Realtime as Client } from '../src/index';
import { memoryStore } from '../src/engine/store';
import { AckMode, DeliveryClass, PublishOutcome, type PublishBody } from '../src/transport';
import { type FakeConn, FakeRequestTransport, FakeStreamTransport, until } from './support/fake-transport';
import { EPOCH, MODERN, WINDOW, client, clients, connected, crash, diskStore, failure, receipt, saved, settle, text, uncertain } from './support/recoverable';
import { DEV_SEGMENT, mintToken } from './support/token';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

describe('recoverable publishes', () => {
  it('needs a persistent store and a window the node covers', () => {
    const base = { url: 'https://node.example', token: 't' };
    expect(() => new Client({ ...base, outbox: { recoverable: true } })).toThrow(/persistent/);
    expect(() => new Client({ ...base, store: memoryStore(), outbox: { recoverable: true } })).toThrow(/persistent/);
    expect(() => new Client({ ...base, store: diskStore(), outbox: { recoverable: true, maxAgeMs: WINDOW + 1 } })).toThrow(/maxAgeMs/);
  });

  it('is off by default: publishes ask for Accepted and carry no producer sequence', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store, { outbox: undefined });
    const conn = await connected(fake);
    void c.topic('chat/1').publish('message', 1).catch(() => {});
    const { msg } = await conn.next('publish');
    expect(msg.publish).toMatchObject({ ack: AckMode.Accepted, producerId: undefined, producerSeq: undefined });
    expect(saved(store)).toEqual([]);
  });

  it('saves a publish before sending it and drops the copy on a committed receipt', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const { set } = store;
    store.set = async (k, v) => {
      await gate;
      return set(k, v);
    };
    const c = client(fake, store);
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', { n: 1 });
    await settle();
    expect(conn.sent('publish')).toHaveLength(0);
    open();
    const f = await conn.next('publish');
    expect(saved(store)).toHaveLength(1);
    expect(f.msg.publish).toMatchObject({ ack: AckMode.Committed, producerSeq: 1n });
    expect(f.msg.publish.producerId).toBeDefined();
    conn.reply(f.corr, receipt(f.msg.publish, 4n));
    await expect(sent).resolves.toMatchObject({ level: 'committed', id: `${EPOCH}:4`, duplicate: false });
    await until(() => saved(store).length === 0);
  });

  it('leaves kv events and signals as they were', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    await c.connect();
    void c.topic('chat/1').publish('read', 1, { delivery: 'kv', key: 'k' }).catch(() => {});
    void c.topic('chat/1').publish('typing', 1, { delivery: 'signal' });
    for (let i = 0; i < 2; i++) {
      const { msg } = await conn.next('publish');
      expect(msg.publish.producerId).toBeUndefined();
      expect(msg.publish.ack).not.toBe(AckMode.Committed);
    }
    expect(saved(store)).toEqual([]);
  });

  it('works with a node that can neither commit nor classify', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake, {});
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    expect(f.msg.publish).toMatchObject({ producerId: undefined, producerSeq: undefined });
    conn.reply(f.corr, receipt(f.msg.publish, 1n, { level: AckMode.Accepted, producerSeq: undefined }));
    await expect(sent).resolves.toMatchObject({ level: 'accepted' });
  });

  it('reports a failed save and sends nothing', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const { set } = store;
    store.set = async (k, v) => {
      // The worst kind of store: it writes, then says it did not.
      await set(k, v);
      throw new DOMException('full', 'QuotaExceededError');
    };
    const c = client(fake, store);
    const conn = await connected(fake);
    const err = await failure(c.topic('chat/1').publish('message', 1));
    expect(err).toMatchObject({ code: Code.StoreFailed, local: true });
    expect((err.cause as Error).name).toBe('QuotaExceededError');
    await settle();
    expect(conn.sent('publish')).toHaveLength(0);
    expect(saved(store)).toEqual([]);

    store.set = set;
    const ok = c.topic('chat/1').publish('message', 2);
    const f = await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    await ok;
  });

  it('refuses to publish when it cannot read what an earlier page left', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const { keys } = store;
    store.keys = async () => {
      throw new Error('broken');
    };
    const c = client(fake, store);
    const conn = await connected(fake);
    await expect(c.topic('chat/1').publish('message', 1)).rejects.toMatchObject({ code: Code.StoreFailed });
    store.keys = keys;
    void c.topic('chat/1').publish('message', 2).catch(() => {});
    expect(text((await conn.next('publish')).msg.publish)).toBe(2);
  });

  it('sends what a reload left first, in order, with the same keys, before new publishes', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const down = new FakeStreamTransport();
    down.refuse = 1_000_000;
    const store = diskStore();
    const before = client(down, store);
    for (let i = 0; i < 40; i++) before.topic('chat/1').publish('message', i).catch(() => {});
    await until(() => saved(store).length === 40);
    const disk = await crash(before, store);

    const up = new FakeStreamTransport();
    const after = client(up, disk);
    // Published before the page even connected, and in the same millisecond.
    const fresh = [40, 41, 42].map((i) => after.topic('chat/1').publish('message', i));
    const conn = await connected(up);
    const frames = [await conn.next('publish')];
    await settle();
    // The first tells whether the node takes more.
    expect(conn.sent('publish')).toHaveLength(1);
    conn.reply(frames[0]!.corr, receipt(frames[0]!.msg.publish, 1n));
    for (let i = 1; i < 43; i++) frames.push(await conn.next('publish'));
    expect(frames.map((f) => text(f.msg.publish))).toEqual([...Array(43).keys()]);
    const old = frames.slice(0, 40).map((f) => f.msg.publish);
    expect(old.map((p) => p.producerSeq)).toEqual([...Array(40).keys()].map((i) => BigInt(i + 1)));
    expect(new Set(frames.map((f) => `${f.msg.publish.producerId!.hi}`)).size).toBe(2);
    expect(new Set(frames.map((f) => `${f.msg.publish.idempotencyKey!.hi}${f.msg.publish.idempotencyKey!.lo}`)).size).toBe(43);
    frames.slice(1).forEach((f, i) => conn.reply(f.corr, receipt(f.msg.publish, BigInt(i + 2))));
    await Promise.all(fresh);
    await until(() => saved(disk).length === 0);
    await settle();
    expect(conn.sent('publish')).toHaveLength(43);
  });

  it('keeps the order across a second reload, even when the clock was set back in between', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_002_000);
    const down = () => Object.assign(new FakeStreamTransport(), { refuse: 1_000_000 });
    const store = diskStore();
    const first = client(down(), store);
    first.topic('chat/1').publish('message', 'a').catch(() => {});
    await until(() => saved(store).length === 1);
    const disk = await crash(first, store);
    now.mockReturnValue(1_700_000_000_000);
    const second = client(down(), disk);
    second.topic('chat/1').publish('message', 'b').catch(() => {});
    await until(() => saved(disk).length === 2);
    const disk2 = await crash(second, disk);
    const up = new FakeStreamTransport();
    client(up, disk2);
    const conn = await connected(up);
    const a = await conn.next('publish');
    conn.reply(a.corr, receipt(a.msg.publish, 1n));
    expect([text(a.msg.publish), text((await conn.next('publish')).msg.publish)]).toEqual(['a', 'b']);
  });

  it('resends in order after a lost connection and settles on the original receipt', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const sent = [1, 2, 3].map((n) => c.topic('chat/1').publish('message', n));
    const first = [];
    for (let i = 0; i < 3; i++) first.push((await conn.next('publish')).msg.publish);
    conn.drop();
    const again = await connected(fake);
    for (let i = 0; i < 3; i++) {
      const f = await again.next('publish');
      expect(f.msg.publish).toEqual(first[i]);
      again.reply(f.corr, receipt(f.msg.publish, BigInt(i + 1), { duplicate: true }));
    }
    expect((await Promise.all(sent)).map((r) => r.id)).toEqual([1, 2, 3].map((n) => `${EPOCH}:${n}`));
  });

  it('repeats an attempt without an answer, and takes a late receipt of the first one', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store, { publishTimeoutMs: 40 });
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    const g = await conn.next('publish');
    expect(g.msg.publish).toEqual(f.msg.publish);
    conn.reply(f.corr, receipt(f.msg.publish, 5n));
    await expect(sent).resolves.toMatchObject({ id: `${EPOCH}:5` });
    await until(() => saved(store).length === 0);
    conn.reply(g.corr, receipt(g.msg.publish, 5n, { duplicate: true }));
    await settle();
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
  });

  it.each([Code.Timeout, Code.Unavailable, Code.Internal, Code.Overloaded])('retries code %i under the same key, past publishRetries', async (code) => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store, { publishRetries: 1 });
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', 1);
    for (let i = 0; i < 6; i++) {
      const f = await conn.next('publish');
      conn.reply(f.corr, { type: 'opError', topicId: 0n, code, message: '', retryAfterMs: 0 });
    }
    const f = await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    await sent;
  });

  it('does not take the receipt of another publish', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 1n, { producerSeq: 99n }));
    const g = await conn.next('publish');
    conn.reply(g.corr, receipt(g.msg.publish, 2n));
    await expect(sent).resolves.toMatchObject({ id: `${EPOCH}:2` });
  });

  it.each([AckMode.Committed, AckMode.Accepted])('takes a committed publish whose receipt is gone as success (level %i)', async (level) => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 0n, { cursor: { epoch: 0n, seq: 0n }, uid: undefined, level, outcome: PublishOutcome.CommittedReceiptUnavailable }));
    const r = await sent;
    expect(r.cursor).toBeUndefined();
    await until(() => saved(store).length === 0);
  });

  it('holds later publishes of a topic while an earlier one waits for a retry, and only those', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    void c.topic('chat/1').publish('message', 'a').catch(() => {});
    const a = await conn.next('publish');
    conn.reply(a.corr, { type: 'opError', topicId: 0n, code: Code.RateLimited, message: '', retryAfterMs: 80 });
    void c.topic('chat/1').publish('message', 'b').catch(() => {});
    void c.topic('chat/2').publish('message', 'other').catch(() => {});
    expect(text((await conn.next('publish')).msg.publish)).toBe('other');
    const again = await conn.next('publish');
    expect(text(again.msg.publish)).toBe('a');
    await settle();
    conn.reply(again.corr, receipt(again.msg.publish, 1n));
    expect(text((await conn.next('publish')).msg.publish)).toBe('b');
  });

  it('sends a backlog one at a time once the node refuses it for its rate', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    for (let i = 0; i < 5; i++) c.topic('chat/1').publish('message', i).catch(() => {});
    const first = [];
    for (let i = 0; i < 5; i++) first.push(await conn.next('publish'));
    for (const f of first) conn.reply(f.corr, { type: 'opError', topicId: 0n, code: Code.RateLimited, message: '', retryAfterMs: 5 });
    for (let i = 0; i < 5; i++) {
      const f = await conn.next('publish');
      expect(text(f.msg.publish)).toBe(i);
      await settle();
      expect(conn.sent('publish')).toHaveLength(6 + i);
      conn.reply(f.corr, receipt(f.msg.publish, BigInt(i + 1)));
    }
    // Caught up: the next ones go together again.
    for (let i = 5; i < 8; i++) c.topic('chat/1').publish('message', i).catch(() => {});
    await until(() => conn.sent('publish').length === 13);
  });

  it('stays within the rate the node announced', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake, { ...MODERN, limits: { publishPerSec: 100, publishBurst: 10 } });
    const from = Date.now();
    for (let i = 0; i < 20; i++) c.topic('chat/1').publish('message', i).catch(() => {});
    await until(() => conn.sent('publish').length === 10);
    await until(() => conn.sent('publish').length === 20);
    expect(Date.now() - from).toBeGreaterThan(90);
  });

  it('bounds how many wait for the node', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    for (let i = 0; i < 130; i++) c.topic('chat/1').publish('message', i).catch(() => {});
    await until(() => conn.sent('publish').length === 128);
    await settle();
    expect(conn.sent('publish')).toHaveLength(128);
    const f = await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    await until(() => conn.sent('publish').length === 129);
  });

  describe('unresolved', () => {
    it('keeps an uncertain publish for the app, across reloads, until it decides', async () => {
      const fake = new FakeStreamTransport();
      const store = diskStore();
      const c = client(fake, store);
      const conn = await connected(fake);
      const changes: number[] = [];
      c.unresolvedPublishes.subscribe(() => changes.push(c.unresolvedPublishes.getSnapshot().length));
      const lost = failure(c.topic('chat/1').publish('message', { n: 1 }, { headers: { a: 'b' } }));
      await conn.next('publish');
      conn.drop();
      const again = await connected(fake);
      const f = await again.next('publish');
      again.reply(f.corr, uncertain(f.msg.publish));
      expect(await lost).toMatchObject({ code: Code.OutcomeUnknown, topic: 'chat/1' });
      expect(changes).toEqual([1]);
      const [u] = c.unresolvedPublishes.getSnapshot();
      expect(u).toMatchObject({ topic: 'chat/1', name: 'message', data: { n: 1 }, headers: { a: 'b' }, reason: 'uncertain', maybeDelivered: true, error: { code: Code.OutcomeUnknown } });
      await settle();

      const disk = await crash(c, store);
      const up = new FakeStreamTransport();
      const after = client(up, disk);
      const conn2 = await connected(up);
      const view = after.unresolvedPublishes;
      await until(() => view.getSnapshot().length === 1);
      expect(view.getSnapshot()[0]).toMatchObject({ id: u!.id, reason: 'uncertain', data: { n: 1 } });
      await settle();
      expect(conn2.sent('publish')).toHaveLength(0);

      const resent = view.getSnapshot()[0]!.resend();
      const g = await conn2.next('publish');
      expect(g.msg.publish.idempotencyKey).not.toEqual(f.msg.publish.idempotencyKey);
      expect(text(g.msg.publish)).toEqual({ n: 1 });
      expect(view.getSnapshot()).toEqual([]);
      conn2.reply(g.corr, receipt(g.msg.publish, 8n));
      await expect(resent).resolves.toMatchObject({ id: `${EPOCH}:8` });
      await until(() => saved(disk).length === 0);
    });

    it('discards one, and takes a decision only once', async () => {
      const store = diskStore();
      const fake = new FakeStreamTransport();
      const c = client(fake, store);
      const conn = await connected(fake);
      const lost = failure(c.topic('chat/1').publish('message', 1));
      await conn.next('publish');
      conn.drop();
      const again = await connected(fake);
      const f = await again.next('publish');
      again.reply(f.corr, uncertain(f.msg.publish));
      await lost;
      const u = c.unresolvedPublishes.getSnapshot()[0]!;
      u.discard();
      expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
      expect(() => u.discard()).toThrow();
      await expect(u.resend()).rejects.toMatchObject({ code: Code.Aborted });
      await until(() => saved(store).length === 0);
      expect(again.sent('publish')).toHaveLength(1);
    });

    it('sends a first attempt the node is uncertain about again, without its sequence', async () => {
      const fake = new FakeStreamTransport();
      const c = client(fake, diskStore());
      const conn = await connected(fake);
      const sent = c.topic('chat/1').publish('message', 1);
      const f = await conn.next('publish');
      conn.reply(f.corr, uncertain(f.msg.publish));
      const g = await conn.next('publish');
      expect(g.msg.publish).toMatchObject({ idempotencyKey: f.msg.publish.idempotencyKey, producerId: undefined, producerSeq: undefined });
      conn.reply(g.corr, receipt(g.msg.publish, 1n));
      await sent;
      expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
    });

    it('asks the app instead when the key may have been used before', async () => {
      const fake = new FakeStreamTransport();
      const c = client(fake, diskStore());
      const conn = await connected(fake);
      const lost = failure(c.topic('chat/1').publish('message', 1, { idempotencyKey: '0123456789abcdef0123456789abcdef' }));
      const f = await conn.next('publish');
      conn.reply(f.corr, uncertain(f.msg.publish));
      expect(await lost).toMatchObject({ code: Code.OutcomeUnknown });
      expect(c.unresolvedPublishes.getSnapshot()).toHaveLength(1);
      // Publishing it again under the same key is a decision too: the new copy takes its place.
      void c.topic('chat/1').publish('message', 1, { idempotencyKey: '0123456789abcdef0123456789abcdef' }).catch(() => {});
      await conn.next('publish');
      expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
    });

    it('never sends what is older than the window', async () => {
      const down = new FakeStreamTransport();
      down.refuse = 1_000_000;
      const store = diskStore();
      const before = client(down, store);
      before.topic('chat/1').publish('message', 'old').catch(() => {});
      await until(() => saved(store).length === 1);
      const disk = await crash(before, store);
      const real = Date.now;
      vi.spyOn(Date, 'now').mockImplementation(() => real() + WINDOW);
      const up = new FakeStreamTransport();
      const after = client(up, disk);
      const conn = await connected(up);
      await until(() => after.unresolvedPublishes.getSnapshot().length === 1);
      expect(after.unresolvedPublishes.getSnapshot()[0]).toMatchObject({ reason: 'expired', maybeDelivered: true, data: 'old' });
      await settle();
      expect(conn.sent('publish')).toHaveLength(0);
      expect(saved(disk)).toHaveLength(1);
    });

    it('treats a copy from the future as expired: the clock was set back, so its age is unknown', async () => {
      const real = Date.now;
      const ahead = vi.spyOn(Date, 'now').mockImplementation(() => real() + 3_600_000);
      const down = new FakeStreamTransport();
      down.refuse = 1_000_000;
      const store = diskStore();
      const before = client(down, store);
      before.topic('chat/1').publish('message', 'old').catch(() => {});
      await until(() => saved(store).length === 1);
      const disk = await crash(before, store);
      ahead.mockRestore();
      const after = client(new FakeStreamTransport(), disk);
      await until(() => after.unresolvedPublishes.getSnapshot()[0]?.reason === 'expired');
    });

    it('says whether an expired publish was ever sent', async () => {
      const down = new FakeStreamTransport();
      down.refuse = 1_000_000;
      const a = client(down, diskStore(), { outbox: { recoverable: true, maxAgeMs: 60 } });
      expect(await failure(a.topic('chat/1').publish('message', 1))).toMatchObject({ code: Code.Timeout });
      expect(a.unresolvedPublishes.getSnapshot()[0]).toMatchObject({ reason: 'expired', maybeDelivered: false });

      const up = new FakeStreamTransport();
      const b = client(up, diskStore(), { outbox: { recoverable: true, maxAgeMs: 60 } });
      const conn = await connected(up);
      const lost = failure(b.topic('chat/1').publish('message', 1));
      await conn.next('publish');
      expect(await lost).toMatchObject({ code: Code.OutcomeUnknown });
      expect(b.unresolvedPublishes.getSnapshot()[0]).toMatchObject({ reason: 'expired', maybeDelivered: true });
    });

    it('only rejects the promise when the node refuses a first attempt', async () => {
      const fake = new FakeStreamTransport();
      const store = diskStore();
      const c = client(fake, store);
      const conn = await connected(fake);
      const lost = failure(c.topic('chat/1').publish('message', 1));
      const f = await conn.next('publish');
      conn.reply(f.corr, { type: 'opError', topicId: 0n, code: Code.Forbidden, message: 'no', retryAfterMs: 0 });
      expect(await lost).toMatchObject({ code: Code.Forbidden, topic: 'chat/1' });
      expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
      await until(() => saved(store).length === 0);
    });

    it.each([Code.Forbidden, Code.IdempotencyConflict])('keeps one the node refuses with %i when nobody waits for it', async (code) => {
      const down = new FakeStreamTransport();
      down.refuse = 1_000_000;
      const store = diskStore();
      const before = client(down, store);
      before.topic('chat/1').publish('message', 1).catch(() => {});
      await until(() => saved(store).length === 1);
      const disk = await crash(before, store);
      const up = new FakeStreamTransport();
      const after = client(up, disk);
      const conn = await connected(up);
      const f = await conn.next('publish');
      conn.reply(f.corr, { type: 'opError', topicId: 0n, code, message: 'no', retryAfterMs: 0 });
      await until(() => after.unresolvedPublishes.getSnapshot().length === 1);
      expect(after.unresolvedPublishes.getSnapshot()[0]).toMatchObject({ reason: 'rejected', error: { code, local: false } });
      expect(saved(disk)).toHaveLength(1);
    });

    it('counts them toward pendingPublishes', async () => {
      const down = new FakeStreamTransport();
      down.refuse = 1_000_000;
      const c = client(down, diskStore(), { outbox: { recoverable: true, maxAgeMs: 40 }, pendingPublishes: { maxCount: 1 } });
      await failure(c.topic('chat/1').publish('message', 1));
      expect(await failure(c.topic('chat/1').publish('message', 2))).toMatchObject({ code: Code.QueueFull });
      c.unresolvedPublishes.getSnapshot()[0]!.discard();
      expect(await failure(c.topic('chat/1').publish('message', 3))).toMatchObject({ code: Code.Timeout });
      // Sending it again takes no extra room.
      expect(await failure(c.unresolvedPublishes.getSnapshot()[0]!.resend())).toMatchObject({ code: Code.Timeout });
      expect(c.unresolvedPublishes.getSnapshot()).toHaveLength(1);
    });
  });

  it('keeps a publish of one account for its return, and never shows or sends it as another', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const lost = failure(c.topic('chat/1').publish('message', 'from alice'));
    const first = await conn.next('publish');
    await c.updateToken(mintToken('bob'));
    expect(await lost).toMatchObject({ code: Code.IdentityChanged });
    const bob = await connected(fake, { ...MODERN, identity: 'bob' });
    const sent = c.topic('chat/1').publish('message', 'from bob');
    const f = await bob.next('publish');
    expect(text(f.msg.publish)).toBe('from bob');
    bob.reply(f.corr, receipt(f.msg.publish, 2n));
    await sent;
    expect(saved(store)).toHaveLength(1);
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
    await c.updateToken(mintToken('alice'));
    const back = await connected(fake);
    expect((await back.next('publish')).msg.publish).toEqual(first.msg.publish);
    expect(bob.sent('publish')).toHaveLength(1);
  });

  it('needs an identity', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore(), { token: 'opaque' });
    const early = failure(c.topic('chat/1').publish('message', 1));
    const conn = await connected(fake, { identity: 'anon-1', anonymous: true, segmentId: DEV_SEGMENT });
    expect(await early).toMatchObject({ code: Code.InvalidArgument });
    await settle();
    expect(conn.sent('publish')).toHaveLength(0);
    // Signing in on the same connection is enough.
    const reauth = c.updateToken(mintToken('alice'));
    const r = await conn.next('reauth');
    conn.reply(r.corr, { type: 'opOk', topicId: 0n } as never);
    await reauth;
    void c.topic('chat/1').publish('message', 2).catch(() => {});
    expect(text((await conn.next('publish')).msg.publish)).toBe(2);
  });

  it('drops an aborted publish before its first send, and only stops waiting after it', async () => {
    const fake = new FakeStreamTransport();
    fake.refuse = 1_000_000;
    const store = diskStore();
    const c = client(fake, store);
    const a = new AbortController();
    const lost = failure(c.topic('chat/1').publish('message', 'a', { signal: a.signal }));
    const b = new AbortController();
    const atOnce = failure(c.topic('chat/1').publish('message', 'b', { signal: b.signal }));
    b.abort();
    expect(await atOnce).toMatchObject({ code: Code.Aborted });
    await until(() => saved(store).length === 1);
    await settle();
    a.abort();
    expect(await lost).toMatchObject({ code: Code.Aborted });
    await until(() => saved(store).length === 0);

    fake.refuse = 0;
    const conn = await connected(fake);
    const s = new AbortController();
    const sent = failure(c.topic('chat/1').publish('message', 'c', { signal: s.signal }));
    const f = await conn.next('publish');
    expect(text(f.msg.publish)).toBe('c');
    s.abort();
    expect(await sent).toMatchObject({ code: Code.Aborted });
    expect(saved(store)).toHaveLength(1);
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    await until(() => saved(store).length === 0);
  });

  it('keeps copies when it closes, and wipes them when asked to', async () => {
    const down = new FakeStreamTransport();
    down.refuse = 1_000_000;
    const store = diskStore();
    const a = client(down, store);
    const lost = failure(a.topic('chat/1').publish('message', 1));
    await until(() => saved(store).length === 1);
    const late = failure(a.topic('chat/1').publish('message', 2));
    await a.close();
    expect(await lost).toMatchObject({ code: Code.ClientClosed });
    expect(await late).toMatchObject({ code: Code.ClientClosed });
    expect(saved(store).length).toBeGreaterThan(0);
    const b = client(down, store);
    b.topic('chat/1').publish('message', 3).catch(() => {});
    await settle();
    await b.close({ clear: true });
    await settle();
    expect([...store.map.keys()]).toEqual([]);
  });

  it('waits out a failed connection and continues after the next connect()', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', 1);
    await conn.next('publish');
    conn.serverClose(Code.Suspended, 'over quota');
    await until(() => c.connection.state === 'failed');
    await expect(c.topic('chat/1').publish('message', 2)).rejects.toMatchObject({ code: Code.Suspended });
    c.connect().catch(() => {});
    const again = await connected(fake);
    const f = await again.next('publish');
    again.reply(f.corr, receipt(f.msg.publish, 1n));
    await sent;
  });

  it('leaves the publishes of another open tab alone, and takes them over once it is gone', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const store = diskStore();
    const fakeA = new FakeStreamTransport();
    fakeA.refuse = 1_000_000;
    const a = client(fakeA, store);
    a.topic('chat/1').publish('message', 'from tab a').catch(() => {});
    await until(() => saved(store).length === 1);
    const fakeB = new FakeStreamTransport();
    client(fakeB, store);
    const conn = await connected(fakeB);
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(conn.sent('publish')).toHaveLength(0);
    await a.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(text((await conn.next('publish')).msg.publish)).toBe('from tab a');
  });

  it('asks Web Locks where the runtime has them', async () => {
    const held = new Set<string>();
    const request = vi.fn(async (name: string, _o: unknown, cb: (l: unknown) => Promise<void> | undefined) => {
      if (held.has(name)) return cb(null);
      held.add(name);
      await cb({ name });
      held.delete(name);
    });
    vi.stubGlobal('navigator', { locks: { request } });
    try {
      const down = new FakeStreamTransport();
      down.refuse = 1_000_000;
      const store = diskStore();
      const a = client(down, store);
      a.topic('chat/1').publish('message', 1).catch(() => {});
      await until(() => saved(store).length === 1);
      expect(held.size).toBe(1);
      const disk = await crash(a, store);
      await until(() => held.size === 0);
      // Another tab holds it: in another process, so only Web Locks can tell.
      held.add(request.mock.calls[0]![0]);
      const up = new FakeStreamTransport();
      client(up, disk);
      const conn = await connected(up);
      await settle();
      expect(conn.sent('publish')).toHaveLength(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('encrypts copies, and leaves one it cannot read in the store', async () => {
    const down = new FakeStreamTransport();
    down.refuse = 1_000_000;
    const cipher = (key: string) => ({
      encrypt: (s: string) => `${key}:${btoa(s)}`,
      decrypt: (s: string) => {
        if (!s.startsWith(`${key}:`)) throw new Error('wrong key');
        return atob(s.slice(key.length + 1));
      },
    });
    const store = diskStore();
    const a = client(down, store, { cipher: cipher('k1') });
    a.topic('chat/1').publish('message', 'secret').catch(() => {});
    await until(() => saved(store).length === 1);
    expect([...store.map.values()].join()).not.toContain(btoa('"secret"'));
    const disk = await crash(a, store);
    const wrong = client(down, disk, { cipher: cipher('k2') });
    await settle();
    await wrong.close();
    expect(saved(disk)).toHaveLength(1);
    const up = new FakeStreamTransport();
    client(up, disk, { cipher: cipher('k1') });
    const conn = await connected(up);
    expect(text((await conn.next('publish')).msg.publish)).toBe('secret');
  });

  it('works over HTTP, where the receipt alone tells whether the node classified', async () => {
    const store = diskStore();
    const seen: PublishBody[] = [];
    let fail = true;
    const http = new FakeRequestTransport(async (path, _t, frames) => {
      if (path !== '/v1/publish') return { frames: [] };
      const f = frames.find((x) => x.msg.type === 'publish');
      if (!f) return { frames: frames.map((x) => ({ corr: x.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } })) };
      const p = (f.msg as Extract<typeof f.msg, { type: 'publish' }>).publish;
      seen.push(p);
      if (fail) {
        fail = false;
        return { frames: [{ corr: f.corr, msg: { type: 'opError', topicId: 0n, code: Code.Timeout, message: '', retryAfterMs: 0 } }] };
      }
      return { frames: [{ corr: f.corr, msg: receipt(p, 3n, { duplicate: true }) }] };
    });
    const c = client(new FakeStreamTransport(), store, { endpoints: { http: 'http://fake' }, transports: ['http'], transportOverrides: { request: http } });
    await expect(c.topic('chat/1').publish('message', 1)).resolves.toMatchObject({ id: `${EPOCH}:3`, duplicate: true, level: 'committed' });
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(seen[0]!.producerSeq).toBe(1n);
  });

  it('shows in topic.messages like any other send', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    const view = c.topic('chat/1').messages.open();
    const sent = c.topic('chat/1').publish('message', 1);
    expect(view.getSnapshot().map((m) => m.status)).toEqual(['pending']);
    const f = await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    await sent;
    expect(view.getSnapshot().map((m) => m.status)).toEqual(['sent']);
  });
});

describe('skipDuplicates', () => {
  const KEY = { hi: 1n, lo: 2n };
  const stored = (seq: bigint, data: string, over: Record<string, unknown> = {}) => ({
    topicId: 5n, epoch: EPOCH, seq, publisher: 'bob', serverTsMs: 1_000_000, clientTsMs: 0, contentType: 2, headers: [], tombstone: false,
    payload: new TextEncoder().encode(JSON.stringify(data)), delivery: DeliveryClass.Durable, name: 'message', idempotencyKey: KEY, ...over,
  });
  const deliver = (conn: FakeConn, ...events: ReturnType<typeof stored>[]) =>
    conn.push({ corr: 0n, msg: { type: 'deliver', topicId: 5n, delivery: DeliveryClass.Durable, replayed: false, events: events as never } });
  async function subscribed(conn: FakeConn) {
    const s = await conn.next('subscribe');
    conn.reply(s.corr, { type: 'subAck', topicId: 5n, delivery: DeliveryClass.Durable, deliveries: [], catchingUp: false, snapshotFollows: false });
    return s.msg.subscribe;
  }

  it('applies an event stored twice once, and moves the cursor past the copy', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const got: unknown[] = [];
    const heard: unknown[] = [];
    const sub = c.topic('chat/1').subscribe((m) => void got.push([m.data, m.logicalId]), { skipDuplicates: true });
    sub.on('message', (m) => heard.push(m.data));
    await subscribed(conn);
    deliver(conn, stored(1n, 'a'), stored(2n, 'a'), stored(3n, 'b', { idempotencyKey: { hi: 1n, lo: 3n } }), stored(4n, 'a', { publisher: 'eve' }));
    await until(() => got.length === 3);
    const id = (lo: string, who: string) => `${'1'.padStart(16, '0')}${lo.padStart(16, '0')}:${who}`;
    expect(got).toEqual([['a', id('2', 'bob')], ['b', id('3', 'bob')], ['a', id('2', 'eve')]]);
    expect(heard).toEqual(['a', 'b', 'a']);
    deliver(conn, stored(5n, 'a'));
    await until(() => sub.cursor?.seq === 5n);
    await until(() => store.map.get(`fw/${DEV_SEGMENT}/alice/c/chat%2F1`)?.trim() === `${EPOCH}:5`);

    // After a reload the copy can come under yet another cursor.
    const disk = await crash(c, store);
    const up = new FakeStreamTransport();
    const after = client(up, disk);
    const conn2 = await connected(up);
    const again: unknown[] = [];
    const sub2 = after.topic('chat/1').subscribe((m) => void again.push(m.data), { skipDuplicates: true });
    expect((await subscribed(conn2)).cursor).toEqual({ epoch: EPOCH, seq: 5n });
    deliver(conn2, stored(6n, 'a'), stored(7n, 'new', { idempotencyKey: { hi: 9n, lo: 9n } }));
    await until(() => sub2.cursor?.seq === 7n);
    expect(again).toEqual(['new']);
  });

  it('hands over every copy without the option, and to a consumer with another name', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    const plain: unknown[] = [];
    const other: unknown[] = [];
    c.topic('chat/1').subscribe((m) => void plain.push(m.data));
    await subscribed(conn);
    deliver(conn, stored(1n, 'a'), stored(2n, 'a'));
    await until(() => plain.length === 2);
    c.topic('chat/1').subscribe((m) => void other.push(m.data), { skipDuplicates: { name: 'other' } });
    deliver(conn, stored(3n, 'a'));
    await until(() => other.length === 1);
  });

  it('takes a shared key as the same event for 10 minutes only', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    const got: unknown[] = [];
    const sub = c.topic('chat/1').subscribe((m) => void got.push(m.data), { skipDuplicates: true });
    await subscribed(conn);
    const at = (seq: bigint, ms: number, publisher = 'bob') => stored(seq, String(seq), { idempotencyShared: true, serverTsMs: ms, publisher });
    // The third is 11 minutes after the first but 6 after the second: still the same event.
    deliver(conn, at(1n, 1_000_000), at(2n, 1_300_000, 'eve'), at(3n, 1_660_000), at(4n, 2_260_000));
    await until(() => sub.cursor?.seq === 4n);
    expect(got).toEqual(['1', '4']);
  });

  it('records an event only after its handler settled', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    let done!: () => void;
    const running = new Promise<void>((r) => (done = r));
    const sub = c.topic('chat/1').subscribe(() => running, { skipDuplicates: true });
    await subscribed(conn);
    deliver(conn, stored(1n, 'a'));
    await settle();
    const applied = () => [...store.map.keys()].filter((k) => k.includes('/d/'));
    expect(applied()).toEqual([]);
    done();
    await until(() => sub.cursor?.seq === 1n);
    expect(applied()).toHaveLength(1);
  });

  it.each([
    ['throws', () => { throw new Error('no'); }],
    ['rejects', async () => Promise.reject(new Error('no'))],
  ])('hands the next copy to a handler that %s, and records the event once it succeeded', async (_n, fail) => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const got: unknown[] = [];
    const errors: unknown[] = [];
    const sub = c.topic('chat/1').subscribe((m) => {
      got.push([m.data, m.cursor!.seq]);
      if (got.length === 1) return fail();
    }, { skipDuplicates: true });
    sub.on('error', (e) => errors.push(e.message));
    await subscribed(conn);
    const applied = () => [...store.map.keys()].filter((k) => k.includes('/d/')).length;
    deliver(conn, stored(1n, 'a'));
    await until(() => sub.cursor?.seq === 1n);
    await settle();
    expect([errors, applied()]).toEqual([['no'], 0]);
    deliver(conn, stored(2n, 'a'));
    await until(() => sub.cursor?.seq === 2n);
    expect(applied()).toBe(1);
    deliver(conn, stored(3n, 'a'));
    await until(() => sub.cursor?.seq === 3n);
    expect(got).toEqual([['a', 1n], ['a', 2n]]);
    expect(errors).toEqual(['no']);
  });

  it('counts an event as handled once listeners and iterators have it, when there is no handler', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const sub = c.topic('chat/1').subscribe({ skipDuplicates: true });
    const heard: unknown[] = [];
    const read: unknown[] = [];
    sub.on('message', (m) => heard.push(m.data));
    void (async () => { for await (const m of sub) read.push(m.data); })();
    await subscribed(conn);
    deliver(conn, stored(1n, 'a'), stored(2n, 'a'));
    await until(() => sub.cursor?.seq === 2n);
    await settle();
    expect([heard, read]).toEqual([['a'], ['a']]);
  });

  /** Writes of the records wait for `open()`; `fail` makes the store refuse them. */
  function recordStore(from?: ReturnType<typeof diskStore>) {
    const store = diskStore(from);
    const { set } = store;
    const state = { fail: false, writing: 0, most: 0, gate: Promise.resolve(), close: () => {}, open: () => {} };
    state.close = () => {
      state.gate = new Promise((r) => (state.open = r));
    };
    store.set = async (k, v) => {
      if (!k.includes('/d/')) return set(k, v);
      if (state.fail) throw new Error('full');
      state.most = Math.max(state.most, ++state.writing);
      await state.gate;
      state.writing--;
      return set(k, v);
    };
    return { store, state };
  }
  const applied = (store: ReturnType<typeof diskStore>) => [...store.map].filter(([k]) => k.includes('/d/')).flatMap(([, v]) => (JSON.parse(v) as [string][]).map(([id]) => id));
  const savedCursor = (store: ReturnType<typeof diskStore>) => store.map.get(`fw/${DEV_SEGMENT}/alice/c/chat%2F1`)?.trim();

  it('saves the cursor only after the record, and writes one record at a time', async () => {
    const fake = new FakeStreamTransport();
    const { store, state } = recordStore();
    state.close();
    const c = client(fake, store);
    const conn = await connected(fake);
    const got: unknown[] = [];
    const sub = c.topic('chat/1').subscribe((m) => void got.push(m.data), { skipDuplicates: true });
    await subscribed(conn);
    deliver(conn, stored(1n, 'a'), stored(2n, 'b', { idempotencyKey: { hi: 1n, lo: 3n } }), stored(3n, 'a'));
    await settle();
    expect([got, savedCursor(store), sub.cursor]).toEqual([['a'], undefined, undefined]);
    state.open();
    await until(() => savedCursor(store) === `${EPOCH}:3`);
    expect(got).toEqual(['a', 'b']);
    expect(applied(store)).toHaveLength(2);
    expect(state.most).toBe(1);
  });

  it('goes on when a record cannot be stored: a copy is then skipped until a reload, and the next record makes up for it', async () => {
    const fake = new FakeStreamTransport();
    const { store, state } = recordStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const got: unknown[] = [];
    const sub = c.topic('chat/1').subscribe((m) => void got.push(m.data), { skipDuplicates: true });
    await subscribed(conn);
    state.fail = true;
    deliver(conn, stored(1n, 'a'), stored(2n, 'a'));
    await until(() => savedCursor(store) === `${EPOCH}:2`);
    expect([got, applied(store)]).toEqual([['a'], []]);

    // At least once, not exactly once: this page knows nothing of the first.
    const up = new FakeStreamTransport();
    const other = client(up, diskStore(store));
    const conn2 = await connected(up);
    const again: unknown[] = [];
    other.topic('chat/1').subscribe((m) => void again.push(m.data), { skipDuplicates: true });
    await subscribed(conn2);
    deliver(conn2, stored(3n, 'a'));
    await until(() => again.length === 1);

    state.fail = false;
    deliver(conn, stored(3n, 'b', { idempotencyKey: { hi: 1n, lo: 3n } }));
    await until(() => sub.cursor?.seq === 3n);
    expect(applied(store)).toHaveLength(2);
  });

  it('leaves no record of an account that was switched away from meanwhile', async () => {
    const fake = new FakeStreamTransport();
    const { store, state } = recordStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    c.topic('chat/1').subscribe(() => {}, { skipDuplicates: true });
    await subscribed(conn);
    state.close();
    deliver(conn, stored(1n, 'a'));
    await until(() => state.writing === 1);
    await c.updateToken(mintToken('bob'));
    state.open();
    await settle();
    expect([...store.map.keys()].filter((k) => k.includes('/alice/'))).toEqual([]);
  });

  it('forgets the oldest past maxEntries', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const sub = c.topic('chat/1').subscribe(() => {}, { skipDuplicates: { maxEntries: 100 } });
    await subscribed(conn);
    for (let i = 1n; i <= 400n; i++) deliver(conn, stored(i, 'x', { idempotencyKey: { hi: 5n, lo: i } }));
    await until(() => sub.cursor?.seq === 400n);
    await settle();
    const blocks = [...store.map.entries()].filter(([k]) => k.includes('/d/')).map(([, v]) => (JSON.parse(v) as unknown[]).length);
    const total = blocks.reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThanOrEqual(100);
    expect(total).toBeLessThan(100 + 2 * 64);
  });

  it('checks its options', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    for (const bad of [{ name: '' }, { maxAgeMs: 1 }, { maxEntries: 0 }]) {
      expect(() => c.topic('chat/1').subscribe(() => {}, { skipDuplicates: bad })).toThrow(/skipDuplicates/);
    }
  });

  it('shows an event stored twice once in topic.messages', async () => {
    const fake = new FakeStreamTransport();
    const c = client(fake, diskStore());
    const conn = await connected(fake);
    const view = c.topic('chat/1').messages.open();
    const sub = c.topic('chat/1').subscribe();
    await subscribed(conn);
    deliver(conn, stored(1n, 'a'), stored(2n, 'b', { idempotencyKey: { hi: 1n, lo: 3n } }), stored(3n, 'a', { serverTsMs: 1_200_000 }), stored(4n, 'a', { serverTsMs: 3_000_000 }));
    await until(() => sub.cursor?.seq === 4n);
    expect(view.getSnapshot().map((m) => m.id)).toEqual([`${EPOCH}:3`, `${EPOCH}:2`, `${EPOCH}:4`]);
  });
});
