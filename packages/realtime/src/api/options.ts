import {
  type EngineConfig,
  type FetchLike,
  type RequestTransport,
  type StreamTransport,
  type TokenSource,
  type TransportKind,
  type WebSocketConstructor,
  type Store,
  type StoreCipher,
  authUrlProvider,
  memoryStore,
  publishableKeyProvider,
} from '../engine';
import { Code } from '../shared/codes';
import { RealtimeError } from '../shared/errors';
import { type Logger, silentLogger } from '../shared/logger';
import { VERSION } from './version';

export interface RealtimeOptions {
  /**
   * Base URL of the node, e.g. `https://realtime.folkways.net`. Gives
   * `wss://realtime.folkways.net/v1/ws` and `https://realtime.folkways.net/v1/{publish,poll}`.
   */
  url?: string;
  /** Explicit endpoints; each overrides what `url` gives. */
  endpoints?: { websocket?: string; http?: string };
  /**
   * A token, or a function that fetches one; called again with
   * `{ reason: 'expiring' | 'rejected' }` to refresh. Give this or `authUrl`.
   */
  token?: TokenSource;
  /**
   * Shorthand for a token provider: your backend's endpoint that signs a
   * short-lived token with the segment's signing key. POSTed `{ reason }`;
   * answers `{ token }` JSON or the token as text.
   */
  authUrl?: string;
  /**
   * A publishable key for read-only apps without a backend: the
   * client trades it at the node (`POST /v1/token`) for anonymous tokens that
   * may only subscribe and read history. Give this, `token` or `authUrl`.
   */
  publishableKey?: string;
  /** Extra headers for `authUrl` (e.g. your app's session), or a function returning them. */
  authHeaders?: Record<string, string> | (() => Record<string, string> | Promise<Record<string, string>>);
  /** Transports in order of preference. Default `['websocket', 'http']`. */
  transports?: TransportKind[];
  /** Sent in `Hello.client` for troubleshooting. Default `folkways-js/<version>`. */
  clientName?: string;
  /** Sent in `Hello.device`, e.g. `ios` or `web-chrome`. Descriptive only; never used for authorization. */
  device?: string;
  /** `connect()` rejects with `Timeout` after this long (the client keeps trying). Default 15 000; 0 waits forever. */
  connectTimeoutMs?: number;
  /** One attempt: socket open + `Welcome`. Default 10 000. */
  openTimeoutMs?: number;
  /** Subscribe, unsubscribe and reauth replies. Default 10 000. */
  requestTimeoutMs?: number;
  /** Whole life of a publish, retries and time held by a `Flow` pause included. Default 30 000. */
  publishTimeoutMs?: number;
  /**
   * Retries of `QuotaExceeded`/`Internal`/`Overloaded` publishes. Default 3.
   * `RateLimited` is resent after the node's `retry_after_ms` (plus jitter)
   * until `publishTimeoutMs`, without counting here: nothing was done.
   */
  publishRetries?: number;
  /** Reconnect policy, or `false` to give up on the first disconnect. */
  reconnect?: Partial<{ initialDelayMs: number; maxDelayMs: number; maxAttempts: number }> | false;
  /** Keep the latest WebSocket resume credential in memory. Default true. */
  sessionResume?: boolean;
  /** Reuse TLS sessions for the same hostname with the Node WebSocket transport. Default true. */
  tlsSessionReuse?: boolean;
  /** Send a liveness probe after this much inbound silence. Default 15 000 ms. */
  pingIntervalMs?: number;
  /** Unanswered probes before reconnecting. Default 2. */
  maxMissedPongs?: number;
  /** WebSocket failures (before any session opened) before falling back to HTTP. Default 2. */
  fallbackAfterFailures?: number;
  /** After this long of failed reconnecting the state becomes `offline` and publishes stop waiting. Default 120 000. */
  offlineAfterMs?: number;
  /** While on HTTP after a fallback, try WebSocket again this often (ms); 0 never. Default 300 000. */
  webSocketRetryMs?: number;
  /** Time to wait for each client probe. Default 5 000 ms. */
  pongTimeoutMs?: number;
  /** How often processed cursors are hinted to the node; 0 disables. Default 5 000. */
  cursorAckIntervalMs?: number;
  /**
   * Publishes kept while offline (default `{ maxSize: 1000 }`), or `false` to
   * reject them. `maxSize` also bounds publishes held while the node has
   * publishing paused (`connection.flow`); more fail with `QueueFull`, and
   * with `false` every publish made during a pause does.
   */
  offlineQueue?: { maxSize?: number } | false;
  /** Total queued, retrying and in-flight publishes. Defaults: 1,000 and 16 MiB estimated retained bytes. Acknowledged publishes reject with QueueFull; signals may be dropped. */
  pendingPublishes?: { maxCount?: number; maxBytes?: number };
  /** Local queue and current-state limits. Increase state limits for large presence or KV views. */
  inbound?: { perTopicCount?: number; perTopicBytes?: number; maxCount?: number; maxBytes?: number; stateCount?: number; stateBytes?: number };
  /**
   * The local store: cursors and, with a persistent adapter, an outbox
   * that lets sends survive reloads and short outages and a cache of recent
   * messages and values. Default
   * `memoryStore()`; persistent adapters are opt-in entry points. Data is
   * kept per segment and identity.
   */
  store?: Store;
  /**
   * Outbox tuning. `maxAgeMs` (default 600 000, the node's idempotency window): older entries fail instead of being resent.
   *
   * `recoverable: true` makes every `stream` publish recoverable; it needs a
   * persistent `store` and a signed-in identity. A publish is then saved
   * before it is sent, and fails with `StoreFailed`, unsent, if it can't be,
   * or if the browser can't tell which tab owns the copies (it needs Web
   * Locks: HTTPS or localhost). The copy stays until the node confirms a
   * `committed` event, and is sent again after a reload, before anything new.
   * A node that only answers `accepted` is asked again, under the same key,
   * if it may have crashed before it wrote the event. `publishTimeoutMs` and `publishRetries` don't end it: the promise
   * settles when the outcome is known or `maxAgeMs` is over. What can't be
   * settled safely is kept in `client.unresolvedPublishes` for the app.
   */
  outbox?: { maxAgeMs?: number; recoverable?: boolean };
  /** Encrypts payloads written to a persistent store. */
  cipher?: StoreCipher;
  /**
   * With a persistent store, recent stream events and kv values are cached
   * so a reload renders at once (marked `fromCache`). Defaults
   * `{ messagesPerTopic: 100, maxBytes: 5 MB }`; `false` turns it off.
   */
  cache?: { messagesPerTopic?: number; maxBytes?: number } | false;
  /** Fallback signal lifetime in ms when server expiry metadata is absent. Default 5 000; 0 disables legacy retained signal state. */
  signalTtlMs?: number;
  /** HTTP long-poll tuning. */
  longPoll?: Partial<{ waitMs: number; maxEvents: number; emptyStateRecheckMs: number }>;
  /** WebSocket constructor, for runtimes without a global one (e.g. the `ws` package on Node 20). */
  webSocket?: WebSocketConstructor;
  /** fetch implementation, for runtimes without a global one. */
  fetch?: FetchLike;
  /** Diagnostics. Default silent; try `consoleLogger('debug')`. */
  logger?: Logger;
  /** Advanced: replace the transports (tests, custom runtimes). */
  transportOverrides?: { stream?: StreamTransport; request?: RequestTransport };
}

/** How long the node recognises a repeated idempotency key. */
const IDEMPOTENCY_WINDOW_MS = 600_000;

export interface ResolvedOptions {
  engine: EngineConfig;
  connectTimeoutMs: number;
  signalTtlMs: number;
}

function invalid(message: string): RealtimeError {
  return new RealtimeError(Code.InvalidArgument, { message, local: true });
}

/** Derives the WebSocket and HTTP endpoints from a base URL. */
export function endpointsFromUrl(url: string): { websocket: string; http: string } {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw invalid(`url "${url}" is not a valid URL`);
  }
  const secure = u.protocol === 'https:' || u.protocol === 'wss:';
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(u.protocol)) {
    throw invalid(`url must be http(s) or ws(s), got ${u.protocol}`);
  }
  let base = u.pathname.replace(/\/+$/, '');
  if (base.endsWith('/v1/ws')) base = base.slice(0, -'/v1/ws'.length);
  const host = u.host;
  return {
    websocket: `${secure ? 'wss' : 'ws'}://${host}${base}/v1/ws`,
    http: `${secure ? 'https' : 'http'}://${host}${base}`,
  };
}

const positive = (v: number | undefined, d: number, name: string): number => {
  if (v === undefined) return d;
  if (typeof v !== 'number' || !(v >= 0)) throw invalid(`${name} must be a non-negative number`);
  return v;
};

const budget = (v: number | undefined, d: number, name: string): number => {
  const n = v ?? d;
  if (!Number.isSafeInteger(n) || n < 1) throw invalid(`${name} must be a positive safe integer`);
  return n;
};

export function resolveOptions(o: RealtimeOptions): ResolvedOptions {
  if (!o) throw invalid('options are required');
  const fromUrl = o.url ? endpointsFromUrl(o.url) : {};
  const endpoints = { ...fromUrl, ...(o.endpoints ?? {}) };
  if (!endpoints.websocket && !endpoints.http) throw invalid('give options.url or options.endpoints');
  const sources = [o.token, o.authUrl, o.publishableKey].filter((s) => s !== undefined).length;
  if (sources > 1) throw invalid('give one of options.token, options.authUrl or options.publishableKey');
  let token: TokenSource;
  if (o.token !== undefined) {
    if (typeof o.token !== 'string' && typeof o.token !== 'function') {
      throw invalid('options.token must be a token string or a function returning one');
    }
    if (typeof o.token === 'string' && o.token.length === 0) throw invalid('options.token is empty');
    token = o.token;
  } else if (typeof o.authUrl === 'string' && o.authUrl.length > 0) {
    token = authUrlProvider(o.authUrl, o.authHeaders, o.fetch);
  } else if (o.publishableKey !== undefined) {
    if (typeof o.publishableKey !== 'string' || !o.publishableKey.startsWith('rte_pk_')) {
      throw invalid(
        typeof o.publishableKey === 'string' && o.publishableKey.startsWith('rte_sk_')
          ? 'secret API keys no longer exist and never belong in an app; sign tokens on your server and use authUrl'
          : 'options.publishableKey must be a publishable key',
      );
    }
    if (!endpoints.http) throw invalid('options.publishableKey needs the node\'s HTTP endpoint (options.url or endpoints.http)');
    token = publishableKeyProvider(endpoints.http, o.publishableKey, o.fetch);
  } else {
    throw invalid('give options.token (a token or a provider), options.authUrl or options.publishableKey');
  }
  const transports = o.transports ?? ['websocket', 'http'];
  if (transports.length === 0 || transports.some((t) => t !== 'websocket' && t !== 'http')) {
    throw invalid('options.transports must list "websocket" and/or "http"');
  }
  const rc = o.reconnect;
  const reconnect =
    rc === false
      ? (false as const)
      : {
          initialDelayMs: positive(rc?.initialDelayMs, 1_000, 'reconnect.initialDelayMs'),
          maxDelayMs: positive(rc?.maxDelayMs, 30_000, 'reconnect.maxDelayMs'),
          maxAttempts: positive(rc?.maxAttempts, Number.POSITIVE_INFINITY, 'reconnect.maxAttempts'),
        };
  const signalTtlMs = positive(o.signalTtlMs, 5_000, 'signalTtlMs');
  if (!Number.isFinite(signalTtlMs)) throw invalid('signalTtlMs must be finite');
  const recoverable = o.outbox?.recoverable ?? false;
  if (recoverable && !o.store?.persistent) throw invalid('outbox.recoverable needs a persistent options.store');
  const outboxMaxAgeMs = positive(o.outbox?.maxAgeMs, IDEMPOTENCY_WINDOW_MS, 'outbox.maxAgeMs');
  if (recoverable && (outboxMaxAgeMs > IDEMPOTENCY_WINDOW_MS || outboxMaxAgeMs === 0)) {
    throw invalid(`with outbox.recoverable, outbox.maxAgeMs must be between 1 and ${IDEMPOTENCY_WINDOW_MS}, the node's idempotency window`);
  }
  const engine: EngineConfig = {
    endpoints,
    token,
    transports,
    clientName: o.clientName ?? `folkways-js/${VERSION}`,
    device: o.device,
    openTimeoutMs: positive(o.openTimeoutMs, 10_000, 'openTimeoutMs'),
    requestTimeoutMs: positive(o.requestTimeoutMs, 10_000, 'requestTimeoutMs'),
    publishTimeoutMs: positive(o.publishTimeoutMs, 30_000, 'publishTimeoutMs'),
    publishRetries: positive(o.publishRetries, 3, 'publishRetries'),
    reconnect,
    fallbackAfterFailures: positive(o.fallbackAfterFailures, 2, 'fallbackAfterFailures'),
    offlineAfterMs: positive(o.offlineAfterMs, 120_000, 'offlineAfterMs'),
    webSocketRetryMs: positive(o.webSocketRetryMs, 300_000, 'webSocketRetryMs'),
    sessionResume: o.sessionResume ?? true,
    tlsSessionReuse: o.tlsSessionReuse ?? true,
    pingIntervalMs: budget(o.pingIntervalMs, 15_000, 'pingIntervalMs'),
    maxMissedPongs: budget(o.maxMissedPongs, 2, 'maxMissedPongs'),
    pongTimeoutMs: positive(o.pongTimeoutMs, 5_000, 'pongTimeoutMs'),
    cursorAckIntervalMs: positive(o.cursorAckIntervalMs, 5_000, 'cursorAckIntervalMs'),
    signalTtlMs,
    offlineQueueMax: o.offlineQueue === false ? 0 : positive(o.offlineQueue?.maxSize, 1_000, 'offlineQueue.maxSize'),
    pendingPublishMax: budget(o.pendingPublishes?.maxCount, 1_000, 'pendingPublishes.maxCount'),
    pendingPublishBytes: budget(o.pendingPublishes?.maxBytes, 8 * 1024 * 1024, 'pendingPublishes.maxBytes'),
    inbound: {
      perTopicCount: budget(o.inbound?.perTopicCount, 4096, 'inbound.perTopicCount'),
      perTopicBytes: budget(o.inbound?.perTopicBytes, 4 * 1024 * 1024, 'inbound.perTopicBytes'),
      maxCount: budget(o.inbound?.maxCount, 65536, 'inbound.maxCount'),
      maxBytes: budget(o.inbound?.maxBytes, 32 * 1024 * 1024, 'inbound.maxBytes'),
      stateCount: budget(o.inbound?.stateCount, 65536, 'inbound.stateCount'),
      stateBytes: budget(o.inbound?.stateBytes, 32 * 1024 * 1024, 'inbound.stateBytes'),
    },
    store: o.store ?? memoryStore(),
    outboxMaxAgeMs,
    recoverable,
    cipher: o.cipher,
    cache:
      o.cache === false
        ? false
        : {
            messagesPerTopic: positive(o.cache?.messagesPerTopic, 100, 'cache.messagesPerTopic'),
            maxBytes: positive(o.cache?.maxBytes, 2 * 1024 * 1024, 'cache.maxBytes'),
          },
    longPoll: {
      waitMs: positive(o.longPoll?.waitMs, 25_000, 'longPoll.waitMs'),
      maxEvents: positive(o.longPoll?.maxEvents, 100, 'longPoll.maxEvents'),
      emptyStateRecheckMs: positive(o.longPoll?.emptyStateRecheckMs, 2_000, 'longPoll.emptyStateRecheckMs'),
    },
    webSocket: o.webSocket,
    fetch: o.fetch,
    streamTransport: o.transportOverrides?.stream,
    requestTransport: o.transportOverrides?.request,
    logger: o.logger ?? silentLogger,
  };
  return {
    engine,
    connectTimeoutMs: positive(o.connectTimeoutMs, 15_000, 'connectTimeoutMs'),
    signalTtlMs,
  };
}
