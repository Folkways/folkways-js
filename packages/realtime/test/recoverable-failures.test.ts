/** Recoverable publishes when something fails: the node, a lock, the store, or the timing. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Code } from '../src/index';
import { AckMode, type PubAck, type PublishBody, type ServerMsg } from '../src/transport';
import { type FakeConn, FakeRequestTransport, FakeStreamTransport, until } from './support/fake-transport';
import { EPOCH, MODERN, WINDOW, client, clients, connected, crash, diskStore, failure, receipt, saved, settle, text, uncertain } from './support/recoverable';
import { mintToken } from './support/token';

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

const offline = () => Object.assign(new FakeStreamTransport(), { refuse: 1_000_000 });

describe('a node that accepts without confirming that the event is on disk', () => {
  const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  /** v0.2.5 and older say neither `producer-seq` in Welcome nor an outcome or sequence in the receipt. */
  const OLD = {};
  const accepted = (p: PublishBody, seq: bigint, over: Partial<PubAck> = {}) => receipt(p, seq, { level: AckMode.Accepted, producerSeq: undefined, ...over });
  const heard = (conn: FakeConn) => conn.push({ corr: 0n, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.spyOn(Math, 'random').mockReturnValue(0);
  });

  it.each([
    ['old', OLD, {}],
    ['current, without storage that can commit', MODERN, { producerSeq: 1n }],
  ])('keeps the copy until the node has outlived the write (%s node)', async (_n, welcome, over) => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake, welcome);
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    conn.reply(f.corr, accepted(f.msg.publish, 1n, over));
    await expect(sent).resolves.toMatchObject({ level: 'accepted', id: `${EPOCH}:1` });
    expect(c.diagnostics().pendingPublishes).toBe(0);
    await tick(9_000);
    heard(conn);
    // Time alone proves nothing: a node that lost its power does not say so.
    await tick(6_000);
    expect(saved(store)).toHaveLength(1);
    heard(conn);
    await tick(3_000);
    expect(saved(store)).toEqual([]);
    expect(conn.sent('publish')).toHaveLength(1);
  });

  it('asks the next connection about them first, in order, and settles each once', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const settled = vi.fn();
    const c = client(fake, store);
    const conn = await connected(fake, OLD);
    const sent = [1, 2, 3].map((n) => c.topic('chat/1').publish('message', n).then(settled));
    const before = [];
    for (let i = 1n; i <= 3n; i++) {
      const f = await conn.next('publish');
      before.push(f.msg.publish);
      conn.reply(f.corr, accepted(f.msg.publish, i));
    }
    await Promise.all(sent);
    conn.drop();
    await tick(0);
    // Not the app's unsent publishes: they take no room in the offline queue.
    expect(c.diagnostics().pendingPublishes).toBe(0);
    const fresh = c.topic('chat/1').publish('message', 4);
    await tick(10);
    const again = await connected(fake, OLD);
    await tick(10);
    const frames = again.sent('publish');
    expect(frames.map((f) => text((f.msg as { publish: PublishBody }).publish))).toEqual([1, 2, 3, 4]);
    expect(frames.slice(0, 3).map((f) => (f.msg as { publish: PublishBody }).publish)).toEqual(before);
    // The node still has the first, and had lost the others.
    frames.forEach((f, i) => again.reply(f.corr, accepted((f.msg as { publish: PublishBody }).publish, BigInt(i + 1), { duplicate: i === 0 })));
    await fresh;
    for (let i = 0; i < 6; i++) {
      await tick(3_000);
      heard(again);
    }
    expect(saved(store)).toEqual([]);
    expect(settled).toHaveBeenCalledTimes(3);
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
    expect(again.sent('publish')).toHaveLength(4);
  });

  it('asks again after a reload, and drops the copy quietly once it is too late to ask', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake, OLD);
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    conn.reply(f.corr, accepted(f.msg.publish, 1n));
    await sent;
    await tick(0);
    const disk = await crash(c, store);
    const later = diskStore(disk);

    const up = new FakeStreamTransport();
    const b = client(up, disk);
    const conn2 = await connected(up, OLD);
    await tick(11_000);
    const [g] = conn2.sent('publish');
    expect((g!.msg as { publish: PublishBody }).publish).toEqual(f.msg.publish);
    conn2.reply(g!.corr, accepted(f.msg.publish, 1n, { duplicate: true }));
    await tick(0);
    expect(saved(disk)).toEqual([]);
    await b.close();

    await tick(WINDOW);
    const late = client(up, later);
    const conn3 = await connected(up, OLD);
    await tick(100);
    expect(conn3.sent('publish')).toHaveLength(0);
    expect(saved(later)).toEqual([]);
    expect(late.unresolvedPublishes.getSnapshot()).toEqual([]);
  });

  it('hands it to the app when the next node cannot tell whether it still has the event', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    conn.reply(f.corr, accepted(f.msg.publish, 1n, { producerSeq: 1n }));
    await sent;
    conn.drop();
    await tick(10);
    const again = await connected(fake);
    await tick(10);
    const g = await again.next('publish');
    again.reply(g.corr, uncertain(g.msg.publish));
    await tick(0);
    expect(c.unresolvedPublishes.getSnapshot()).toMatchObject([{ data: 1, reason: 'uncertain', maybeDelivered: true }]);
    expect(saved(store)).toHaveLength(1);
  });

  it('does not ask the app about one that is refused later: the node had it', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake, OLD);
    const sent = c.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    conn.reply(f.corr, accepted(f.msg.publish, 1n));
    await sent;
    conn.drop();
    await tick(10);
    const again = await connected(fake, OLD);
    await tick(10);
    const g = await again.next('publish');
    again.reply(g.corr, { type: 'opError', topicId: 0n, code: Code.Forbidden, message: '', retryAfterMs: 0 });
    await tick(0);
    expect(saved(store)).toEqual([]);
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
  });

  it('asks over HTTP, where nothing else tells that the node restarted, until it still has the event', async () => {
    const store = diskStore();
    const seen: PublishBody[] = [];
    const http = new FakeRequestTransport((path, _t, frames) => {
      if (path !== '/v1/publish') return { frames: [] };
      const out = frames.map((f): { corr: bigint; msg: ServerMsg } => {
        if (f.msg.type !== 'publish') return { corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: Date.now() } };
        seen.push(f.msg.publish);
        // The second finds the event gone, and stores it again.
        return { corr: f.corr, msg: accepted(f.msg.publish, BigInt(seen.length), { duplicate: seen.length === 3 }) };
      });
      return { frames: out };
    });
    const c = client(new FakeStreamTransport(), store, { endpoints: { http: 'http://fake' }, transports: ['http'], transportOverrides: { request: http } });
    await expect(c.topic('chat/1').publish('message', 1)).resolves.toMatchObject({ level: 'accepted' });
    await tick(10_500);
    expect(seen).toHaveLength(2);
    expect(saved(store)).toHaveLength(1);
    await tick(10_500);
    expect(seen).toHaveLength(3);
    expect(seen[2]).toEqual(seen[0]);
    expect(saved(store)).toEqual([]);
    await tick(60_000);
    expect(seen).toHaveLength(3);
  });

  const bodies = (conn: FakeConn) => conn.sent('publish').map((f) => ({ corr: f.corr, p: (f.msg as { publish: PublishBody }).publish }));
  const texts = (conn: FakeConn) => bodies(conn).map((b) => text(b.p));
  /** A client whose node accepted 0 to 19 and was then lost, and that published 20 since; on its next connection. */
  async function afterTwenty() {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake, OLD);
    const all = [...Array(20).keys()];
    const sent = all.map((n) => c.topic('chat/1').publish('message', n));
    await tick(0);
    for (const [i, { corr, p }] of bodies(conn).entries()) {
      conn.reply(corr, accepted(p, BigInt(i + 1)));
      await tick(100);
    }
    await Promise.all(sent);
    await tick(2_000);
    conn.drop();
    c.topic('chat/1').publish('message', 20).catch(() => {});
    await tick(10);
    const again = await connected(fake, OLD);
    await tick(10);
    return { fake, store, c, again, all };
  }

  const upTo = (from: number, to: number) => [...Array(to - from + 1).keys()].map((i) => from + i);

  it('asks about the last ones, and of those before them only about the newest', async () => {
    const { store, again } = await afterTwenty();
    expect(texts(again)).toEqual([11]);
    const [q] = bodies(again);
    again.reply(q!.corr, accepted(q!.p, 12n, { duplicate: true }));
    await tick(0);
    expect(texts(again)).toEqual(upTo(11, 20));
    for (const { corr, p } of bodies(again).slice(1, 9)) again.reply(corr, accepted(p, BigInt((text(p) as number) + 1), { duplicate: true }));
    // The same node, perhaps, and it has not written them yet: the copies stay as long as before.
    await tick(0);
    expect(saved(store)).toHaveLength(21);
    await tick(8_000);
    heard(again);
    await tick(3_000);
    expect(saved(store)).toHaveLength(1);
    expect(texts(again)).toEqual(upTo(11, 20));
  });

  it.each([
    ['lost it', (p: PublishBody) => accepted(p, 1n)],
    ['cannot tell', (p: PublishBody) => uncertain(p)],
  ])('sends the others again, in order and before anything new, when the node %s', async (_n, answer) => {
    const { again, store } = await afterTwenty();
    const [q] = bodies(again);
    again.reply(q!.corr, answer(q!.p));
    await tick(0);
    // Up to there they go one at a time.
    for (let i = 0; i <= 10; i++) {
      const { corr, p } = bodies(again)[i + 1]!;
      expect(text(p)).toBe(i);
      again.reply(corr, accepted(p, BigInt(i + 2)));
      await tick(0);
    }
    expect(texts(again)).toEqual([11, ...upTo(0, 10), ...upTo(12, 20)]);
    expect(saved(store)).toHaveLength(21);
  });

  it('starts over when the connection is lost before the answer, and after a reload', async () => {
    const { fake, c, again, store } = await afterTwenty();
    again.drop();
    await tick(10);
    const third = await connected(fake, OLD);
    await tick(10);
    expect(texts(third)).toEqual([11]);
    const disk = await crash(c, store);
    const up = new FakeStreamTransport();
    client(up, disk);
    const conn = await connected(up, OLD);
    await tick(10_500);
    expect(texts(conn)).toEqual([11]);
    const [q] = bodies(conn);
    conn.reply(q!.corr, accepted(q!.p, 12n, { duplicate: true }));
    await tick(0);
    // Long enough after they were accepted: the node has written them.
    expect(saved(disk)).toHaveLength(9);
    // One at a time: the page that left them may have used up the topic's rate.
    expect(texts(conn)).toEqual([11, 12]);
  });

  it('makes room for new publishes, the oldest first', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store, { pendingPublishes: { maxCount: 3 } });
    const conn = await connected(fake, OLD);
    for (let i = 1; i <= 6; i++) {
      const sent = c.topic('chat/1').publish('message', i);
      const f = await conn.next('publish');
      conn.reply(f.corr, accepted(f.msg.publish, BigInt(i)));
      await sent;
    }
    await tick(0);
    expect(saved(store)).toHaveLength(3);
    conn.drop();
    await tick(10);
    const again = await connected(fake, OLD);
    await tick(10);
    expect(again.sent('publish').map((f) => text((f.msg as { publish: PublishBody }).publish))).toEqual([4, 5, 6]);
  });
});

describe('outcomes', () => {
  it('takes one this version does not know as no proof of anything', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const sent = failure(c.topic('chat/1').publish('message', 1));
    const f = await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 1n, { level: AckMode.Accepted, outcome: 9 as never }));
    expect(await sent).toMatchObject({ code: Code.OutcomeUnknown });
    expect(saved(store)).toHaveLength(1);
    expect(conn.sent('publish')).toHaveLength(1);
  });

  it('ignores a receipt that comes after the publish was given to the app', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store, { outbox: { recoverable: true, maxAgeMs: 60 } });
    const conn = await connected(fake);
    const sent = failure(c.topic('chat/1').publish('message', 1));
    const f = await conn.next('publish');
    expect(await sent).toMatchObject({ code: Code.OutcomeUnknown });
    const next = failure(c.topic('chat/1').publish('message', 2));
    await conn.next('publish');
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    await settle();
    expect(c.unresolvedPublishes.getSnapshot()[0]).toMatchObject({ data: 1, reason: 'expired', maybeDelivered: true });
    expect(await next).toMatchObject({ code: Code.OutcomeUnknown });
  });
});

describe('ownership', () => {
  /** One lock manager for several "tabs"; each client takes the one that is set when it asks. */
  function webLocks() {
    const held = new Set<string>();
    const state = { held, broken: false };
    const request = async (name: string, _o: unknown, cb: (l: unknown) => Promise<void> | undefined) => {
      if (state.broken) throw new DOMException('not allowed here', 'SecurityError');
      if (held.has(name)) return cb(null);
      held.add(name);
      await cb({ name });
      held.delete(name);
    };
    vi.stubGlobal('navigator', { locks: { request } });
    return state;
  }

  it('sends nothing while the browser cannot say who owns the copies, and leaves them for later', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const locks = webLocks();
    const store = diskStore();
    const a = client(offline(), store);
    a.topic('chat/1').publish('message', 'old').catch(() => {});
    await until(() => saved(store).length === 1);
    const disk = await crash(a, store);
    await until(() => locks.held.size === 0);
    const copy = [...disk.map];

    locks.broken = true;
    const up = new FakeStreamTransport();
    const b = client(up, disk);
    const conn = await connected(up);
    const err = await failure(b.topic('chat/1').publish('message', 'new'));
    expect(err).toMatchObject({ code: Code.StoreFailed });
    expect((err.cause as Error).name).toBe('SecurityError');
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(conn.sent('publish')).toHaveLength(0);
    expect([...disk.map]).toEqual(copy);

    locks.broken = false;
    await vi.advanceTimersByTimeAsync(30_000);
    const f = await conn.next('publish');
    expect(text(f.msg.publish)).toBe('old');
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    void b.topic('chat/1').publish('message', 'new').catch(() => {});
    expect(text((await conn.next('publish')).msg.publish)).toBe('new');
  });

  it('does not publish without a lock on its own copies, in a fresh store too', async () => {
    const locks = webLocks();
    locks.broken = true;
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    expect(await failure(c.topic('chat/1').publish('message', 1))).toMatchObject({ code: Code.StoreFailed });
    expect(saved(store)).toEqual([]);
    locks.broken = false;
    void c.topic('chat/1').publish('message', 2).catch(() => {});
    expect(text((await conn.next('publish')).msg.publish)).toBe(2);
  });

  it('leaves the copies alone in a browser without Web Locks, in a store of the app too', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    vi.stubGlobal('navigator', {});
    const store = diskStore();
    const a = client(offline(), store);
    a.topic('chat/1').publish('message', 'old').catch(() => {});
    await until(() => saved(store).length === 1);
    const disk = await crash(a, store);

    // No IndexedDB here either: only the page itself tells that there can be other tabs.
    vi.stubGlobal('document', {});
    const ups = [new FakeStreamTransport(), new FakeStreamTransport()];
    const tabs = ups.map((up) => client(up, disk));
    const conns = await Promise.all(ups.map((up) => connected(up)));
    for (const tab of tabs) {
      const err = await failure(tab.topic('chat/1').publish('message', 'new'));
      expect(err).toMatchObject({ code: Code.StoreFailed });
      expect((err.cause as Error).message).toMatch(/Web Locks/);
    }
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(conns.map((conn) => conn.sent('publish').length)).toEqual([0, 0]);
    expect(saved(disk)).toHaveLength(1);
  });

  it('gives the copies to another tab only after the last write of the one that closes', async () => {
    const locks = webLocks();
    const store = diskStore();
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const fake = new FakeStreamTransport();
    const a = client(fake, store);
    const conn = await connected(fake);
    const sent = a.topic('chat/1').publish('message', 1);
    const f = await conn.next('publish');
    const del = store.delete;
    store.delete = async (k) => {
      await gate;
      return del(k);
    };
    conn.reply(f.corr, receipt(f.msg.publish, 1n));
    await sent;
    void a.close();
    await settle();
    expect(locks.held.size).toBe(1);
    open();
    await until(() => locks.held.size === 0);
    expect(saved(store)).toEqual([]);
  });
});

describe('races while a publish is being saved', () => {
  /** A store whose writes of saved publishes wait for `open()`. */
  function slowStore() {
    const store = diskStore();
    const { set } = store;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const started: string[] = [];
    store.set = async (k, v) => {
      if (k.includes('/p/')) {
        started.push(k);
        await gate;
      }
      return set(k, v);
    };
    return { store, started, open: () => open() };
  }

  it('keeps it for its owner when the identity changes', async () => {
    const { store, started, open } = slowStore();
    const fake = new FakeStreamTransport();
    const c = client(fake, store);
    await connected(fake);
    const lost = failure(c.topic('chat/1').publish('message', 'from alice'));
    await until(() => started.length === 1);
    await c.updateToken(mintToken('bob'));
    expect(await lost).toMatchObject({ code: Code.IdentityChanged });
    const bob = await connected(fake, { ...MODERN, identity: 'bob' });
    open();
    await settle();
    expect(saved(store)).toHaveLength(1);
    expect(saved(store, 'bob')).toEqual([]);
    expect(bob.sent('publish')).toHaveLength(0);
    await c.updateToken(mintToken('alice'));
    const back = await connected(fake);
    expect(text((await back.next('publish')).msg.publish)).toBe('from alice');
  });

  it('has saved what was published before close() resolves, and lets go of its copies after that', async () => {
    const { store, open } = slowStore();
    const keys = store.keys;
    store.keys = async (p) => {
      await new Promise((r) => setTimeout(r, 20));
      return keys(p);
    };
    const c = client(offline(), store);
    await settle();
    const lost = [1, 2, 3].map((n) => failure(c.topic('chat/1').publish('message', n)));
    open();
    await c.close();
    expect((await Promise.all(lost)).map((e) => e.code)).toEqual([Code.ClientClosed, Code.ClientClosed, Code.ClientClosed]);
    const up = new FakeStreamTransport();
    client(up, store);
    const conn = await connected(up);
    for (let n = 1; n <= 3; n++) {
      const f = await conn.next('publish');
      expect(text(f.msg.publish)).toBe(n);
      conn.reply(f.corr, receipt(f.msg.publish, BigInt(n)));
    }
  });

  it('keeps it for its owner when the token changes before the first connection', async () => {
    const store = diskStore();
    const fake = offline();
    const c = client(fake, store);
    const lost = failure(c.topic('chat/1').publish('message', 'from alice'));
    await until(() => saved(store).length === 1);
    await c.updateToken(mintToken('bob'));
    fake.refuse = 0;
    const bob = await connected(fake, { ...MODERN, identity: 'bob' });
    void c.topic('chat/1').publish('message', 'from bob').catch(() => {});
    expect(text((await bob.next('publish')).msg.publish)).toBe('from bob');
    expect(await lost).toMatchObject({ code: Code.IdentityChanged });
    await settle();
    expect(bob.sent('publish')).toHaveLength(1);
    expect(saved(store)).toHaveLength(1);
  });

  it('keeps it when the client closes, and never sends it from there', async () => {
    const { store, started, open } = slowStore();
    const fake = new FakeStreamTransport();
    const c = client(fake, store);
    const conn = await connected(fake);
    const lost = failure(c.topic('chat/1').publish('message', 1));
    await until(() => started.length === 1);
    const closing = c.close();
    open();
    await closing;
    expect(await lost).toMatchObject({ code: Code.ClientClosed });
    expect(conn.sent('publish')).toHaveLength(0);
    expect(saved(store)).toHaveLength(1);
  });

  it('sends it once, on the next connection, when this one is lost', async () => {
    const { store, started, open } = slowStore();
    const fake = new FakeStreamTransport();
    const c = client(fake, store);
    const conn = await connected(fake);
    const sent = c.topic('chat/1').publish('message', 1);
    await until(() => started.length === 1);
    conn.drop();
    const again = await connected(fake);
    await settle();
    expect(again.sent('publish')).toHaveLength(0);
    open();
    const f = await again.next('publish');
    again.reply(f.corr, receipt(f.msg.publish, 1n));
    await sent;
    await settle();
    expect([conn.sent('publish').length, again.sent('publish').length]).toEqual([0, 1]);
    expect(saved(store)).toEqual([]);
  });

  it('leaves nothing behind when it was aborted, also if the client closes at once', async () => {
    const { store, started, open } = slowStore();
    const c = client(offline(), store);
    const a = new AbortController();
    const lost = failure(c.topic('chat/1').publish('message', 1, { signal: a.signal }));
    await until(() => started.length === 1);
    a.abort();
    expect(await lost).toMatchObject({ code: Code.Aborted });
    const closing = c.close();
    open();
    await closing;
    await settle();
    expect(saved(store)).toEqual([]);
  });
});

describe('copies the store does not delete', () => {
  it('deletes them with the next one, and after a reload a repeat settles them', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const del = store.delete;
    store.delete = async () => {
      throw new Error('busy');
    };
    const c = client(fake, store);
    const conn = await connected(fake);
    const publish = async (n: number) => {
      const sent = c.topic('chat/1').publish('message', n);
      const f = await conn.next('publish');
      conn.reply(f.corr, receipt(f.msg.publish, BigInt(n)));
      await sent;
      await settle();
    };
    await publish(1);
    expect(saved(store)).toHaveLength(1);
    const disk = diskStore(store);
    store.delete = del;
    await publish(2);
    expect(saved(store)).toEqual([]);
    await c.close();

    const up = new FakeStreamTransport();
    const after = client(up, disk);
    const conn2 = await connected(up);
    const g = await conn2.next('publish');
    expect(text(g.msg.publish)).toBe(1);
    conn2.reply(g.corr, receipt(g.msg.publish, 1n, { duplicate: true }));
    await until(() => saved(disk).length === 0);
    expect(after.unresolvedPublishes.getSnapshot()).toEqual([]);
  });
});

describe('resend()', () => {
  async function withUnresolved() {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store, { outbox: { recoverable: true, maxAgeMs: 50 } });
    const conn = await connected(fake);
    await failure(c.topic('chat/1').publish('message', 'x'));
    await conn.next('publish');
    await until(() => c.unresolvedPublishes.getSnapshot().length === 1);
    await settle();
    return { fake, store, c, conn, item: c.unresolvedPublishes.getSnapshot()[0]! };
  }

  it('replaces the old copy in one write, so that no crash leaves both', async () => {
    const { store, conn, item } = await withUnresolved();
    store.delete = async () => {
      throw new Error('never needed');
    };
    const sizes: number[] = [];
    const { set } = store;
    store.set = async (k, v) => {
      await set(k, v);
      sizes.push(saved(store).length);
    };
    const again = failure(item.resend());
    const g = await conn.next('publish');
    expect(sizes).toEqual([1]);
    const [value] = saved(store).map((k) => JSON.parse(store.map.get(k)!) as { unresolved?: unknown });
    expect(value!.unresolved).toBeUndefined();
    // A new publish to the node: neither its key nor its sequence was used before.
    const [first] = conn.sent('publish').map((f) => (f.msg as { publish: PublishBody }).publish);
    expect(g.msg.publish.idempotencyKey).not.toEqual(first!.idempotencyKey);
    expect([g.msg.publish.producerId, g.msg.publish.producerSeq]).toEqual([first!.producerId, first!.producerSeq! + 1n]);
    await again;
  });

  it('keeps the old one when the new one cannot be saved', async () => {
    const { store, c, conn, item } = await withUnresolved();
    const { set } = store;
    const before = [...store.map];
    store.set = async () => {
      throw new Error('full');
    };
    expect(await failure(item.resend())).toMatchObject({ code: Code.StoreFailed });
    await settle();
    expect([...store.map]).toEqual(before);
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([item]);
    store.set = set;
    const ok = item.resend();
    const g = await conn.next('publish');
    conn.reply(g.corr, receipt(g.msg.publish, 2n));
    await expect(ok).resolves.toMatchObject({ level: 'committed' });
    await until(() => saved(store).length === 0);
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
  });

  it('sends it once when asked twice, also if the list changes and the connection is lost while it is saved', async () => {
    const fake = new FakeStreamTransport();
    const store = diskStore();
    const c = client(fake, store);
    const conn = await connected(fake);
    const lost = ['chat/1', 'chat/2'].map((t) => failure(c.topic(t).publish('message', t)));
    await Promise.all([conn.next('publish'), conn.next('publish')]);
    conn.drop();
    const second = await connected(fake);
    for (let i = 0; i < 2; i++) {
      const f = await second.next('publish');
      second.reply(f.corr, uncertain(f.msg.publish));
    }
    await Promise.all(lost);
    const [item, other] = c.unresolvedPublishes.getSnapshot();
    await settle();

    const { set } = store;
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    store.set = async (k, v) => {
      await gate;
      return set(k, v);
    };
    const sent = item!.resend();
    expect(await failure(item!.resend())).toMatchObject({ code: Code.Aborted });
    other!.discard();
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([item]);
    second.drop();
    const third = await connected(fake);
    await settle();
    expect(() => item!.discard()).toThrow();
    expect(third.sent('publish')).toHaveLength(0);
    open();
    const g = await third.next('publish');
    expect(text(g.msg.publish)).toBe('chat/1');
    third.reply(g.corr, receipt(g.msg.publish, 1n));
    await sent;
    await settle();
    expect(third.sent('publish')).toHaveLength(1);
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
    expect(saved(store)).toEqual([]);
  });

  it('takes no late receipt for one that was discarded', async () => {
    const { store, c, conn, item } = await withUnresolved();
    const f = conn.sent('publish')[0]!;
    item.discard();
    conn.reply(f.corr, receipt((f.msg as { publish: PublishBody }).publish, 1n));
    await settle();
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
    expect(saved(store)).toEqual([]);
  });

  it('can be decided on again when it ends unresolved once more', async () => {
    const { c, conn, item } = await withUnresolved();
    expect(await failure(item.resend())).toMatchObject({ code: Code.OutcomeUnknown });
    await conn.next('publish');
    const [second] = c.unresolvedPublishes.getSnapshot();
    expect(second!.id).not.toBe(item.id);
    await expect(item.resend()).rejects.toMatchObject({ code: Code.Aborted });
    second!.discard();
    expect(c.unresolvedPublishes.getSnapshot()).toEqual([]);
  });
});
