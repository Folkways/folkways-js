import { compactPayload } from '../shared/compact-payload';
import { Code, codeInfo } from '../shared/codes';
import { formatCursor, parseCursor } from '../shared/cursor';
import { RealtimeError, localError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import { AckMode, FlowAction, type Limits, type PubAck, type PublishBody, PublishOutcome } from '../transport';
import { Backoff } from './backoff';
import { Pacer } from './pacer';
import type { Outbox, OutboxItem } from './outbox';
import type { RecoverableOutbox, SavedPublish, UnresolvedInfo } from './recoverable';

export type PublishState = 'saving' | 'queued' | 'inflight' | 'waiting' | 'done';

/**
 * What the node asked publishers to do about outbound pressure (`Flow`): `throttled` sends in batches, `paused` holds publishes until
 * the node resumes.
 */
export type FlowState = 'normal' | 'throttled' | 'paused';

/** One logical publish. Its body is frozen: retries resend exactly the same bytes. */
export interface OutboundPublish {
  readonly id: number;
  readonly topic: string;
  /** What to send. A recoverable publish gets its producer sequence when it is saved. */
  body: PublishBody;
  /** False for fire-and-forget (`ack: NoAck`): settled as soon as it is written. */
  readonly wantsAck: boolean;
  readonly createdAt: number;
  /** Set when the publish is kept in the persistent outbox. */
  outboxKey?: string;
  state: PublishState;
  attempts: number;
  /** Attempts answered with `RateLimited`; they do not count against `retries`. */
  rateLimited: number;
  /** Set for a recoverable publish. */
  recoverable?: Recoverable;
}

/** What the queue tracks about a publish whose outcome must be known before its copy goes. */
interface Recoverable {
  /** Sends follow this order; what an earlier page left comes before everything new. */
  readonly order: number;
  /** The copy in the store; absent while it is being saved. */
  item?: SavedPublish;
  /** An attempt may have reached the node without an answer. */
  maybeSent: boolean;
  /** Send without the producer sequence: the node has not seen this publish, so there is nothing to classify. */
  plain: boolean;
  /** The caller still waits for the promise. */
  waited: boolean;
  /** Left in the store for a later page or sign-in. */
  left?: boolean;
  /** Its answer tells about others of `accepted` too. */
  asksForOthers?: boolean;
}

/** A publish the node accepted but did not commit: its copy stays a little longer. */
interface Accepted {
  readonly item: SavedPublish;
  readonly order: number;
  readonly bytes: number;
  /** A later one of its topic, under way to ask whether the node still has them. */
  askedBy?: OutboundPublish;
}

/** What goes on the wire: the producer sequence only to a node that may use it, and that has something to classify. */
export function wireBody(p: OutboundPublish, classifies = true): PublishBody {
  if (!p.body.producerId || (classifies && !p.recoverable?.plain)) return p.body;
  return { ...p.body, producerId: undefined, producerSeq: undefined };
}

/** What the queue needs from the engine. */
export interface PublishSink {
  /** True when a session is open and can take publishes now. */
  canSend(): boolean;
  /** Hands publishes to the current session, in order. */
  send(items: OutboundPublish[]): void;
  /** Why new publishes are refused right now (offline, failed), if they are. */
  refusal(): RealtimeError | undefined;
  /** The current session's limits. */
  limits?(): Limits;
  /** When the node was last heard on the connection that took the publishes; undefined where each request can reach another node. */
  heardAt?(): number | undefined;
}

export interface PublishQueueOptions {
  /** 0 disables the offline queue: publishes made while offline fail with NotConnected. */
  maxQueued: number;
  maxPending?: number;
  maxPendingBytes?: number;
  timeoutMs: number;
  retries: number;
  logger: Logger;
  /** A persistent outbox: publishes survive reloads and wait out being offline. */
  outbox?: Outbox;
  /** Saved copies of recoverable publishes. */
  saved?: RecoverableOutbox;
  /** A recoverable publish that no caller waits for (restored, or aborted once sent) was published. */
  onSavedSettled?: (topic: string) => void;
  /** The flow state changed. */
  onFlow?: (state: FlowState, retryAfterMs: number) => void;
}

/** Bounds of the batching interval while throttled. */
const THROTTLE_MIN_MS = 50;
const THROTTLE_MAX_MS = 1_000;

/** Recoverable publishes sent and not yet answered. Each answer waits for the node's disk. */
const MAX_RECOVERABLE_INFLIGHT = 128;
/** A recoverable publish is not sent in the last part of its window: it could arrive after it. */
const SEND_MARGIN_MS = 30_000;
/**
 * A node that only says `Accepted` writes the event to disk a moment later,
 * and a crash before that loses it. One that still runs, or still has the
 * event, this long after is taken to have written it.
 */
const ACCEPTED_HOLD_MS = 10_000;
/**
 * A crash loses the last events a node accepted. So the last ones of a topic,
 * this many or those of this long, are asked about one by one, in order. Of
 * the others, only the newest: a node that still has it has those before it
 * too, and asking about all would use up the topic's rate at every reconnect.
 */
const ASK_EACH_LAST = 8;
const ASK_EACH_LAST_MS = 250;

/** Whether a failed attempt may have published the event (`unknown`), did not (`refused`), or never will (`final`). */
function attemptResult(err: RealtimeError): 'unknown' | 'refused' | 'final' {
  if (err.local) return err.code === Code.PayloadTooLarge ? 'final' : 'unknown';
  switch (err.code) {
    case Code.RateLimited:
    case Code.QuotaExceeded:
    // About the connection or its token, not the publish.
    case Code.AuthRequired:
    case Code.AuthInvalid:
    case Code.AuthExpired:
    case Code.AuthRevoked:
    case Code.Suspended:
    case Code.Replaced:
      return 'refused';
    default:
      return codeInfo(err.code).retry === 'never' ? 'final' : 'unknown';
  }
}

interface Entry {
  p: OutboundPublish;
  bytes: number;
  resolve: (ack: PubAck | undefined) => void;
  reject: (err: RealtimeError) => void;
  timer: ReturnType<typeof setTimeout>;
  retryTimer?: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/**
 * Owns every publish from submit to settle: queues while offline, tracks
 * what is in flight, puts in-flight publishes back when a session drops (the
 * idempotency key makes the resend safe), retries `Backoff`-class errors and
 * enforces the overall timeout. Order of first sends follows submit order.
 *
 * `Flow` from the node gates sending: while throttled, queued publishes go
 * out in one batch per interval; while paused, they wait in the queue (their
 * deadline still runs) and fire-and-forget publishes are dropped, as when
 * offline. `RateLimited` means nothing was done, so its retries are bounded
 * by the deadline only, not by `retries`.
 */
export class PublishQueue {
  private seq = 0;
  private pendingBytes = 0;
  private inflight = 0;
  private readonly entries = new Map<number, Entry>();
  private readonly queue: OutboundPublish[] = [];
  /** Recoverable publishes being saved or waiting to be retried; later ones of their topics wait for them. */
  private readonly held = new Set<OutboundPublish>();
  /** Recoverable publishes sent and not answered. */
  private readonly sent = new Set<OutboundPublish>();
  /** Topics the node refused for their rate: up to this order, one publish at a time. */
  private readonly oneByOne = new Map<string, number>();
  /** Accepted, not known to be on the node's disk. A node that may have restarted since is asked again. */
  private readonly accepted = new Map<string, Accepted>();
  private acceptedBytes = 0;
  private acceptedTimer?: ReturnType<typeof setTimeout>;
  private askAgain = false;
  /** Of the current session; only recoverable publishes wait for it. */
  private pacer?: Pacer;
  private paceTimer?: ReturnType<typeof setTimeout>;
  private restoredOrder = -(2 ** 50);
  private flushScheduled = false;
  private closedWith?: RealtimeError;
  private flowState: FlowState = 'normal';
  private throttleMs = 0;
  private nextSendAt = 0;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private flowTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly sink: PublishSink,
    private readonly opts: PublishQueueOptions,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.pendingBytes;
  }

  get flow(): FlowState {
    return this.flowState;
  }

  /** True when stream and kv publishes are kept in a persistent outbox. */
  get persistent(): boolean {
    return !!this.opts.outbox?.enabled;
  }

  submit(topic: string, body: PublishBody, wantsAck: boolean, signal?: AbortSignal): Promise<PubAck | undefined> {
    return this.enqueue(topic, body, wantsAck, Date.now(), signal);
  }

  /** Resends an entry restored from the outbox (after a reload); same idempotency key. */
  restore(item: OutboxItem): Promise<PubAck | undefined> {
    return this.enqueue(item.topic, item.body, true, item.createdAt, undefined, item.key);
  }

  /** Outbox keys of publishes this queue holds (not to be restored twice). */
  ownsOutboxKey(key: string): boolean {
    return [...this.entries.values()].some((e) => e.p.outboxKey === key);
  }

  /**
   * Submits a stream publish that is saved before its first send and keeps
   * its copy until its outcome is known. `fresh`: its idempotency key was
   * never sent before. `onSaved` is called once the copy is in the store.
   */
  submitRecoverable(
    topic: string,
    body: PublishBody,
    opts: { signal?: AbortSignal; fresh: boolean; replaces?: string; onSaved?: () => void },
  ): Promise<PubAck | undefined> {
    const outbox = this.opts.saved!;
    const { signal } = opts;
    const refused = this.closedWith ?? (signal?.aborted ? localError(Code.Aborted, 'publish aborted') : this.refuseRecoverable());
    if (refused) return Promise.reject(refused);
    const sized = this.sized(topic, body);
    // One that replaces an unresolved publish adds nothing.
    if (this.overBudget(sized.bytes, outbox.unresolvedCount - (opts.replaces ? 1 : 0))) {
      return Promise.reject(localError(Code.QueueFull, 'pending publish budget exceeded'));
    }
    const createdAt = Date.now();
    const id = ++this.seq;
    const p: OutboundPublish = {
      id, topic, body: sized.body, wantsAck: true, createdAt, state: 'saving', attempts: 0, rateLimited: 0,
      recoverable: { order: id, maybeSent: !opts.fresh, plain: false, waited: true },
    };
    return new Promise((resolve, reject) => {
      const e = this.track(p, sized.bytes, resolve, reject, outbox.maxAgeMs);
      this.held.add(p);
      if (signal) {
        e.signal = signal;
        e.onAbort = () => this.abortRecoverable(e);
        signal.addEventListener('abort', e.onAbort, { once: true });
      }
      const fate = () => (p.state === 'saving' ? 'wanted' : p.recoverable!.left ? 'left' : 'dropped');
      outbox.save(topic, p.body, createdAt, fate, opts.replaces).then(
        (item) => {
          if (!item) return;
          p.recoverable!.item = item;
          p.body = item.body;
          opts.onSaved?.();
          this.ready(p);
        },
        (err: RealtimeError) => this.fail(p, err),
      );
    });
  }

  /** Takes over publishes an earlier page saved. They go before everything new. */
  restoreSaved(items: readonly SavedPublish[]): void {
    for (const item of items) {
      const order = ++this.restoredOrder;
      if (item.accepted) {
        this.holdAccepted(item, order, this.sized(item.topic, item.body).bytes);
        this.askAgain = true;
        continue;
      }
      // The first goes alone: the page that left them may have used up the topic's rate.
      if (!this.oneByOne.has(item.topic)) this.oneByOne.set(item.topic, order);
      this.queueSaved(item, order);
    }
    this.scheduleFlush();
  }

  /** Queues a saved publish that an attempt may have delivered and no caller waits for. */
  private queueSaved(item: SavedPublish, order: number): OutboundPublish {
    const { body, bytes } = this.sized(item.topic, item.body);
    const p: OutboundPublish = {
      id: ++this.seq, topic: item.topic, body, wantsAck: true, createdAt: item.createdAt, state: 'queued', attempts: 0, rateLimited: 0,
      recoverable: { order, item, maybeSent: true, plain: false, waited: false },
    };
    this.track(p, bytes, () => {}, () => {}, this.opts.saved!.remainingMs(item));
    this.queue.push(p);
    return p;
  }

  private refuseRecoverable(): RealtimeError | undefined {
    const online = this.sink.canSend();
    if (online && this.flowState !== 'paused') return undefined;
    const refused = online ? undefined : this.sink.refusal();
    if (refused && refused.code !== Code.NotConnected) return refused;
    if (this.opts.maxQueued <= 0) return localError(online ? Code.QueueFull : Code.NotConnected, 'the offline queue is disabled');
    if (this.unsent() >= this.opts.maxQueued) return localError(Code.QueueFull, `offline queue is full (${this.opts.maxQueued})`);
    return undefined;
  }

  /** Tracks a recoverable publish until the last moment it may be sent or, once sent, answered. */
  private track(p: OutboundPublish, bytes: number, resolve: Entry['resolve'], reject: Entry['reject'], leftMs: number): Entry {
    const e: Entry = { p, bytes, resolve, reject, timer: setTimeout(() => this.sendWindowOver(e), Math.max(0, leftMs - this.sendMargin)) };
    this.entries.set(p.id, e);
    this.pendingBytes += bytes;
    return e;
  }

  private get sendMargin(): number {
    return Math.min(SEND_MARGIN_MS, this.opts.saved!.maxAgeMs / 20);
  }

  private sendWindowOver(e: Entry): void {
    if (e.p.state !== 'inflight') this.expire(e.p);
    else e.timer = setTimeout(() => this.expire(e.p), this.sendMargin);
  }

  /** Its window is over: it is never sent again. */
  private expire(p: OutboundPublish): void {
    const r = p.recoverable!;
    // The node had it.
    if (r.item?.accepted) return this.settle(p, undefined);
    const maybe = r.maybeSent || p.state === 'inflight';
    const err = maybe
      ? localError(Code.OutcomeUnknown, 'no answer from the node in time; the event may have been published')
      : localError(Code.Timeout, 'could not be sent in time; the event was not published');
    if (r.item) this.unresolved(p, 'expired', maybe, err);
    else this.fail(p, err);
  }

  /** Nothing more can be done here: the copy stays, for the app to decide. */
  private unresolved(p: OutboundPublish, reason: UnresolvedInfo['reason'], maybeDelivered: boolean, err: RealtimeError): void {
    const item = p.recoverable!.item!;
    const e = this.finish(p, true);
    if (!e) return;
    this.opts.saved!.keepUnresolved(item, { reason, maybeDelivered, code: err.code, message: err.message.replace(/^[A-Za-z0-9]+: /, '') });
    e.reject(err.withTopic(p.topic));
  }

  /** Before the first send an abort drops the publish; after it, only the caller stops waiting. */
  private abortRecoverable(e: Entry): void {
    const { p } = e;
    const err = localError(Code.Aborted, p.attempts === 0 ? 'publish aborted' : 'publish aborted; it was already sent and may still be published');
    if (p.attempts === 0) this.fail(p, err);
    else {
      p.recoverable!.waited = false;
      e.reject(err);
    }
  }

  /** May be sent now, in its turn. */
  private ready(p: OutboundPublish): void {
    this.held.delete(p);
    p.state = 'queued';
    this.queue.push(p);
    this.scheduleFlush();
  }

  /** The node's receipt for a recoverable publish. */
  private ackedRecoverable(p: OutboundPublish, ack: PubAck): void {
    const r = p.recoverable!;
    if (ack.producerSeq !== undefined && ack.producerSeq !== p.body.producerSeq) {
      this.failed(p, localError(Code.Internal, 'the receipt is for another publish'));
      return;
    }
    const outcome = ack.outcome ?? PublishOutcome.Unspecified;
    const committed = outcome === PublishOutcome.CommittedReceiptUnavailable || ack.level === AckMode.Committed;
    if (committed || outcome === PublishOutcome.Unspecified) {
      const { topic } = p;
      const { waited } = r;
      if (r.asksForOthers && ack.duplicate) this.stillThere(p);
      if (committed) this.settle(p, ack);
      else this.settleAccepted(p, ack);
      if (!waited) this.opts.onSavedSettled?.(topic);
      return;
    }
    // Uncertain, or an outcome this version does not know: no proof of anything.
    if (r.maybeSent || r.plain || outcome !== PublishOutcome.Uncertain) {
      this.unresolved(p, 'uncertain', true, localError(Code.OutcomeUnknown, 'the node cannot tell whether it has the event'));
      return;
    }
    // The node lost its records, but this was the first attempt: the event cannot be there yet.
    r.plain = true;
    this.requeue(p);
  }

  /**
   * The node took the publish and did not say that it is on disk: an older
   * one, or one without storage that can commit. The caller has its receipt;
   * the copy goes once a crash of the node can't have lost the event.
   */
  private settleAccepted(p: OutboundPublish, ack: PubAck): void {
    const r = p.recoverable!;
    const now = Date.now();
    // A repeated receipt is about the event of the first one. Otherwise the node had lost that and stored it again.
    const at = Math.min((ack.duplicate && r.item!.accepted?.at) || now, now);
    if (now - at >= ACCEPTED_HOLD_MS) return this.settle(p, ack);
    const e = this.finish(p, true);
    if (!e) return;
    this.holdAccepted(this.opts.saved!.keepAccepted(r.item!, { at, cursor: formatCursor(ack.cursor) }), r.order, e.bytes);
    e.resolve(ack);
  }

  private holdAccepted(item: SavedPublish, order: number, bytes: number): void {
    this.accepted.set(item.key, { item, order, bytes });
    this.acceptedBytes += bytes;
    this.reviewIn(ACCEPTED_HOLD_MS);
  }

  private reviewIn(ms: number): void {
    if (this.accepted.size > 0) this.acceptedTimer ??= setTimeout(() => this.reviewAccepted(), ms);
  }

  private unhold(a: Accepted): void {
    if (this.accepted.delete(a.item.key)) this.acceptedBytes -= a.bytes;
  }

  /** Lets go of copies whose event the node had time to write, and asks about them where that can't be told. */
  private reviewAccepted(): void {
    this.acceptedTimer = undefined;
    // A lost connection: the next one is asked about all of them.
    if (this.askAgain || this.accepted.size === 0) return;
    const heard = this.sink.heardAt?.();
    const upTo = (heard ?? Date.now()) - ACCEPTED_HOLD_MS;
    const due: Accepted[] = [];
    for (const a of [...this.accepted.values()]) {
      if (a.askedBy) continue;
      // Too late to ask, or the clock was set back.
      if (this.opts.saved!.remainingMs(a.item) <= 0) this.letGoAccepted(a);
      else if (a.item.accepted!.at <= upTo) {
        if (heard === undefined) due.push(a);
        else this.letGoAccepted(a);
      }
    }
    this.askAbout(due, false);
    this.reviewIn(ACCEPTED_HOLD_MS / 4);
    if (this.queue.length > 0) this.scheduleFlush();
  }

  private letGoAccepted(a: Accepted): void {
    this.unhold(a);
    this.opts.saved!.remove(a.item);
  }

  /** Sends accepted publishes again, which the node answers with their first receipts if it still has them. */
  private askAbout(list: Accepted[], first: boolean): void {
    // Positions compare within one epoch of a topic.
    const groups = new Map<string, { seq: bigint; a: Accepted }[]>();
    const ask = (a: Accepted) => {
      this.unhold(a);
      return this.queueSaved(a.item, a.order);
    };
    for (const a of list) {
      const at = parseCursor(a.item.accepted!.cursor);
      if (!at?.seq) {
        ask(a);
        continue;
      }
      const key = `${at.epoch} ${a.item.topic}`;
      const group = groups.get(key);
      if (group) group.push({ seq: at.seq, a });
      else groups.set(key, [{ seq: at.seq, a }]);
    }
    for (const group of groups.values()) {
      group.sort((x, y) => (x.seq < y.seq ? -1 : 1));
      const recent = group[group.length - 1]!.a.item.accepted!.at - ASK_EACH_LAST_MS;
      let n = group.length - 1;
      while (n >= 0 && (n >= group.length - ASK_EACH_LAST || group[n]!.a.item.accepted!.at > recent)) n--;
      for (const { a } of group.slice(n + 1)) ask(a);
      if (n < 0) continue;
      const newest = group[n]!.a;
      const p = ask(newest);
      p.recoverable!.asksForOthers = true;
      for (const { a } of group.slice(0, n)) a.askedBy = p;
      // The rest waits for the answer: if they were lost, they go first.
      if (first) this.oneByOne.set(p.topic, Math.max(newest.order, this.oneByOne.get(p.topic) ?? -Infinity));
    }
  }

  /** The node still has the event of `p`, and so those before it. */
  private stillThere(p: OutboundPublish): void {
    for (const a of [...this.accepted.values()]) {
      if (a.askedBy !== p) continue;
      a.askedBy = undefined;
      if (Date.now() - a.item.accepted!.at >= ACCEPTED_HOLD_MS) this.letGoAccepted(a);
    }
  }

  /** `p` ended without showing that the node still has the events before it: each is sent again. */
  private askEach(p: OutboundPublish): void {
    for (const a of [...this.accepted.values()]) {
      if (a.askedBy !== p) continue;
      this.unhold(a);
      this.queueSaved(this.opts.saved!.keepAccepted(a.item, { at: a.item.accepted!.at }), a.order);
    }
  }

  private failedRecoverable(p: OutboundPublish, err: RealtimeError): void {
    const r = p.recoverable!;
    const e = this.entries.get(p.id)!;
    const result = attemptResult(err);
    if (result === 'final') {
      // It is no longer allowed or no longer fits. The node had it.
      if (r.item?.accepted) return this.settle(p, undefined);
      const maybe = r.maybeSent;
      if (r.waited && !maybe) this.fail(p, err.withTopic(p.topic));
      else this.unresolved(p, 'rejected', maybe, err);
      return;
    }
    if (result === 'unknown') r.maybeSent = true;
    if (err.code === Code.RateLimited) {
      // More may be refused, and the next one taken. One at a time, the rest of this backlog keeps its order.
      this.pacer?.refused(p.topic, Date.now());
      this.oneByOne.set(p.topic, this.seq);
    }
    r.plain = false;
    const backoff = new Backoff({ initialDelayMs: 250, maxDelayMs: 10_000 });
    for (let i = 1; i < p.attempts; i++) backoff.next();
    const delay = backoff.next(err.retryAfterMs ?? 0);
    this.opts.logger.debug('recoverable publish retry scheduled', { topic: p.topic, code: err.codeName, delay });
    this.leaveInflight(p);
    p.state = 'waiting';
    this.held.add(p);
    clearTimeout(e.retryTimer);
    e.retryTimer = setTimeout(() => {
      e.retryTimer = undefined;
      if (p.state === 'waiting') this.ready(p);
    }, delay);
    // Room for the next ones.
    this.scheduleFlush();
  }

  private requeue(p: OutboundPublish): void {
    this.leaveInflight(p);
    clearTimeout(this.entries.get(p.id)?.retryTimer);
    this.ready(p);
  }

  private leaveInflight(p: OutboundPublish): void {
    if (p.state !== 'inflight') return;
    this.inflight--;
    this.sent.delete(p);
  }

  /**
   * Takes what can be sent now from the queue. Recoverable publishes go in
   * order, each after the earlier ones of its topic that are being saved or
   * wait for a retry, and no faster than the node takes them.
   */
  private takeBatch(): OutboundPublish[] {
    const all = this.queue.splice(0).filter((p) => p.state === 'queued');
    if (!this.opts.saved) return all;
    const now = Date.now();
    const limits = this.sink.limits?.();
    const pacer = (this.pacer ??= limits && new Pacer(limits, now));
    const recoverable = all.filter((p) => p.recoverable);
    const firstHeld = new Map<string, number>();
    for (const h of this.held) firstHeld.set(h.topic, Math.min(h.recoverable!.order, firstHeld.get(h.topic) ?? Infinity));
    recoverable.sort((a, b) => a.recoverable!.order - b.recoverable!.order);
    for (const s of this.sent) if (s.recoverable!.order <= (this.oneByOne.get(s.topic) ?? -Infinity)) firstHeld.set(s.topic, -Infinity);
    let room = MAX_RECOVERABLE_INFLIGHT - this.sent.size;
    const batch: OutboundPublish[] = [];
    let next = 0;
    let wait = 0;
    for (const p of all) {
      // Recoverable publishes keep the places of their kind, in their own order.
      const q = p.recoverable ? recoverable[next++]! : p;
      if (!q.recoverable) {
        pacer?.spend(q.topic, now);
        batch.push(q);
      } else if (this.opts.saved!.remainingMs(q.recoverable.item!) <= this.sendMargin) this.expire(q);
      else if (room > 0 && q.recoverable.order < (firstHeld.get(q.topic) ?? Infinity)) {
        const ms = pacer?.waitMs(q.topic, now) ?? 0;
        if (ms > 0) {
          // So do the later ones of the topic.
          firstHeld.set(q.topic, q.recoverable.order);
          wait = wait === 0 ? ms : Math.min(wait, ms);
          this.queue.push(q);
          continue;
        }
        pacer?.spend(q.topic, now);
        room--;
        batch.push(q);
        if (q.recoverable.order <= (this.oneByOne.get(q.topic) ?? -Infinity)) firstHeld.set(q.topic, -Infinity);
        else this.oneByOne.delete(q.topic);
      } else this.queue.push(q);
    }
    if (wait > 0) {
      clearTimeout(this.paceTimer);
      this.paceTimer = setTimeout(() => this.flush(), wait);
    }
    return batch;
  }

  private enqueue(
    topic: string,
    body: PublishBody,
    wantsAck: boolean,
    createdAt: number,
    signal?: AbortSignal,
    restoredKey?: string,
  ): Promise<PubAck | undefined> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    if (signal?.aborted) return Promise.reject(localError(Code.Aborted, 'publish aborted'));
    const outbox = wantsAck && this.persistent ? this.opts.outbox : undefined;
    const online = this.sink.canSend();
    const paused = online && this.flowState === 'paused';
    if (!online || paused) {
      // Fire-and-forget is dropped while offline or paused: it would be stale by the time it went out.
      if (!wantsAck) {
        if (paused) this.opts.logger.debug('fire-and-forget publish dropped while paused', { topic });
        return Promise.resolve(undefined);
      }
      if (!online) {
        const refused = this.sink.refusal();
        if (refused && !(outbox && refused.code === Code.NotConnected)) return Promise.reject(refused);
        if (this.opts.maxQueued <= 0) return Promise.reject(localError(Code.NotConnected, 'not connected'));
      }
      // The offline queue bounds a pause too; disabled, a pause holds nothing.
      if (this.opts.maxQueued <= 0) {
        return Promise.reject(localError(Code.QueueFull, 'publishing is paused by the node and the offline queue is disabled'));
      }
      if (this.unsent() >= this.opts.maxQueued) {
        const why = paused ? 'publishing is paused by the node and the queue is full' : 'offline queue is full';
        return Promise.reject(localError(Code.QueueFull, `${why} (${this.opts.maxQueued})`));
      }
    }
    const sized = this.sized(topic, body);
    const { bytes } = sized;
    body = sized.body;
    if (this.overBudget(bytes)) {
      if (!wantsAck) return Promise.resolve(undefined);
      return Promise.reject(localError(Code.QueueFull, 'pending publish budget exceeded'));
    }
    const p: OutboundPublish = { id: ++this.seq, topic, body, wantsAck, createdAt, state: 'queued', attempts: 0, rateLimited: 0 };
    if (outbox) p.outboxKey = restoredKey ?? outbox.keyFor(body, createdAt);
    return new Promise<PubAck | undefined>((resolve, reject) => {
      // Offline with an outbox, a publish waits up to the outbox's age limit instead.
      const waitMs = outbox && !online ? Math.max(0, createdAt + outbox.maxAgeMs - Date.now()) : this.opts.timeoutMs;
      const timer = setTimeout(() => this.fail(p, localError(Code.Timeout, `no publish receipt within ${waitMs} ms`)), waitMs);
      const entry: Entry = { p, bytes, resolve, reject, timer, signal };
      if (signal) {
        entry.onAbort = () => {
          // Already written publishes may still be applied by the node.
          this.fail(p, localError(Code.Aborted, 'publish aborted'));
        };
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.entries.set(p.id, entry);
      this.pendingBytes += bytes;
      if (outbox && !restoredKey) {
        // The idempotency key is in the store before the first send.
        void outbox.put({ key: p.outboxKey!, topic, body, createdAt }).then(() => {
          if (p.state !== 'queued') return;
          this.queue.push(p);
          this.scheduleFlush();
        });
        return;
      }
      this.queue.push(p);
      this.scheduleFlush();
    });
  }

  private sized(topic: string, body: PublishBody): { body: PublishBody; bytes: number } {
    // Detach tiny slices from large packet/Buffer pools before charging ownership.
    const payload = compactPayload(body.payload);
    if (payload !== body.payload) body = { ...body, payload };
    let bytes = body.payload.buffer.byteLength + 128 + 2 * (topic.length + (body.name?.length ?? 0) + (body.key?.length ?? 0));
    for (const [k, v] of body.headers ?? []) bytes += 2 * (k.length + v.length) + 32;
    return { body, bytes };
  }

  private overBudget(bytes: number, others = 0): boolean {
    const over = () =>
      this.entries.size + this.accepted.size + others >= (this.opts.maxPending ?? 1_000) ||
      this.pendingBytes + this.acceptedBytes + bytes > (this.opts.maxPendingBytes ?? 8 * 1024 * 1024);
    // What the node already has makes room for what it does not, the oldest first.
    while (over()) {
      const [oldest] = this.accepted.values();
      if (!oldest) return true;
      this.letGoAccepted(oldest);
    }
    return false;
  }

  /** Publishes not sent yet: queued, or waiting to be retried. */
  private unsent(): number {
    return this.entries.size - this.inflight;
  }

  /** Sends whatever is queued, if a session can take it and the node lets it. */
  flush(): void {
    this.flushScheduled = false;
    if (this.askAgain && this.sink.canSend()) {
      this.askAgain = false;
      this.askAbout([...this.accepted.values()], true);
      this.reviewIn(ACCEPTED_HOLD_MS);
    }
    if (this.queue.length === 0 || !this.sink.canSend() || this.flowState === 'paused') return;
    if (this.flowState === 'throttled') {
      const wait = this.nextSendAt - Date.now();
      if (wait > 0) {
        this.flushTimer ??= setTimeout(() => {
          this.flushTimer = undefined;
          this.flush();
        }, wait);
        return;
      }
      this.nextSendAt = Date.now() + this.throttleMs;
    }
    const batch = this.takeBatch();
    for (const p of batch) {
      p.state = 'inflight';
      this.inflight++;
      p.attempts++;
      if (p.recoverable) this.awaitAnswer(p);
    }
    if (batch.length > 0) this.sink.send(batch);
  }

  /** Without an answer in time the attempt is repeated; a late answer still counts. */
  private awaitAnswer(p: OutboundPublish): void {
    this.sent.add(p);
    const e = this.entries.get(p.id)!;
    const ms = this.opts.timeoutMs;
    e.retryTimer = setTimeout(() => {
      e.retryTimer = undefined;
      if (p.state === 'inflight') this.failed(p, localError(Code.Timeout, `no publish receipt within ${ms} ms`));
    }, ms);
  }

  /** The publish was written to the wire (settles fire-and-forget publishes). */
  written(p: OutboundPublish): void {
    if (!p.wantsAck) this.settle(p, undefined);
  }

  acked(p: OutboundPublish, ack: PubAck): void {
    if (p.recoverable && p.state !== 'done') this.ackedRecoverable(p, ack);
    else this.settle(p, ack);
  }

  /** The node answered with `OpError`, or the SDK refused to send it. */
  failed(p: OutboundPublish, err: RealtimeError): void {
    const e = this.entries.get(p.id);
    if (!e || p.state === 'done') return;
    if (p.recoverable) {
      this.failedRecoverable(p, err);
      return;
    }
    const retryable = !err.local && codeInfo(err.code).retry === 'backoff';
    // RateLimited: nothing was done and the node said when to come back; only the deadline bounds it.
    if (retryable && err.code === Code.RateLimited) p.rateLimited++;
    if (retryable && (err.code === Code.RateLimited || p.attempts - p.rateLimited <= this.opts.retries)) {
      const backoff = new Backoff({ initialDelayMs: 250, maxDelayMs: 5_000 });
      for (let i = 1; i < p.attempts; i++) backoff.next();
      const delay = backoff.next(err.retryAfterMs ?? 0);
      this.opts.logger.debug('publish retry scheduled', { topic: p.topic, code: err.codeName, delay });
      this.leaveInflight(p);
      p.state = 'waiting';
      e.retryTimer = setTimeout(() => {
        e.retryTimer = undefined;
        if (p.state !== 'waiting') return;
        p.state = 'queued';
        this.queue.push(p);
        this.flush();
      }, delay);
      return;
    }
    this.fail(p, err.withTopic(p.topic));
  }

  /**
   * `Flow` from the node. `expires`: the state lasts `retryAfterMs` unless
   * the node repeats it (HTTP, where every request starts unthrottled);
   * otherwise it lasts until the next `Flow` (WebSocket, where the node sends
   * `Resume` on its own).
   */
  flowControl(action: FlowAction, retryAfterMs: number, expires: boolean): void {
    clearTimeout(this.flowTimer);
    this.flowTimer = undefined;
    switch (action) {
      case FlowAction.Resume:
        this.setFlow('normal', 0);
        return;
      case FlowAction.Throttle:
        this.throttleMs = Math.min(THROTTLE_MAX_MS, Math.max(THROTTLE_MIN_MS, retryAfterMs));
        this.setFlow('throttled', retryAfterMs);
        break;
      case FlowAction.Pause:
        this.setFlow('paused', retryAfterMs);
        this.dropQueuedFireAndForget();
        break;
      default:
        this.opts.logger.debug('ignored unknown Flow action', { action });
        return;
    }
    if (expires) this.flowTimer = setTimeout(() => this.setFlow('normal', 0), Math.max(retryAfterMs, THROTTLE_MIN_MS));
  }

  private setFlow(state: FlowState, retryAfterMs: number): void {
    if (state === 'normal') {
      clearTimeout(this.flowTimer);
      this.flowTimer = undefined;
    }
    if (state !== 'throttled') {
      clearTimeout(this.flushTimer);
      this.flushTimer = undefined;
      this.nextSendAt = 0;
    }
    const changed = state !== this.flowState;
    this.flowState = state;
    if (changed) {
      this.opts.logger.debug('publish flow changed', { state, retryAfterMs });
      this.opts.onFlow?.(state, retryAfterMs);
    }
    // Leaving a pause sends what it held (in batches, when throttled).
    if (state !== 'paused') this.flush();
  }

  private dropQueuedFireAndForget(): void {
    for (const p of this.queue.filter((q) => !q.wantsAck)) this.settle(p, undefined);
  }

  /**
   * The session ended. In-flight publishes go back to the front of the queue,
   * in their original order, to be resent with the same idempotency key.
   * The flow state belongs to the session and starts over with the next one.
   */
  sessionLost(): void {
    const inflight = [...this.entries.values()]
      .map((e) => e.p)
      .filter((p) => p.state === 'inflight')
      .sort((a, b) => a.id - b.id);
    for (const p of inflight) {
      p.state = 'queued';
      if (!p.recoverable) continue;
      p.recoverable.maybeSent = true;
      p.recoverable.plain = false;
      const e = this.entries.get(p.id)!;
      clearTimeout(e.retryTimer);
      e.retryTimer = undefined;
    }
    this.inflight = 0;
    this.sent.clear();
    this.pacer = undefined;
    clearTimeout(this.paceTimer);
    const fireAndForget = inflight.filter((p) => !p.wantsAck);
    for (const p of fireAndForget) this.settle(p, undefined);
    this.queue.unshift(...inflight.filter((p) => p.wantsAck));
    // Questions about accepted publishes are for the next connection, and take no place of an unsent one until then.
    for (const a of this.accepted.values()) a.askedBy = undefined;
    for (const { p } of [...this.entries.values()]) {
      if (!p.recoverable?.item?.accepted) continue;
      const e = this.finish(p, true)!;
      this.holdAccepted(p.recoverable.item, p.recoverable.order, e.bytes);
    }
    this.askAgain = this.accepted.size > 0;
    this.setFlow('normal', 0);
  }

  /** Rejects everything and refuses new publishes. Recoverable ones stay saved. */
  close(err: RealtimeError): void {
    this.closedWith = err;
    this.letGo(err);
    clearTimeout(this.flushTimer);
    clearTimeout(this.flowTimer);
    clearTimeout(this.paceTimer);
  }

  /** The connection failed: rejects every pending publish but the recoverable ones, which wait for the next one. */
  rejectAll(err: RealtimeError): void {
    for (const e of [...this.entries.values()]) if (!e.p.recoverable) this.fail(e.p, err);
  }

  /** Rejects every pending publish, leaving the saved copies of recoverable ones in the store. */
  letGo(err: RealtimeError): void {
    this.rejectAll(err);
    this.letGoSaved(err);
    this.queue.length = 0;
  }

  /** Rejects the recoverable publishes and leaves their copies in the store. */
  letGoSaved(err: RealtimeError): void {
    this.accepted.clear();
    this.acceptedBytes = 0;
    clearTimeout(this.acceptedTimer);
    this.acceptedTimer = undefined;
    for (const e of [...this.entries.values()]) {
      if (!e.p.recoverable) continue;
      e.p.recoverable.left = true;
      this.finish(e.p, true)?.reject(err);
    }
  }

  /**
   * The connection went offline: publishes kept in the outbox wait for the
   * next connection (up to its age limit); the others fail with `err`.
   */
  goOffline(err: RealtimeError): void {
    const outbox = this.opts.outbox;
    for (const e of [...this.entries.values()]) {
      if (e.p.recoverable) continue;
      if (!e.p.outboxKey || !outbox) {
        this.fail(e.p, err);
        continue;
      }
      clearTimeout(e.timer);
      const left = Math.max(0, e.p.createdAt + outbox.maxAgeMs - Date.now());
      e.timer = setTimeout(() => this.fail(e.p, localError(Code.Timeout, 'not sent within the outbox age limit')), left);
    }
  }

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => this.flush());
  }

  private settle(p: OutboundPublish, ack: PubAck | undefined): void {
    const e = this.finish(p);
    e?.resolve(ack);
  }

  private fail(p: OutboundPublish, err: RealtimeError): void {
    const e = this.finish(p);
    e?.reject(err);
  }

  private finish(p: OutboundPublish, keepCopy = false): Entry | undefined {
    const e = this.entries.get(p.id);
    if (!e) return undefined;
    this.entries.delete(p.id);
    this.pendingBytes -= e.bytes;
    this.leaveInflight(p);
    p.state = 'done';
    clearTimeout(e.timer);
    if (p.outboxKey) void this.opts.outbox?.remove(p.outboxKey);
    if (p.recoverable) {
      this.held.delete(p);
      if (p.recoverable.item && !keepCopy) this.opts.saved!.remove(p.recoverable.item);
      if (p.recoverable.asksForOthers) this.askEach(p);
      // Others of the topic, or beyond the in-flight limit, may have waited for it.
      if (this.queue.length > 0) this.scheduleFlush();
    }
    if (e.retryTimer) clearTimeout(e.retryTimer);
    if (e.signal && e.onAbort) e.signal.removeEventListener('abort', e.onAbort);
    const i = this.queue.indexOf(p);
    if (i >= 0) this.queue.splice(i, 1);
    return e;
  }
}

/** Converts an `OpError` into the error reported to the caller. */
export function opError(code: number, message: string, retryAfterMs: number, topicId?: bigint): RealtimeError {
  return new RealtimeError(code, {
    message: message || undefined,
    retryAfterMs,
    topicId: topicId || undefined,
  });
}
