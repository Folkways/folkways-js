import {
  type ActiveInfo,
  AppliedEvents,
  type AppliedEventsOptions,
  type DeliveredEvent,
  DeliveryClass,
  type Engine,
  type GapInfo,
  type TopicEntry,
  type TopicListener,
} from '../engine';
import type { Cursor } from '../shared/cursor';
import { Emitter } from '../shared/emitter';
import { Code } from '../shared/codes';
import { RealtimeError } from '../shared/errors';
import { deliveryName, gapReasonName, toMessage } from './message';
import { AsyncInbox } from './inbox';
import type { Delivery, GapEvent, Message, MessageHandler, SubscriptionStatus } from './types';

export type SubscriptionEvents<M> = {
  /** Every event, after the handler ran. */
  message: (message: M) => void;
  /** The current kv values and signals (on subscribe and after reconnects). */
  snapshot: (messages: M[]) => void;
  gap: (gap: GapEvent) => void;
  /** The subscription failed, or the handler threw. */
  error: (err: RealtimeError | Error) => void;
  /** The node ended the subscription (rights narrowed), the identity changed or the client closed. */
  ended: (err: RealtimeError) => void;
  status: (status: SubscriptionStatus) => void;
};

/** Local filters of one subscription. */
export interface SubscriptionFilter {
  readonly types?: readonly DeliveryClass[];
  readonly events?: readonly string[];
  readonly skipDuplicates?: AppliedEventsOptions;
}

/**
 * A handle on one topic's events. Several handles on the same topic share
 * one wire subscription. Handlers run in order, one at a time; the cursor
 * advances after each handler settles.
 */
export class Subscription<M extends Message = Message> extends Emitter<SubscriptionEvents<M>> implements TopicListener {
  /** @internal Delivery types this handle receives (empty: all). */
  readonly types?: readonly DeliveryClass[];
  /** Resolves when the node confirmed the subscription; rejects if it refused it. */
  readonly ready: Promise<void>;
  private statusValue: SubscriptionStatus = 'pending';
  private allowed: readonly DeliveryClass[] = [];
  private topicClass = DeliveryClass.Unspecified;
  private readonly events?: ReadonlySet<string>;
  private cursorValue?: Cursor;
  private resolveReady!: () => void;
  private rejectReady!: (e: RealtimeError) => void;
  private readonly entry: TopicEntry;
  private readonly inboxes = new Set<AsyncInbox<M>>();
  private readonly applied?: AppliedEvents;

  constructor(
    readonly topic: string,
    private readonly engine: Engine,
    spec: Parameters<Engine['subscribe']>[1],
    private handler: MessageHandler<M> | undefined,
    filter: SubscriptionFilter = {},
  ) {
    super();
    this.types = filter.types?.length ? filter.types : undefined;
    this.events = filter.events?.length ? new Set(filter.events) : undefined;
    this.ready = new Promise<void>((resolve, reject) => {
      this.resolveReady = resolve;
      this.rejectReady = reject;
    });
    this.ready.catch(() => {}); // reported through `error` too; never unhandled
    this.onListenerError = (err) => engine.log.error('subscription listener threw', { topic, err });
    if (filter.skipDuplicates) this.applied = new AppliedEvents(engine.store, topic, filter.skipDuplicates, engine.log);
    this.entry = engine.subscribe(topic, spec, this);
  }

  get status(): SubscriptionStatus {
    return this.statusValue;
  }

  /** Delivery types the topic allows, known after the first confirmation. */
  get deliveries(): readonly Delivery[] {
    if (this.allowed.length > 0) return this.allowed.map(deliveryName);
    return this.topicClass === DeliveryClass.Unspecified ? [] : [deliveryName(this.topicClass)];
  }

  /** The last event this handle finished handling. */
  get cursor(): Cursor | undefined {
    return this.cursorValue;
  }

  /** Stops this handle. The wire subscription ends when the last handle on the topic stops. */
  async unsubscribe(): Promise<void> {
    if (this.isTerminal()) return;
    this.engine.unsubscribe(this.entry, this);
    this.closeInboxes();
    this.setStatus('closed');
    this.rejectReady(new RealtimeError(Code.Aborted, { topic: this.topic, message: 'subscription closed before ready', local: true }));
    this.removeAllListeners();
  }

  /** Each iterator has an isolated bounded buffer. Overflow fails only that iterator. */
  async *[Symbol.asyncIterator](): AsyncIterator<M> {
    if (this.isTerminal()) return;
    if (this.inboxes.size >= 16) throw new RealtimeError(Code.QueueFull, { topic: this.topic, local: true, message: 'too many iterators' });
    const inbox = new AsyncInbox<M>(this.engine.iteratorBudget);
    this.inboxes.add(inbox);
    try { yield* inbox.iterate(); }
    finally { this.inboxes.delete(inbox); inbox.close(); }
  }

  private closeInboxes(error?: Error): void {
    for (const inbox of this.inboxes) inbox.close(error);
    this.inboxes.clear();
  }

  // ------------------------------------------------- TopicListener (layer 2)

  /** @internal */
  onActive(info: ActiveInfo): void {
    if (this.isTerminal()) return;
    this.allowed = info.deliveries;
    this.topicClass = info.deliveryClass;
    this.setStatus('active');
    this.resolveReady();
  }

  /** @internal */
  async onEvent(d: DeliveredEvent): Promise<void> {
    if (this.isTerminal() || !this.wants(d)) return;
    const m = toMessage(d) as M;
    const applied = d.delivery === DeliveryClass.Durable ? this.applied : undefined;
    if (applied) {
      await applied.load();
      if (this.isTerminal()) return;
      if (applied.has(d.event)) {
        await applied.add(d.event);
        if (m.cursor) this.cursorValue = m.cursor;
        return;
      }
    }
    const handled = await this.deliver(m);
    if (this.isTerminal()) return;
    // Not recorded when the handler failed: another copy is another try.
    if (applied && handled) {
      await applied.add(d.event);
      if (this.isTerminal()) return;
    }
    for (const inbox of this.inboxes) if (!inbox.offer(m, m.payload.byteLength + 256)) this.inboxes.delete(inbox);
    if (m.cursor) this.cursorValue = m.cursor;
    this.emit('message', m);
  }

  /** @internal */
  async onSnapshot(events: DeliveredEvent[]): Promise<void> {
    if (this.isTerminal()) return;
    const messages = events.filter((d) => this.wants(d)).map((d) => toMessage(d) as M);
    for (const m of messages) {
      if (this.isTerminal()) return;
      await this.deliver(m);
    }
    if (!this.isTerminal()) this.emit('snapshot', messages);
  }

  /** @internal */
  onGap(g: GapInfo): void {
    if (this.isTerminal()) return;
    this.emit('gap', {
      topic: this.topic,
      reason: gapReasonName(g.reason),
      requested: g.requested,
      oldest: g.oldest,
      latest: g.latest,
      resumed: g.resumed,
    });
  }

  /** @internal */
  onResync(): void {
    if (this.statusValue === 'active') this.setStatus('resyncing');
  }

  /** @internal */
  onFailed(err: RealtimeError): void {
    if (this.isTerminal()) return;
    // Surface loss explicitly; buffered items are dropped, so resume from the last consumed cursor.
    this.closeInboxes(err);
    this.setStatus('failed');
    this.rejectReady(err);
    if (this.listenerCount('error') > 0) this.emit('error', err);
    else this.engine.log.warn('subscription failed', { topic: this.topic, code: err.codeName, reason: err.message });
    this.removeAllListeners();
  }

  /** @internal */
  onEnded(err: RealtimeError): void {
    if (this.isTerminal()) return;
    this.closeInboxes(err.local && (err.code === Code.ClientClosed || err.code === Code.IdentityChanged) ? undefined : err);
    this.setStatus('ended');
    this.rejectReady(err);
    this.emit('ended', err);
    this.removeAllListeners();
  }

  private wants(d: DeliveredEvent): boolean {
    return !this.events || this.events.has(d.event.name ?? '');
  }

  /** Whether the event is handled: false when the handler failed. Without one it is, by handing it to listeners and iterators. */
  private async deliver(m: M): Promise<boolean> {
    try {
      await this.handler?.(m);
      return true;
    } catch (err) {
      if (this.isTerminal()) return false;
      if (this.listenerCount('error') > 0) this.emit('error', err as Error);
      else this.engine.log.error('message handler threw', { topic: this.topic, err });
      return false;
    }
  }

  private isTerminal(): boolean {
    return this.statusValue === 'failed' || this.statusValue === 'ended' || this.statusValue === 'closed';
  }

  private setStatus(s: SubscriptionStatus): void {
    if (this.statusValue === s) return;
    this.statusValue = s;
    if (this.isTerminal()) {
      this.handler = undefined;
    }
    this.emit('status', s);
  }
}
