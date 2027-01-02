import { Code, isRejectedToken } from '../shared/codes';
import { RealtimeError, localError } from '../shared/errors';
import { randomU64 } from '../shared/random';
import {
  type ClientFrame,
  type ClientMsg,
  type Limits,
  type ServerFrame,
  type ServerMsg,
  type StreamCloseEvent,
  type StreamConnection,
  type StreamTransport,
  type Uuid128,
  DEFAULT_LIMITS,
  PROTO_MINOR,
  TransportError,
  decodeServerPacket,
} from '../transport';
import { Backoff, sleep } from './backoff';
import { packetize } from './packets';
import { type OutboundPublish, opError, wireBody } from './publish-queue';
import type { CloseInfo, Session, SessionHost, SessionInfo } from './session';
import type { SessionResume } from './session-resume';
import type { InboundLimits, TopicEntry } from './subscriptions';
import { peekJwt } from './token';

export interface SocketSessionOptions {
  url: string;
  clientName: string;
  device?: string;
  openTimeoutMs: number;
  pongTimeoutMs: number;
  pingIntervalMs: number;
  maxMissedPongs: number;
  reconnect: boolean;
  previousLimits?: Limits;
  resume: SessionResume;
  inbound: InboundLimits;
  cursorAckIntervalMs: number;
}

type Pending =
  | { kind: 'publish'; p: OutboundPublish }
  | { kind: 'subscribe'; entry: TopicEntry; timer: ReturnType<typeof setTimeout> }
  | { kind: 'reauth'; token: string; resolve: () => void; reject: (e: RealtimeError) => void; timer: ReturnType<typeof setTimeout> }
  | { kind: 'ignore' };

interface QueuedFrame {
  frame: ClientFrame;
  written?: () => void;
  tooLarge?: () => void;
}

/** Welcome feature: the node accepts `producer_id` and `producer_seq` on publishes. */
const PRODUCER_SEQ_FEATURE = 'producer-seq';

/**
 * The WebSocket protocol driver: `Hello`/`Welcome`, heartbeats, token
 * refresh, subscribe/unsubscribe and publish over one stream connection.
 */
export class SocketSession implements Session {
  readonly kind = 'websocket' as const;
  readonly closed: Promise<CloseInfo>;
  limits: Limits = DEFAULT_LIMITS;

  private resolveClosed!: (info: CloseInfo) => void;
  private conn?: StreamConnection;
  private opened = false;
  /** The node tells retries apart by their producer sequence. */
  private classifies = false;
  private ended = false;
  private readonly endController = new AbortController();
  private nextCorr = 1n;
  private readonly pending = new Map<bigint, Pending>();
  private readonly retrySubscriptions = new Map<TopicEntry, ReturnType<typeof setTimeout>>();
  private readonly subscriptionBackoffs = new Map<TopicEntry, Backoff>();
  private outq: QueuedFrame[] = [];
  private flushScheduled = false;
  private waiter?: { resolve: (msg: Extract<ServerMsg, { type: 'welcome' }>) => void; reject: (e: Error) => void };
  private serverClose?: { code: number; reason: string; retryAfterMs: number };
  private lastInbound = 0;
  private lastPing = { at: 0, nonce: 0n };
  private unanswered = 0;
  private helloCorr?: bigint;
  private earlyFrames?: ServerFrame[];
  private earlyBytes = 0;
  private heartbeat?: ReturnType<typeof setTimeout>;
  private heartbeatBaseIdleMs = 0;
  private heartbeatIdleMs = 0;
  private ackTimer?: ReturnType<typeof setInterval>;
  private refreshing = false;
  private activeToken?: string;
  private sessionId?: Uuid128;

  constructor(
    private readonly host: SessionHost,
    private readonly transport: StreamTransport,
    private readonly opts: SocketSessionOptions,
  ) {
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  get heardAt(): number {
    return this.lastInbound;
  }

  // ------------------------------------------------------------------ open

  async open(signal: AbortSignal): Promise<SessionInfo> {
    const { resume } = this.opts;
    if (this.host.tokens.current) resume.retainFor(this.host.tokens.current);
    const fresh = resume.current ? undefined : await this.host.tokens.get();
    if (this.ended || signal.aborted) throw new TransportError('connect aborted', true);
    const started = Date.now();
    const dialTimer = setTimeout(() => this.abort(Code.Timeout, 'WebSocket open timed out', true), this.opts.openTimeoutMs);
    let conn: StreamConnection;
    try {
      conn = await this.transport.connect(this.opts.url, this.endController.signal);
    } finally { clearTimeout(dialTimer); }
    if (this.ended || signal.aborted) {
      conn.close();
      throw new TransportError('connect aborted', true);
    }
    this.conn = conn;
    if (this.host.tokens.current) resume.retainFor(this.host.tokens.current);
    const grant = resume.current;
    const token = grant?.helloToken ?? (fresh && fresh === this.host.tokens.current ? fresh : await this.host.tokens.get());
    if (this.ended || signal.aborted) throw new TransportError('connect aborted', true);
    this.activeToken = token;
    conn.onPacket = (b) => this.onPacket(b);
    conn.onProtocolError = (m) => this.abort(Code.BadFrame, m, true);
    conn.onClose = (e) => this.onTransportClose(e);
    this.lastInbound = Date.now();

    const t0 = Date.now();
    const welcome = new Promise<Extract<ServerMsg, { type: 'welcome' }>>((resolve, reject) => {
      this.waiter = {
        resolve: (w) => {
          const t1 = Date.now();
          this.host.clockSample(w.serverTimeMs, (t0 + t1) / 2, t1 - t0);
          this.sessionId = w.sessionId;
          resume.replace(token, w);
          if (this.host.tokens.current) resume.retainFor(this.host.tokens.current);
          resolve(w);
        },
        reject,
      };
    });
    const hello: ClientMsg = {
      type: 'hello',
      hello: {
        token, client: this.opts.clientName, device: this.opts.device, protoMinor: PROTO_MINOR,
        resumeSession: grant?.sessionId, resumeToken: grant?.resumeToken,
      },
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => this.abort(Code.ClientClosed, 'aborted', true);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    try {
      this.helloCorr = this.corr();
      this.sendHello({ corr: this.helloCorr, msg: hello });
      const w = await Promise.race([
        welcome,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new TransportError(`no Welcome within ${this.opts.openTimeoutMs} ms`)),
            Math.max(0, this.opts.openTimeoutMs - (Date.now() - started)),
          );
        }),
      ]);
      if (this.ended) {
        const closed = await this.closed;
        throw new RealtimeError(closed.code, { message: closed.reason, retryAfterMs: closed.retryAfterMs, local: closed.local });
      }
      this.limits = w.limits;
      this.classifies = w.features.includes(PRODUCER_SEQ_FEATURE);
      this.opened = true;
      if (this.host.tokens.current === token) this.host.tokens.setExpiry(w.expiresAtMs);
      this.startTimers();
      // The Welcome describes the original Hello. Restore an already renewed token on the new socket.
      const current = this.host.tokens.current;
      if (current && current !== token) {
        void this.reauth(current).catch(() => {
          if (this.ended) return;
          resume.clear();
          this.abort(Code.Unavailable, 'could not restore renewed authentication', true);
        });
      }
      const claims = peekJwt(token);
      return {
        kind: 'websocket',
        identity: w.identity,
        sessionId: w.sessionId,
        resumed: w.resumed,
        limits: w.limits,
        expiresAtMs: w.expiresAtMs,
        server: w.server,
        anonymous: w.anonymous,
        segmentId: w.segmentId || claims.seg,
        environment: w.environment || undefined,
        capabilities: w.capabilities.length ? w.capabilities : (claims.cap ?? []),
        features: w.features,
      };
    } catch (e) {
      this.waiter = undefined;
      this.finish({ code: Code.Unavailable, reason: 'open failed', transportFailure: true, local: true });
      throw e;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  }

  // ------------------------------------------------------------- outbound

  /** Only the first legal packet precedes Welcome. Remaining entries use the new node's negotiated limits. */
  private sendHello(hello: ClientFrame): void {
    const limits = this.opts.previousLimits ?? DEFAULT_LIMITS;
    const frames = [hello];
    const entries = new Map<bigint, TopicEntry>();
    if (this.opts.reconnect) {
      for (const entry of this.host.registry.entries()) {
        if (frames.length >= limits.maxFramesPerPacket) break;
        if (entry.wire !== 'idle' || !entry.loaded || !entry.listeners.size) continue;
        const corr = this.corr();
        frames.push({ corr, msg: { type: 'subscribe', subscribe: entry.subscribeBody() } });
        entries.set(corr, entry);
      }
    }
    const first = packetize(frames, limits).packets[0];
    if (!first || first.frames[0] !== hello) throw localError(Code.FrameTooLarge, 'Hello exceeds the packet limit');
    for (const f of first.frames) {
      const entry = entries.get(f.corr);
      if (entry) this.expectSubAck(f.corr, entry);
    }
    this.conn!.send(first.bytes);
  }

  private expectSubAck(corr: bigint, entry: TopicEntry): void {
    entry.wire = 'subscribing';
    const timer = setTimeout(
      () => this.abort(Code.Timeout, `no reply to Subscribe ${entry.name} within ${this.host.requestTimeoutMs} ms`, true),
      this.host.requestTimeoutMs,
    );
    this.pending.set(corr, { kind: 'subscribe', entry, timer });
  }

  sendPublishes(items: OutboundPublish[]): void {
    for (const p of items) {
      if (this.ended) return;
      const corr = this.corr();
      if (p.wantsAck) this.pending.set(corr, { kind: 'publish', p });
      this.enqueue({
        frame: { corr, msg: { type: 'publish', publish: wireBody(p, this.classifies) } },
        written: () => this.host.publishes.written(p),
        tooLarge: () => {
          this.pending.delete(corr);
          this.host.publishes.failed(p, localError(Code.PayloadTooLarge, `publish does not fit in ${this.limits.maxFrameBytes} bytes`));
        },
      });
    }
  }

  syncSubscriptions(): void {
    if (!this.opened || this.ended) return;
    // A single read may include Welcome, SubAck and replay. Publish the new connection before delivering replay.
    const early = this.earlyFrames;
    this.earlyFrames = undefined;
    if (early) {
      for (const frame of early) {
        if (this.ended) return;
        this.onFrame(frame);
      }
    }
    const { registry } = this.host;
    for (const [entry, timer] of this.retrySubscriptions) {
      if (!entry.removed && !entry.ending) continue;
      clearTimeout(timer);
      this.retrySubscriptions.delete(entry);
    }
    for (const entry of this.subscriptionBackoffs.keys()) {
      if (entry.removed || entry.ending) this.subscriptionBackoffs.delete(entry);
    }
    for (const e of registry.drainUnsubscribes()) {
      const topic = e.topicId !== undefined && e.wire === 'active' ? { id: e.topicId } : { name: e.name };
      const corr = this.corr();
      this.pending.set(corr, { kind: 'ignore' });
      this.enqueue({ frame: { corr, msg: { type: 'unsubscribe', topic } } });
    }
    for (const e of registry.entries()) {
      if (e.retype && e.wire === 'active') {
        // Widen the type filter: subscribe again after the last event seen.
        const corr = this.corr();
        this.pending.set(corr, { kind: 'ignore' });
        this.enqueue({ frame: { corr, msg: { type: 'unsubscribe', topic: e.topicId !== undefined ? { id: e.topicId } : { name: e.name } } } });
        e.wire = 'idle';
      }
      if (e.wire !== 'idle' || this.retrySubscriptions.has(e)) continue;
      if (!e.loaded) {
        void e.loading.then(() => this.syncSubscriptions());
        continue;
      }
      const corr = this.corr();
      this.expectSubAck(corr, e);
      this.enqueue({ frame: { corr, msg: { type: 'subscribe', subscribe: e.subscribeBody() } } });
    }
  }

  close(code: number, reason: string): void {
    if (this.ended) return;
    this.waiter?.reject(localError(code, reason));
    this.waiter = undefined;
    if (this.conn && this.opened) {
      this.flush();
      this.writeNow([{ corr: 0n, msg: { type: 'close', code: code === Code.ClientClosed ? Code.Ok : code, reason } }]);
    }
    this.finish({ code, reason, transportFailure: false, local: true });
  }

  private corr(): bigint {
    return this.nextCorr++;
  }

  private enqueue(q: QueuedFrame): void {
    this.outq.push(q);
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    queueMicrotask(() => this.flush());
  }

  private flush(): void {
    this.flushScheduled = false;
    if (this.ended || !this.conn || this.outq.length === 0) return;
    const queued = this.outq;
    this.outq = [];
    const byFrame = new Map(queued.map((q) => [q.frame, q]));
    const { packets, oversize } = packetize(
      queued.map((q) => q.frame),
      this.limits,
    );
    for (const packet of packets) this.conn.send(packet.bytes);
    const tooLarge = new Set(oversize);
    for (const q of queued) {
      if (tooLarge.has(q.frame)) byFrame.get(q.frame)?.tooLarge?.();
      else q.written?.();
    }
  }

  private writeNow(frames: ClientFrame[]): void {
    const { packets } = packetize(frames, this.limits);
    for (const p of packets) this.conn?.send(p.bytes);
  }

  // -------------------------------------------------------------- inbound

  private onPacket(bytes: Uint8Array): void {
    if (this.ended) return;
    this.lastInbound = Date.now();
    if (this.unanswered > 0 && this.heartbeatBaseIdleMs > 0) {
      this.heartbeatIdleMs = Math.round(this.heartbeatBaseIdleMs * (0.8 + 0.4 * Math.random()));
    }
    this.unanswered = 0;
    let frames: ServerFrame[];
    try {
      frames = decodeServerPacket(bytes);
    } catch (e) {
      const err = e instanceof RealtimeError ? e : localError(Code.BadFrame, 'undecodable packet', e);
      this.host.log.warn('bad packet from node; reconnecting', { err: err.message });
      this.abort(Code.BadFrame, err.message, true);
      return;
    }
    let counted = false;
    for (const f of frames) {
      if (this.ended) return;
      const authError = f.msg.type === 'opError' && isRejectedToken(f.msg.code);
      if (this.earlyFrames && f.msg.type !== 'close' && !authError) {
        if (!counted) this.earlyBytes += bytes.byteLength;
        counted = true;
        if (this.earlyBytes > this.opts.inbound.maxBytes || this.earlyFrames.length >= this.opts.inbound.maxCount) {
          this.abort(Code.Backpressure, 'handshake reply exceeds the inbound budget', true);
          return;
        }
        this.earlyFrames.push(f);
        continue;
      }
      this.onFrame(f);
    }
  }

  private onFrame({ corr, msg }: ServerFrame): void {
    const { registry, log } = this.host;
    if (msg.type === 'opError' && (isRejectedToken(msg.code) ||
      (this.waiter && (corr === this.helloCorr || corr === 0n)))) {
      this.serverClose = { code: msg.code, reason: msg.message, retryAfterMs: msg.retryAfterMs };
      this.onServerClose();
      return;
    }
    if (this.waiter && msg.type !== 'welcome' && msg.type !== 'close' && msg.type !== 'ping') {
      this.abort(Code.BadFrame, 'expected Welcome before operation replies', true);
      return;
    }
    switch (msg.type) {
      case 'welcome':
        if (!this.waiter) return;
        this.earlyFrames = [];
        this.waiter.resolve(msg);
        this.waiter = undefined;
        return;
      case 'close':
        this.serverClose = { code: msg.code, reason: msg.reason, retryAfterMs: msg.retryAfterMs };
        this.onServerClose();
        return;
      case 'ping':
        this.enqueue({ frame: { corr, msg: { type: 'pong', nonce: msg.nonce, tsMs: Date.now() } } });
        return;
      case 'pong': {
        if (msg.nonce === this.lastPing.nonce && this.lastPing.at) {
          const now = Date.now();
          this.host.clockSample(msg.tsMs, (this.lastPing.at + now) / 2, now - this.lastPing.at);
        }
        return;
      }
      case 'tokenExpiring':
        this.host.tokenExpiring(msg.expiresAtMs);
        void this.refreshToken(msg.expiresAtMs);
        return;
      case 'opOk':
      case 'opError':
      case 'pubAck':
        this.onReply(corr, msg);
        return;
      case 'subAck': {
        const p = corr ? this.pending.get(corr) : undefined;
        if (p?.kind === 'subscribe') {
          this.settle(corr, p);
          this.subscriptionBackoffs.get(p.entry)?.reset();
          registry.onSubAck(p.entry, msg);
          return;
        }
        // After a Gap took the corr, the SubAck follows with corr 0.
        const entry = registry.byTopicId(msg.topicId);
        if (entry) {
          this.subscriptionBackoffs.get(entry)?.reset();
          registry.onSubAck(entry, msg);
        }
        return;
      }
      case 'gap': {
        const p = corr ? this.pending.get(corr) : undefined;
        const entry = p?.kind === 'subscribe' ? p.entry : registry.byTopicId(msg.topicId);
        if (p?.kind === 'subscribe') this.settle(corr, p);
        if (entry) registry.onGap(entry, msg);
        return;
      }
      case 'deliver': {
        const entry = registry.byTopicId(msg.topicId);
        if (entry) registry.onDeliver(entry, msg);
        return;
      }
      case 'snapshot': {
        const entry = registry.byTopicId(msg.topicId);
        if (entry) registry.onSnapshot(entry, msg);
        return;
      }
      case 'subEnded': {
        const entry = registry.byTopicId(msg.topicId);
        if (entry) registry.onSubEnded(entry, msg.code, msg.message);
        return;
      }
      case 'flow':
        // Outbound pressure: the node sends only changes, and Resume on its own.
        this.host.publishes.flowControl(msg.action, msg.retryAfterMs, false);
        return;
      default:
        log.debug('ignored frame', { type: msg.type });
    }
  }

  private onReply(corr: bigint, msg: Extract<ServerMsg, { type: 'opOk' | 'opError' | 'pubAck' }>): void {
    const p = this.pending.get(corr);
    if (!p) {
      if (msg.type === 'opError') {
        this.host.log.warn('OpError without a pending request', { code: msg.code, message: msg.message });
      }
      return;
    }
    this.settle(corr, p);
    switch (p.kind) {
      case 'publish':
        if (msg.type === 'pubAck') this.host.publishes.acked(p.p, msg);
        else if (msg.type === 'opError') {
          this.host.publishes.failed(p.p, opError(msg.code, msg.message, msg.retryAfterMs, msg.topicId));
        }
        return;
      case 'subscribe': {
        if (msg.type !== 'opError') return;
        const err = opError(msg.code, msg.message, msg.retryAfterMs, msg.topicId);
        if (this.host.registry.onSubscribeError(p.entry, err)) {
          const floor = err.retryAfterMs ?? 0;
          let delay = 0;
          if (err.retry === 'backoff' || floor > 0) {
            let backoff = this.subscriptionBackoffs.get(p.entry);
            if (!backoff) {
              backoff = new Backoff({ initialDelayMs: 1_000, maxDelayMs: 30_000 });
              this.subscriptionBackoffs.set(p.entry, backoff);
            }
            delay = backoff.next(Math.max(1_000, floor));
          }
          this.retrySubscriptions.set(p.entry, setTimeout(() => {
            this.retrySubscriptions.delete(p.entry);
            this.syncSubscriptions();
          }, delay));
        }
        return;
      }
      case 'reauth':
        if (msg.type === 'opOk') {
          this.activeToken = p.token;
          // The credential for the new token, or, from a node that sends none, the original while it lasts.
          if (msg.resumeToken?.length) {
            this.opts.resume.replace(p.token, {
              resumeToken: msg.resumeToken, sessionId: this.sessionId!, expiresAtMs: peekJwt(p.token).exp ?? 0,
            });
          } else this.opts.resume.retainFor(p.token);
          p.resolve();
        }
        else if (msg.type === 'opError') p.reject(opError(msg.code, msg.message, msg.retryAfterMs));
        return;
      case 'ignore':
        return;
    }
  }

  private settle(corr: bigint, p: Pending): void {
    this.pending.delete(corr);
    if (p.kind === 'subscribe' || p.kind === 'reauth') clearTimeout(p.timer);
  }

  // --------------------------------------------------------------- timers

  private startTimers(): void {
    const hb = Math.max(100, this.limits.heartbeatMs || DEFAULT_LIMITS.heartbeatMs);
    this.heartbeatBaseIdleMs = Math.min(hb, this.opts.pingIntervalMs);
    this.heartbeatIdleMs = Math.round(this.heartbeatBaseIdleMs * (0.8 + 0.4 * Math.random()));
    const reply = Math.max(1, this.opts.pongTimeoutMs);
    this.lastPing.at = Date.now();
    const probe = () => {
      const now = Date.now();
      const due = this.unanswered
        ? this.lastPing.at + reply
        : Math.min(this.lastInbound + this.heartbeatIdleMs, this.lastPing.at + hb);
      if (now < due) {
        this.heartbeat = setTimeout(probe, due - now);
        return;
      }
      if (this.unanswered >= this.opts.maxMissedPongs) {
        this.abort(Code.Timeout, `no traffic from the node for ${now - this.lastInbound} ms`, true);
        return;
      }
      this.unanswered++;
      this.lastPing = { at: now, nonce: randomU64() };
      this.enqueue({ frame: { corr: 0n, msg: { type: 'ping', nonce: this.lastPing.nonce, tsMs: now } } });
      this.heartbeat = setTimeout(probe, reply);
    };
    this.heartbeat = setTimeout(probe, this.heartbeatIdleMs);
    if (this.opts.cursorAckIntervalMs > 0) {
      this.ackTimer = setInterval(() => {
        const acks = this.host.registry.takeCursorHints();
        for (let i = 0; i < acks.length; i += 256) {
          this.enqueue({ frame: { corr: 0n, msg: { type: 'cursorAck', acks: acks.slice(i, i + 256) } } });
        }
      }, this.opts.cursorAckIntervalMs);
    }
  }

  private async refreshToken(expiresAtMs: number): Promise<void> {
    const { tokens, log } = this.host;
    if (!tokens.refreshable) {
      log.warn('token expires soon and cannot be refreshed (pass a token provider)', { expiresAtMs });
      return;
    }
    if (this.refreshing) return;
    this.refreshing = true;
    const backoff = new Backoff({ initialDelayMs: 1_000, maxDelayMs: 10_000 });
    try {
      while (!this.ended && Date.now() < expiresAtMs) {
        try {
          const token = await tokens.refresh('expiring');
          if (this.ended || tokens.current !== token) return;
          await this.reauth(token);
          if (this.ended || tokens.current !== token) return;
          const exp = peekJwt(token).exp;
          if (exp) tokens.setExpiry(exp);
          this.host.tokenRefreshed(exp);
          return;
        } catch (err) {
          if (this.ended || (err instanceof RealtimeError && err.code === Code.Aborted)) return;
          log.warn('token refresh failed; retrying', { err: (err as Error).message });
          await sleep(backoff.next(), this.endController.signal);
        }
      }
    } finally {
      this.refreshing = false;
    }
  }

  reauth(token: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.ended) {
        reject(localError(Code.NotConnected, 'session ended'));
        return;
      }
      const corr = this.corr();
      const timer = setTimeout(() => {
        this.pending.delete(corr);
        reject(localError(Code.Timeout, 'no reply to Reauth'));
      }, this.host.requestTimeoutMs);
      this.pending.set(corr, { kind: 'reauth', token, resolve, reject, timer });
      this.enqueue({ frame: { corr, msg: { type: 'reauth', token } } });
    });
  }

  // ------------------------------------------------------------------ end

  private onServerClose(): void {
    const c = this.serverClose!;
    if (isRejectedToken(c.code)) this.opts.resume.clear();
    if (c.code === Code.AuthRevoked) {
      const error = new RealtimeError(c.code, { message: c.reason, retryAfterMs: c.retryAfterMs });
      this.host.tokens.blockRevocation(error, this.activeToken);
      for (const p of this.pending.values()) {
        if (p.kind === 'reauth') this.host.tokens.blockRevocation(error, p.token);
      }
    }
    if (this.waiter) {
      this.waiter.reject(new RealtimeError(c.code, { message: c.reason, retryAfterMs: c.retryAfterMs }));
      this.waiter = undefined;
    }
    this.finish({ code: c.code, reason: c.reason, retryAfterMs: c.retryAfterMs, transportFailure: false, local: false });
  }

  private onTransportClose(e: StreamCloseEvent): void {
    if (this.serverClose) {
      this.onServerClose();
      return;
    }
    const reason = `connection closed (WebSocket ${e.code}${e.reason ? ` ${e.reason}` : ''})`;
    if (this.waiter) {
      this.waiter.reject(new TransportError(reason));
      this.waiter = undefined;
    }
    this.finish({ code: Code.Unavailable, reason, transportFailure: true, local: true });
  }

  /** Ends the session because of something the SDK detected. */
  private abort(code: number, reason: string, transportFailure: boolean): void {
    if (this.ended) return;
    this.host.log.warn('closing connection', { reason });
    if (this.waiter) {
      this.waiter.reject(transportFailure ? new TransportError(reason) : localError(code, reason));
      this.waiter = undefined;
    }
    this.finish({ code, reason, transportFailure, local: true });
  }

  private finish(info: CloseInfo): void {
    if (this.ended) return;
    this.ended = true;
    this.endController.abort();
    clearTimeout(this.heartbeat);
    this.earlyFrames = undefined;
    clearInterval(this.ackTimer);
    for (const timer of this.retrySubscriptions.values()) clearTimeout(timer);
    this.retrySubscriptions.clear();
    this.subscriptionBackoffs.clear();
    this.heartbeatBaseIdleMs = 0;
    this.heartbeatIdleMs = 0;
    for (const [, p] of this.pending) {
      if (p.kind === 'subscribe') clearTimeout(p.timer);
      if (p.kind === 'reauth') {
        clearTimeout(p.timer);
        p.reject(isRejectedToken(info.code)
          ? new RealtimeError(info.code, { message: info.reason, retryAfterMs: info.retryAfterMs })
          : localError(Code.NotConnected, 'session ended'));
      }
    }
    this.pending.clear();
    this.outq = [];
    try {
      this.conn?.close(info.code === Code.ClientClosed || info.code === Code.Ok ? 1000 : 4000, '');
    } catch {
      /* ignore */
    }
    this.resolveClosed(info);
  }
}
