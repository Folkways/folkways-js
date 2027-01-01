/** Integration tests against an externally provisioned test service. */
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

import {
  Code,
  type Message,
  Realtime,
  type RealtimeOptions,
  type StreamTransport,
  connect,
  defineTopic,
} from '../src';
import { Rest } from '../src/server';
import { HttpTransport } from '../src/transport/http';
import { type RequestTransport, type StreamConnection, TransportError } from '../src/transport/types';
import { WebSocketTransport } from '../src/transport/websocket';
import { decodeServerPacket } from '../src/transport/wire/codec';
import type { PubAck, PublishBody } from '../src/transport/wire/model';
import { until } from './support/fake-transport';
import { diskStore } from './support/recoverable';
import { decodeClientPacket } from './support/server-codec';
import { mintToken as signTestToken } from './support/token';

const env = process.env;
const enabled = env.FOLKWAYS_INTEGRATION === '1';
function required(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Missing integration setting: ${name}`);
  return value;
}
function mintToken(sub: string, opts: Parameters<typeof signTestToken>[1] = {}) {
  return signTestToken(sub, { ...opts, seg: required('FOLKWAYS_TEST_SEGMENT_ID'), kid: required('FOLKWAYS_TEST_KEY_ID'), privateKey: required('FOLKWAYS_TEST_PRIVATE_KEY').replace(/\\n/g, '\n') });
}

const clients: Realtime[] = [];
let run = 0;

beforeAll(() => {
  if (!enabled) return;
  for (const name of ['FOLKWAYS_TEST_WS_URL', 'FOLKWAYS_TEST_HTTP_URL', 'FOLKWAYS_TEST_SEGMENT_ID', 'FOLKWAYS_TEST_KEY_ID', 'FOLKWAYS_TEST_PRIVATE_KEY']) required(name);
});

afterEach(async () => {
  await Promise.all(clients.splice(0).map((c) => c.close()));
});

/** A unique topic suffix per test, so tests never see each other's events. */
const uniq = () => `t${Date.now().toString(36)}${(run++).toString(36)}`;

/**
 * WebSocket transport that remembers its connections, so a test can cut them,
 * and can hold new connections back, so a test decides exactly when the
 * client is offline instead of racing its reconnect.
 */
class KillableWs implements StreamTransport {
  readonly kind = 'websocket' as const;
  readonly inner = new WebSocketTransport();
  conns: StreamConnection[] = [];
  private gate?: { open: Promise<void>; attempted: () => void };
  available() {
    return this.inner.available();
  }
  /**
   * Holds every new connection until `release()`. `attempted` resolves once
   * the client tries to connect while held, i.e. it has noticed it is offline.
   */
  hold(): { attempted: Promise<void>; release: () => void } {
    let release!: () => void;
    let attempted!: () => void;
    const open = new Promise<void>((r) => (release = r));
    const reached = new Promise<void>((r) => (attempted = r));
    this.gate = { open, attempted };
    return {
      attempted: reached,
      release: () => {
        this.gate = undefined;
        release();
      },
    };
  }
  /** Drops the current connection, as a network failure would. */
  drop() {
    this.conns[this.conns.length - 1]!.close(4000, 'test drop');
  }
  async connect(url: string, signal?: AbortSignal) {
    const gate = this.gate;
    if (gate) {
      gate.attempted();
      await new Promise<void>((resolve, reject) => {
        void gate.open.then(resolve);
        signal?.addEventListener('abort', () => reject(signal.reason ?? new Error('aborted')), { once: true });
      });
    }
    const c = await this.inner.connect(url, signal);
    this.conns.push(c);
    return c;
  }
}

/**
 * Both transports, with a record of every publish sent. While `losing`, the
 * connection drops whenever a receipt arrives, and the client never sees it.
 */
class LosesReceipts {
  losing = false;
  readonly sent: PublishBody[] = [];
  readonly lost: PubAck[] = [];

  private out(packet: Uint8Array): void {
    for (const { msg } of decodeClientPacket(packet)) if (msg.type === 'publish') this.sent.push(msg.publish);
  }
  private loses(packets: Uint8Array[]): boolean {
    if (!this.losing) return false;
    const receipts = packets.flatMap((p) => decodeServerPacket(p)).flatMap(({ msg }) => (msg.type === 'pubAck' ? [msg] : []));
    this.lost.push(...receipts);
    return receipts.length > 0;
  }

  readonly stream: StreamTransport = {
    kind: 'websocket',
    available: () => true,
    connect: async (url, signal) => {
      const inner = await new WebSocketTransport().connect(url, signal);
      const conn: StreamConnection = {
        send: (p) => { this.out(p); inner.send(p); },
        close: (code, reason) => inner.close(code, reason),
        get bufferedAmount() { return inner.bufferedAmount; },
        onPacket: () => {}, onProtocolError: () => {}, onClose: () => {},
      };
      inner.onPacket = (p) => (this.loses([p]) ? inner.close(4000, 'test drop') : conn.onPacket(p));
      inner.onProtocolError = (m) => conn.onProtocolError(m);
      inner.onClose = (e) => conn.onClose(e);
      return conn;
    },
  };
  readonly request: RequestTransport = {
    kind: 'http',
    available: () => true,
    request: async (base, path, token, packet, signal) => {
      this.out(packet);
      const reply = await new HttpTransport().request(base, path, token, packet, signal);
      if (this.loses(reply.packets)) throw new TransportError('test drop');
      return reply;
    },
  };
}

async function open(sub: string, opts: Partial<RealtimeOptions> = {}): Promise<Realtime> {
  const c = await connect({
    endpoints: { websocket: required('FOLKWAYS_TEST_WS_URL'), http: required('FOLKWAYS_TEST_HTTP_URL') },
    token: () => mintToken(sub),
    reconnect: { initialDelayMs: 10, maxDelayMs: 100 },
    longPoll: { waitMs: 2_000, emptyStateRecheckMs: 300 },
    ...opts,
  });
  clients.push(c);
  return c;
}

const live = describe.skipIf(!enabled);

for (const transport of ['websocket', 'http'] as const) {
  live(`over ${transport}`, () => {
    const opts = { transports: [transport] };

    it('publishes and delivers with receipts, headers and content types', async () => {
      const topic = `chat/${uniq()}`;
      const alice = await open('alice', opts);
      expect(alice.connection.transport).toBe(transport);
      const got: Message[] = [];
      const sub = alice.topic(topic).subscribe((m) => {
        got.push(m);
      });
      await sub.ready;
      expect(sub.deliveries).toEqual(['stream']);

      const bob = await open('bob', opts);
      const r1 = await bob.topic(topic).publish('message', { text: 'hi' }, { headers: { trace: 'abc' } });
      const r2 = await bob.topic(topic).publish('message', 'plain');
      const r3 = await bob.topic(topic).publish('message', new Uint8Array([1, 2, 3]));
      expect(r1).toMatchObject({ level: 'accepted', duplicate: false });
      expect(r2.cursor!.seq).toBe(r1.cursor!.seq + 1n);

      await until(() => got.length === 3, 8_000, 'three messages');
      expect(got.map((m) => m.data)).toEqual([{ text: 'hi' }, 'plain', new Uint8Array([1, 2, 3])]);
      expect(got[0]).toMatchObject({ publisher: 'bob', headers: { trace: 'abc' }, id: r1.id });
      expect(got.map((m) => m.id)).toEqual([r1.id, r2.id, r3.id]);
    });

    it('keeps LastValue state: snapshot, update, tombstone', async () => {
      const topic = `rides/${uniq()}/location`;
      const bob = await open('bob', opts);
      await bob.topic(topic).publish('location', { lat: 1 }, { delivery: 'kv', key: 'driver-1' });
      const alice = await open('alice', opts);
      const snapshots: Message[][] = [];
      alice.topic(topic).values('location').open();
      const sub = alice.topic(topic).subscribe();
      sub.on('snapshot', (s) => snapshots.push(s));
      await sub.ready;
      await until(() => snapshots.length >= 1, 8_000, 'snapshot');
      expect(snapshots[0]!.map((m) => [m.key, m.data])).toEqual([['driver-1', { lat: 1 }]]);
      expect(sub.deliveries).toEqual(['kv']);

      await bob.topic(topic).publish('location', { lat: 2 }, { delivery: 'kv', key: 'driver-2', ttlMs: 60_000 });
      await until(() => alice.topic(topic).values('location').size === 2, 8_000, 'two values');
      await bob.topic(topic).publish('location', null, { delivery: 'kv', key: 'driver-1', remove: true });
      await until(() => alice.topic(topic).values('location').size === 1, 8_000, 'delete applied');
      expect([...alice.topic(topic).values('location').keys()]).toEqual(['driver-2']);
    });

    it('uses one typed chat room for messages, UID read state, typing and recovery', async () => {
      const definition = defineTopic<{ message: { text: string }; read: { messageUid: string }; typing: { typing: boolean } }>()('example-chat/{room}', {
        events: { message: 'stream', read: { delivery: 'kv', keyIsPublisher: true, ttlMs: 86_400_000 }, typing: { delivery: 'signal', ttlMs: 3_000 } },
        presence: true,
      });
      const roomId = uniq();
      const topic = definition.topic({ room: roomId });
      const aliceId = `alice:${uniq()}`, bobId = `bob:${uniq()}`;
      const cap: NonNullable<NonNullable<Parameters<typeof mintToken>[1]>['cap']> = [{ topic, ops: ['subscribe', 'publish', 'set', 'history', 'signal', 'presence'] }];
      const alice = await open(aliceId, { ...opts, token: () => mintToken(aliceId, { cap }) });
      const bob = await open(bobId, { ...opts, token: () => mintToken(bobId, { cap }) });
      const aRoom = definition.open(alice, { room: roomId });
      const bRoom = definition.open(bob, { room: roomId });
      const presence = alice.topic(`$presence/${topic}`);
      aRoom.messages.open();
      bRoom.messages.open();
      aRoom.values('read').open();
      aRoom.values('typing').open();
      presence.values().open();
      await aRoom.subscribe({ from: { last: 50 } }).ready;
      await bRoom.subscribe().ready;
      await presence.subscribe({ from: 'oldest' }).ready;
      const receipt = await aRoom.publish('message', { text: 'hello' });
      expect(receipt.uid).toBeTruthy();
      await until(() => bRoom.messages.getSnapshot().some(m => m.uid === receipt.uid), 8_000, 'stream message');
      await bRoom.publish('read', { messageUid: receipt.uid! });
      await until(() => (aRoom.values('read').get(bobId)?.data as { messageUid?: string } | undefined)?.messageUid === receipt.uid, 8_000, 'read position');
      await bRoom.publish('typing', { typing: true });
      await until(() => aRoom.values('typing').has(bobId), 8_000, 'typing signal');
      await until(() => !aRoom.values('typing').has(bobId), 8_000, 'typing expiry');
      expect(aRoom.messages.getSnapshot().map(m => m.name)).toEqual(['message']);
      const present = () => [...presence.values().values()].some(m => (m.data as { identity?: string } | undefined)?.identity === bobId);
      if (transport === 'websocket') await until(present, 8_000, 'room presence');
      else expect(present()).toBe(false);
      await bob.close();
      const reopened = await open(bobId, { ...opts, token: () => mintToken(bobId, { cap }) });
      const replay = definition.open(reopened, { room: roomId });
      replay.messages.open();
      replay.values('read').open();
      replay.values('typing').open();
      await replay.subscribe({ from: 'oldest' }).ready;
      await until(() => replay.messages.getSnapshot().some(m => m.uid === receipt.uid) && replay.values('read').has(bobId), 8_000, 'reopened room history and state');
      expect(replay.values('typing').has(bobId)).toBe(false);
    }, 45_000);

    it('reports Forbidden for topics without a rule or right', async () => {
      const alice = await open('alice', opts);
      await expect(alice.topic(`other/${uniq()}`).publish('message', 'x')).rejects.toMatchObject({ code: Code.Forbidden, local: false });
      const sub = alice.topic(`other/${uniq()}`).subscribe();
      await expect(sub.ready).rejects.toMatchObject({ code: Code.Forbidden });
      const reader = await open('reader', {
        ...opts,
        token: () => mintToken('reader', { cap: [{ topic: 'chat/>', ops: ['subscribe'] }] }),
      });
      await expect(reader.topic(`chat/${uniq()}`).publish('message', 'x')).rejects.toMatchObject({ code: Code.Forbidden });
    });

    it('answers a retried publish with the original receipt and refuses a conflicting one', async () => {
      const topic = `chat/${uniq()}`;
      const bob = await open('bob', opts);
      const key = '0123456789abcdef0123456789abcdef';
      const a = await bob.topic(topic).publish('message', 'once', { idempotencyKey: key });
      const b = await bob.topic(topic).publish('message', 'once', { idempotencyKey: key });
      expect(b).toMatchObject({ id: a.id, duplicate: true });
      await expect(bob.topic(topic).publish('message', 'different', { idempotencyKey: key })).rejects.toMatchObject({
        code: Code.IdempotencyConflict,
      });
    });

    it('replays history with from: oldest and last N', async () => {
      const topic = `chat/${uniq()}`;
      const bob = await open('bob', opts);
      for (let i = 1; i <= 5; i++) await bob.topic(topic).publish('message', `m${i}`);
      const alice = await open('alice', opts);
      const all: string[] = [];
      alice.topic<{ message: string }>(topic).subscribe((m) => void all.push(m.data), { from: 'oldest' });
      await until(() => all.length === 5, 8_000, 'replay');
      expect(all).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
      const carol = await open('carol', opts);
      const last: string[] = [];
      carol.topic<{ message: string }>(topic).subscribe((m) => void last.push(m.data), { from: { last: 2 } });
      await until(() => last.length === 2, 8_000, 'last 2');
      expect(last).toEqual(['m4', 'm5']);
    });

    it('reports a Gap for a cursor from another epoch and continues from the oldest', async () => {
      const topic = `chat/${uniq()}`;
      const bob = await open('bob', opts);
      await bob.topic(topic).publish('message', 'kept');
      const alice = await open('alice', opts);
      const got: string[] = [];
      const sub = alice.topic<{ message: string }>(topic).subscribe((m) => void got.push(m.data), { from: { after: '1:1' } });
      const gap = new Promise((r) => sub.once('gap', r));
      await expect(gap).resolves.toMatchObject({ reason: 'epoch-lost', resumed: true });
      await until(() => got.length === 1, 8_000, 'replay after gap');
      expect(got).toEqual(['kept']);
    });

    it('carries messages, read receipts and typing in one room (rooms/* fixture)', async () => {
      const topic = `rooms/${uniq()}`;
      const alice = await open('alice', opts);
      const room = alice.topic(topic);
      room.values('typing').open();
      room.values('read').open();
      const all: Message[] = [];
      const sub = room.subscribe((m) => void all.push(m));
      await sub.ready;
      expect(sub.deliveries).toEqual(['stream', 'kv', 'signal']);
      const inbox: Message[] = [];
      const carol = await open('carol', opts);
      await carol.topic(topic).subscribe((m) => void inbox.push(m), { types: ['stream'] }).ready;

      const bob = await open('bob', opts);
      const msg = await bob.topic(topic).publish('message', { text: 'hi' });
      const read = await bob.topic(topic).publish('read', { upTo: msg.uid }, { delivery: 'kv' });
      await bob.topic(topic).publish('typing', { on: true }, { delivery: 'signal', ttlMs: 10_000 });
      expect(msg.uid).toMatch(/^[0-9a-f]{32}$/);
      expect(msg.cursor!.seq).toBe(1n);
      expect(read.cursor).toBeUndefined();
      expect(read.uid).toMatch(/^[0-9a-f]{32}$/);

      await until(() => all.some((m) => m.name === 'message') && room.values('read').has('bob') && room.values('typing').has('bob'), 8_000, 'message, receipt and signal');
      // Only the stream promises an order; a state poll may coalesce values or deliver them separately.
      expect(all.map((m) => [m.name, m.delivery, m.publisher])).toEqual(expect.arrayContaining([
        ['message', 'stream', 'bob'],
        ['read', 'kv', 'bob'],
        ['typing', 'signal', 'bob'],
      ]));
      expect(room.values('read').get('bob')!.data).toEqual({ upTo: msg.uid });
      expect(room.values('typing').get('bob')!.data).toEqual({ on: true });

      // A later receipt arrives as a change, over long-poll too.
      await bob.topic(topic).publish('read', { upTo: 'later' }, { delivery: 'kv' });
      await until(() => (room.values('read').get('bob')?.data as { upTo: string } | undefined)?.upTo === 'later', 8_000, 'second receipt');

      // The inbox asked for stream events only.
      await new Promise((r) => setTimeout(r, 300));
      expect(inbox.map((m) => m.name)).toEqual(['message']);

      // The rule fixes each event's type, and read receipts belong to their publisher.
      await expect(bob.topic(topic).publish('typing', { on: true }, { delivery: 'stream' })).rejects.toMatchObject({ code: Code.ClassMismatch });
      await expect(alice.topic(topic).publish('read', { upTo: 'x' }, { delivery: 'kv', key: 'bob' })).rejects.toMatchObject({ code: Code.Forbidden });
    }, 20_000);

    it.each(['stream', 'kv'] as const)('recovers existing state when a %s subscription widens', async (initial) => {
      const topic = `rooms/${uniq()}`;
      const bob = await open('bob', opts);
      const pub = bob.topic(topic);
      await pub.publish('read', 'already present', { delivery: 'kv' });
      await pub.publish('typing', 'already typing', { delivery: 'signal', ttlMs: 30_000 });
      const alice = await open('alice', opts);
      const room = alice.topic(topic);
      room.messages.open();
      room.values('typing').open();
      room.values('read').open();
      const seen: string[] = [];
      await room.subscribe((m) => { if (m.delivery === 'stream') seen.push(m.id); }, { types: [initial] }).ready;
      const first = await pub.publish('message', 'first');
      if (initial === 'stream') await until(() => seen.length === 1, 8_000, 'first stream event');
      else await until(() => room.values('read').has('bob'), 8_000, 'initial KV snapshot');
      expect(room.values('typing').has('bob')).toBe(false);
      const expanded = room.subscribe();
      await expanded.ready;
      await until(() => room.values('read').has('bob') && room.values('typing').has('bob'), 8_000, 'existing state after filter expansion');
      expect(room.values('read').get('bob')?.data).toBe('already present');
      expect(room.values('typing').get('bob')?.data).toBe('already typing');
      const second = await pub.publish('message', 'second');
      await until(() => room.messages.getSnapshot().some((m) => m.id === second.id), 8_000, 'stream continues');
      if (initial === 'stream') expect(seen).toEqual([first.id, second.id]);
      else expect(seen).toEqual([]);
    }, 30_000);

    it('delivers authorized backend notices to personal topics and rejects unauthorized writes', async () => {
      const identity = `user:${uniq()}`;
      const topic = `$user/${identity}`;
      const alice = await open(identity, opts);
      const messages: Message[] = [];
      await alice.topic(topic).subscribe((m) => { messages.push(m); }).ready;
      const serviceOptions = {
        url: required('FOLKWAYS_TEST_HTTP_URL'),
        segment: required('FOLKWAYS_TEST_SEGMENT_ID'),
        signingKey: { kid: required('FOLKWAYS_TEST_KEY_ID'), privateKey: required('FOLKWAYS_TEST_PRIVATE_KEY').replace(/\\n/g, '\n') },
        identity: 'backend',
      };
      const service = new Rest({ ...serviceOptions, capabilities: [{ topics: topic, ops: ['publish'] }] });
      const receipt = await service.publish(topic, 'notice', 'paid');
      await until(() => messages.some((m) => m.id === receipt.id), 8_000, 'personal notice');
      expect(messages.find((m) => m.id === receipt.id)).toMatchObject({ name: 'notice', data: 'paid', publisher: 'backend' });
      const denied = new Rest({ ...serviceOptions, capabilities: [{ topics: 'chat/>', ops: ['publish'] }] });
      await expect(denied.publish(topic, 'notice', 'denied')).rejects.toMatchObject({ code: Code.Forbidden });
    }, 20_000);

    it('preserves stream ordering through state changes, reauthentication and snapshot recovery', async () => {
      const topic = `rooms/${uniq()}`;
      const alice = await open('alice', { ...opts, signalTtlMs: 50 });
      const bob = await open('bob', opts);
      const room = alice.topic(topic);
      room.values('read').open();
      const publisher = bob.topic(topic);
      const messages: Message[] = [];
      const sub = room.subscribe((m) => { if (m.delivery === 'stream') messages.push(m); });
      await sub.ready;
      const a = await publisher.publish('message', 'first');
      await until(() => messages.length === 1, 8_000, 'first stream event');
      await publisher.publish('read', 'first', { delivery: 'kv' });
      await until(() => room.values('read').get('bob')?.data === 'first', 8_000, 'read state');
      await expect(publisher.publish('typing', 'on', { delivery: 'signal', ttlMs: 6_000 })).resolves.toBeUndefined();
      const typing = room.values('typing');
      typing.open();
      await until(() => typing.has('bob'), 8_000, 'signal visible');
      await new Promise((r) => setTimeout(r, 150));
      expect(typing.has('bob')).toBe(true); // exceeds the legacy 50 ms fallback
      await alice.updateToken(mintToken('alice', { ttlSecs: 900 }));
      await publisher.publish('read', null, { delivery: 'kv', remove: true });
      await until(() => !room.values('read').has('bob'), 8_000, 'tombstone');
      const b = await publisher.publish('message', 'second');
      expect(b.cursor).toEqual({ epoch: a.cursor!.epoch, seq: a.cursor!.seq + 1n });
      await until(() => messages.length === 2, 8_000, 'second stream event');
      expect(messages.map((m) => m.id)).toEqual([a.id, b.id]);
      await until(() => !typing.has('bob'), 8_000, 'signal expiry');
      // A new subscriber must replay only the stream after the requested cursor
      // and see an empty current-state snapshot.
      const fresh = await open('carol', opts);
      const replay: Message[] = [];
      const snapshots: Message[][] = [];
      const freshSub = fresh.topic(topic).subscribe((m) => { if (m.delivery === 'stream') replay.push(m); }, { from: { after: a.cursor! } });
      freshSub.on('snapshot', (events) => snapshots.push(events));
      await freshSub.ready;
      await until(() => replay.length === 1 && snapshots.length >= 1, 8_000, 'replay and empty state snapshot');
      expect(replay.map((m) => m.id)).toEqual([b.id]);
      expect(snapshots[0]).toEqual([]);
      expect(fresh.topic(topic).values().size).toBe(0);
    }, 45_000);
  });
}

live('topic membership', () => {
  it('adds, narrows, removes and clears access with service credentials', async () => {
    const topic = `private/${uniq()}`;
    const identity = `member:${uniq()}`;
    const options = {
      url: required('FOLKWAYS_TEST_HTTP_URL'),
      segment: required('FOLKWAYS_TEST_SEGMENT_ID'),
      signingKey: { kid: required('FOLKWAYS_TEST_KEY_ID'), privateKey: required('FOLKWAYS_TEST_PRIVATE_KEY').replace(/\\n/g, '\n') },
    };
    const backend = new Rest({ ...options, capabilities: [{ topics: topic, ops: ['publish'] }] });
    const denied = new Rest({ ...options, capabilities: [{ topics: topic, ops: ['subscribe'] }] });
    try {
      await expect(denied.members.list(topic)).rejects.toMatchObject({ code: Code.Forbidden });
      await backend.members.add(topic, [identity], ['subscribe', 'publish']);
      expect(await backend.members.list(topic)).toEqual({ topic, members: [{ identity, ops: ['subscribe', 'publish'] }] });
      const member = await open(identity, { transports: ['websocket'] });
      const room = member.topic(topic);
      const sub = room.subscribe();
      await sub.ready;
      await room.publish('message', 'allowed');
      await backend.members.set(topic, identity, ['subscribe']);
      await expect(room.publish('message', 'denied')).rejects.toMatchObject({ code: Code.Forbidden });
      expect((await backend.members.list(topic)).members).toEqual([{ identity, ops: ['subscribe'] }]);
      await backend.members.remove(topic, [identity]);
      expect((await backend.members.list(topic)).members).toEqual([]);
      await expect(room.publish('message', 'removed')).rejects.toMatchObject({ code: Code.Forbidden });
      await backend.members.add(topic, [identity], ['subscribe']);
      await backend.members.clear(topic);
      expect((await backend.members.list(topic)).members).toEqual([]);
    } finally {
      await backend.members.clear(topic);
    }
  }, 30_000);
});

live('direct message rooms', () => {
  it('opens one room, delivers invites to online and offline members, and preserves restrictions on reopen', async () => {
    const aliceId = `alice:${uniq()}`;
    const bobId = `bob:${uniq()}`;
    const options = {
      url: required('FOLKWAYS_TEST_HTTP_URL'),
      segment: required('FOLKWAYS_TEST_SEGMENT_ID'),
      signingKey: { kid: required('FOLKWAYS_TEST_KEY_ID'), privateKey: required('FOLKWAYS_TEST_PRIVATE_KEY').replace(/\\n/g, '\n') },
    };
    const backend = new Rest({ ...options, capabilities: [{ topics: 'dm/>', ops: ['publish'] }, { topics: '$user/>', ops: ['publish'] }] });
    const denied = new Rest({ ...options, capabilities: [{ topics: 'dm/>', ops: ['publish'] }, { topics: `$user/${aliceId}`, ops: ['publish'] }] });
    const alice = await open(aliceId, { transports: ['websocket'] });
    const invites: Message[] = [];
    await alice.topic(`$user/${aliceId}`).subscribe((m) => { invites.push(m); }).ready;
    const data = { startedBy: aliceId };
    await expect(denied.dm.open([aliceId, bobId], { data })).rejects.toMatchObject({ code: Code.Forbidden });
    const room = await backend.dm.open([bobId, aliceId, aliceId], { data });
    try {
      expect(room.members).toEqual([aliceId, bobId].sort());
      expect(room.invites.every((i) => !i.duplicate)).toBe(true);
      await until(() => invites.length === 1, 8_000, 'online invitation');
      expect(invites[0]).toMatchObject({ name: 'invite', data: { type: 'dm', topic: room.topic, members: room.members, data } });
      const bob = await open(bobId, { transports: ['http'] });
      const replayed: Message[] = [];
      await bob.topic(`$user/${bobId}`).subscribe((m) => { replayed.push(m); }, { from: 'oldest' }).ready;
      await until(() => replayed.length === 1, 8_000, 'offline invitation replay');
      expect(replayed[0]).toMatchObject({ name: 'invite', data: { type: 'dm', topic: room.topic, members: room.members, data } });
      await backend.members.set(room.topic, bobId, ['subscribe']);
      const again = await backend.dm.open([aliceId, bobId], { data });
      expect(again.topic).toBe(room.topic);
      expect(again.invites.every((i) => i.duplicate)).toBe(true);
      expect((await backend.members.list(room.topic)).members.find((m) => m.identity === bobId)?.ops).toEqual(['subscribe']);
      const changed = await backend.dm.open([aliceId, bobId], { data: { ...data, subject: 'New subject' } });
      expect(changed.topic).toBe(room.topic);
      expect(changed.invites.every((i) => !i.duplicate)).toBe(true);
      await until(() => invites.length === 2 && replayed.length === 2, 8_000, 'new invitation content');
    } finally {
      await backend.members.clear(room.topic);
    }
  }, 40_000);
});

live('kick and token revocation', () => {
  it('disconnects a kicked identity without revoking its token, then revokes it across both transports', async () => {
    const identity = `admin-test:${uniq()}`;
    const topic = `chat/${uniq()}`;
    const options = {
      url: required('FOLKWAYS_TEST_HTTP_URL'),
      segment: required('FOLKWAYS_TEST_SEGMENT_ID'),
      signingKey: { kid: required('FOLKWAYS_TEST_KEY_ID'), privateKey: required('FOLKWAYS_TEST_PRIVATE_KEY').replace(/\\n/g, '\n') },
    };
    const backend = new Rest({ ...options, capabilities: [{ topics: '$user/>', ops: ['publish'] }] });
    const narrow = new Rest({ ...options, capabilities: [{ topics: `$user/${identity}`, ops: ['publish'] }] });
    const issued = await backend.createToken({ identity, capabilities: [{ topics: topic, ops: ['publish', 'subscribe'] }] });
    const other = await open(`other:${uniq()}`, { transports: ['websocket'] });
    const first = await open(identity, { transports: ['websocket'], token: issued.token });
    await expect(narrow.revoke(issued.jti)).rejects.toMatchObject({ code: Code.Forbidden });
    await expect(narrow.kick(`unrelated:${uniq()}`)).rejects.toMatchObject({ code: Code.Forbidden });
    await narrow.kick(identity);
    await until(() => first.connection.state === 'failed', 8_000, 'kicked WebSocket');
    expect(first.connection.error?.code).toBe(Code.AuthRevoked);
    expect(other.connection.state).toBe('connected');
    await expect(first.connect()).rejects.toMatchObject({ code: Code.AuthRevoked });
    // A kick does not revoke the JWT, even though the original SDK instance
    // treats AuthRevoked as terminal and requires an explicit new credential.
    const second = await open(identity, { transports: ['websocket'], token: issued.token });
    await backend.revoke(issued.jti);
    await until(() => second.connection.state === 'failed', 8_000, 'revoked WebSocket');
    expect(second.connection.error?.code).toBe(Code.AuthRevoked);
    for (const transport of ['websocket', 'http'] as const) {
      const refused = new Realtime({
        endpoints: { websocket: required('FOLKWAYS_TEST_WS_URL'), http: required('FOLKWAYS_TEST_HTTP_URL') },
        transports: [transport],
        token: issued.token,
        connectTimeoutMs: 5_000,
      });
      clients.push(refused);
      await expect(refused.connect()).rejects.toMatchObject({ code: Code.AuthRevoked });
    }
    const replacement = await backend.createToken({ identity, capabilities: [{ topics: topic, ops: ['publish'] }] });
    await second.updateToken(replacement.token);
    await second.connect();
    await second.topic(topic).publish('message', 'fresh credential');
    expect(other.connection.state).toBe('connected');
  }, 40_000);
});

live('ephemeral signals', () => {
  it('delivers signals and keeps the latest per sender', async () => {
    const topic = `typing/${uniq()}`;
    const alice = await open('alice');
    alice.topic(topic).values('typing').open();
    const sub = alice.topic(topic).subscribe();
    await sub.ready;
    expect(sub.deliveries).toEqual(['signal']);
    const bob = await open('bob');
    void bob.topic(topic).publish('typing', { typing: true }, { delivery: 'signal' });
    await until(() => alice.topic(topic).values('typing').get('bob'), 8_000, 'signal');
    expect(alice.topic(topic).values('typing').get('bob')!.data).toEqual({ typing: true });
    // A signal resolves without a receipt.
    await expect(bob.topic(topic).publish('typing', { typing: false }, { delivery: 'signal' })).resolves.toBeUndefined();
  });
});

describe.skipIf(!enabled || !env.FOLKWAYS_TEST_CRASH_CONFIG)('a recoverable publish whose receipt is lost in a node crash', () => {
  const start = async () => {
    const node = spawn(required('FOLKWAYS_TEST_RTE_BIN'), ['--config', required('FOLKWAYS_TEST_CRASH_CONFIG')], { stdio: 'ignore' });
    await once(node, 'spawn');
    for (const name of ['FOLKWAYS_TEST_CRASH_WS_URL', 'FOLKWAYS_TEST_CRASH_HTTP_URL']) {
      const url = required(name).replace(/^ws/, 'http');
      while (!(await fetch(url).then(() => true, () => false))) {
        if (node.exitCode !== null) throw new Error('the node did not start; is one of its ports taken?');
        await new Promise((r) => setTimeout(r, 20));
      }
    }
    return node;
  };

  it.each(['websocket', 'http'] as const)('is stored and delivered once, and settles on the first receipt, over %s', async (transport) => {
    const endpoints = { websocket: required('FOLKWAYS_TEST_CRASH_WS_URL'), http: required('FOLKWAYS_TEST_CRASH_HTTP_URL') };
    const online = { endpoints, connectTimeoutMs: 0 };
    let node = await start();
    try {
      const link = new LosesReceipts();
      const store = diskStore();
      const alice = await open('alice', { ...online, transports: [transport], transportOverrides: link, store, outbox: { recoverable: true } });
      const bob = await open('bob', { ...online, transports: ['websocket'] });
      const name = `chat/${uniq()}`;
      const got: unknown[] = [];
      await bob.topic(name).subscribe((m) => void got.push(m.data)).ready;
      const first = await alice.topic(name).publish('message', 'first');

      link.losing = true;
      const second = alice.topic(name).publish('message', 'second');
      await until(() => link.lost.length > 0 && got.length === 2, 10_000);
      const { cursor } = link.lost[0]!;
      // A node that only accepted it may need a moment to have it on disk.
      if (first.level !== 'committed') await new Promise((r) => setTimeout(r, 1_000));
      const exited = once(node, 'exit');
      node.kill('SIGKILL');
      await exited;
      link.losing = false;
      node = await start();

      await expect(second).resolves.toMatchObject({ level: first.level, duplicate: true, cursor });
      // Every attempt was the same publish to the node: same key, producer and sequence.
      const text = (p: PublishBody) => new TextDecoder().decode(p.payload);
      const attempts = link.sent.filter((p) => text(p).includes('second'));
      expect(attempts.length).toBeGreaterThan(1);
      for (const a of attempts) expect(a).toEqual(attempts[0]);
      await alice.topic(name).publish('message', 'third');
      await until(() => got.length === 3, 10_000);
      const history: unknown[] = [];
      (await open('carol', online)).topic(name).subscribe((m) => void history.push(m.data), { from: { after: first.cursor! } });
      await until(() => history.length === 2, 10_000);
      await new Promise((r) => setTimeout(r, 300));
      expect([got, history]).toEqual([['first', 'second', 'third'], ['second', 'third']]);
      expect(alice.unresolvedPublishes.getSnapshot()).toEqual([]);
      const { producerSeq, idempotencyKey } = attempts[0]!;
      console.info(JSON.stringify({ transport, level: first.level, attempts: attempts.length, receiptsLost: link.lost.length, producerSeq, idempotencyKey, cursor, retry: await second }, (_k, v: unknown) => (typeof v === 'bigint' ? String(v) : v)));
    } finally {
      const exited = node.exitCode === null && node.signalCode === null ? once(node, 'exit') : undefined;
      node.kill('SIGKILL');
      await exited;
    }
  }, 60_000);
});

live('resume after a dropped connection', () => {
  it.skipIf(!env.FOLKWAYS_TEST_RTE_BIN)('resumes on a second node when the first drains', async () => {
    const firstUrl = required('FOLKWAYS_TEST_DRAIN_WS_URL');
    const secondUrl = required('FOLKWAYS_TEST_WS_URL');
    const first = spawn(required('FOLKWAYS_TEST_RTE_BIN'), ['--config', required('FOLKWAYS_TEST_DRAIN_CONFIG')], { stdio: 'ignore' });
    await once(first, 'spawn');
    const exited = once(first, 'exit');
    const ws = new WebSocketTransport();
    let route = firstUrl;
    try {
      const alice = await open('alice', { transports: ['websocket'], transportOverrides: {
        stream: { kind: 'websocket', available: () => true, connect: (_, signal) => ws.connect(route, signal) },
      } });
      const firstId = alice.connection.sessionId;
      expect(firstId).toBeTruthy();
      expect(alice.connection.resumed).toBe(false);
      const name = `chat/${uniq()}`;
      const room = alice.topic<{ message: string }>(name);
      const got: string[] = [];
      const sub = room.subscribe(m => { got.push(m.data); });
      await sub.ready;
      await room.publish('message', 'on the first node');
      await until(() => got.length === 1);

      // The two fixture nodes have independent topic logs and share the issuer secret.
      const bob = await open('bob', { transports: ['websocket'] });
      await bob.topic(name).publish('message', 'on the second node');
      const gap = new Promise(resolve => sub.once('gap', resolve));
      const connected = new Promise(resolve => alice.connection.on('reconnected', resolve));
      const closes: number[] = [];
      alice.connection.on('change', ({ reason }) => { if (reason) closes.push(reason.code); });
      route = secondUrl;
      first.kill('SIGTERM');
      await expect(connected).resolves.toMatchObject({ resumed: true });
      expect(alice.connection.sessionId).not.toBe(firstId);
      expect(closes).toContain(Code.Draining);
      await expect(gap).resolves.toMatchObject({ reason: 'epoch-lost' });
      await bob.topic(name).publish('message', 'live after failover');
      await until(() => got.length === 3);
      expect(got).toEqual(['on the first node', 'on the second node', 'live after failover']);
    } finally {
      if (first.exitCode === null && first.signalCode === null) first.kill('SIGTERM');
      await exited;
    }
  }, 30_000);

  it('resubscribes from the last cursor without losing or duplicating events', async () => {
    const topic = `chat/${uniq()}`;
    const ws = new KillableWs();
    const alice = await open('alice', { transports: ['websocket'], transportOverrides: { stream: ws } });
    const got: Message<string>[] = [];
    const sub = alice.topic<{ message: string }>(topic).subscribe((m) => {
      got.push(m);
    });
    await sub.ready;
    const bob = await open('bob');
    await bob.topic(topic).publish('message', 'before');
    await until(() => got.length === 1, 8_000, 'first event');

    // Alice stays offline until both messages are stored, so they can only
    // reach her by replay from her cursor.
    const offline = ws.hold();
    ws.drop();
    await offline.attempted;
    expect(alice.connection.state).not.toBe('connected');
    await bob.topic(topic).publish('message', 'while-away-1');
    await bob.topic(topic).publish('message', 'while-away-2');
    offline.release();
    await alice.connection.whenConnected();
    if (env.FOLKWAYS_TEST_RTE_BIN) expect(alice.connection.resumed).toBe(true);
    await bob.topic(topic).publish('message', 'after');
    await until(() => got.length === 4, 8_000, 'all events');
    expect(got.map((m) => m.data)).toEqual(['before', 'while-away-1', 'while-away-2', 'after']);
    expect(got[1]!.replayed).toBe(true);
    expect(new Set(got.map((m) => m.id)).size).toBe(4);
    expect(ws.conns).toHaveLength(2);
  });

  it('queues publishes made while offline and sends them once', async () => {
    const topic = `chat/${uniq()}`;
    const ws = new KillableWs();
    const bob = await open('bob', { transports: ['websocket'], transportOverrides: { stream: ws } });
    const alice = await open('alice');
    const got: string[] = [];
    await alice.topic<{ message: string }>(topic).subscribe((m) => void got.push(m.data)).ready;
    // Publish while Bob is certainly offline, so the event has to be queued.
    const offline = ws.hold();
    ws.drop();
    await offline.attempted;
    let settled = false;
    const p = bob.topic(topic).publish('message', 'queued');
    void p.finally(() => (settled = true)).catch(() => {});
    await Promise.resolve();
    expect(settled).toBe(false);
    offline.release();
    await expect(p).resolves.toMatchObject({ duplicate: false });
    // Events from one publisher arrive in order: once the marker is here,
    // any second copy of the queued event would already have arrived too.
    await bob.topic(topic).publish('message', 'marker');
    await until(() => got.includes('marker'), 8_000, 'marker delivered');
    expect(got).toEqual(['queued', 'marker']);
    expect(ws.conns).toHaveLength(2);
  });
});

live('mixed transports', () => {
  it('a WebSocket publisher reaches a long-poll subscriber and back', async () => {
    const topic = `chat/${uniq()}`;
    const poller = await open('poller', { transports: ['http'] });
    const socket = await open('socket', { transports: ['websocket'] });
    const atPoller: string[] = [];
    const atSocket: string[] = [];
    await poller.topic<{ message: string }>(topic).subscribe((m) => void atPoller.push(m.data)).ready;
    await socket.topic<{ message: string }>(topic).subscribe((m) => void atSocket.push(m.data)).ready;
    await socket.topic(topic).publish('message', 'from-ws');
    await poller.topic(topic).publish('message', 'from-http');
    await until(() => atPoller.length === 2 && atSocket.length === 2, 8_000, 'both sides');
    expect(atPoller).toEqual(['from-ws', 'from-http']);
    expect(atSocket).toEqual(['from-ws', 'from-http']);
  });
});
