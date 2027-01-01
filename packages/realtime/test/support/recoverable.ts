/** What the tests of recoverable publishes share: a store that outlives its client, and a scripted node. */
import { decodePayload, type Realtime, type RealtimeError, type RealtimeOptions, Realtime as Client } from '../../src/index';
import type { Store } from '../../src/engine/store';
import { AckMode, PublishOutcome, type PubAck, type PublishBody, type ServerMsg } from '../../src/transport';
import type { FakeConn, FakeStreamTransport } from './fake-transport';
import { DEV_SEGMENT, mintToken } from './token';

export const EPOCH = 7n;
export const WINDOW = 600_000;
export const clients: Realtime[] = [];

export type TestStore = Store & { readonly map: Map<string, string> };

export function diskStore(from?: TestStore): TestStore {
  const map = new Map(from?.map);
  return {
    map,
    persistent: true,
    get: async (k) => map.get(k),
    set: async (k, v) => void map.set(k, v),
    delete: async (k) => void map.delete(k),
    keys: async (p) => [...map.keys()].filter((k) => k.startsWith(p)),
    clear: async (p) => {
      for (const k of [...map.keys()]) if (k.startsWith(p)) map.delete(k);
    },
  };
}

export const saved = (store: TestStore, who = 'alice') => [...store.map.keys()].filter((k) => k.startsWith(`fw/${DEV_SEGMENT}/${who}/p/`)).sort();

export function client(fake: FakeStreamTransport, store: Store, opts: Partial<RealtimeOptions> = {}): Realtime {
  const c = new Client({
    endpoints: { websocket: 'ws://fake/v1/ws' },
    transports: ['websocket'],
    token: mintToken('alice'),
    reconnect: { initialDelayMs: 1, maxDelayMs: 5 },
    connectTimeoutMs: 0,
    transportOverrides: { stream: fake },
    store,
    outbox: { recoverable: true },
    ...opts,
  });
  c.connect().catch(() => {});
  clients.push(c);
  return c;
}

/** A node that can commit and classify retries. */
export const MODERN = { features: ['producer-seq'] };

export async function connected(fake: FakeStreamTransport, welcome: Parameters<FakeConn['welcome']>[0] = MODERN): Promise<FakeConn> {
  const conn = await fake.nextConn();
  await conn.welcome(welcome);
  return conn;
}

export function receipt(p: PublishBody, seq: bigint, over: Partial<PubAck> = {}): ServerMsg {
  return {
    type: 'pubAck', topicId: 1n, level: AckMode.Committed, cursor: { epoch: EPOCH, seq }, duplicate: false, serverTsMs: 1,
    uid: { hi: 9n, lo: seq }, producerSeq: p.producerSeq, ...over,
  };
}
export const uncertain = (p: PublishBody): ServerMsg => receipt(p, 0n, { cursor: { epoch: 0n, seq: 0n }, uid: undefined, level: AckMode.Accepted, outcome: PublishOutcome.Uncertain });
export const text = (p: PublishBody): unknown => decodePayload(p.contentType ?? 0, p.payload);
export const settle = () => new Promise((r) => setTimeout(r, 30));
export const failure = (p: Promise<unknown>) => p.then(() => { throw new Error('resolved'); }, (e: RealtimeError) => e);

/** What is on disk when the page dies now, without its client getting to clean up. */
export async function crash(c: Realtime, store: TestStore): Promise<TestStore> {
  const disk = diskStore(store);
  await c.close();
  return disk;
}
