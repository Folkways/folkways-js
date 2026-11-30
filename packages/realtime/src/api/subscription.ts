import {
  type ActiveInfo,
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
  private readonly consumers = new Set<(message: M) => Promise<void>>();
  private readonly inboxes = new Set<AsyncInbox<M>>();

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

  /** Iteration participates in backpressure; the cursor advances on the next pull. */
  async *[Symbol.asyncIterator](): AsyncIterator<M> {
    if (this.isTerminal()) return;
    const inbox = new AsyncInbox<M>();
    this.inboxes.add(inbox);
    const off = this.consume((m) => inbox.offer(m));
    try { yield* inbox.iterate(); }
    finally { off(); this.inboxes.delete(inbox); inbox.close(); }
  }

  /** @internal A pull consumer participates in delivery completion. */
  consume(fn: (message: M) => Promise<void>): () => void {
    if (this.isTerminal()) return () => {};
    this.consumers.add(fn);
    return () => { this.consumers.delete(fn); };
  }

  private closeInboxes(error?: Error): void {
    for (const inbox of this.inboxes) inbox.close(error);
    this.inboxes.clear();
    this.consumers.clear();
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
    await this.deliver(m);
    if (this.isTerminal()) return;
    if (this.consumers.size) await Promise.all([...this.consumers].map((consume) => consume(m)));
    if (this.isTerminal()) return;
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
    this.closeInboxes(err);
    this.setStatus('ended');
    this.rejectReady(err);
    this.emit('ended', err);
    this.removeAllListeners();
  }

  private wants(d: DeliveredEvent): boolean {
    return !this.events || this.events.has(d.event.name ?? '');
  }

  private async deliver(m: M): Promise<void> {
    if (!this.handler) return;
    try {
      await this.handler(m);
    } catch (err) {
      if (this.isTerminal()) return;
      if (this.listenerCount('error') > 0) this.emit('error', err as Error);
      else this.engine.log.error('message handler threw', { topic: this.topic, err });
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
