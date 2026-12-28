import { Code, codeInfo } from '../shared/codes';
import { type Cursor, sameCursor } from '../shared/cursor';
import { RealtimeError, localError } from '../shared/errors';
import { randomU64 } from '../shared/random';
import {
  type ClientFrame,
  type HttpPath,
  type Limits,
  type RequestTransport,
  type ServerFrame,
  type SubscribeBody,
  DEFAULT_LIMITS,
  StartAt,
  TransportError,
  decodeServerPacket,
} from '../transport';
import { Backoff, PollPacer, sleep } from './backoff';
import { packetize } from './packets';
import { type OutboundPublish, opError } from './publish-queue';
import type { CloseInfo, Session, SessionHost, SessionInfo } from './session';
import type { TopicEntry } from './subscriptions';
import { peekJwt } from './token';

export interface PollSessionOptions {
  baseUrl: string;
  waitMs: number;
  maxEvents: number;
  emptyStateRecheckMs: number;
}

/** Both absent, or the same cursor. */
const samePosition = (a: Cursor | undefined, b: Cursor | undefined): boolean => (!a && !b) || sameCursor(a, b);

/** Topics per `Poll` (schema limit). */
const MAX_POLL_TOPICS = 256;

/** Protocol code for an HTTP status without a protocol body (a proxy answered). */
function codeForStatus(status: number): number {
  switch (status) {
    case 400:
      return Code.BadFrame;
    case 401:
      return Code.AuthRequired;
    case 403:
      return Code.Forbidden;
    case 413:
      return Code.FrameTooLarge;
    case 429:
      return Code.RateLimited;
    case 500:
      return Code.Internal;
    case 504:
      return Code.Timeout;
    default:
      return Code.Unavailable;
  }
}

/** Codes that end an HTTP "session" (the engine then reconnects or gives up). */
function endsSession(code: number): boolean {
  return (
    codeInfo(code).closesConnection ||
    code === Code.AuthInvalid ||
    code === Code.AuthExpired ||
    code === Code.AuthRequired ||
    code === Code.Suspended
  );
}

/**
 * Whether the node answers over HTTP: one `Ping` to `/v1/publish`. Any
 * reply from the node counts, even a refusal; a network error, a timeout or
 * a 5xx (a proxy in front of a node that is down) does not.
 */
export async function httpReachable(
  transport: RequestTransport,
  baseUrl: string,
  token: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<boolean> {
  const frames: ClientFrame[] = [{ corr: 1n, msg: { type: 'ping', nonce: randomU64(), tsMs: Date.now() } }];
  const packet = packetize(frames, DEFAULT_LIMITS).packets[0]!.bytes;
  if (signal?.aborted) return false; // closing: no request at all
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = timeoutMs > 0 ? setTimeout(onAbort, timeoutMs) : undefined;
  try {
    const reply = await transport.request(baseUrl, '/v1/publish', token, packet, abort.signal);
    return reply.status < 500;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

/**
 * The HTTP protocol driver. Publishes go to `POST /v1/publish` in batches;
 * subscriptions are served by a stateless long-poll loop on `POST /v1/poll`
 * that carries each topic's cursor itself.
 */
export class PollSession implements Session {
  readonly kind = 'http' as const;
  readonly closed: Promise<CloseInfo>;
  readonly limits: Limits = DEFAULT_LIMITS;

  private resolveClosed!: (info: CloseInfo) => void;
  private ended = false;
  private opened = false;
  private readonly endController = new AbortController();
  private pollAbort?: AbortController;
  private wake?: () => void;
  private readonly publishQ: OutboundPublish[] = [];
  private publishing = false;
  private nextCorr = 1n;
  private recheckNext = false;
  /**
   * One pacer per poll group, keyed by the group's topics, so a quiet group
   * never rides on a busy one and a regrouping never hands one group's
   * pacing to another. Pacers unused for a minute are dropped.
   */
  private readonly pacers = new Map<string, { pacer: PollPacer; usedAt: number }>();

  constructor(
    private readonly host: SessionHost,
    private readonly transport: RequestTransport,
    private readonly opts: PollSessionOptions,
  ) {
    this.closed = new Promise((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  async open(signal: AbortSignal): Promise<SessionInfo> {
    const nonce = randomU64();
    const t0 = Date.now();
    const frames = await this.call('/v1/publish', [{ corr: this.corr(), msg: { type: 'ping', nonce, tsMs: t0 } }], signal);
    const t1 = Date.now();
    const pong = frames.find((f) => f.msg.type === 'pong');
    if (pong?.msg.type === 'pong') this.host.clockSample(pong.msg.tsMs, (t0 + t1) / 2, t1 - t0);
    this.opened = true;
    void this.pollLoop();
    const claims = peekJwt(this.host.tokens.current ?? '');
    return {
      kind: 'http',
      identity: claims.sub,
      limits: this.limits,
      expiresAtMs: this.host.tokens.expiresAtMs,
      anonymous: claims.kind === 'anonymous' || !claims.sub,
      segmentId: claims.seg,
      capabilities: claims.cap ?? [],
      features: [],
    };
  }

  // -------------------------------------------------------------- publish

  sendPublishes(items: OutboundPublish[]): void {
    this.publishQ.push(...items);
    if (!this.publishing) void this.publishLoop();
  }

  private async publishLoop(): Promise<void> {
    this.publishing = true;
    try {
      while (this.publishQ.length > 0 && !this.ended) {
        const batch = this.publishQ.splice(0, 64);
        const byCorr = new Map<bigint, OutboundPublish>();
        const frames: ClientFrame[] = batch.map((p) => {
          const corr = this.corr();
          byCorr.set(corr, p);
          return { corr, msg: { type: 'publish', publish: p.body } };
        });
        const { packets, oversize } = packetize(frames, this.limits);
        for (const f of oversize) {
          const p = byCorr.get(f.corr)!;
          this.host.publishes.failed(p, localError(Code.PayloadTooLarge, `publish does not fit in ${this.limits.maxFrameBytes} bytes`));
        }
        for (const packet of packets) {
          if (this.ended) return;
          let replies: ServerFrame[];
          try {
            replies = await this.callPacket('/v1/publish', packet.bytes, this.endController.signal);
          } catch (e) {
            if (this.handleError(e)) {
              // A request-level failure that does not end the session: let the queue retry.
              const err = e instanceof RealtimeError ? e : localError(Code.Unavailable, String(e));
              for (const f of packet.frames) this.host.publishes.failed(byCorr.get(f.corr)!, err);
            }
            // Otherwise the session ended and the engine puts in-flight publishes back.
            continue;
          }
          const answered = new Set<bigint>();
          for (const { corr, msg } of replies) {
            if (msg.type === 'flow') {
              // Each request starts unthrottled at the node, so the state lasts only its wait.
              this.host.publishes.flowControl(msg.action, msg.retryAfterMs, true);
              continue;
            }
            const p = byCorr.get(corr);
            if (!p) continue;
            if (msg.type === 'pubAck') {
              answered.add(corr);
              this.host.publishes.acked(p, msg);
            } else if (msg.type === 'opError') {
              answered.add(corr);
              this.host.publishes.failed(p, opError(msg.code, msg.message, msg.retryAfterMs, msg.topicId));
            }
          }
          for (const f of packet.frames) {
            const p = byCorr.get(f.corr)!;
            if (answered.has(f.corr)) continue;
            if (p.wantsAck) {
              this.host.publishes.failed(p, new RealtimeError(Code.Internal, { message: 'no receipt in the response' }));
            } else {
              this.host.publishes.written(p);
            }
          }
        }
      }
    } finally {
      this.publishing = false;
    }
  }

  // ---------------------------------------------------------------- poll

  syncSubscriptions(): void {
    this.host.registry.drainUnsubscribes(); // polls are stateless: nothing to tell the node
    if (!this.opened || this.ended) return;
    if (this.host.registry.entries().some((e) => e.wire === 'idle' || e.retype)) {
      // Probe a new or widened topic now instead of after the current long-poll.
      this.pollAbort?.abort();
    }
    this.wake?.();
  }

  private waitForWork(): Promise<void> {
    return new Promise((resolve) => {
      this.wake = () => {
        this.wake = undefined;
        resolve();
      };
      if (this.ended) resolve();
    });
  }

  private async pollLoop(): Promise<void> {
    const backoff = new Backoff({ initialDelayMs: 500, maxDelayMs: 15_000 });
    while (!this.ended) {
      const { registry } = this.host;
      const entries = registry.entries();
      if (entries.length === 0) {
        await this.waitForWork();
        continue;
      }
      try {
        let retryAfter = 0;
        for (const e of entries) {
          if ((e.wire !== 'idle' && !e.retype) || !registry.canPoll(e)) continue;
          if (!e.loaded) await e.loading;
          if (e.removed || this.ended) continue;
          retryAfter = Math.max(retryAfter, await this.probe(e));
        }
        // A filter may widen again while its probe is in flight. Finish that
        // expansion before building any ordinary delta poll for the topic.
        const current = registry.entries();
        if (current.some((e) => e.wire === 'active' && e.retype && registry.canPoll(e))) continue;
        const active = current.filter((e) => e.wire === 'active' && !e.retype && registry.canPoll(e));
        if (active.length > 0 && !this.ended) {
          await this.longPoll(active);
        } else {
          await sleep(Math.max(retryAfter, current.some((e) => e.wire === 'active') ? 50 : 1_000), this.endController.signal);
        }
        backoff.reset();
      } catch (e) {
        if (e instanceof TransportError && e.aborted && !this.ended) continue; // a new topic interrupted the poll
        if (!this.handleError(e)) return;
        const after = e instanceof RealtimeError ? (e.retryAfterMs ?? 0) : 0;
        await sleep(backoff.next(after), this.endController.signal);
      }
    }
  }

  /** First or widened read of a topic, alone, so errors and the topic id are unambiguous. Returns a retry delay. */
  private async probe(e: TopicEntry): Promise<number> {
    const widening = e.retype;
    e.wire = 'subscribing';
    // A state version from a narrower filter is not proof that newly requested
    // values were read. Ask for a snapshot without disturbing stream resume.
    const body = widening ? this.pollBody(e, false, true) : e.subscribeBody();
    let frames: ServerFrame[];
    try {
      frames = await this.call(
        '/v1/poll',
        [{ corr: this.corr(), msg: { type: 'poll', poll: { topics: [body], maxEvents: Math.min(this.opts.maxEvents, this.host.registry.pollCapacity(e)), waitMs: 0 } } }],
        this.endController.signal,
      );
    } catch (err) {
      if (!e.removed) {
        e.wire = 'idle';
        e.retype ||= widening;
      }
      throw err;
    }
    const { registry } = this.host;
    let acked = false;
    for (const { msg } of frames) {
      if (e.removed) return 0;
      switch (msg.type) {
        case 'opError': {
          const err = opError(msg.code, msg.message, msg.retryAfterMs, msg.topicId);
          const recovered = registry.onSubscribeError(e, err);
          if (recovered && widening) {
            e.retype = true;
            if (err.code === Code.InvalidCursor) e.latest = undefined;
          }
          return err.retry === 'backoff' ? Math.max(err.retryAfterMs ?? 0, 1_000) : 0;
        }
        case 'gap':
          if (!registry.onGap(e, msg)) return 0;
          break;
        case 'subAck':
          registry.onSubAck(e, msg);
          acked = true;
          break;
        case 'deliver':
          registry.onDeliver(e, msg);
          break;
        case 'snapshot':
          registry.onSnapshot(e, msg);
          break;
        default:
          break;
      }
    }
    if (!acked && !e.removed) {
      e.wire = 'idle';
      e.retype ||= widening;
    }
    this.afterRead(e);
    return 0;
  }

  private async longPoll(active: TopicEntry[]): Promise<void> {
    const groups: TopicEntry[][] = [];
    for (let i = 0; i < active.length; i += MAX_POLL_TOPICS) groups.push(active.slice(i, i + MAX_POLL_TOPICS));
    const abort = new AbortController();
    this.pollAbort = abort;
    const onEnd = () => abort.abort();
    this.endController.signal.addEventListener('abort', onEnd, { once: true });
    try {
      const now = Date.now();
      for (const [key, p] of this.pacers) if (now - p.usedAt > 60_000) this.pacers.delete(key);
      await Promise.all(groups.map((g) => this.pollGroup(g, abort.signal)));
    } finally {
      this.endController.signal.removeEventListener('abort', onEnd);
      if (this.pollAbort === abort) this.pollAbort = undefined;
    }
  }

  private async pollGroup(group: TopicEntry[], signal: AbortSignal): Promise<void> {
    const anyEmpty = group.some((e) => e.isState && e.poll.emptyState);
    const recheck = anyEmpty && this.recheckNext;
    const waitMs = recheck ? 0 : anyEmpty ? Math.min(this.opts.waitMs, this.opts.emptyStateRecheckMs) : this.opts.waitMs;
    const topics = group.map((e) => this.pollBody(e, recheck));
    const maxEvents = group.reduce((n, e) => Math.min(n, this.host.registry.pollCapacity(e)), this.opts.maxEvents);
    const before = group.map((e) => ({ received: e.received, latest: e.latest, stateLatest: e.stateLatest }));
    const started = Date.now();
    const frames = await this.call(
      '/v1/poll',
      [{ corr: this.corr(), msg: { type: 'poll', poll: { topics, maxEvents, waitMs } } }],
      signal,
    );
    if (anyEmpty) this.recheckNext = !recheck;
    const elapsed = Date.now() - started;
    const { registry } = this.host;
    const seen = new Set<TopicEntry>();
    let fresh = 0;
    let more = false;
    for (const { msg } of frames) {
      switch (msg.type) {
        case 'opError': {
          const entry = msg.topicId ? registry.byTopicId(msg.topicId) : undefined;
          // Without a topic id the error cannot be attributed: the unseen topics are probed again.
          if (entry) {
            seen.add(entry);
            registry.onSubscribeError(entry, opError(msg.code, msg.message, msg.retryAfterMs, msg.topicId));
          }
          break;
        }
        case 'gap': {
          const entry = registry.byTopicId(msg.topicId);
          if (entry) registry.onGap(entry, msg);
          break;
        }
        case 'subAck': {
          const entry = registry.byTopicId(msg.topicId);
          if (entry) {
            seen.add(entry);
            registry.onSubAck(entry, msg, true);
          }
          break;
        }
        case 'deliver': {
          const entry = registry.byTopicId(msg.topicId);
          if (entry) fresh += registry.onDeliver(entry, msg, false);
          break;
        }
        case 'snapshot': {
          const entry = registry.byTopicId(msg.topicId);
          if (entry) registry.onSnapshot(entry, msg);
          break;
        }
        case 'pollEnd':
          more ||= msg.more;
          break;
        default:
          break;
      }
    }
    for (const e of group) {
      if (e.removed) continue;
      // No answer for it (unattributable error, or the topic was recreated with a new id).
      if (!seen.has(e) && e.wire === 'active') e.wire = 'idle';
      this.afterRead(e);
    }
    // Safety net: a long poll that came back at once with nothing new must
    // not be repeated at once, whatever made the node answer early.
    const moved = group.some((e, i) => {
      const b = before[i]!;
      return !samePosition(e.received, b.received) || !samePosition(e.latest, b.latest) || !samePosition(e.stateLatest, b.stateLatest);
    });
    const delay = this.pacerFor(group).next(fresh > 0 || moved || more, elapsed, waitMs);
    if (delay > 0 && !signal.aborted) {
      this.host.log.debug('long poll returned at once with nothing new; waiting', { delayMs: delay, elapsedMs: elapsed });
      await sleep(delay, signal);
    }
  }

  private pacerFor(group: TopicEntry[]): PollPacer {
    const key = group
      .map((e) => e.name)
      .sort()
      .join('\n');
    let p = this.pacers.get(key);
    if (!p) this.pacers.set(key, (p = { pacer: new PollPacer(), usedAt: 0 }));
    p.usedAt = Date.now();
    return p.pacer;
  }

  /** Where the next poll of an established topic starts. */
  private pollBody(e: TopicEntry, recheck: boolean, forceSnapshot = false): SubscribeBody {
    const topic = { name: e.name };
    const onGap = (e.wireOnGap = e.spec.onGap);
    const types = e.wantedTypes();
    e.wireTypes = types;
    e.retype = false;
    // Topics with several types: kv and signal changes resume from the state version.
    const stateAfter = forceSnapshot ? undefined : e.stateLatest;
    const base = { topic, onGap, snapshot: true, types, stateAfter };
    const at = e.pollCursor;
    if (at) return { ...base, start: StartAt.After, cursor: at };
    if (e.latest) return { ...base, start: StartAt.After, cursor: e.latest };
    // An empty Durable topic, or a room with no stream events yet: everything it will hold is new to us.
    if (forceSnapshot || !e.isState || stateAfter) return { ...base, start: StartAt.Oldest };
    // An empty state topic has no cursor to poll after, so every other poll asks for a fresh snapshot.
    return { ...base, start: StartAt.Latest, snapshot: recheck };
  }

  private afterRead(e: TopicEntry): void {
    e.poll.emptyState = e.isState && !e.pollCursor && !e.latest && !e.stateLatest;
  }

  // ---------------------------------------------------------------- http

  private corr(): bigint {
    return this.nextCorr++;
  }

  private call(path: HttpPath, frames: ClientFrame[], signal: AbortSignal): Promise<ServerFrame[]> {
    const { packets, oversize } = packetize(frames, this.limits);
    if (oversize.length > 0 || packets.length !== 1) {
      return Promise.reject(localError(Code.FrameTooLarge, `request does not fit in ${this.limits.maxFrameBytes} bytes`));
    }
    return this.callPacket(path, packets[0]!.bytes, signal);
  }

  private async callPacket(path: HttpPath, packet: Uint8Array, signal: AbortSignal): Promise<ServerFrame[]> {
    const { tokens } = this.host;
    let refreshed = false;
    for (;;) {
      const token = await tokens.get();
      if (signal.aborted) throw new TransportError('aborted', true);
      const reply = await this.transport.request(this.opts.baseUrl, path, token, packet, signal);
      const frames = reply.packets.flatMap((p) => decodeServerPacket(p));
      // Revocation is terminal even if a gateway returns an unexpected HTTP status.
      for (const { msg } of frames) {
        if (msg.type === 'close' && msg.code === Code.AuthRevoked) {
          const error = new RealtimeError(msg.code, { message: msg.reason, retryAfterMs: msg.retryAfterMs });
          tokens.blockRevocation(error, token);
          throw error;
        }
        if (msg.type === 'opError' && msg.code === Code.AuthRevoked) {
          const error = new RealtimeError(msg.code, { message: msg.message, retryAfterMs: msg.retryAfterMs });
          tokens.blockRevocation(error, token);
          throw error;
        }
      }
      if (reply.status === 200) return frames;
      const close = frames.find((f) => f.msg.type === 'close')?.msg;
      const c = close?.type === 'close' ? close : undefined;
      const code = c?.code ?? codeForStatus(reply.status);
      if ((code === Code.AuthExpired || code === Code.AuthRequired) && !refreshed && tokens.refreshable) {
        tokens.invalidate();
        await tokens.refresh('rejected');
        refreshed = true;
        continue;
      }
      throw new RealtimeError(code, {
        message: c?.reason || `HTTP ${reply.status} from ${path}`,
        retryAfterMs: c?.retryAfterMs || reply.retryAfterMs,
      });
    }
  }

  /**
   * Decides what an error means for the session. Returns true when the
   * session carries on (after a backoff), false when it ended.
   */
  private handleError(e: unknown): boolean {
    if (this.ended) return false;
    if (e instanceof TransportError) {
      this.finish({ code: Code.Unavailable, reason: e.message, transportFailure: true, local: true });
      return false;
    }
    if (e instanceof RealtimeError) {
      if (e.local && e.code === Code.BadFrame) {
        this.finish({ code: Code.Unavailable, reason: e.message, transportFailure: true, local: true });
        return false;
      }
      if (endsSession(e.code)) {
        this.finish({ code: e.code, reason: e.message, retryAfterMs: e.retryAfterMs, transportFailure: false, local: e.local });
        return false;
      }
      this.host.log.warn('request failed; retrying', { code: e.codeName, retryAfterMs: e.retryAfterMs });
      return true;
    }
    this.finish({ code: Code.Internal, reason: String(e), transportFailure: false, local: true });
    return false;
  }

  /** Each HTTP request carries the current token, so nothing is sent. */
  reauth(): Promise<void> {
    return Promise.resolve();
  }

  close(code: number, reason: string): void {
    this.finish({ code, reason, transportFailure: false, local: true });
  }

  private finish(info: CloseInfo): void {
    if (this.ended) return;
    this.ended = true;
    this.endController.abort();
    this.pollAbort?.abort();
    this.wake?.();
    this.publishQ.length = 0;
    this.resolveClosed(info);
  }
}
