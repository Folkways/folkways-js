import { Code } from '../shared/codes';
import { compactPayload } from '../shared/compact-payload';
import { type Cursor, isAfter, sameCursor } from '../shared/cursor';
import { RealtimeError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import { signalDeadlineFromPacket, signalNow } from '../shared/signal-clock';
import {
  type Deliver,
  type Gap,
  type Snapshot,
  type SignalPacketClock,
  type SubAck,
  type SubscribeBody,
  type TopicCursor,
  type WireEvent,
  DeliveryClass,
  GapReason,
  OnGap,
  StartAt,
} from '../transport';
import type { MessageCache } from './cache';
import { eventBytes } from './event-bytes';
import type { CursorStore } from './cursor-store';
import { ExpiryScheduler } from './expiry-scheduler';

function retainedEvent(event: WireEvent): WireEvent {
  const payload = compactPayload(event.payload);
  return payload === event.payload ? event : { ...event, payload };
}

const MIB = 1024 * 1024;
export interface InboundLimits {
  perTopicCount: number;
  perTopicBytes: number;
  maxCount: number;
  maxBytes: number;
  stateCount: number;
  stateBytes: number;
}
export const DEFAULT_INBOUND_LIMITS: InboundLimits = {
  perTopicCount: 4096, perTopicBytes: 4 * MIB,
  maxCount: 65536, maxBytes: 32 * MIB,
  stateCount: 65536, stateBytes: 32 * MIB,
};
type CallbackWork = { fn: () => Promise<void>; count: number; bytes: number };

/** How a subscription starts when there is no cursor to resume from. */
export interface SubscribeSpec {
  readonly start: StartAt;
  readonly cursor?: Cursor;
  readonly lastN: number;
  readonly onGap: OnGap;
  readonly snapshot: boolean;
  /** Resume from the cursor store when it holds a cursor for the topic. */
  readonly resume: boolean;
}

export interface DeliveredEvent {
  readonly topic: string;
  readonly event: WireEvent;
  /** The event's type: its own, else the frame's, else the topic's. */
  readonly delivery: DeliveryClass;
  readonly replayed: boolean;
  readonly fromSnapshot: boolean;
  /** Read from the local store, not yet confirmed by the live connection. */
  readonly fromCache?: boolean;
  /** Local monotonic deadline derived from server metadata or the legacy fallback. */
  readonly signalExpiresAt?: number;
}

export interface ActiveInfo {
  readonly topicId: bigint;
  readonly deliveryClass: DeliveryClass;
  /** Event types the topic's rule allows; empty from nodes before mixed delivery support. */
  readonly deliveries: readonly DeliveryClass[];
  readonly catchingUp: boolean;
  readonly oldest?: Cursor;
  readonly latest?: Cursor;
}

export interface GapInfo {
  readonly reason: GapReason;
  readonly requested?: Cursor;
  readonly oldest?: Cursor;
  readonly latest?: Cursor;
  readonly resumed: boolean;
}

/** A consumer of one topic (layer 1's `Subscription`). Calls arrive in order, one at a time. */
export interface TopicListener {
  /** Event types this listener receives; absent or empty means all. */
  readonly types?: readonly DeliveryClass[];
  onActive(info: ActiveInfo): void | Promise<void>;
  onEvent(e: DeliveredEvent): void | Promise<void>;
  onSnapshot(events: DeliveredEvent[]): void | Promise<void>;
  onGap(gap: GapInfo): void | Promise<void>;
  /** The connection dropped; the subscription will be re-established. */
  onResync(): void | Promise<void>;
  /** Terminal: the node refused the subscription, or a Gap with `onGap: Fail`. */
  onFailed(err: RealtimeError): void | Promise<void>;
  /** Terminal: the node ended the subscription (`SubEnded`) or the client closed. */
  onEnded(err: RealtimeError): void | Promise<void>;
  /** Stream events and values an earlier page load cached, before the node answers. */
  onCached?(events: DeliveredEvent[]): void | Promise<void>;
  /** Current signal values expired without a new wire event. */
  onValuesChanged?(): void;
}

export type WireState = 'idle' | 'subscribing' | 'active';

export interface StoredValue {
  readonly event: WireEvent;
  readonly delivery: DeliveryClass;
  readonly receivedAt: number;
  /** Monotonic deadline; Infinity denotes explicit no expiry. */
  readonly signalExpiresAt?: number;
  /** Loaded from the local store; replaced by the first live snapshot. */
  readonly cached?: boolean;
}

/** Current values by event name, then by key (kv) or publisher (signal). */
export type ValueMaps = Map<string, Map<string, StoredValue>>;

const accepts = (types: readonly DeliveryClass[] | undefined, d: DeliveryClass): boolean =>
  !types || types.length === 0 || types.includes(d);

/** Union of event-type filters; empty means all. */
function unionTypes(lists: (readonly DeliveryClass[] | undefined)[]): DeliveryClass[] {
  const out = new Set<DeliveryClass>();
  for (const l of lists) {
    if (!l || l.length === 0) return [];
    for (const t of l) out.add(t);
  }
  return [...out].sort();
}

/** True when a wire subscription for `have` carries every type in `want`. */
function covers(have: readonly DeliveryClass[], want: readonly DeliveryClass[]): boolean {
  if (have.length === 0) return true;
  if (want.length === 0) return false;
  return want.every((t) => have.includes(t));
}

/** One topic this client follows, shared by every listener on it. */
export class TopicEntry {
  topicId?: bigint;
  deliveryClass: DeliveryClass = DeliveryClass.Unspecified;
  readonly listeners = new Set<TopicListener>();
  wire: WireState = 'idle';
  removed = false;
  ending = false;
  queuedCount = 0;
  queuedBytes = 0;
  /** Last event accepted from the wire (dedup and resume position). */
  received?: Cursor;
  /**
   * The node reported that the epoch of `received` is gone and that the new
   * one holds no event yet. The next long poll then starts from the new
   * epoch: asking after `received` again would only repeat the gap. A new
   * session with `onGap: FromLatest` does ask again, but for everything
   * after that gap: its own policy would skip what was published since.
   */
  epochGone = false;
  /** The policy the node was last asked to follow for this topic. */
  wireOnGap: OnGap = OnGap.FromOldest;
  /** Last event every listener finished handling. */
  processed?: Cursor;
  /** Last cursor sent in a `CursorAck` hint. */
  hinted?: Cursor;
  /** Cursor loaded from the store when the entry was created. */
  stored?: Cursor;
  /**
   * Where the subscription began: the topic's position when the node accepted
   * it with nothing to replay (epoch 0: the topic was empty, and the node did
   * not name its epoch). Until the first event arrives, a new session goes on
   * from here, not from the spec. Never saved: a reload is a new subscription.
   */
  joined?: Cursor;
  /** `SubAck.latest` of the last subscribe or poll. */
  latest?: Cursor;
  /**
   * Topics with several types: the latest state version applied (from
   * `SubAck.stateLatest` and kv or signal events), which long-poll sends
   * back as `stateAfter` so the node answers only with what changed.
   */
  stateLatest?: Cursor;
  /** `SubAck.stateLatest` of the last answer, as the node sent it (absent when it sent none). */
  ackStateLatest?: Cursor;
  /**
   * Bumped whenever the topic's position is replaced or dropped; a callback
   * queued before then must not write its now obsolete cursor back.
   */
  positionGen = 0;
  loaded = false;
  readonly loading: Promise<void>;
  everActive = false;
  /** Event types the rule allows (`SubAck.deliveries`); empty when unknown. */
  allowed: readonly DeliveryClass[] = [];
  /** Types requested by the current wire subscription; empty means all. */
  wireTypes: readonly DeliveryClass[] = [];
  /** A listener needs types the wire subscription does not carry: subscribe again. */
  retype = false;
  /** kv values: event name → key → value. */
  readonly kv: ValueMaps = new Map();
  /** Latest signal per sender: event name → publisher → value. */
  readonly signals: ValueMaps = new Map();
  snapshotBuf?: { id: bigint; top?: Cursor; delivered: (DeliveredEvent & { receivedAt: number })[] };
  chain: Promise<void> = Promise.resolve();
  cursorIO: Promise<void> = Promise.resolve();
  readonly work: CallbackWork[] = [];
  running = false;
  snapshotCount = 0;
  snapshotBytes = 0;
  stateCount = 0;
  stateBytes = 0;
  cursorRecovered = false;
  /** Scratch state owned by the poll session. */
  poll = { emptyState: false, snapshotNext: false };

  constructor(
    readonly name: string,
    readonly spec: SubscribeSpec,
    store: CursorStore,
    log: Logger,
    previousIO?: Promise<void>,
  ) {
    if (previousIO) this.cursorIO = previousIO;
    this.loading = spec.resume
      ? this.cursorIO
          .then(() => this.removed ? undefined : store.get(name))
          .then((c) => {
            this.stored = c ?? undefined;
            // Only a reader that skips to live needs it: any other gets the whole epoch after the repeated gap.
            if (c?.epochGone && spec.onGap === OnGap.FromLatest) this.epochGone = true;
          })
          .catch((err) => log.warn('cursor store get failed', { topic: name, err }))
          .finally(() => {
            this.loaded = true;
          })
      : Promise.resolve().then(() => {
          this.loaded = true;
        });
  }

  /** The topic may hold kv or signal values (and so answers with snapshots). */
  get isState(): boolean {
    const state = (d: DeliveryClass) => d === DeliveryClass.LastValue || d === DeliveryClass.Ephemeral;
    return state(this.deliveryClass) || this.allowed.some(state);
  }

  /**
   * Every type the topic holds is kv or signal (such as `$online/<identity>`):
   * a snapshot is the whole topic, and its positions are the only ones worth
   * resuming from.
   */
  get isStateOnly(): boolean {
    const state = (d: DeliveryClass) => d === DeliveryClass.LastValue || d === DeliveryClass.Ephemeral;
    return this.allowed.length > 0 ? this.allowed.every(state) : state(this.deliveryClass);
  }

  /** The union of every listener's event types; empty means all. */
  wantedTypes(): DeliveryClass[] {
    return unionTypes([...this.listeners].map((l) => l.types));
  }

  /** The type of an event: its own, else the frame's, else the topic's (nodes before mixed delivery support). */
  deliveryOf(e: WireEvent, frame: DeliveryClass = DeliveryClass.Unspecified): DeliveryClass {
    return e.delivery || frame || this.deliveryClass || DeliveryClass.Durable;
  }

  /** Moves the state position forward; a position from another epoch replaces it. */
  noteState(c: Cursor): void {
    const s = this.stateLatest;
    if (!s || s.epoch !== c.epoch || c.seq > s.seq) this.stateLatest = c;
  }

  /** Records a kv or signal event in the value maps. */
  storeValue(event: WireEvent, delivery: DeliveryClass, now: number, cached = false, signalExpiresAt?: number): void {
    if (event.version && !cached) this.noteState({ epoch: event.epoch, seq: event.version });
    const maps = delivery === DeliveryClass.LastValue ? this.kv : delivery === DeliveryClass.Ephemeral ? this.signals : undefined;
    if (!maps) return;
    const name = event.name ?? '';
    const key = delivery === DeliveryClass.LastValue ? (event.key ?? event.publisher) : event.publisher;
    let m = maps.get(name);
    if (event.tombstone) {
      m?.delete(key);
      if (m?.size === 0) maps.delete(name);
      return;
    }
    if (!m) maps.set(name, (m = new Map()));
    m.set(key, { event, delivery, receivedAt: now, cached, signalExpiresAt });
  }

  /** The kv values as a flat list, for the cache. */
  kvList(): { event: WireEvent; delivery: DeliveryClass }[] {
    const out: { event: WireEvent; delivery: DeliveryClass }[] = [];
    for (const byKey of this.kv.values()) for (const { event, delivery } of byKey.values()) out.push({ event, delivery });
    return out;
  }

  /** Where the next long poll of an established topic continues: after `received` or `joined`, unless that epoch is gone. */
  get pollCursor(): Cursor | undefined {
    return this.epochGone ? undefined : (this.received ?? this.joinedAt);
  }

  /** Where to resume: the last received event, else the stored cursor. */
  get resumeCursor(): Cursor | undefined {
    return this.received ?? this.stored;
  }

  /** `joined`, if it is a position to resume after. */
  private get joinedAt(): Cursor | undefined {
    return this.joined?.epoch ? this.joined : undefined;
  }

  /** The `Subscribe` body for (re)subscribing this topic now. */
  subscribeBody(): SubscribeBody {
    const topic = { name: this.name };
    const types = this.wantedTypes();
    this.wireTypes = types;
    this.retype = false;
    const { spec } = this;
    const at = this.resumeCursor ?? this.joinedAt;
    this.wireOnGap = this.epochGone && at ? OnGap.FromOldest : spec.onGap;
    const base = { topic, onGap: this.wireOnGap, types };
    if (at) return { ...base, start: StartAt.After, cursor: at, snapshot: spec.snapshot || this.isState };
    return {
      ...base,
      // The topic was empty when it was joined: everything it holds by now is new.
      start: this.joined ? StartAt.Oldest : spec.start,
      cursor: spec.start === StartAt.After ? spec.cursor : undefined,
      lastN: spec.lastN,
      snapshot: spec.snapshot,
    };
  }
}

export interface RegistryOptions {
  cursorStore: CursorStore;
  logger: Logger;
  /** Called when entries were added or removed, so the session can sync. */
  onChange: () => void;
  /** Sees every delivered event, in the topic's order, without holding it back. */
  observe?: (e: DeliveredEvent) => void;
  valuesChanged?: (name: string) => void;
  viewActive?: (name: string) => void;
  viewCached?: (name: string, events: DeliveredEvent[], active: boolean) => void;
  /** Recent stream events and kv values kept across reloads. */
  cache?: MessageCache;
  now?: () => number;
  signalTtlMs?: number;
  inbound?: InboundLimits;
}

/** Subscribe errors worth retrying on the same session. */
const TRANSIENT = new Set<number>([Code.RateLimited, Code.Internal, Code.Overloaded, Code.Unavailable]);


/**
 * Every topic the client follows, independent of the transport. Sessions
 * feed it replies; it binds names to topic ids, drops duplicates, assembles
 * snapshots, keeps state-topic values and runs listener callbacks in order.
 */
interface SignalExpiry { entry: TopicEntry; name: string; publisher: string; }

export class SubscriptionRegistry {
  private readonly byName = new Map<string, TopicEntry>();
  private readonly byId = new Map<bigint, TopicEntry>();
  private readonly draining = new Set<TopicEntry>();
  private unsubscribes: TopicEntry[] = [];
  private readonly now: () => number;
  private readonly signalTtlMs: number;
  private readonly expiry: ExpiryScheduler<SignalExpiry>;
  private readonly expiryKeys = new Map<TopicEntry, Map<string, SignalExpiry>>();
  private readonly pendingValueChanges = new Map<TopicEntry, readonly TopicListener[] | undefined>();
  private valueRefreshQueued = false;
  private queuedCount = 0;
  private queuedBytes = 0;
  private snapshotCount = 0;
  private snapshotBytes = 0;
  private stateBytes = 0;
  // Sum of max(committed, staged) per topic: reserve growth without charging replacements twice.
  private reservedCount = 0;
  private reservedBytes = 0;
  private readonly limits: InboundLimits;

  get retainedStateBytes(): number { return this.stateBytes; }
  resetCache(): void { this.opts.cache?.reset(); }
  async flushCache(): Promise<void> { await this.opts.cache?.flush(); }
  get cacheTopics(): number { return this.opts.cache?.size ?? 0; }
  get cacheBytes(): number { return this.opts.cache?.bytes ?? 0; }
  get inboundCount(): number { return this.queuedCount + this.snapshotCount; }
  get inboundBytes(): number { return this.queuedBytes + this.snapshotBytes; }

  constructor(private readonly opts: RegistryOptions) {
    this.limits = opts.inbound ?? DEFAULT_INBOUND_LIMITS;
    this.now = opts.now ?? signalNow;
    this.signalTtlMs = opts.signalTtlMs ?? 5_000;
    if (!Number.isFinite(this.signalTtlMs) || this.signalTtlMs < 0) throw new RangeError('signalTtlMs must be finite and non-negative');
    this.expiry = new ExpiryScheduler(this.now, (keys) => this.expireSignals(keys));
  }

  entries(): TopicEntry[] {
    return [...this.byName.values()].filter((e) => !e.ending);
  }

  get(name: string): TopicEntry | undefined {
    return this.byName.get(name);
  }

  byTopicId(id: bigint): TopicEntry | undefined {
    return this.byId.get(id);
  }

  /** Adds a listener; creates the entry (and so the wire subscription) if needed. */
  add(name: string, spec: SubscribeSpec, listener: TopicListener): TopicEntry {
    let entry = this.byName.get(name);
    let previousIO: Promise<void> | undefined;
    if (entry?.ending) {
      previousIO = entry.cursorIO;
      entry.positionGen++;
      this.byName.delete(name);
      this.draining.add(entry);
      entry = undefined;
      if (this.draining.size > 1024) {
        const oldest = this.draining.values().next().value!;
        this.fail(oldest, new RealtimeError(Code.QueueFull, { topic: oldest.name, local: true, message: 'too many draining subscription generations; resume from the last consumed cursor' }));
      }
    }
    if (entry) {
      entry.listeners.add(listener);
      if (entry.wire !== 'idle' && !covers(entry.wireTypes, entry.wantedTypes())) {
        // The newcomer needs types the wire subscription filters out.
        entry.retype = true;
        this.opts.onChange();
      }
      if (entry.everActive && entry.wire === 'active' && entry.topicId !== undefined) {
        // A late joiner: confirm at once and hand it the current state.
        const info: ActiveInfo = {
          topicId: entry.topicId,
          deliveryClass: entry.deliveryClass,
          deliveries: entry.allowed,
          catchingUp: false,
          latest: entry.latest,
        };
        // The values as of now: later events reach the newcomer through the chain.
        const values = entry.isState ? this.currentValues(entry).filter((d) => accepts(listener.types, d.delivery)) : undefined;
        const activeEntry = entry;
        this.run(activeEntry, async () => {
          await listener.onActive(info);
          if (values && !activeEntry.removed && activeEntry.listeners.has(listener)) {
            await listener.onSnapshot(this.freshSnapshot(values));
          }
        }, 1, values?.reduce((n, d) => n + eventBytes(d.event), 0) ?? 0, true);
      }
      return entry;
    }
    this.opts.cursorStore.retain?.(name);
    entry = new TopicEntry(name, spec, this.opts.cursorStore, this.opts.logger, previousIO);
    entry.listeners.add(listener);
    this.byName.set(name, entry);
    this.opts.onChange();
    this.loadCached(entry);
    return entry;
  }

  /** Removes a listener; the wire subscription ends a tick after the last one leaves. */
  remove(entry: TopicEntry, listener: TopicListener): void {
    if (!entry.listeners.delete(listener) || entry.listeners.size > 0 || entry.removed) return;
    // Linger one tick so an immediate re-subscribe (React StrictMode) reuses the entry.
    setTimeout(() => {
      if (entry.listeners.size > 0 || entry.removed) return;
      this.drop(entry);
      if (!entry.ending && entry.wire !== 'idle') this.unsubscribes.push(entry);
      this.opts.onChange();
    }, 0);
  }

  /** Entries removed while subscribed; the socket session sends `Unsubscribe` for them. */
  drainUnsubscribes(): TopicEntry[] {
    const out = this.unsubscribes;
    this.unsubscribes = [];
    return out;
  }

  bind(entry: TopicEntry, topicId: bigint): void {
    if (entry.removed || entry.ending || topicId === 0n) return;
    if (entry.topicId !== undefined && entry.topicId !== topicId && this.byId.get(entry.topicId) === entry) {
      this.byId.delete(entry.topicId);
    }
    entry.topicId = topicId;
    this.byId.set(topicId, entry);
  }

  // ------------------------------------------------------------ intake

  /**
   * A `SubAck`. With `quiet`, an already active entry only refreshes its
   * bookkeeping (long-poll answers every poll with a SubAck).
   */
  onSubAck(entry: TopicEntry, ack: SubAck, quiet = false): void {
    if (entry.removed || entry.ending) return;
    const { topicId, delivery: deliveryClass, deliveries, catchingUp, oldest, latest, epoch = 0n } = ack;
    this.bind(entry, topicId);
    entry.deliveryClass = deliveryClass;
    entry.allowed = deliveries;
    entry.latest = latest;
    entry.ackStateLatest = ack.stateLatest;
    if (ack.stateLatest) entry.noteState(ack.stateLatest);
    if (entry.epochGone && oldest && oldest.seq > 1n) {
      // The new epoch was empty at the last poll, so its first events expired
      // since. The node can't tell: this poll asked for its oldest event.
      entry.wireOnGap = OnGap.FromOldest;
      this.onGap(entry, { ...ack, reason: GapReason.EpochLost, requested: entry.resumeCursor, resumed: true });
      entry.received = { epoch: oldest.epoch, seq: oldest.seq - 1n };
    }
    if (quiet && entry.wire === 'active') return;
    entry.wire = 'active';
    entry.everActive = true;
    // Only stream events have a position. A replay still on its way starts over if it is cut off.
    if (entry.isStateOnly || !covers(entry.wireTypes, [DeliveryClass.Durable])) entry.joined = undefined;
    else if (!catchingUp && !entry.resumeCursor) entry.joined ??= latest ?? { epoch, seq: 0n };
    const info: ActiveInfo = { topicId, deliveryClass, deliveries, catchingUp, oldest, latest };
    this.opts.viewActive?.(entry.name);
    this.each(entry, (l) => l.onActive(info));
  }

  /** Returns false when the subscription ended (`onGap: Fail`). */
  onGap(entry: TopicEntry, gap: Gap): boolean {
    if (entry.removed || entry.ending) return false;
    this.bind(entry, gap.topicId);
    const { reason, requested, oldest, latest, resumed, epoch } = gap;
    const info: GapInfo = { reason, requested, oldest, latest, resumed };
    this.opts.logger.info('gap', { topic: entry.name, reason: GapReason[reason], resumed });
    if (!resumed) {
      const err = new RealtimeError(Code.InvalidCursor, {
          message: `events after the cursor are gone (${GapReason[reason] ?? reason}) and onGap is "fail"`,
          topic: entry.name,
          topicId: gap.topicId,
        });
      this.drainTerminal(entry, async (l) => { await l.onGap(info); await l.onFailed(err); });
      return false;
    }
    const at = entry.resumeCursor;
    const lost = reason === GapReason.EpochLost;
    // The start of an epoch with no event yet is a position like any other, if the node names the epoch.
    const start = lost && !latest && epoch ? { epoch, seq: 0n } : undefined;
    const gone = lost && !latest && !start;
    // The gap the listeners handled. Once the current epoch has events, a gap
    // is reported again: the node doesn't say which epoch was the empty one,
    // so another may have come and gone since, and its events with it.
    const handled = entry.epochGone && gone && sameCursor(requested, at);
    entry.epochGone = gone;
    if (handled) return true;
    // The node skipped to live, so nothing up to `latest` will come. Asking
    // after the old cursor again would repeat the gap and skip later events.
    // An empty new epoch has no position yet: the old one stands for it.
    // With `from-oldest` that only happens when no event is left to replay.
    const { onGap } = entry.spec;
    const to = start ?? (onGap === OnGap.FromLatest && (gone || onGap === entry.wireOnGap) ? (latest ?? at ?? requested) : oldest ? undefined : latest);
    this.each(entry, (l) => l.onGap(info));
    if (to && (gone || isAfter(to, entry.received))) {
      entry.received = to;
      const gen = entry.positionGen;
      this.run(entry, () => this.processed(entry, to, gen, gone), 0);
    }
    return true;
  }

  /**
   * Events from the wire. `replayed` overrides the frame's flag (long-poll
   * reads are always "replays"). Returns how many events were new.
   */
  onDeliver(entry: TopicEntry, d: Deliver, replayed = d.replayed): number {
    if (entry.removed || entry.ending) return 0;
    let fresh = 0;
    if (d.delivery !== DeliveryClass.Unspecified && entry.allowed.length === 0) entry.deliveryClass = d.delivery;
    const now = this.now();
    for (const event of d.events) {
      const delivery = entry.deliveryOf(event, d.delivery);
      // Only numbered events take part in order, dedup and resume; nodes
      // with mixed delivery support number stream events only, so kv and signal events
      // (seq 0) never look like a gap or a duplicate.
      const numbered = event.seq > 0n;
      const c: Cursor = { epoch: event.epoch, seq: event.seq };
      if (numbered) {
        if (!isAfter(c, entry.received)) continue; // already seen
        entry.received = c;
        entry.epochGone = false;
      }
      fresh++;
      const retained = retainedEvent(event);
      const receivedAt = d.signalClock?.receivedAt ?? now;
      const deadline = this.signalDeadline(retained, delivery, receivedAt, d.signalClock);
      if (!this.storeValue(entry, retained, delivery, receivedAt, false, now, deadline)) break;
      if (delivery === DeliveryClass.Durable && numbered) this.opts.cache?.addMessage(entry.name, retained);
      else if (delivery === DeliveryClass.LastValue && this.opts.cache?.enabled) this.opts.cache.setValues(entry.name, entry.kvList());
      const delivered: DeliveredEvent = { topic: entry.name, event: retained, delivery, replayed, fromSnapshot: false };
      const gen = entry.positionGen;
      if (!this.run(entry, async () => {
        if (entry.removed || entry.listeners.size === 0) return;
        if (this.byName.get(entry.name) === entry) this.opts.observe?.(delivered);
        await Promise.all([...entry.listeners].filter((l) => accepts(l.types, delivery)).map((l) => l.onEvent(delivered)));
        if (numbered && delivery === DeliveryClass.Durable) await this.processed(entry, c, gen);
      }, 1, eventBytes(retained))) break;
    }
    return fresh;
  }

  onSnapshot(entry: TopicEntry, s: Snapshot): void {
    if (entry.removed || entry.ending) return;
    if (!entry.snapshotBuf || entry.snapshotBuf.id !== s.snapshotId || s.chunk === 0) {
      this.clearSnapshot(entry);
      // Stage compacted events, never publish partial maps to the view.
      entry.snapshotBuf = { id: s.snapshotId, top: s.fence, delivered: [] };
    }
    const snapshot = entry.snapshotBuf;
    const now = this.now();
    const receivedAt = s.signalClock?.receivedAt ?? now;
    if (s.fence && (!snapshot.top || (snapshot.top.epoch === s.fence.epoch && s.fence.seq > snapshot.top.seq))) snapshot.top = s.fence;
    for (const incoming of s.events) {
      const event = retainedEvent(incoming);
      const delivery = entry.deliveryOf(event);
      const signalExpiresAt = this.signalDeadline(event, delivery, receivedAt, s.signalClock);
      const bytes = eventBytes(event);
      if (!this.changeBudget(entry, 0, 0, 1, bytes)) {
        this.overflow(entry); return;
      }
      snapshot.delivered.push({ topic: entry.name, event, delivery, replayed: false, fromSnapshot: true, signalExpiresAt, receivedAt });
      if (event.seq !== 0n && (!snapshot.top || (event.epoch === snapshot.top.epoch && event.seq > snapshot.top.seq))) {
        snapshot.top = { epoch: event.epoch, seq: event.seq };
      }
    }
    if (!s.lastChunk) return;
    const top = snapshot.top;
    const bytes = entry.snapshotBytes;
    this.clearSnapshot(entry);
    this.clearState(entry);
    if (entry.isStateOnly) {
      entry.positionGen++;
      entry.stateLatest = entry.ackStateLatest;
    }
    for (const d of snapshot.delivered) {
      if (!this.storeValue(entry, d.event, d.delivery, d.receivedAt, false, now, d.signalExpiresAt)) return;
    }
    const delivered = this.freshSnapshot(snapshot.delivered).filter((d) => !d.event.tombstone);
    this.queueValuesChanged(entry);
    if (entry.isStateOnly) {
      entry.received = top;
      entry.stored = undefined;
      if (!top) this.forgetCursor(entry);
    } else if (top) entry.received = top;
    if (top) entry.epochGone = false;
    if (this.opts.cache?.enabled) this.opts.cache.setValues(entry.name, entry.kvList());
    const gen = entry.positionGen;
    // One snapshot notification, sized independently of ordinary event backlog.
    this.run(entry, async () => {
      if (entry.removed) return;
      const fresh = this.freshSnapshot(delivered);
      await Promise.all([...entry.listeners].map((l) => l.onSnapshot(fresh.filter((d) => accepts(l.types, d.delivery)))));
      if (top) await this.processed(entry, top, gen);
    }, 1, bytes, true);
  }

  onSubEnded(entry: TopicEntry, code: number, message: string): void {
    if (entry.removed) return;
    const err = new RealtimeError(code, { message: message || 'subscription ended by the node', topic: entry.name, topicId: entry.topicId });
    this.drainTerminal(entry, (l) => l.onEnded(err));
  }

  /**
   * The node refused a subscribe. Returns true when the entry should simply
   * be subscribed again (a stale cursor was dropped).
   */
  onSubscribeError(entry: TopicEntry, err: RealtimeError): boolean {
    if (entry.removed || entry.ending) return false;
    if (err.code === Code.InvalidCursor && (entry.resumeCursor ?? entry.joined) && !entry.cursorRecovered) {
      // A cursor ahead of the topic: forget it and start over from the spec.
      this.opts.logger.warn('cursor rejected; subscribing without it', { topic: entry.name });
      entry.cursorRecovered = true;
      entry.positionGen++;
      entry.received = undefined;
      entry.stored = undefined;
      entry.joined = undefined;
      entry.epochGone = false;
      void this.cursorWrite(entry, entry.positionGen, () => this.opts.cursorStore.delete?.(entry.name)).catch(() => {});
      entry.wire = 'idle';
      return true;
    }
    if (TRANSIENT.has(err.code)) {
      entry.wire = 'idle';
      return true;
    }
    this.drainTerminal(entry, (l) => l.onFailed(err.withTopic(entry.name, entry.topicId)));
    return false;
  }

  /** The session ended: everything must be subscribed again on the next one. */
  sessionLost(): void {
    this.byId.clear();
    this.unsubscribes = [];
    for (const entry of this.byName.values()) {
      if (entry.ending) continue;
      const wasActive = entry.wire === 'active';
      entry.wire = 'idle';
      entry.retype = false;
      // Resubscribing asks after `received` again, so a gap missed meanwhile is
      // reported. After a gap that skips to live, `subscribeBody` needs to know.
      if (entry.spec.onGap !== OnGap.FromLatest) entry.epochGone = false;
      // The committed maps are untouched by a partial snapshot.
      if (entry.snapshotBuf) entry.stateLatest = undefined;
      this.clearSnapshot(entry);
      entry.topicId = undefined;
      if (wasActive) this.each(entry, (l) => l.onResync());
    }
  }

  /** Ends every entry (client closed). */
  close(err: RealtimeError): void {
    for (const entry of [...this.byName.values(), ...this.draining]) {
      this.terminate(entry, (l) => l.onEnded(err));
    }
    this.unsubscribes = [];
  }

  /** Processed cursors not yet hinted to the node (`CursorAck`). */
  takeCursorHints(): TopicCursor[] {
    const out: TopicCursor[] = [];
    for (const e of this.byName.values()) {
      if (e.ending || e.wire !== 'active' || e.topicId === undefined || !e.processed) continue;
      if ((e.isState && e.allowed.length === 0) || sameCursor(e.processed, e.hinted)) continue;
      e.hinted = e.processed;
      out.push({ topicId: e.topicId, cursor: e.processed });
    }
    return out;
  }

  /** The current kv and signal values of a topic, as snapshot events. */
  currentValues(entry: TopicEntry): DeliveredEvent[] {
    const out: DeliveredEvent[] = [];
    if (entry.removed || entry.ending) return out;
    const now = this.now();
    for (const maps of [entry.kv, entry.signals]) {
      for (const byKey of maps.values()) {
        for (const { event, delivery, signalExpiresAt } of byKey.values()) {
          if (signalExpiresAt !== undefined && signalExpiresAt <= now) continue;
          out.push({ topic: entry.name, event, delivery, replayed: false, fromSnapshot: true, signalExpiresAt });
        }
      }
    }
    return out;
  }

  // ------------------------------------------------------------ internals

  private freshSnapshot(events: DeliveredEvent[]): DeliveredEvent[] {
    const now = this.now();
    return events.filter((d) => d.signalExpiresAt === undefined || d.signalExpiresAt > now);
  }

  private signalDeadline(event: WireEvent, delivery: DeliveryClass, receivedAt: number, clock?: SignalPacketClock): number | undefined {
    if (delivery !== DeliveryClass.Ephemeral) return undefined;
    // Remaining service time from the packet clock; never the client's wall clock.
    const deadline = signalDeadlineFromPacket(event.expiresAtMs ?? 0n, clock?.serverTimeMs ?? 0n, receivedAt);
    return deadline ?? receivedAt + this.signalTtlMs;
  }

  private storeValue(entry: TopicEntry, event: WireEvent, delivery: DeliveryClass, now: number, cached = false, observedAt = now, signalExpiresAt = this.signalDeadline(event, delivery, now)): boolean {
    const maps = delivery === DeliveryClass.LastValue ? entry.kv : delivery === DeliveryClass.Ephemeral ? entry.signals : undefined;
    const name = event.name ?? '';
    const valueKey = delivery === DeliveryClass.LastValue ? event.key ?? event.publisher : event.publisher;
    const previous = maps?.get(name)?.get(valueKey);
    const retain = !!maps && !event.tombstone && (signalExpiresAt === undefined || signalExpiresAt > observedAt);
    if (maps) {
      const count = Number(retain) - Number(!!previous);
      const bytes = (retain ? eventBytes(event) : 0) - (previous ? eventBytes(previous.event) : 0);
      if (!this.changeBudget(entry, count, bytes)) {
        this.overflow(entry);
        return false;
      }
    }
    entry.storeValue(event, delivery, now, cached, signalExpiresAt);
    // Refresh current state independently of application callback completion.
    if (delivery !== DeliveryClass.Durable) this.queueValuesChanged(entry);
    if (delivery !== DeliveryClass.Ephemeral) return true;
    const publisher = event.publisher;
    const id = JSON.stringify([name, publisher]);
    let keys = this.expiryKeys.get(entry);
    const existing = keys?.get(id);
    const deadline = signalExpiresAt ?? now + this.signalTtlMs;
    if (event.tombstone || deadline <= observedAt) {
      // A zero legacy TTL or elapsed server deadline leaves no retained state.
      const values = entry.signals.get(name);
      values?.delete(publisher);
      if (values?.size === 0) entry.signals.delete(name);
      if (existing) this.expiry.delete(existing);
      keys?.delete(id);
      if (keys?.size === 0) this.expiryKeys.delete(entry);
      return true;
    }
    if (deadline === Infinity) {
      // Explicitly non-expiring state has no scheduler entry, including after a refresh.
      if (existing) this.expiry.delete(existing);
      keys?.delete(id);
      if (keys?.size === 0) this.expiryKeys.delete(entry);
      return true;
    }
    if (!keys) this.expiryKeys.set(entry, (keys = new Map()));
    const key = existing ?? { entry, name, publisher };
    keys.set(id, key);
    this.expiry.set(key, deadline);
    return true;
  }

  private clearState(entry: TopicEntry): void {
    const keys = this.expiryKeys.get(entry);
    if (keys) for (const key of keys.values()) this.expiry.delete(key);
    this.expiryKeys.delete(entry);
    this.changeBudget(entry, -entry.stateCount, -entry.stateBytes);
    entry.kv.clear();
    entry.signals.clear();
  }

  /** Reserve the larger of committed and staged state per topic, with a separate assembly ceiling. */
  private changeBudget(entry: TopicEntry, count: number, bytes: number, stagedCount = 0, stagedBytes = 0): boolean {
    const nextCount = entry.stateCount + count;
    const nextBytes = entry.stateBytes + bytes;
    const nextStagedCount = entry.snapshotCount + stagedCount;
    const nextStagedBytes = entry.snapshotBytes + stagedBytes;
    const reservedCount = this.reservedCount + Math.max(nextCount, nextStagedCount) - Math.max(entry.stateCount, entry.snapshotCount);
    const reservedBytes = this.reservedBytes + Math.max(nextBytes, nextStagedBytes) - Math.max(entry.stateBytes, entry.snapshotBytes);
    if (reservedCount > this.limits.stateCount || reservedBytes > this.limits.stateBytes ||
        this.snapshotCount + stagedCount > this.limits.stateCount || this.snapshotBytes + stagedBytes > this.limits.stateBytes) return false;
    this.reservedCount = reservedCount;
    this.reservedBytes = reservedBytes;
    this.stateBytes += bytes;
    this.snapshotCount += stagedCount;
    this.snapshotBytes += stagedBytes;
    entry.stateCount = nextCount;
    entry.stateBytes = nextBytes;
    entry.snapshotCount = nextStagedCount;
    entry.snapshotBytes = nextStagedBytes;
    return true;
  }

  private expireSignals(keys: readonly SignalExpiry[]): void {
    const changed = new Set<TopicEntry>();
    for (const { entry, name, publisher } of keys) {
      const ids = this.expiryKeys.get(entry);
      ids?.delete(JSON.stringify([name, publisher]));
      if (ids?.size === 0) this.expiryKeys.delete(entry);
      const values = entry.signals.get(name);
      const value = values?.get(publisher);
      if (value && values?.delete(publisher)) {
        this.changeBudget(entry, -1, -eventBytes(value.event));
        changed.add(entry);
      }
      if (values?.size === 0) entry.signals.delete(name);
    }
    for (const entry of changed) this.queueValuesChanged(entry);
  }

  /** Coalesce wire frames and shared view consumers, outside the callback chain.
   * Never invoke app code while the registry is mutating subscription state.
   */
  private queueValuesChanged(entry: TopicEntry, terminalListeners?: readonly TopicListener[]): void {
    if (entry.listeners.size === 0 && !terminalListeners?.length && !this.opts.valuesChanged) return;
    this.pendingValueChanges.set(entry, terminalListeners);
    if (this.valueRefreshQueued) return;
    this.valueRefreshQueued = true;
    queueMicrotask(() => {
      this.valueRefreshQueued = false;
      const entries = [...this.pendingValueChanges];
      this.pendingValueChanges.clear();
      const notified = new Set<() => void>();
      for (const [entry, terminalListeners] of entries) {
        if (!this.byName.has(entry.name) || this.byName.get(entry.name) === entry) this.opts.valuesChanged?.(entry.name);
        for (const listener of terminalListeners ?? [...entry.listeners]) {
          if (!terminalListeners && !entry.listeners.has(listener)) continue;
          const refresh = listener.onValuesChanged;
          if (!refresh || notified.has(refresh)) continue;
          notified.add(refresh);
          try { refresh.call(listener); }
          catch (err) { this.opts.logger.error('value listener failed', { topic: entry.name, err }); }
        }
      }
    });
  }

  /** Hands listeners what an earlier page load cached, until the node answers. */
  private loadCached(entry: TopicEntry): void {
    const cache = this.opts.cache;
    if (!cache?.enabled) return;
    void cache.load(entry.name).then(({ messages, values }) => {
      if (entry.removed || entry.ending || (messages.length === 0 && values.length === 0)) return;
      const now = this.now();
      const fresh = !entry.everActive;
      // Persistent state is KV only. Do not revive an old ephemeral value from disk.
      const kv = values.filter((v) => v.delivery === DeliveryClass.LastValue);
      if (fresh) for (const v of kv) if (!this.storeValue(entry, v.event, v.delivery, now, true)) return;
      const delivered: DeliveredEvent[] = [
        ...messages.map((event): DeliveredEvent => ({ topic: entry.name, event, delivery: entry.deliveryOf(event, DeliveryClass.Durable), replayed: true, fromSnapshot: false, fromCache: true })),
        ...(fresh ? kv.map((v): DeliveredEvent => ({ topic: entry.name, event: v.event, delivery: v.delivery, replayed: false, fromSnapshot: true, fromCache: true })) : []),
      ];
      this.run(entry, async () => {
        if (entry.removed) return;
        this.opts.viewCached?.(entry.name, delivered, entry.everActive);
        await Promise.all([...entry.listeners].map((l) => l.onCached?.(delivered.filter((d) => accepts(l.types, d.delivery)))));
      }, 1, delivered.reduce((n, d) => n + eventBytes(d.event), 0), true);
    });
  }

  private fail(entry: TopicEntry, err: RealtimeError): void {
    this.terminate(entry, (l) => l.onFailed(err));
  }

  private drop(entry: TopicEntry, terminalListeners?: readonly TopicListener[]): void {
    entry.removed = true;
    this.draining.delete(entry);
    entry.positionGen++;
    this.clearSnapshot(entry);
    for (const work of entry.work) this.releaseWork(entry, work);
    entry.work.length = 0;
    this.clearState(entry);
    // Keep the final invalidation until the next microtask even after listeners detach.
    this.queueValuesChanged(entry, terminalListeners);
    if (this.byName.get(entry.name) === entry) {
      this.byName.delete(entry.name);
      this.opts.cursorStore.release?.(entry.name);
    }
    if (entry.topicId !== undefined && this.byId.get(entry.topicId) === entry) this.byId.delete(entry.topicId);
  }

  /**
   * Drops every saved position of a topic (an empty snapshot of a
   * state-only topic): in memory at once, in the store after any write
   * already under way. Callbacks queued earlier hold an older `positionGen`,
   * so none of them writes a cursor back afterwards.
   */
  private forgetCursor(entry: TopicEntry): void {
    entry.processed = undefined;
    entry.hinted = undefined;
    const gen = entry.positionGen;
    this.run(entry, async () => {
      try {
        await this.cursorWrite(entry, gen, () => this.opts.cursorStore.delete?.(entry.name));
      } catch (err) {
        this.opts.logger.warn('cursor store delete failed', { topic: entry.name, err });
      }
    });
  }

  /** Saves `c`, and with `gone` that the epoch after it was empty, so an app that reloads gets what is published until then. */
  private async processed(entry: TopicEntry, c: Cursor, gen: number, gone = false): Promise<void> {
    if (entry.removed || gen !== entry.positionGen) return; // the position was replaced since
    entry.processed = c;
    if (entry.isState && entry.allowed.length === 0) return; // a state topic on a node before mixed delivery support: snapshots resume it
    try {
      await this.cursorWrite(entry, gen, () => this.opts.cursorStore.set(entry.name, gone ? { ...c, epochGone: gone } : c));
    } catch (err) {
      this.opts.logger.warn('cursor store set failed', { topic: entry.name, err });
    }
  }

  private cursorWrite(entry: TopicEntry, gen: number, write: () => void | Promise<void>): Promise<void> {
    const work = entry.cursorIO.then(() => {
      if (!entry.removed && gen === entry.positionGen && this.byName.get(entry.name) === entry) return write();
    });
    entry.cursorIO = work.catch(() => {});
    return work;
  }

  /** Runs `fn` for every listener, in the entry's order. */
  private each(entry: TopicEntry, fn: (l: TopicListener) => void | Promise<void>): void {
    const listeners = [...entry.listeners];
    this.run(entry, async () => {
      await Promise.all(listeners.map((l) => fn(l)));
    });
  }

  canPoll(entry: TopicEntry): boolean {
    return !entry.ending && entry.queuedCount < this.limits.perTopicCount / 2 && entry.queuedBytes < this.limits.perTopicBytes / 2;
  }

  pollCapacity(entry: TopicEntry): number {
    return Math.max(1, Math.min(this.limits.perTopicCount - entry.queuedCount, this.limits.maxCount - this.queuedCount));
  }

  private fits(entry: TopicEntry, count: number, bytes: number, snapshot: boolean): boolean {
    const limit = this.limits;
    return entry.queuedCount + count <= limit.perTopicCount &&
      entry.queuedBytes + bytes <= (snapshot ? Math.max(limit.perTopicBytes, limit.stateBytes) : limit.perTopicBytes) &&
      this.queuedCount + count <= limit.maxCount && this.queuedBytes + bytes <= limit.maxBytes;
  }

  private clearSnapshot(entry: TopicEntry): void {
    this.changeBudget(entry, 0, 0, -entry.snapshotCount, -entry.snapshotBytes);
    entry.snapshotBuf = undefined;
  }

  private releaseWork(entry: TopicEntry, work: CallbackWork): void {
    this.queuedCount -= work.count; entry.queuedCount -= work.count;
    this.queuedBytes -= work.bytes; entry.queuedBytes -= work.bytes;
  }

  /** Stop accepting wire events, invalidate current state, then drain already accepted callbacks. */
  private drainTerminal(entry: TopicEntry, fn: (l: TopicListener) => void | Promise<void>): void {
    if (entry.removed || entry.ending) return;
    entry.ending = true;
    this.clearSnapshot(entry);
    this.clearState(entry);
    this.queueValuesChanged(entry);
    if (entry.topicId !== undefined && this.byId.get(entry.topicId) === entry) this.byId.delete(entry.topicId);
    this.run(entry, async () => { this.terminate(entry, fn); }, 0, 0, false, true);
  }

  private terminate(entry: TopicEntry, fn: (l: TopicListener) => void | Promise<void>): void {
    const listeners = [...entry.listeners];
    entry.listeners.clear();
    this.drop(entry, entry.ending ? [] : listeners);
    // Do not wait for a blocked application callback to report a terminal error.
    for (const listener of listeners) {
      try { void Promise.resolve(fn(listener)).catch((err) => this.opts.logger.error('subscription callback failed', { err })); }
      catch (err) { this.opts.logger.error('subscription callback failed', { err }); }
    }
  }

  private overflow(entry: TopicEntry): void {
    this.fail(entry, new RealtimeError(Code.QueueFull, { topic: entry.name, local: true, message: 'inbound resource budget exceeded; resubscribe from the last processed cursor or an explicit start' }));
    if (!entry.ending && entry.wire !== 'idle') this.unsubscribes.push(entry);
    this.opts.onChange();
  }

  /** One drain per topic. Dropping the entry releases waiting closures immediately. */
  private run(entry: TopicEntry, fn: () => Promise<void>, count = 1, bytes = 0, snapshot = false, terminal = false): boolean {
    if (entry.removed || (entry.ending && !terminal)) return false;
    if (!terminal && !this.fits(entry, count, bytes, snapshot)) {
      // The per-topic limit isolates ordinary slow consumers. At the global ceiling
      // shed the largest waiting backlog before refusing a healthy topic.
      const limit = this.limits;
      if (entry.queuedCount + count <= limit.perTopicCount && entry.queuedBytes + bytes <= (snapshot ? Math.max(limit.perTopicBytes, limit.stateBytes) : limit.perTopicBytes)) {
        while (!this.fits(entry, count, bytes, snapshot)) {
          let victim = entry;
          for (const candidate of this.byName.values()) {
            if (!candidate.ending && candidate.work.some((work) => work.count > 0) &&
                Math.max(candidate.queuedCount / limit.perTopicCount, candidate.queuedBytes / limit.perTopicBytes) >
                Math.max(victim.queuedCount / limit.perTopicCount, victim.queuedBytes / limit.perTopicBytes)) victim = candidate;
          }
          if (victim === entry) break;
          this.overflow(victim);
        }
      }
      if (!this.fits(entry, count, bytes, snapshot)) { this.overflow(entry); return false; }
    }
    this.queuedCount += count; entry.queuedCount += count;
    this.queuedBytes += bytes; entry.queuedBytes += bytes;
    entry.work.push({ fn, count, bytes });
    if (!entry.running) {
      entry.running = true;
      entry.chain = Promise.resolve().then(async () => {
        try {
          while (entry.work.length) {
            const work = entry.work.shift()!;
            try { await work.fn(); }
            catch (err) { this.opts.logger.error('subscription callback failed', { topic: entry.name, err }); }
            finally { this.releaseWork(entry, work); }
          }
        } finally { entry.running = false; }
      });
    }
    return true;
  }
}
