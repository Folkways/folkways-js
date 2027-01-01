import { type Engine, type StoredValue, DeliveryClass, SHARED_KEY_WINDOW_MS } from '../engine';
import { Code } from '../shared/codes';
import { RealtimeError } from '../shared/errors';
import { signalNow } from '../shared/signal-clock';
import { Live } from './live';
import { toMessage } from './message';
import type { Message, TopicMessage, TopicView, ViewLease } from './types';

/** Stream events kept in `topic.messages`, oldest dropped first. */
export const MESSAGE_WINDOW = 100;
const MESSAGE_BYTES = 8 * 1024 * 1024;
const TOPIC_MESSAGE_BYTES = 2 * 1024 * 1024;
const sizes = new WeakMap<Message, number>();
function messageBytes(m: Message): number {
  const cached = sizes.get(m);
  if (cached !== undefined) return cached;
  let bytes = m.payload.byteLength * 2 + 256;
  for (const [k, v] of Object.entries(m.headers)) bytes += 2 * (k.length + v.length);
  sizes.set(m, bytes);
  return bytes;
}

type Entry = TopicMessage & { readonly localId?: string; readonly ackedId?: string };

const EMPTY_MESSAGES: readonly TopicMessage[] = Object.freeze([]);
const EMPTY_VALUES: ReadonlyMap<string, Message> = new Map();

function port<T>(read: () => T, open: () => ViewLease<T>, report: (err: unknown) => void): TopicView<T> {
  return {
    getSnapshot: read,
    open,
    subscribe(listener) {
      try {
        const lease = open();
        const off = lease.subscribe(listener);
        return () => { off(); lease.dispose(); };
      } catch (err) {
        report(err);
        return () => {};
      }
    },
  };
}

/** A passive view address. Calling open() or subscribe() acquires ownership. */
export class ValuesView implements ReadonlyMap<string, Message>, TopicView<ReadonlyMap<string, Message>> {
  constructor(private readonly view: TopicView<ReadonlyMap<string, Message>>) {}
  readonly getSnapshot = (): ReadonlyMap<string, Message> => this.view.getSnapshot();
  readonly subscribe = (listener: () => void): (() => void) => this.view.subscribe(listener);
  readonly open = (): ViewLease<ReadonlyMap<string, Message>> => this.view.open();

  get size(): number { return this.getSnapshot().size; }
  get(key: string): Message | undefined { return this.getSnapshot().get(key); }
  has(key: string): boolean { return this.getSnapshot().has(key); }
  keys(): MapIterator<string> { return this.getSnapshot().keys(); }
  values(): MapIterator<Message> { return this.getSnapshot().values(); }
  entries(): MapIterator<[string, Message]> { return this.getSnapshot().entries(); }
  forEach(fn: (value: Message, key: string, map: ReadonlyMap<string, Message>) => void): void {
    this.getSnapshot().forEach(fn);
  }
  [Symbol.iterator](): MapIterator<[string, Message]> { return this.entries(); }
}

/** The same event under another cursor: its publisher retried after the node lost track of it. */
const storedAgain = (e: Entry, m: Message): boolean =>
  m.logicalId !== undefined && e.logicalId === m.logicalId && Math.abs(e.serverTime - m.serverTime) < SHARED_KEY_WINDOW_MS;

type ValueSlot = { live: Live<ReadonlyMap<string, Message>>; refs: number; event?: string };
type LeaseDisposer = () => void;

/**
 * Shared live state for one topic name. Exists only while a view owns it.
 */
export class TopicViews {
  readonly messages: Live<readonly TopicMessage[]>;
  private list: Entry[] = [];
  private bytes = 0;
  private pendingBytes = 0;
  private settledCount = 0;
  private messageRefs = 0;
  private messageGeneration = 0;
  private messageLinger?: ReturnType<typeof setTimeout>;
  private disposed = false;
  private readonly valueViews = new Map<string | undefined, ValueSlot>();
  private readonly leases = new Set<LeaseDisposer>();

  constructor(
    private readonly topic: string,
    private readonly engine: Engine,
    private readonly onEmpty: () => void,
    private readonly budget: { bytes: number; leases: number },
  ) {
    this.messages = new Live<readonly TopicMessage[]>(EMPTY_MESSAGES, this.onError);
  }

  private readonly onError = (err: unknown) => this.engine.log.error('view listener threw', { topic: this.topic, err });

  get hasMessages(): boolean { return this.messageRefs > 0 || this.messageLinger !== undefined; }
  get generation(): number { return this.messageGeneration; }
  get empty(): boolean { return !this.hasMessages && this.valueViews.size === 0; }
  get leaseCount(): number { return this.leases.size; }
  get messageCount(): number { return this.list.length; }
  get valueCount(): number {
    let count = 0;
    for (const slot of this.valueViews.values()) count += slot.live.getSnapshot().size;
    return count;
  }

  private lease<T>(live: Live<T>, empty: T, release: () => void): ViewLease<T> {
    let disposed = false;
    const listeners = new Set<() => void>();
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.leases.delete(dispose);
      this.budget.leases--;
      for (const off of listeners) off();
      listeners.clear();
      release();
      if (this.empty) this.onEmpty();
    };
    this.leases.add(dispose);
    this.budget.leases++;
    return {
      getSnapshot: () => disposed ? empty : live.getSnapshot(),
      subscribe(listener) {
        if (disposed) return () => {};
        const off = live.subscribe(listener);
        listeners.add(off);
        return () => { listeners.delete(off); off(); };
      },
      dispose,
    };
  }

  openMessages(): ViewLease<readonly TopicMessage[]> {
    clearTimeout(this.messageLinger);
    this.messageLinger = undefined;
    this.messageRefs++;
    return this.lease(this.messages, EMPTY_MESSAGES, () => {
      if (--this.messageRefs !== 0) return;
      // Only an active subscription benefits from remount grace.
      if (!this.disposed && this.engine.registry.get(this.topic)?.listeners.size) {
        this.messageLinger = setTimeout(() => {
          this.messageLinger = undefined;
          this.clearMessages();
          if (this.empty) this.onEmpty();
        }, 0);
      } else this.clearMessages();
    });
  }

  private clearMessages(): void {
    clearTimeout(this.messageLinger);
    this.messageLinger = undefined;
    this.messageGeneration++;
    this.budget.bytes -= this.bytes;
    this.bytes = this.pendingBytes = this.settledCount = 0;
    this.list = [];
    this.messages.set(EMPTY_MESSAGES);
  }

  values(event?: string): ReadonlyMap<string, Message> {
    return this.valueViews.get(event)?.live.getSnapshot() ?? EMPTY_VALUES;
  }

  openValues(event?: string): ViewLease<ReadonlyMap<string, Message>> {
    const key = event;
    let slot = this.valueViews.get(key);
    if (!slot) {
      slot = { live: new Live(this.readValues(event), this.onError), refs: 0, event };
      this.valueViews.set(key, slot);
    }
    const owner = slot;
    owner.refs++;
    return this.lease(owner.live, EMPTY_VALUES, () => {
      if (--owner.refs === 0) {
        this.valueViews.delete(key);
        owner.live.set(EMPTY_VALUES);
      }
    });
  }

  /** Clear identity-owned data while preserving UI-owned leases. */
  reset(): void {
    this.clearMessages();
    for (const slot of this.valueViews.values()) slot.live.set(EMPTY_VALUES);
    if (this.empty) this.onEmpty();
  }

  /** Invalidate leases and snapshots on terminal close. */
  dispose(): void {
    this.disposed = true;
    this.clearMessages();
    for (const slot of this.valueViews.values()) slot.live.set(EMPTY_VALUES);
    for (const dispose of [...this.leases]) dispose();
  }

  /** A delivered event: stream events go to `messages`, others refresh the values. */
  ingest(m: Message): void {
    if (!this.hasMessages) return;
    if (m.delivery !== 'stream') {
      this.refreshValues();
      return;
    }
    const same = this.list.findIndex((e) => e.id === m.id && !e.localId);
    if (same >= 0) {
      // A live copy confirms a cached one; anything else is a duplicate.
      if (this.list[same]!.fromCache && !m.fromCache) {
        const next = [...this.list];
        next[same] = { ...m, status: 'sent' };
        this.commit(next, [this.list[same]!], [next[same]!]);
      }
      return;
    }
    const mine = this.list.findIndex((e) => e.ackedId === m.id || (m.uid !== undefined && e.uid === m.uid) || storedAgain(e, m));
    const entry: Entry = { ...m, status: 'sent' };
    const next = [...this.list];
    if (mine >= 0) next[mine] = entry;
    else if (m.fromCache) {
      // Cached history keeps its order and goes before anything live.
      const firstLive = next.findIndex((e) => !e.fromCache);
      next.splice(firstLive < 0 ? next.length : firstLive, 0, entry);
    } else next.push(entry);
    this.commit(next, mine >= 0 ? [this.list[mine]!] : [], [entry]);
  }

  /** The live subscription answered: cached messages are confirmed. */
  confirmCached(): void {
    if (!this.list.some((e) => e.fromCache)) return;
    this.list = this.list.map((e) => {
      if (!e.fromCache) return e;
      const next = { ...e, fromCache: false };
      sizes.set(next, messageBytes(e));
      return next;
    });
    this.messages.set(Object.freeze(this.list));
  }

  /** Values changed without a stream event (snapshot, resync). */
  readonly refreshValues = (): void => {
    for (const slot of this.valueViews.values()) slot.live.set(this.readValues(slot.event));
  };

  /** Shows a stream publish at once, as `pending`. */
  addPending(localId: string, m: Message, retry: () => Promise<void>): boolean {
    if (!this.hasMessages) return false;
    const entry: Entry = { ...m, localId, status: 'pending', retry };
    return this.commit([...this.list, entry], [], [entry]);
  }

  /** PubAck: the send is `sent`; the delivered copy will replace it in place. */
  acked(localId: string, receipt: { id: string; uid?: string; cursor?: Message['cursor']; serverTime: number }): void {
    // The delivered copy can beat the receipt: then it takes the send's place.
    const i = this.list.findIndex((e) => e.localId === localId);
    const delivered = i < 0 ? -1 : this.list.findIndex((e) => !e.localId && (e.id === receipt.id || (receipt.uid !== undefined && e.uid === receipt.uid)));
    if (delivered >= 0) {
      const next = [...this.list];
      next[i] = next[delivered]!;
      next.splice(delivered, 1);
      this.commit(next, [this.list[i]!], []);
      return;
    }
    this.update(localId, (e) => ({
      ...e,
      status: 'sent',
      pending: false,
      id: receipt.id || e.id,
      ackedId: receipt.id,
      uid: receipt.uid,
      cursor: receipt.cursor,
      serverTime: receipt.serverTime,
      error: undefined,
      retry: undefined,
    }));
  }

  failed(localId: string, error: RealtimeError): void {
    this.update(localId, (e) => ({ ...e, status: 'failed', pending: false, error }));
  }

  retrying(localId: string): boolean {
    const i = this.list.findIndex((e) => e.localId === localId && e.status === 'failed');
    if (i < 0) return false;
    const next = [...this.list];
    next[i] = { ...next[i]!, status: 'pending', pending: true, error: undefined };
    return this.commit(next, [this.list[i]!], [next[i]!]);
  }

  private update(localId: string, fn: (e: Entry) => Entry): void {
    const i = this.list.findIndex((e) => e.localId === localId);
    if (i < 0) return;
    const next = [...this.list];
    next[i] = fn(next[i]!);
    this.commit(next, [this.list[i]!], [next[i]!]);
  }

  private commit(next: Entry[], removed: readonly Entry[], added: readonly Entry[]): boolean {
    const allowance = Math.min(TOPIC_MESSAGE_BYTES, MESSAGE_BYTES - this.budget.bytes + this.bytes);
    let bytes = this.bytes, pendingBytes = this.pendingBytes, settled = this.settledCount;
    const account = (e: Entry, sign: number) => {
      const size = sign * messageBytes(e);
      bytes += size;
      if (e.status === 'pending') pendingBytes += size;
      else settled += sign;
    };
    for (const e of removed) account(e, -1);
    for (const e of added) account(e, 1);
    if (pendingBytes > allowance) return false;
    // History has its own window. Pending sends never displace one another.
    while (settled > MESSAGE_WINDOW || bytes > allowance) {
      const i = next.findIndex((e) => e.status !== 'pending');
      if (i < 0) return false;
      bytes -= messageBytes(next[i]!);
      next.splice(i, 1);
      settled--;
    }
    this.budget.bytes += bytes - this.bytes;
    this.bytes = bytes;
    this.pendingBytes = pendingBytes;
    this.settledCount = settled;
    this.list = next;
    this.messages.set(Object.freeze(next));
    return true;
  }

  private readValues(event: string | undefined): ReadonlyMap<string, Message> {
    const out = new Map<string, Message>();
    const now = signalNow();
    const add = (byName: ReadonlyMap<string, ReadonlyMap<string, StoredValue>>, signals: boolean) => {
      for (const [name, byKey] of byName) {
        if (event !== undefined && name !== event) continue;
        for (const [key, v] of byKey) {
          if (signals && v.signalExpiresAt !== undefined && v.signalExpiresAt <= now) continue;
          // Across event names, keys are scoped by name: read/user:7, location/user:7.
          out.set(event === undefined && name !== '' ? `${name}/${key}` : key, toMessage({ topic: this.topic, event: v.event, delivery: v.delivery, replayed: false, fromSnapshot: true, fromCache: v.cached }));
        }
      }
    };
    const entry = this.engine.registry.get(this.topic);
    if (entry && !entry.removed && entry.listeners.size > 0) {
      const { kv, signals } = this.engine.values(entry);
      add(kv, false);
      add(signals, true);
    }
    return out;
  }

}

/** The client owns active view state, never topic handles or passive view addresses. */
export class ViewRegistry {
  private readonly states = new Map<string, TopicViews>();
  private closed = false;
  private readonly budget = { bytes: 0, leases: 0 };
  private readonly messagePorts = new Map<string, TopicView<readonly TopicMessage[]>>();
  private readonly valuePorts = new Map<string, ValuesView>();
  private readonly report = (err: unknown) => this.engine.log.warn('view subscription unavailable', { err });
  get messageBytes(): number { return this.budget.bytes; }
  constructor(private readonly engine: Engine) {}

  get(name: string): TopicViews | undefined { return this.states.get(name); }
  get size(): number { return this.states.size; }

  counts(): { viewTopics: number; viewLeases: number; viewMessages: number; viewValues: number } {
    let viewLeases = 0, viewMessages = 0, viewValues = 0;
    for (const state of this.states.values()) {
      viewLeases += state.leaseCount;
      viewMessages += state.messageCount;
      viewValues += state.valueCount;
    }
    return { viewTopics: this.size, viewLeases, viewMessages, viewValues };
  }

  private acquire(name: string): TopicViews {
    if (this.closed) throw new RealtimeError(Code.ClientClosed, { local: true });
    if (this.budget.leases >= 1024) throw new RealtimeError(Code.QueueFull, { local: true, message: 'view lease budget exceeded' });
    let state = this.states.get(name);
    if (!state) {
      const owner = new TopicViews(name, this.engine, () => {
        if (this.states.get(name) === owner && owner.empty) this.states.delete(name);
      }, this.budget);
      this.states.set(name, owner);
      state = owner;
    }
    return state;
  }

  // Passive addresses are bounded; active addresses stay stable across render churn.
  private address<T>(map: Map<string, T>, key: string, create: () => T, active: (key: string) => boolean): T {
    const existing = map.get(key);
    if (existing) { map.delete(key); map.set(key, existing); return existing; }
    const value = create();
    if (map.size >= 2048) {
      for (const k of map.keys()) if (!active(k)) { map.delete(k); break; }
    }
    if (map.size < 2048) map.set(key, value);
    return value;
  }

  messages(name: string): TopicView<readonly TopicMessage[]> {
    return this.address(this.messagePorts, name, () => port(
      () => this.get(name)?.messages.getSnapshot() ?? EMPTY_MESSAGES,
      () => this.acquire(name).openMessages(), this.report,
    ), (key) => !!this.get(key)?.hasMessages);
  }

  values(name: string, event?: string): ValuesView {
    const key = JSON.stringify([name, event]);
    return this.address(this.valuePorts, key, () => new ValuesView(port(
      () => this.get(name)?.values(event) ?? EMPTY_VALUES,
      () => this.acquire(name).openValues(event), this.report,
    )), (id) => this.states.has(JSON.parse(id)[0]));
  }

  clear(closed = false): void {
    this.closed = closed;
    const states = [...this.states.values()];
    if (!closed) {
      for (const state of states) state.reset();
      return;
    }
    this.states.clear();
    this.messagePorts.clear(); this.valuePorts.clear();
    for (const state of states) state.dispose();
  }
}
