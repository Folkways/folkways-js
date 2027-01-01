import { afterEach, describe, expect, it } from 'vitest';

import { type Cursor, Realtime, type StartFrom, type Subscription, memoryStore } from '../src';
import { TransportError } from '../src/transport/types';
import { DEFAULT_LIMITS, DeliveryClass, GapReason, OnGap, StartAt, type ServerFrame, type SubscribeBody } from '../src/transport/wire/model';
import { type FakeConn, FakeRequestTransport, FakeStreamTransport, until } from './support/fake-transport';
import { event } from './support/server-codec';
import { DEV_SEGMENT, mintToken } from './support/token';

const TOPIC = 'chat/lobby';
const ID = 7n;
const clients: Realtime[] = [];
const nodes: Node[] = [];

/**
 * A node with one Durable topic that a crash moves to a new epoch. `keeps`:
 * it still replays the events of the epochs before (a node with a disk log
 * that can read them), else they are gone. `names`: its gaps carry the epoch
 * they lead to, and its acks the current one.
 */
class Node {
  readonly stream = new FakeStreamTransport();
  readonly http = new FakeRequestTransport((path, _token, frames, signal) => this.request(path, frames as never, signal));
  private epochs: { epoch: bigint; events: string[]; expired: number }[] = [{ epoch: 1n, events: [], expired: 0 }];
  private live = new Set<FakeConn>();
  private up = true;
  /** Counts the times the node went away: a poll held over one of them fails. */
  private runs = 0;
  private wake = new Set<() => void>();
  private stopped = false;
  /** How many times it answered a Subscribe, or a topic of a poll. */
  answers = 0;
  /** What each poll asked for. */
  readonly polls: SubscribeBody[] = [];
  /** Set, it holds back the answers of polls: what happens meanwhile comes between two polls. */
  gate?: Promise<void>;

  constructor(private readonly keeps: boolean, private readonly names: boolean) {
    nodes.push(this);
    void this.serve();
  }

  get current() { return this.epochs[this.epochs.length - 1]!; }

  publish(...events: string[]): void {
    for (const text of events) {
      this.current.events.push(text);
      const seq = BigInt(this.current.events.length);
      for (const conn of this.live) conn.push(this.deliver({ epoch: this.current.epoch, seq: seq - 1n }));
    }
    this.poke();
  }

  /** The node is away: connections drop and requests fail until `start`. */
  stop(): void {
    this.up = false;
    this.runs++;
    this.stream.refuse = 1_000_000;
    for (const conn of this.live) conn.drop();
    this.live.clear();
    this.poke();
  }

  start(): void {
    this.up = true;
    this.stream.refuse = 0;
  }

  /** Every event it holds expires. */
  expire(): void {
    for (const e of this.epochs) e.expired = e.events.length;
  }

  crash(): void {
    const next = { epoch: this.current.epoch + 1n, events: [], expired: 0 };
    this.epochs = this.keeps ? [...this.epochs, next] : [next];
  }

  end(): void {
    this.stopped = true;
    this.stop();
  }

  lastPoll = () => this.polls[this.polls.length - 1]!;

  /** Held polls answer now, with nothing. */
  release = () => this.poke();

  private poke(): void {
    for (const w of [...this.wake]) w();
    this.wake.clear();
  }

  private range({ epoch, events, expired } = this.current): { oldest?: Cursor; latest?: Cursor } {
    if (!events.length) return {};
    const latest = { epoch, seq: BigInt(events.length) };
    return expired < events.length ? { oldest: { epoch, seq: BigInt(expired) + 1n }, latest } : { latest };
  }

  private deliver(after: Cursor): ServerFrame {
    const { events } = this.epochs.find((e) => e.epoch === after.epoch)!;
    return { corr: 0n, msg: { type: 'deliver', topicId: ID, delivery: DeliveryClass.Durable, replayed: true,
      events: events.slice(Number(after.seq)).map((text, i) => event(ID, after.epoch, after.seq + BigInt(i) + 1n, text)) } };
  }

  /** What the node answers to a Subscribe, or to a topic of a poll. */
  private answer(corr: bigint, body: SubscribeBody): { frames: ServerFrame[]; news: boolean } {
    this.answers++;
    const ack: ServerFrame = { corr, msg: { type: 'subAck', topicId: ID, delivery: DeliveryClass.Durable, catchingUp: false, snapshotFollows: false, deliveries: [DeliveryClass.Durable], ...this.range(), epoch: this.names ? this.current.epoch : undefined } };
    const out: ServerFrame[] = [];
    const replay = (after: Cursor) => {
      const f = this.deliver(after);
      if (f.msg.type === 'deliver' && f.msg.events.length) out.push(f);
    };
    let first = true;
    let at = body.start === StartAt.After ? body.cursor! : { epoch: this.current.epoch, seq: body.start === StartAt.Oldest ? 0n : BigInt(this.current.events.length) };
    const held = this.epochs.find((e) => e.epoch === at.epoch);
    if (held && at.seq < BigInt(held.expired)) {
      out.push({ corr, msg: { type: 'gap', topicId: ID, reason: GapReason.Expired, requested: at, ...this.range(held), resumed: true } });
      first = false;
      at = { epoch: at.epoch, seq: BigInt(held.expired) };
    }
    if (held) {
      const { length } = out;
      replay(at);
      if (out.length > length) {
        first = false;
        const { events } = this.epochs.find((e) => e.epoch === at.epoch)!;
        at = { epoch: at.epoch, seq: BigInt(events.length) };
      }
    }
    for (const e of this.epochs.filter((x) => x.epoch > at.epoch)) {
      const skip = body.onGap === OnGap.FromLatest;
      if (e !== this.current && (skip || !e.events.length)) continue;
      out.push({ corr: first ? corr : 0n, msg: { type: 'gap', topicId: ID, reason: GapReason.EpochLost, requested: at, ...this.range(e), resumed: true, epoch: this.names ? e.epoch : undefined } });
      first = false;
      if (!skip) replay({ epoch: e.epoch, seq: BigInt(e.expired) });
      at = { epoch: e.epoch, seq: BigInt(e.events.length) };
    }
    const news = out.length > 0;
    // The ack comes after a gap that is first, and before a replay.
    const i = out[0]?.msg.type === 'gap' ? 1 : 0;
    out.splice(i, 0, i ? { ...ack, corr: 0n } : ack);
    return { frames: out, news };
  }

  private async serve(): Promise<void> {
    while (!this.stopped) {
      const conn = await this.stream.nextConn(60_000).catch(() => undefined);
      if (!conn) return;
      void (async () => {
        await conn.welcome({ limits: DEFAULT_LIMITS });
        for (;;) {
          const f = await conn.next('subscribe', 60_000);
          conn.push(...this.answer(f.corr, f.msg.subscribe).frames);
          this.live.add(conn);
        }
      })().catch(() => {});
    }
  }

  private async request(path: string, frames: { corr: bigint; msg: { poll: { topics: SubscribeBody[]; waitMs: number } } }[], signal?: AbortSignal) {
    if (!this.up) throw new TransportError('the node is away');
    if (path === '/v1/publish') return { frames: frames.map((f): ServerFrame => ({ corr: f.corr, msg: { type: 'pong', nonce: 1n, tsMs: 0 } })) };
    const f = frames[0]!;
    const { topics: [body], waitMs } = f.msg.poll;
    const { runs } = this;
    this.polls.push(body!);
    let a = this.answer(f.corr, body!);
    if (!a.news && waitMs > 0) {
      await new Promise<void>((r) => {
        this.wake.add(r);
        signal?.addEventListener('abort', () => r(), { once: true });
      });
      if (runs !== this.runs) throw new TransportError('the node went away');
      a = this.answer(f.corr, body!);
    }
    await this.gate;
    return { frames: [...a.frames, { corr: f.corr, msg: { type: 'pollEnd' as const, timedOut: false, more: false } }] };
  }
}

/** The app: `log` holds events as text and each gap as `gap(oldest)`. */
class App {
  readonly log: string[] = [];
  readonly store = memoryStore();
  private c?: Realtime;
  private sub?: Subscription;

  constructor(private readonly node: Node, private readonly transport: 'websocket' | 'http', private readonly onGap: 'from-latest' | 'from-oldest', private readonly from: StartFrom = 'oldest') {}

  open(): void {
    const c = (this.c = new Realtime({
      endpoints: { websocket: 'ws://fake/v1/ws', http: 'http://fake' },
      transports: [this.transport],
      token: mintToken('alice'),
      store: this.store,
      reconnect: { initialDelayMs: 1, maxDelayMs: 5 },
      connectTimeoutMs: 0,
      transportOverrides: { stream: this.node.stream, request: this.node.http },
    }));
    clients.push(c);
    c.connect().catch(() => {});
    const sub = (this.sub = c.topic(TOPIC).subscribe((m) => void this.log.push(m.data as string), { from: this.from, onGap: this.onGap }));
    sub.on('gap', (g) => this.log.push(g.oldest ? `gap(${g.oldest.epoch}:${g.oldest.seq})` : 'gap(empty)'));
  }

  close = () => this.c!.close();

  /** The node accepted the subscription of the current session. */
  active = () => until(() => this.sub!.status === 'active');

  saved = () => this.store.get(`fw/${DEV_SEGMENT}/alice/c/${encodeURIComponent(TOPIC)}`);

  /** Waits for `log`, then makes sure that nothing more comes. */
  async expect(...log: string[]): Promise<void> {
    await until(() => this.log.length >= log.length, 2_000, `${log.join(' ')}, got ${this.log.join(' ')}`);
    await new Promise((r) => setTimeout(r, 30));
    expect(this.log).toEqual(log);
  }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
  for (const n of nodes.splice(0)) n.end();
});

describe.each((['websocket', 'http'] as const).flatMap((transport) => [false, true].flatMap((keeps) => [false, true].map((names) => [transport, keeps, names] as const))))('epochs lost over %s (old epochs replayable: %s, gaps name the epoch: %s)', (transport, keeps, names) => {
  describe.each(['reconnect', 'reload'] as const)('across a %s', (how) => {
    /** Runs `during` while the app has no connection, by either way. */
    const away = async (node: Node, app: App, during: () => void) => {
      if (how === 'reload') await app.close();
      node.stop();
      during();
      node.start();
      if (how === 'reload') app.open();
    };
    /** An app that read `a1`, and then heard that the next epoch is empty. */
    const afterEmptyEpoch = async (onGap: 'from-latest' | 'from-oldest') => {
      const node = new Node(keeps, names);
      const app = new App(node, transport, onGap);
      node.publish('a1');
      app.open();
      await app.expect('a1');
      await until(() => app.saved() === '1:1');
      await away(node, app, () => node.crash());
      await app.expect('a1', 'gap(empty)');
      return { node, app };
    };

    it('reports an epoch that is still empty once, but at each session with from-oldest from a node that can not name it', async () => {
      for (const onGap of ['from-latest', 'from-oldest'] as const) {
        const { node, app } = await afterEmptyEpoch(onGap);
        const again = onGap === 'from-oldest' && !names ? ['gap(empty)'] : [];
        await away(node, app, () => {});
        await app.expect('a1', 'gap(empty)', ...again);
        await away(node, app, () => {});
        await app.expect('a1', 'gap(empty)', ...again, ...again);
        node.publish('b1');
        await app.expect('a1', 'gap(empty)', ...again, ...again, 'b1');
      }
    });

    it.each(['from-latest', 'from-oldest'] as const)('delivers what the new epoch got while away (%s)', async (onGap) => {
      const { node, app } = await afterEmptyEpoch(onGap);
      await away(node, app, () => node.publish('b1', 'b2'));
      // A node that doesn't name epochs can't say that this is the one found empty, so the gap comes again.
      const again = names ? [] : ['gap(2:1)'];
      await app.expect('a1', 'gap(empty)', ...again, 'b1', 'b2');
      node.publish('b3');
      await app.expect('a1', 'gap(empty)', ...again, 'b1', 'b2', 'b3');
      await until(() => app.saved() === '2:3');
      await away(node, app, () => node.publish('b4'));
      await app.expect('a1', 'gap(empty)', ...again, 'b1', 'b2', 'b3', 'b4');
    });

    it.each(['from-latest', 'from-oldest'] as const)('reports an epoch lost after the empty one (%s)', async (onGap) => {
      const { node, app } = await afterEmptyEpoch(onGap);
      await away(node, app, () => {
        node.publish('b1', 'b2');
        node.crash();
        node.publish('c1');
      });
      const kept = keeps ? [...(names ? [] : ['gap(2:1)']), 'b1', 'b2'] : [];
      // From the start of a known epoch, the app's own policy holds at the next gap.
      const next = names && onGap === 'from-latest' ? [] : ['c1'];
      await app.expect('a1', 'gap(empty)', ...kept, 'gap(3:1)', ...next);
      await until(() => app.saved() === '3:1');
    });

    // Without the epoch's name this gap looks like the one before, and from-latest leaves it out.
    it.runIf(names).each(['from-latest', 'from-oldest'] as const)('reports an epoch lost after the empty one when the next is empty too (%s)', async (onGap) => {
      const { node, app } = await afterEmptyEpoch(onGap);
      await until(() => app.saved() === '2:0');
      await away(node, app, () => {
        node.publish('b1', 'b2');
        node.crash();
      });
      const kept = keeps ? ['b1', 'b2'] : [];
      await app.expect('a1', 'gap(empty)', ...kept, 'gap(empty)');
      await until(() => app.saved() === '3:0');
      await away(node, app, () => {});
      await app.expect('a1', 'gap(empty)', ...kept, 'gap(empty)');
      node.publish('c1');
      await app.expect('a1', 'gap(empty)', ...kept, 'gap(empty)', 'c1');
    });

    it.each(['from-latest', 'from-oldest'] as const)('reports events once when none of them is left to replay (%s)', async (onGap) => {
      const { node, app } = await afterEmptyEpoch(onGap);
      await away(node, app, () => {
        node.publish('b1', 'b2');
        node.expire();
      });
      // The gap skipped to the end of the epoch, so it is not repeated: not by the next poll, nor by the next session.
      await app.expect('a1', 'gap(empty)', 'gap(empty)');
      await until(() => app.saved() === '2:2');
      await new Promise((r) => setTimeout(r, 400));
      await away(node, app, () => {});
      await app.expect('a1', 'gap(empty)', 'gap(empty)');
      node.publish('b3');
      await app.expect('a1', 'gap(empty)', 'gap(empty)', 'b3');
      await until(() => app.saved() === '2:3');
      // The same within one epoch.
      await away(node, app, () => {
        node.publish('b4');
        node.expire();
      });
      await app.expect('a1', 'gap(empty)', 'gap(empty)', 'b3', 'gap(empty)');
      await new Promise((r) => setTimeout(r, 400));
      node.publish('b5');
      await app.expect('a1', 'gap(empty)', 'gap(empty)', 'b3', 'gap(empty)', 'b5');
    });

    it.each(['from-latest', 'from-oldest'] as const)('reports every loss over several crashes (%s)', async (onGap) => {
      const { node, app } = await afterEmptyEpoch(onGap);
      const log = ['a1', 'gap(empty)'];
      for (const [i, e] of ['b', 'c', 'd'].entries()) {
        await away(node, app, () => {
          node.publish(`${e}1`);
          node.crash();
          node.publish(`${e}2`);
        });
        const epoch = 2 + i;
        // From the second round on, the app's cursor is in the epoch that got `x1`; if the gaps name epochs, from the first.
        const known = i > 0 || names;
        const own = known ? [] : [`gap(${epoch}:1)`];
        const skips = onGap === 'from-latest' && known ? [] : [`${e}2`];
        log.push(...(keeps ? [...own, `${e}1`] : []), `gap(${epoch + 1}:1)`, ...skips);
        await app.expect(...log);
        await until(() => String(app.saved()).trim() === `${epoch + 1}:1`);
      }
    });
  });
});

// While a new epoch is empty, a long poll asks after its start if the node named it. Else it has no position and asks
// for the oldest event, where `onGap` plays no part, so it can carry the app's own policy: only a poll after the old
// cursor needs from-oldest.
describe.each(['from-latest', 'from-oldest'] as const)('long polls after an empty new epoch (%s)', (onGap) => {
  const policy = onGap === 'from-latest' ? OnGap.FromLatest : OnGap.FromOldest;

  it.each([false, true])('skip nothing that comes between two polls (epochs named: %s)', async (names) => {
    const node = new Node(false, names);
    const start = names ? StartAt.After : StartAt.Oldest;
    const cursor = names ? { epoch: 2n, seq: 0n } : undefined;
    const app = new App(node, 'http', onGap);
    node.publish('a1');
    app.open();
    await app.expect('a1');
    node.stop();
    node.crash();
    node.start();
    await app.expect('a1', 'gap(empty)');
    await until(() => node.lastPoll().start === start && node.lastPoll().cursor?.epoch === cursor?.epoch);
    expect(node.lastPoll()).toMatchObject({ onGap: policy });
    expect(node.lastPoll().cursor).toEqual(cursor);

    // The held poll ends with nothing, and the events come before the next one arrives.
    let open!: () => void;
    node.gate = new Promise((r) => (open = r));
    const { length } = node.polls;
    node.release();
    await new Promise((r) => setTimeout(r, 20));
    node.publish('b1', 'b2');
    node.gate = undefined;
    open();
    await app.expect('a1', 'gap(empty)', 'b1', 'b2');
    expect(node.polls[length]).toMatchObject({ start, onGap: policy });
    await until(() => node.lastPoll().cursor?.seq === 2n);
    expect(node.lastPoll()).toMatchObject({ cursor: { epoch: 2n, seq: 2n }, onGap: policy });
  });

  // Only its name tells the epoch that was empty at one poll from another that began before the next.
  it('report an epoch lost between two polls, if the node names epochs', async () => {
    const node = new Node(false, true);
    const app = new App(node, 'http', onGap);
    node.publish('a1');
    app.open();
    await app.expect('a1');
    node.stop();
    node.crash();
    node.start();
    await app.expect('a1', 'gap(empty)');
    await until(() => node.lastPoll().cursor?.epoch === 2n);
    let open!: () => void;
    node.gate = new Promise((r) => (open = r));
    node.release();
    await new Promise((r) => setTimeout(r, 20));
    node.publish('b1', 'b2');
    node.crash();
    node.publish('c1');
    node.gate = undefined;
    open();
    await app.expect('a1', 'gap(empty)', 'gap(3:1)', ...(onGap === 'from-latest' ? [] : ['c1']));
    node.publish('c2');
    await app.expect('a1', 'gap(empty)', 'gap(3:1)', ...(onGap === 'from-latest' ? [] : ['c1']), 'c2');
  });
});

describe.each((['websocket', 'http'] as const).flatMap((transport) => [false, true].flatMap((keeps) => [false, true].map((names) => [transport, keeps, names] as const))))('a connection lost before the first event over %s (old epochs replayable: %s, epochs named: %s)', (transport, keeps, names) => {
  const lose = async (node: Node, app: App, during: () => void) => {
    node.stop();
    during();
    const { answers } = node;
    node.start();
    await until(() => node.answers > answers);
    await app.active();
  };
  /** An app that the node accepted and that got no event yet. */
  const quiet = async (from: StartFrom, history: string[], onGap: 'from-latest' | 'from-oldest' = 'from-oldest') => {
    const node = new Node(keeps, names);
    if (history.length) node.publish(...history);
    const app = new App(node, transport, onGap, from);
    app.open();
    await app.active();
    return { node, app };
  };

  it.each([['latest', ['a1']], ['latest', []], ['oldest', []], [{ last: 1 }, []]] as [StartFrom, string[]][])('delivers what was published while away (from %j, history %j)', async (from, history) => {
    const { node, app } = await quiet(from, history);
    await lose(node, app, () => {});
    await lose(node, app, () => node.publish('b1', 'b2'));
    await app.expect('b1', 'b2');
    node.publish('b3');
    await app.expect('b1', 'b2', 'b3');
    await lose(node, app, () => node.publish('b4'));
    await app.expect('b1', 'b2', 'b3', 'b4');
  });

  it.each(['from-latest', 'from-oldest'] as const)('reports the epoch it joined when that is lost (%s)', async (onGap) => {
    const { node, app } = await quiet('latest', ['a1'], onGap);
    await lose(node, app, () => {
      node.publish('a2');
      node.crash();
      node.publish('b1');
    });
    const log = [...(keeps ? ['a2'] : []), 'gap(2:1)', ...(onGap === 'from-latest' ? [] : ['b1'])];
    await app.expect(...log);
    node.publish('b2');
    await app.expect(...log, 'b2');
  });

  // An empty epoch without a name can't be told from the next one.
  it.each(['from-latest', 'from-oldest'] as const)('reports the empty epoch it joined when that is lost, if the node names it (%s)', async (onGap) => {
    const { node, app } = await quiet('latest', [], onGap);
    await lose(node, app, () => {
      node.publish('a1');
      node.crash();
      node.publish('b1');
    });
    const log = names ? [...(keeps ? ['a1'] : []), 'gap(2:1)', ...(onGap === 'from-latest' ? [] : ['b1'])] : ['b1'];
    await app.expect(...log);
    node.publish('b2');
    await app.expect(...log, 'b2');
  });

  it('does not save a position before the first event: a reload is a new subscription', async () => {
    const { node, app } = await quiet('latest', ['a1']);
    await app.close();
    expect(app.saved()).toBeUndefined();
    node.publish('a2');
    app.open();
    await app.active();
    node.publish('a3');
    await app.expect('a3');
  });
});
