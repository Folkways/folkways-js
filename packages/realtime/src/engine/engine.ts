import { Code, isFatalCloseCode, isRejectedToken } from '../shared/codes';
import { Emitter } from '../shared/emitter';
import { RealtimeError, localError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import {
  AckMode,
  DeliveryClass,
  type FetchLike,
  type Limits,
  type PubAck,
  type PublishBody,
  type RequestTransport,
  type StreamTransport,
  type TransportKind,
  type WebSocketConstructor,
  DEFAULT_LIMITS,
  HttpTransport,
  TransportError,
  WebSocketTransport,
} from '../transport';
import { Backoff, sleep } from './backoff';
import { type CacheLimits, MessageCache } from './cache';
import { Outbox } from './outbox';
import { ownerLocks } from './owner-locks';
import { RecoverableOutbox, type SavedPublish } from './recoverable';
import { type Store, type StoreCipher, ScopedStore, scopePrefix } from './store';
import { PollSession, httpReachable } from './poll-session';
import { type FlowState, PublishQueue } from './publish-queue';
import { TransportSelector } from './selector';
import type { CloseInfo, Session, SessionHost, SessionInfo } from './session';
import { SocketSession } from './socket-session';
import { SessionResume } from './session-resume';
import {
  type DeliveredEvent,
  type StoredValue,
  type SubscribeSpec,
  type TopicListener,
  SubscriptionRegistry,
  DEFAULT_INBOUND_LIMITS,
  TopicEntry,
} from './subscriptions';
import { type TokenSource, TokenManager, peekJwt } from './token';

/**
 * `offline`: reconnecting has failed for `offlineAfterMs`; retries continue
 * with capped jitter but publishes stop waiting. `failed`: a fatal error;
 * `start()` again (usually after a new token) reconnects. `closed`: `close()`.
 */
export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'offline' | 'failed' | 'closed';

export interface ReconnectOptions {
  initialDelayMs: number;
  maxDelayMs: number;
  /** Consecutive failed attempts before giving up. */
  maxAttempts: number;
}

/** Fully resolved engine settings (layer 1 fills in the defaults). */
export interface EngineConfig {
  endpoints: { websocket?: string; http?: string };
  token: TokenSource;
  transports: readonly TransportKind[];
  clientName: string;
  device?: string;
  openTimeoutMs: number;
  requestTimeoutMs: number;
  publishTimeoutMs: number;
  publishRetries: number;
  reconnect: ReconnectOptions | false;
  fallbackAfterFailures: number;
  /** Failed reconnecting this long → `offline`. */
  offlineAfterMs: number;
  /** While on HTTP after a fallback, try WebSocket again this often; 0 never. */
  webSocketRetryMs: number;
  sessionResume: boolean;
  tlsSessionReuse: boolean;
  pingIntervalMs: number;
  maxMissedPongs: number;
  pongTimeoutMs: number;
  cursorAckIntervalMs: number;
  offlineQueueMax: number;
  pendingPublishMax?: number;
  pendingPublishBytes?: number;
  signalTtlMs?: number;
  inbound?: import('./subscriptions').InboundLimits;
  /** The local store port (memory unless an adapter is given). */
  store: Store;
  /** Outbox entries older than this are never resent (the node's idempotency window). */
  outboxMaxAgeMs: number;
  /** Stream publishes are saved first and kept until their outcome is known. Needs a persistent store. */
  recoverable?: boolean;
  /** Encrypts payloads written to a persistent store. */
  cipher?: StoreCipher;
  /** Recent messages and values kept in a persistent store, or false. */
  cache: CacheLimits | false;
  longPoll: { waitMs: number; maxEvents: number; emptyStateRecheckMs: number };
  webSocket?: WebSocketConstructor;
  fetch?: FetchLike;
  /** Replace the transports entirely (tests, custom runtimes). */
  streamTransport?: StreamTransport;
  requestTransport?: RequestTransport;
  logger: Logger;
}

export interface ReconnectInfo {
  readonly attempt: number;
  readonly delayMs: number;
  readonly error: RealtimeError;
}

export type EngineEvents = {
  state: (state: ConnectionState, previous: ConnectionState, reason?: RealtimeError) => void;
  connected: (info: SessionInfo) => void;
  reconnected: (info: SessionInfo) => void;
  disconnected: (info: CloseInfo) => void;
  reconnecting: (info: ReconnectInfo) => void;
  error: (err: RealtimeError) => void;
  tokenExpiring: (expiresAtMs: number) => void;
  tokenRefreshed: (expiresAtMs?: number) => void;
  /** The session changed without a reconnect (a token for the same identity, or anonymous → signed in). */
  sessionUpdated: (info: SessionInfo) => void;
  /** The node changed how publishes may flow (`Flow`): throttled, paused, or back to normal. */
  flow: (state: FlowState, retryAfterMs: number) => void;
  /** Every event delivered on any topic (for `client.on`). */
  delivered: (e: DeliveredEvent) => void;
  viewValuesChanged: (name: string) => void;
  viewActive: (name: string) => void;
  viewCached: (name: string, events: DeliveredEvent[], active: boolean) => void;
  viewReset: (closed: boolean) => void;
  /** A publish restored from the outbox after a reload settled (`error` set when it failed or was too old). */
  outboxSettled: (topic: string, error?: RealtimeError) => void;
  /** `savedPublishes.unresolved` changed. */
  unresolvedChanged: () => void;
  /** `updateToken()` switched identity: the old identity's local data must go. */
  identityChanged: (previous: string | undefined, next: string | undefined) => void;
};

/** What the API layer knows about a publish beyond its body. */
export interface PublishContext {
  signal?: AbortSignal;
  /** The idempotency key is new: no attempt used it yet. */
  fresh?: boolean;
  /** The key of the unresolved publish it takes the place of. */
  replaces?: string;
  /** A recoverable publish is in the store. */
  onSaved?: () => void;
}

interface Decision {
  fatal?: RealtimeError;
  delayMs: number;
}

/**
 * Layer 2. Owns the connection state machine and everything that outlives a
 * single connection: the token, the publish queue, the subscription registry
 * and the choice of transport. Layer 1 talks only to this class.
 */
export class Engine extends Emitter<EngineEvents> implements SessionHost {
  readonly registry: SubscriptionRegistry;
  /** Shared client-wide budget for public async iterators. */
  readonly iteratorBudget: import('../api/inbox').IteratorBudget = { bytes: 0, count: 0, owners: new Set() };
  readonly publishes: PublishQueue;
  /** Recoverable publishes, when turned on. */
  readonly saved?: RecoverableOutbox;
  readonly tokens: TokenManager;
  /** The local store, under the current segment/identity scope. */
  readonly store: ScopedStore;
  readonly log: Logger;
  readonly requestTimeoutMs: number;

  private stateValue: ConnectionState = 'idle';
  private session?: Session;
  private opening?: Session;
  private sessionInfo?: SessionInfo;
  private readonly selector: TransportSelector;
  private readonly ws: StreamTransport;
  private readonly http: RequestTransport;
  private loop?: Promise<void>;
  /** The loop must stop: set by `close()` and by a fatal error. */
  private stopped = false;
  /** `close()` was called: nothing restarts. */
  private closedForGood = false;
  /** When the connection was last lost; drives `offline`. */
  private downSince?: number;
  /** The current session is being replaced by a WebSocket one (not a failure). */
  private switching = false;
  private changingIdentity = false;
  private wsProbe?: ReturnType<typeof setTimeout>;
  private readonly restoredScopes = new Set<string>();
  private readonly stopController = new AbortController();
  private wakeController = new AbortController();
  private waiters: { resolve: () => void; reject: (e: RealtimeError) => void }[] = [];
  private fatalError?: RealtimeError;
  /** A revoked session requires an explicit token update before restarting. */
  private revocationBlocked = false;
  private clockOffset = 0;
  private clockMeasured = false;
  private bestRtt = Number.POSITIVE_INFINITY;
  private everConnected = false;
  private clearedPrefix?: string;
  private readonly resume: SessionResume;
  private readonly removeWakeListeners: () => void;

  constructor(private readonly cfg: EngineConfig) {
    super();
    this.log = cfg.logger;
    this.requestTimeoutMs = cfg.requestTimeoutMs;
    this.tokens = new TokenManager(cfg.token);
    this.resume = new SessionResume(cfg.sessionResume, () => this.serverNow());
    this.store = new ScopedStore(cfg.store, cfg.logger);
    if (cfg.recoverable) {
      this.saved = new RecoverableOutbox(cfg.store, {
        maxAgeMs: cfg.outboxMaxAgeMs,
        cipher: cfg.cipher,
        logger: cfg.logger,
        locks: ownerLocks,
        clockOffset: () => (this.clockMeasured ? this.clockOffset : undefined),
        adopt: (items) => this.publishes.restoreSaved(items),
        changed: () => this.emit('unresolvedChanged'),
      });
    }
    this.ws = cfg.streamTransport ?? new WebSocketTransport(cfg.webSocket, cfg.tlsSessionReuse);
    this.http = cfg.requestTransport ?? new HttpTransport(cfg.fetch);
    this.registry = new SubscriptionRegistry({
      cursorStore: this.store.cursors(),
      signalTtlMs: cfg.signalTtlMs,
      inbound: cfg.inbound,
      logger: cfg.logger,
      onChange: () => this.session?.syncSubscriptions(),
      observe: (d) => this.emit('delivered', d),
      valuesChanged: (name) => this.emit('viewValuesChanged', name),
      viewActive: (name) => this.emit('viewActive', name),
      viewCached: (name, events, active) => this.emit('viewCached', name, events, active),
      cache: cfg.cache ? new MessageCache(this.store, cfg.cache, cfg.logger, cfg.cipher) : undefined,
    });
    this.publishes = new PublishQueue(
      {
        canSend: () => !this.changingIdentity && this.stateValue === 'connected' && !!this.session,
        send: (items) => this.session?.sendPublishes(items),
        limits: () => this.limits,
        heardAt: () => this.session?.heardAt,
        refusal: () => {
          if (this.changingIdentity) return localError(Code.IdentityChanged, 'identity changing');
          if (this.stateValue === 'failed') return this.fatalError;
          if (this.stateValue === 'offline') return localError(Code.NotConnected, 'offline');
          return undefined;
        },
      },
      {
        maxQueued: cfg.offlineQueueMax,
        maxPending: cfg.pendingPublishMax,
        maxPendingBytes: cfg.pendingPublishBytes,
        timeoutMs: cfg.publishTimeoutMs,
        retries: cfg.publishRetries,
        logger: cfg.logger,
        outbox: new Outbox(this.store, cfg.outboxMaxAgeMs, cfg.logger, cfg.cipher),
        saved: this.saved,
        onSavedSettled: (topic) => this.emit('outboxSettled', topic),
        onFlow: (state, retryAfterMs) => this.emit('flow', state, retryAfterMs),
      },
    );
    if (this.tokens.current) this.scopeFromToken(this.tokens.current);
    this.selector = new TransportSelector(
      cfg.transports,
      (k) => (k === 'websocket' ? !!cfg.endpoints.websocket && this.ws.available() : !!cfg.endpoints.http && this.http.available()),
      Math.max(1, cfg.fallbackAfterFailures),
      cfg.logger,
    );
    this.onListenerError = (err) => this.log.error('event listener threw', { err });
    this.removeWakeListeners = this.listenForWake();
  }

  /** The browser coming online, or the tab becoming visible, skips the remaining backoff. */
  private listenForWake(): () => void {
    type Target = { addEventListener?: (t: string, f: () => void) => void; removeEventListener?: (t: string, f: () => void) => void };
    const g = globalThis as Target & { document?: Target & { visibilityState?: string } };
    const offs: (() => void)[] = [];
    const wake = () => this.wakeController.abort();
    if (typeof g.addEventListener === 'function' && typeof g.removeEventListener === 'function') {
      g.addEventListener('online', wake);
      offs.push(() => g.removeEventListener!('online', wake));
    }
    const doc = g.document;
    if (doc && typeof doc.addEventListener === 'function' && typeof doc.removeEventListener === 'function') {
      const onVisible = () => {
        if (doc.visibilityState === 'visible') wake();
      };
      doc.addEventListener('visibilitychange', onVisible);
      offs.push(() => doc.removeEventListener!('visibilitychange', onVisible));
    }
    return () => {
      for (const off of offs) off();
    };
  }

  // ------------------------------------------------------------ queries

  get state(): ConnectionState {
    return this.stateValue;
  }

  get info(): SessionInfo | undefined {
    return this.sessionInfo;
  }

  get transport(): TransportKind | null {
    return this.stateValue === 'connected' ? (this.session?.kind ?? null) : null;
  }

  get limits(): Limits {
    return this.session?.limits ?? this.sessionInfo?.limits ?? DEFAULT_LIMITS;
  }

  get error(): RealtimeError | undefined {
    return this.fatalError;
  }

  /** Whether the node has publishing throttled or paused on this connection. */
  get flow(): FlowState {
    return this.publishes.flow;
  }

  /** `Date.now()` corrected by the measured clock offset to the node. */
  serverNow(): number {
    return Date.now() + this.clockOffset;
  }

  // ------------------------------------------------------------ control

  /**
   * Starts connecting (idempotent). Resolves when connected, rejects on a
   * fatal error. After `failed`, starts over.
   */
  start(): Promise<void> {
    if (this.revocationBlocked && this.fatalError?.code === Code.AuthRevoked) {
      return Promise.reject(this.fatalError);
    }
    if (this.stateValue === 'failed' && !this.closedForGood) {
      this.stopped = false;
      this.fatalError = undefined;
      this.loop = undefined;
    }
    if (!this.loop && !this.stopped) {
      this.loop = this.run().catch((err) => {
        this.fail(err instanceof RealtimeError ? err : localError(Code.Internal, 'engine loop failed', err));
      });
    }
    return this.whenConnected();
  }

  whenConnected(): Promise<void> {
    if (this.stateValue === 'connected') return Promise.resolve();
    if (this.fatalError && (this.stateValue === 'failed' || this.stateValue === 'closed')) return Promise.reject(this.fatalError);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  /** Closes the connection for good. Pending publishes reject with `ClientClosed`. */
  /** Closes the connection for good; with `clear`, also wipes this identity's local data. */
  async close(opts: { clear?: boolean } = {}): Promise<void> {
    if (this.closedForGood) {
      await this.loop;
      if (opts.clear) await this.wipe();
      return;
    }
    const savedPrefix = this.saved?.prefix;
    this.stopped = true;
    this.closedForGood = true;
    this.resume.clear();
    const err = localError(Code.ClientClosed, 'client closed');
    this.fatalError = err;
    clearTimeout(this.wsProbe);
    this.session?.close(Code.ClientClosed, 'client closed');
    this.opening?.close(Code.ClientClosed, 'client closed');
    this.stopController.abort();
    this.wakeController.abort();
    this.removeWakeListeners();
    this.publishes.close(err);
    const saved = this.saved?.close(err);
    this.registry.close(err);
    this.emit('viewReset', true);
    this.setState('closed');
    this.rejectWaiters(err);
    if (this.store.prefix !== undefined) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([Promise.all([this.registry.flushCache(), saved]), new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_000); })]);
      } finally { clearTimeout(timer); }
    }
    this.registry.resetCache();
    this.clearedPrefix = savedPrefix;
    if (opts.clear) await this.wipe();
    await this.loop;
  }

  /** Wipes this identity's local data, its saved publishes included. */
  private async wipe(): Promise<void> {
    await this.store.wipe();
    if (this.clearedPrefix !== this.store.prefix) await this.store.wipe(this.clearedPrefix);
  }

  /**
   * Swaps the token source. The same identity (or anonymous → signed in)
   * gets `Reauth` on the live connection and keeps its subscriptions; a
   * different identity reconnects, and every subscription ends with
   * `IdentityChanged`. A token for another segment is refused.
   */
  async updateToken(source: TokenSource): Promise<void> {
    if (this.closedForGood) throw this.fatalError ?? localError(Code.ClientClosed, 'client closed');
    // Fetch the new token first, so a failure leaves the current one in place.
    const fresh = new TokenManager(source);
    const token = await fresh.get();
    if (this.closedForGood) throw this.fatalError ?? localError(Code.ClientClosed, 'client closed');
    if (this.tokens.isRevoked(token) || (this.revocationBlocked && token === this.tokens.current)) {
      throw this.fatalError?.code === Code.AuthRevoked ? this.fatalError : new RealtimeError(Code.AuthRevoked);
    }
    if (this.changingIdentity) throw localError(Code.IdentityChanged, 'identity changing');
    const claims = peekJwt(token);
    const info = this.sessionInfo;
    const segment = info?.segmentId ?? peekJwt(this.tokens.current ?? '').seg;
    if (segment && claims.seg && claims.seg !== segment) {
      throw localError(Code.SegmentMismatch, 'the new token is for another segment; a client never changes segment');
    }
    this.tokens.setSource(source);
    this.tokens.adopt(token);
    this.resume.retainFor(token);
    this.revocationBlocked = false;
    const previous = info?.identity;
    const sameIdentity = !info || info.anonymous || claims.sub === undefined || claims.sub === previous;
    if (sameIdentity) {
      if (info?.anonymous && claims.sub) this.resume.clear();
      // Nobody is connected yet: what is published from here on is the new account's.
      if (!info && this.saved) this.scopeFromToken(token);
      if (this.opening) {
        this.switching = true;
        this.opening.close(Code.Ok, 'token updated during handshake');
      }
      if (this.stateValue === 'connected' && this.session) {
        await this.session.reauth(token);
        if (claims.exp) this.tokens.setExpiry(claims.exp);
        if (info) {
          this.sessionInfo = {
            ...info,
            identity: claims.sub ?? info.identity,
            anonymous: claims.sub ? false : info.anonymous,
            expiresAtMs: claims.exp ?? info.expiresAtMs,
            capabilities: claims.cap ?? info.capabilities,
          };
          this.emit('sessionUpdated', this.sessionInfo);
          if (info.anonymous && claims.sub) this.saved?.setScope(scopePrefix(info.segmentId ?? claims.seg, claims.sub, false));
        }
        this.emit('tokenRefreshed', claims.exp);
      }
      return;
    }
    this.log.info('identity changed; reconnecting');
    this.resume.clear();
    const err = localError(Code.IdentityChanged, 'the token is for another identity');
    this.changingIdentity = true;
    try {
      this.publishes.letGo(err);
      this.saved?.setScope(undefined);
      this.registry.close(err);
      this.registry.resetCache();
      this.restoredScopes.clear();
      this.emit('viewReset', false);
      // One user never sees another's cache on a shared device.
      const old = this.store.prefix;
      this.store.unsetScope();
      // What they published and is still unsent is not a cache: it waits, saved, for their return.
      await (this.saved ? this.store.wipeExceptSaved(old) : this.store.wipe(old));
      if (this.closedForGood) throw localError(Code.ClientClosed, 'client closed');
      this.scopeFromToken(token);
      const active = this.session ?? this.opening;
      if (active) {
        this.switching = true;
        active.close(Code.Ok, 'identity changed');
      }
    } catch (cause) {
      this.fail(localError(Code.IdentityChanged, 'identity transition failed'));
      throw cause;
    } finally {
      this.changingIdentity = false;
    }
    this.emit('identityChanged', previous, claims.sub);
  }

  /**
   * Resends what a previous page load left in the outbox, once per scope.
   * Entries past the age limit are dropped and reported, not resent.
   */
  private async restoreOutbox(): Promise<void> {
    const outbox = new Outbox(this.store, this.cfg.outboxMaxAgeMs, this.log, this.cfg.cipher);
    const scope = this.store.prefix;
    if (!outbox.enabled || scope === undefined || this.restoredScopes.has(scope)) return;
    this.restoredScopes.add(scope);
    let items;
    try {
      items = await outbox.load();
    } catch (err) {
      this.log.warn('outbox load failed', { err });
      return;
    }
    for (const item of items) {
      if (scope !== this.store.prefix || this.closedForGood) return;
      if (this.publishes.ownsOutboxKey(item.key)) continue;
      if (Date.now() - item.createdAt > this.cfg.outboxMaxAgeMs) {
        await outbox.remove(item.key);
        this.emit('outboxSettled', item.topic, localError(Code.Timeout, 'outbox entry older than the idempotency window; not resent'));
        continue;
      }
      this.publishes.restore(item).then(
        () => this.emit('outboxSettled', item.topic),
        (err: RealtimeError) => this.emit('outboxSettled', item.topic, err),
      );
    }
  }

  /** The scope from a token's claims, when it can be read. */
  private scopeFromToken(token: string): void {
    const c = peekJwt(token);
    if (c.seg) this.setScope(scopePrefix(c.seg, c.sub, c.kind === 'anonymous' || !c.sub));
  }

  /** The scope from what the node confirmed (wins over the token). */
  private scopeFromInfo(info: SessionInfo): void {
    if (!info.segmentId && this.store.prefix !== undefined) return;
    this.setScope(scopePrefix(info.segmentId, info.identity, info.anonymous));
  }

  private setScope(prefix: string): void {
    this.store.setScope(prefix);
    if (this.saved?.prefix !== undefined && this.saved.prefix !== prefix) {
      // The token was for another account before the first connection: what that one published waits for its return.
      this.publishes.letGoSaved(localError(Code.IdentityChanged, 'the token is for another identity'));
    }
    this.saved?.setScope(prefix);
  }

  /** Fails the connection with `err` (a check made by layer 1, such as a segment assertion). */
  failWith(err: RealtimeError): void {
    this.fail(err);
  }

  // ------------------------------------------------------- layer 1 API

  publish(topic: string, body: PublishBody, wantsAck: boolean, ctx: PublishContext = {}): Promise<PubAck | undefined> {
    const limits = this.limits;
    if (body.payload.length > limits.maxPayloadBytes) {
      return Promise.reject(
        new RealtimeError(Code.PayloadTooLarge, {
          message: `payload of ${body.payload.length} bytes exceeds ${limits.maxPayloadBytes}`,
          topic,
          local: true,
        }),
      );
    }
    if ((body.headers?.length ?? 0) > limits.maxHeaders) {
      return Promise.reject(
        new RealtimeError(Code.InvalidArgument, { message: `more than ${limits.maxHeaders} headers`, topic, local: true }),
      );
    }
    if (this.saved && body.delivery === DeliveryClass.Durable) {
      // Committed: the copy may go once the event is on the node's disk. A node that cannot say so answers Accepted.
      return this.publishes.submitRecoverable(topic, { ...body, ack: AckMode.Committed }, { ...ctx, fresh: ctx.fresh ?? false });
    }
    return this.publishes.submit(topic, body, wantsAck, ctx.signal);
  }

  subscribe(topic: string, spec: SubscribeSpec, listener: TopicListener): TopicEntry {
    if (this.closedForGood || this.changingIdentity) {
      const err = this.changingIdentity ? localError(Code.IdentityChanged, 'identity changing') : this.fatalError ?? localError(Code.ClientClosed, 'client closed');
      const entry = new TopicEntry(topic, spec, this.store.cursors(), this.log);
      entry.removed = true;
      queueMicrotask(() => listener.onEnded(err));
      return entry;
    }
    return this.registry.add(topic, spec, listener);
  }

  unsubscribe(entry: TopicEntry, listener: TopicListener): void {
    this.registry.remove(entry, listener);
  }

  /** Current kv values and latest signals of a topic, by event name. */
  values(entry: TopicEntry): { readonly kv: ReadonlyMap<string, ReadonlyMap<string, StoredValue>>; readonly signals: ReadonlyMap<string, ReadonlyMap<string, StoredValue>> } {
    return { kv: entry.kv, signals: entry.signals };
  }

  // ------------------------------------------------------- SessionHost

  clockSample(serverMs: number, localMs: number, rttMs: number): void {
    if (!(serverMs > 0)) return;
    // The lowest-latency sample bounds the error best.
    if (rttMs <= this.bestRtt) {
      this.clockMeasured = true;
      this.bestRtt = rttMs;
      this.clockOffset = Math.round(serverMs - localMs);
    }
  }

  tokenRefreshed(expiresAtMs?: number): void {
    this.log.debug('token refreshed', { expiresAtMs });
    this.emit('tokenRefreshed', expiresAtMs);
  }

  tokenExpiring(expiresAtMs: number): void {
    this.emit('tokenExpiring', expiresAtMs);
  }

  // ------------------------------------------------------------- loop

  private async run(): Promise<void> {
    const rc = this.cfg.reconnect || { initialDelayMs: 1_000, maxDelayMs: 30_000, maxAttempts: 0 };
    const backoff = new Backoff(rc);
    let failures = 0;
    let authRetried = false;

    const decide = (err: RealtimeError, countsTowardFallback: boolean, reconnectHello = false): Decision => {
      const { code } = err;
      if (err.local && code === Code.FrameTooLarge) return { fatal: err, delayMs: 0 };
      if (authRetried && err.local && code === Code.AuthRequired) return { fatal: err, delayMs: 0 };
      if (!err.local && (isRejectedToken(code) || code === Code.AuthRequired)) {
        this.resume.clear();
        if (authRetried || !this.tokens.refreshable || (code === Code.AuthRevoked && !reconnectHello)) {
          return { fatal: err, delayMs: 0 };
        }
        authRetried = true;
        this.tokens.retryRejected();
        return { delayMs: err.retryAfterMs ? backoff.next(err.retryAfterMs) : 0 };
      }
      if (countsTowardFallback && this.selector.transportFailed()) {
        return { delayMs: err.retryAfterMs ? backoff.next(err.retryAfterMs) : 0 };
      }
      if (code === Code.ClientClosed) return { fatal: err, delayMs: 0 };
      if (isFatalCloseCode(code) && !err.local) return { fatal: err, delayMs: 0 };
      failures++;
      if (this.cfg.reconnect === false || failures > rc.maxAttempts) {
        return { fatal: err, delayMs: 0 };
      }
      const floor = err.retryAfterMs ?? 0;
      return { delayMs: backoff.next(floor, code === Code.Draining && floor > 0 ? floor : rc.initialDelayMs) };
    };

    while (!this.stopped) {
      const kind = this.selector.current();
      if (!kind) {
        this.fail(
          localError(
            Code.TransportUnavailable,
            `none of [${this.cfg.transports.join(', ')}] can be used here (check endpoints, WebSocket and fetch availability)`,
          ),
        );
        return;
      }
      if (this.stateValue !== 'offline') this.setState(this.everConnected ? 'reconnecting' : 'connecting');
      const session = this.createSession(kind);
      this.opening = session;
      this.log.debug('connecting', { transport: kind });
      let info: SessionInfo;
      try {
        info = await session.open(this.stopController.signal);
      } catch (e) {
        this.opening = undefined;
        session.close(Code.ClientClosed, 'open failed');
        this.registry.sessionLost();
        if (this.stopped) return;
        if (this.switching) {
          this.switching = false;
          continue;
        }
        const transportFailure = e instanceof TransportError;
        const err =
          e instanceof RealtimeError
            ? e
            : localError(Code.Unavailable, e instanceof Error ? e.message : 'connection failed', e);
        this.log.warn('connection attempt failed', { transport: kind, code: err.codeName, reason: err.message });
        const d = decide(err, await this.countsTowardFallback(transportFailure, kind), this.everConnected && kind === 'websocket');
        if (d.fatal) {
          this.fail(d.fatal);
          return;
        }
        await this.pause(d.delayMs, failures, err);
        continue;
      } finally {
        this.opening = undefined;
      }
      if (this.stopped) {
        session.close(Code.ClientClosed, 'client closed');
        return;
      }
      if (this.switching) {
        this.switching = false;
        this.registry.sessionLost();
        continue;
      }

      // ---- connected
      this.session = session;
      this.sessionInfo = info;
      this.bestRtt = Number.POSITIVE_INFINITY;
      this.downSince = undefined;
      const connectedAt = Date.now();
      failures = 0;
      authRetried = false;
      this.selector.opened();
      const reconnect = this.everConnected;
      this.everConnected = true;
      this.scopeFromInfo(info);
      void this.store.prune(info.capabilities).catch((err) => this.log.warn('store prune failed', { err }));
      this.log.info('connected', { transport: kind, identity: info.identity, server: info.server });
      this.setState('connected');
      this.emit('connected', info);
      if (reconnect) this.emit('reconnected', info);
      session.syncSubscriptions();
      this.resolveWaiters();
      void this.restoreOutbox();
      this.publishes.flush();
      this.scheduleWebSocketRetry();

      const closed = await session.closed;
      if (Date.now() - connectedAt >= 60_000) backoff.reset();
      clearTimeout(this.wsProbe);
      this.session = undefined;
      this.downSince = Date.now();
      this.publishes.sessionLost();
      this.registry.sessionLost();
      if (this.stopped) return;
      if (this.switching && closed.code !== Code.AuthRevoked) {
        this.switching = false;
        this.setState('reconnecting');
        continue;
      }
      this.switching = false;
      this.log.info('disconnected', { code: closed.code, reason: closed.reason });
      this.emit('disconnected', closed);
      const err = new RealtimeError(closed.code, {
        message: closed.reason,
        retryAfterMs: closed.retryAfterMs,
        local: closed.local,
      });
      const d = decide(err, await this.countsTowardFallback(closed.transportFailure, kind));
      if (d.fatal) {
        this.fail(d.fatal);
        return;
      }
      this.setState('reconnecting', err);
      await this.pause(d.delayMs, failures, err);
    }
  }

  /**
   * Whether a WebSocket failure counts toward falling back to HTTP: only
   * when HTTP works. When the node is down or restarting, HTTP fails too,
   * and moving to it would leave WebSocket for `webSocketRetryMs` for
   * nothing; the engine keeps reconnecting over WebSocket instead.
   */
  private async countsTowardFallback(transportFailure: boolean, kind: TransportKind): Promise<boolean> {
    if (!transportFailure || kind !== 'websocket') return false;
    if (this.selector.next() !== 'http') return true;
    let token: string;
    try {
      token = await this.tokens.get();
    } catch {
      return true; // cannot check: count it, as before
    }
    if (this.stopped) return false;
    const ok = await httpReachable(this.http, this.cfg.endpoints.http!, token, this.cfg.requestTimeoutMs, this.stopController.signal);
    if (!ok) this.log.debug('WebSocket failed and HTTP is failing too; not falling back');
    return ok;
  }

  /** While on HTTP after a fallback, probe WebSocket now and then and move back when it opens. */
  private scheduleWebSocketRetry(): void {
    clearTimeout(this.wsProbe);
    const ms = this.cfg.webSocketRetryMs;
    if (!(ms > 0) || this.session?.kind !== 'http' || !this.selector.canMoveBack('websocket')) return;
    this.wsProbe = setTimeout(() => void this.probeWebSocket(), ms);
  }

  private async probeWebSocket(): Promise<void> {
    const session = this.session;
    if (!session || session.kind !== 'http' || this.stopped) return;
    try {
      const conn = await this.ws.connect(this.cfg.endpoints.websocket!, this.stopController.signal);
      conn.close(1000, 'probe');
    } catch {
      this.log.debug('WebSocket still unavailable; staying on HTTP');
      this.scheduleWebSocketRetry();
      return;
    }
    if (this.session !== session || this.stopped) return;
    this.selector.moveBack('websocket');
    this.log.info('switching to WebSocket');
    this.switching = true;
    session.close(Code.Ok, 'switching to WebSocket');
  }

  private createSession(kind: TransportKind): Session {
    if (kind === 'websocket') {
      return new SocketSession(this, this.ws, {
        url: this.cfg.endpoints.websocket!,
        clientName: this.cfg.clientName,
        device: this.cfg.device,
        openTimeoutMs: this.cfg.openTimeoutMs,
        pongTimeoutMs: this.cfg.pongTimeoutMs,
        pingIntervalMs: this.cfg.pingIntervalMs,
        maxMissedPongs: this.cfg.maxMissedPongs,
        reconnect: this.everConnected,
        previousLimits: this.sessionInfo?.limits,
        resume: this.resume,
        inbound: this.cfg.inbound ?? DEFAULT_INBOUND_LIMITS,
        cursorAckIntervalMs: this.cfg.cursorAckIntervalMs,
      });
    }
    return new PollSession(this, this.http, {
      baseUrl: this.cfg.endpoints.http!,
      ...this.cfg.longPoll,
    });
  }

  private async pause(delayMs: number, attempt: number, error: RealtimeError): Promise<void> {
    this.checkOffline(error);
    if (delayMs <= 0 || this.stopped) return;
    this.emit('reconnecting', { attempt, delayMs, error });
    this.log.debug('reconnecting after delay', { delayMs, attempt });
    if (this.wakeController.signal.aborted) this.wakeController = new AbortController();
    // Online/visibility signals can shorten local backoff. Preserve the whole server-directed wait, including its jitter.
    await sleep(delayMs, error.retryAfterMs ? this.stopController.signal : this.wakeController.signal);
    if (this.wakeController.signal.aborted && !this.stopped) this.wakeController = new AbortController();
  }

  /** After `offlineAfterMs` of failed reconnecting, publishes stop waiting. */
  private checkOffline(error: RealtimeError): void {
    if (this.stateValue !== 'reconnecting' || this.downSince === undefined) return;
    if (Date.now() - this.downSince < this.cfg.offlineAfterMs) return;
    this.log.info('offline', { downForMs: Date.now() - this.downSince });
    this.setState('offline', error);
    this.publishes.goOffline(localError(Code.NotConnected, 'offline'));
  }

  /**
   * A fatal error: the loop stops and the state becomes `failed`.
   * Publishes reject; subscriptions are kept and resume after `start()`.
   */
  private fail(err: RealtimeError): void {
    if (this.closedForGood || this.stateValue === 'failed') return;
    this.log.error('connection failed', { code: err.codeName, reason: err.message });
    this.stopped = true;
    this.fatalError = err;
    this.resume.clear();
    if (err.code === Code.AuthRevoked) {
      this.revocationBlocked = true;
      this.tokens.blockRevocation(err);
    }
    clearTimeout(this.wsProbe);
    this.session?.close(Code.ClientClosed, 'client failed');
    this.publishes.rejectAll(err);
    this.registry.sessionLost();
    this.setState('failed', err);
    this.rejectWaiters(err);
    this.emit('error', err);
  }

  private setState(next: ConnectionState, reason?: RealtimeError): void {
    const prev = this.stateValue;
    if (prev === next) return;
    this.stateValue = next;
    this.emit('state', next, prev, reason);
  }

  private resolveWaiters(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const { resolve } of w) resolve();
  }

  private rejectWaiters(err: RealtimeError): void {
    const w = this.waiters;
    this.waiters = [];
    for (const { reject } of w) reject(err);
  }
}
