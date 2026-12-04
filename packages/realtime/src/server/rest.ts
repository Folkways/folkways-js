import { deliveryCode, encodePayload } from '../api/message';
import { toReceipt } from '../api/topic';
import type { ContentTypeName, Delivery, Permission, PublishReceipt } from '../api/types';
import { Code } from '../shared/codes';
import { RealtimeError } from '../shared/errors';
import { eventNameError } from '../shared/event-name';
import { parse128, random128 } from '../shared/random';
import { assertServerPublishTopic } from '../shared/topic';
import { AckMode, type FetchLike, HttpTransport, type PublishBody, decodeServerPacket, encodeClientPacket } from '../transport';
import { type Signer, type SigningKey, importSigner, signJwt } from './sign';
import { createMembersApi, type MembersApi } from './members';
import { httpStatusOf, requestJson } from './json';
import { createDmApi, type DmApi } from './dm';
import { validIdentity } from './identity';

export interface RestOptions {
  /** Base URL of the node's HTTP port, e.g. `https://realtime.folkways.net`. */
  url: string;
  /** The segment's id (a UUID, from the dashboard). Every token names it. */
  segment: string;
  /** One of the segment's signing keys, with its private half. Tokens are signed here, never by the node. */
  signingKey: SigningKey;
  /** Identity this server publishes as. Default `server`. */
  identity?: string;
  /** Rights of this server's own token, used by publishing and service APIs. Default: publish on every topic. */
  capabilities?: readonly Permission[];
  /** fetch implementation, for runtimes without a global one. */
  fetch?: FetchLike;
  /** Request timeout (ms). Default 10 000. */
  timeoutMs?: number;
}

export interface CreateTokenOptions {
  /** Who the token is for. Required unless `kind` is `anonymous`. */
  identity?: string;
  /** Default `user`. */
  kind?: 'user' | 'agent' | 'service' | 'anonymous';
  /** Rights for the token. Default: none, so the token can only connect. */
  capabilities?: readonly Permission[];
  /** Lifetime (ms). Default 600 000; at most 15 minutes, the longest the node accepts. */
  ttlMs?: number;
}

export interface IssuedToken {
  readonly token: string;
  /** Unique token identifier (JWT jti), for explicit revocation before expiry. */
  readonly jti: string;
  readonly expiresAt: number;
  readonly identity: string | null;
  readonly kind: string;
  readonly capabilities: readonly Permission[];
}

export interface RestPublishOptions {
  delivery?: Delivery;
  key?: string;
  ttlMs?: number;
  remove?: boolean;
  headers?: Record<string, string>;
  contentType?: ContentTypeName | number;
  idempotencyKey?: string;
}

/** Refresh the server's own token this long before it expires. */
const REFRESH_LEAD_MS = 60_000;
const DEFAULT_TTL_MS = 600_000;
/** The longest token lifetime the node accepts. */
const MAX_TTL_MS = 900_000;
/** The longest `sub` the node accepts, in UTF-8 bytes. */
const MAX_IDENTITY_BYTES = 256;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SERVER_RIGHTS: readonly Permission[] = [{ topics: '>', ops: ['publish'] }];

const invalid = (message: string) => new RealtimeError(Code.InvalidArgument, { message, local: true });

function isBrowser(): boolean {
  const g = globalThis as { window?: unknown; document?: unknown };
  return typeof g.window !== 'undefined' && typeof g.document !== 'undefined';
}

/**
 * The backend side of Folkways: signs short-lived tokens for your users with
 * one of the segment's signing keys, and publishes over HTTP without keeping
 * a connection. Signing happens in process; minting a token makes no network
 * call. There are no secret API keys.
 *
 *   import { Folkways } from '@folkwaysio/realtime/server';
 *   const folkways = new Folkways.Rest({
 *     url: 'https://realtime.folkways.net',
 *     segment: process.env.FOLKWAYS_SEGMENT_ID!,
 *     signingKey: { kid: 'backend-2026-10', privateKey: process.env.FOLKWAYS_PRIVATE_KEY! },
 *   });
 *   const { token } = await folkways.createToken({ identity: 'user:42', capabilities: [{ topics: 'chat/*', ops: ['subscribe', 'publish'] }] });
 *
 */
export class Rest {
  /** Manage members of topics configured with access: members. */
  readonly members: MembersApi;
  /** Open direct or group message rooms and invite their members. */
  readonly dm: DmApi;
  private readonly http: HttpTransport;
  private readonly base: string;
  private signer?: Promise<Signer>;
  private own?: { token: string; jti: string; expiresAt: number };
  private ownInflight?: Promise<string>;
  private revoked?: RealtimeError;

  constructor(private readonly opts: RestOptions) {
    if (!opts) throw invalid('Rest needs options');
    if ((opts as { apiKey?: unknown }).apiKey !== undefined) {
      throw invalid('apiKey was removed: secret API keys no longer exist. Pass segment and signingKey: { kid, privateKey } instead');
    }
    if (isBrowser()) {
      throw invalid('Rest signs tokens with a private key and must never run in a browser; mint tokens on your server and use authUrl in the client');
    }
    if (typeof opts.url !== 'string' || !/^https?:\/\//.test(opts.url)) {
      throw invalid('Rest needs the node\'s HTTP url (http:// or https://)');
    }
    if (typeof opts.segment !== 'string' || !UUID.test(opts.segment)) throw invalid('Rest needs the segment id (a UUID)');
    const key = opts.signingKey;
    if (!key || typeof key.kid !== 'string' || key.kid.length === 0) throw invalid('Rest needs signingKey.kid');
    const isJwk = typeof key.privateKey === 'object' && key.privateKey !== null;
    if (!isJwk && (typeof key.privateKey !== 'string' || key.privateKey.trim().length === 0)) throw invalid('Rest needs signingKey.privateKey');
    if (typeof key.privateKey === 'string' && key.privateKey.trim().startsWith('rte_')) {
      throw invalid('signingKey.privateKey is an API key; give the private key of a signing key');
    }
    this.base = opts.url.replace(/\/+$/, '');
    this.http = new HttpTransport(opts.fetch);
    this.members = createMembersApi((path, body, status, topic) => this.json(path, body, status, topic));
    this.dm = createDmApi((path, body) => this.json(path, body, 200));
  }

  /** Signs a short-lived token for one identity, in process. */
  async createToken(req: CreateTokenOptions = {}): Promise<IssuedToken> {
    const kind = req.kind ?? 'user';
    let identity: string | null = null;
    if (kind === 'anonymous') {
      if (req.identity !== undefined) throw invalid('an anonymous token has no identity');
    } else {
      const sub = req.identity;
      if (typeof sub !== 'string' || sub.length === 0) throw invalid('identity is required unless kind is anonymous');
      if (new TextEncoder().encode(sub).length > MAX_IDENTITY_BYTES) throw invalid(`identity is longer than ${MAX_IDENTITY_BYTES} bytes`);
      if (sub.startsWith('anon:')) throw invalid('identity must not start with anon:, which the node reserves');
      identity = sub;
    }
    const capabilities = req.capabilities ?? [];
    for (const c of capabilities) {
      if (!c || typeof c.topics !== 'string' || c.topics.length === 0 || !Array.isArray(c.ops) || c.ops.length === 0) {
        throw invalid('every capability needs topics and at least one op');
      }
    }
    const ttlMs = Math.min(Math.max(req.ttlMs ?? DEFAULT_TTL_MS, 1_000), MAX_TTL_MS);
    const now = Math.floor(Date.now() / 1000);
    const exp = now + Math.ceil(ttlMs / 1000);
    const jti = crypto.randomUUID();
    const claims: Record<string, unknown> = {
      seg: this.opts.segment,
      ...(identity !== null ? { sub: identity } : {}),
      kind,
      cap: capabilities.map((c) => ({ topic: c.topics, ops: [...c.ops] })),
      iat: now,
      exp,
      jti,
    };
    const token = await signJwt(await this.signerFor(), claims);
    return Object.freeze({ token, jti, expiresAt: exp * 1000, identity, kind, capabilities: capabilities.map((c) => ({ topics: c.topics, ops: [...c.ops] })) });
  }

  /**
   * Disconnect this identity's WebSocket connections on the node that
   * handles the request. Connections on other nodes are not affected.
   * Requires publish on its personal topic. Does not invalidate its tokens:
   * the identity can reconnect with any token it still holds.
   */
  async kick(identity: string): Promise<void> {
    if (!validIdentity(identity)) throw invalid('identity must be a non-anonymous topic level of at most 245 bytes');
    await this.json('/v1/kick', { identity }, 204);
  }

  /**
   * Revoke one JWT by its jti, not the token itself. Requires publish on all
   * personal topics. The revocation applies only on the node that handles the
   * request: that node refuses the token and closes the connections holding
   * it, while other nodes still accept it. It is kept in that node's memory
   * and is lost when the node restarts.
   */
  async revoke(jti: string): Promise<void> {
    if (typeof jti !== 'string' || jti.length === 0 || new TextEncoder().encode(jti).length > 256) {
      throw invalid('jti must be 1 to 256 UTF-8 bytes');
    }
    await this.json('/v1/revoke', { jti }, 204);
    // If this instance revoked its own cached service credential, do not
    // silently mint another one when its normal refresh time arrives.
    if (this.own?.jti === jti) {
      this.revoked = new RealtimeError(Code.AuthRevoked, { message: 'service credential revoked' });
      this.own = undefined;
    }
  }

  /** Publishes over HTTP, including authorized personal topics (`$user/{identity}`). A revoked service credential disables authenticated requests on this instance; create a new instance explicitly to resume. Retries with the same key are deduplicated within the retained idempotency window. */
  async publish(topic: string, event: string, data: unknown, opts: RestPublishOptions = {}): Promise<PublishReceipt> {
    assertServerPublishTopic(topic);
    const nameError = eventNameError(event);
    if (nameError) throw new RealtimeError(Code.InvalidArgument, { message: nameError, topic, local: true });
    const delivery = opts.delivery ?? 'stream';
    if (delivery === 'signal') throw new RealtimeError(Code.InvalidArgument, { message: 'signals are for live clients; publish stream or kv events from a server', topic, local: true });
    if (topic.startsWith('$user/') && delivery !== 'stream') {
      throw new RealtimeError(Code.InvalidArgument, { message: 'personal topics ($user/…) carry stream events only', topic, local: true });
    }
    const idempotencyKey = opts.idempotencyKey !== undefined ? parse128(opts.idempotencyKey) : random128();
    if (!idempotencyKey) throw new RealtimeError(Code.InvalidArgument, { message: 'idempotencyKey must be 32 hex digits or a UUID', topic, local: true });
    const { payload, contentType } = opts.remove ? { payload: new Uint8Array(0), contentType: 0 } : encodePayload(data, opts.contentType);
    const body: PublishBody = {
      topic: { name: topic },
      name: event,
      payload,
      contentType: contentType || undefined,
      delivery: deliveryCode(delivery),
      ack: AckMode.Accepted,
      idempotencyKey,
      key: opts.key,
      tombstone: opts.remove || undefined,
      ttlMs: opts.ttlMs,
      clientTsMs: Date.now(),
      headers: opts.headers ? Object.entries(opts.headers) : undefined,
    };
    const packet = encodeClientPacket([{ corr: 1n, msg: { type: 'publish', publish: body } }]);
    let token = await this.ownToken();
    let reply = await this.withTimeout((signal) => this.http.request(this.base, '/v1/publish', token, packet, signal));
    let frames = reply.packets.flatMap((p) => decodeServerPacket(p));
    this.checkRevocation(frames);
    if (reply.status === 401) {
      this.forgetOwn(token);
      token = await this.ownToken();
      reply = await this.withTimeout((signal) => this.http.request(this.base, '/v1/publish', token, packet, signal));
      frames = reply.packets.flatMap((p) => decodeServerPacket(p));
      this.checkRevocation(frames);
      // The replacement was refused too: do not start the next call with it.
      if (reply.status === 401) this.forgetOwn(token);
    }
    for (const { msg } of frames) {
      if (msg.type === 'pubAck') return toReceipt(topic, delivery, msg);
      if (msg.type === 'opError') throw new RealtimeError(msg.code, { message: msg.message, retryAfterMs: msg.retryAfterMs, topic });
      if (msg.type === 'close') throw new RealtimeError(msg.code, { message: msg.reason, retryAfterMs: msg.retryAfterMs, topic });
    }
    throw new RealtimeError(Code.Unavailable, { message: `HTTP ${reply.status} without a receipt`, topic, retryAfterMs: reply.retryAfterMs });
  }

  /**
   * Service JSON operations share the same credential cache, refresh policy
   * and revocation latch as publish. A 401 other than `AuthRevoked` is
   * answered before the service changes anything, so it is refreshed and
   * sent once more; every other failure is returned as it is, because it may
   * follow a partially applied mutation.
   */
  private async json(path: string, body: object, status: 200 | 204, topic?: string): Promise<unknown> {
    const token = await this.ownToken();
    try {
      return await this.jsonOnce(path, body, status, topic, token);
    } catch (err) {
      if (!(err instanceof RealtimeError) || err.code === Code.AuthRevoked || httpStatusOf(err) !== 401) throw err;
    }
    return this.jsonOnce(path, body, status, topic, await this.ownToken());
  }

  private async jsonOnce(path: string, body: object, status: 200 | 204, topic: string | undefined, token: string): Promise<unknown> {
    try {
      return await this.withTimeout((signal) => requestJson(this.opts.fetch, this.base, path, token, body, status, signal, topic));
    } catch (err) {
      if (err instanceof RealtimeError && err.code === Code.AuthRevoked) {
        this.revoked = err;
        this.own = undefined;
      } else if (httpStatusOf(err) === 401) {
        // Any refused credential, the replacement included, is never reused.
        this.forgetOwn(token);
      }
      throw err;
    }
  }

  /**
   * Drops the cached service token if it is still `rejected`. Concurrent
   * requests refused with the same token must not discard the one another
   * request already minted to replace it.
   */
  private forgetOwn(rejected: string): void {
    if (this.own?.token === rejected) this.own = undefined;
  }

  private checkRevocation(frames: ReturnType<typeof decodeServerPacket>): void {
    for (const { msg } of frames) {
      if ((msg.type === 'close' || msg.type === 'opError') && msg.code === Code.AuthRevoked) {
        this.revoked = new RealtimeError(msg.code, { message: msg.type === 'close' ? msg.reason : msg.message, retryAfterMs: msg.retryAfterMs });
        this.own = undefined;
        throw this.revoked;
      }
    }
    if (this.revoked) throw this.revoked;
  }

  /** This server's own service token, signed here and cached until shortly before it expires. */
  private async ownToken(): Promise<string> {
    if (this.revoked) throw this.revoked;
    if (this.own && this.own.expiresAt - Date.now() > REFRESH_LEAD_MS) return this.own.token;
    this.ownInflight ??= this.createToken({ identity: this.opts.identity ?? 'server', kind: 'service', capabilities: this.opts.capabilities ?? SERVER_RIGHTS, ttlMs: MAX_TTL_MS })
      .then((t) => {
        if (this.revoked) throw this.revoked;
        this.own = { token: t.token, jti: t.jti, expiresAt: t.expiresAt };
        return t.token;
      })
      .finally(() => {
        this.ownInflight = undefined;
      });
    const token = await this.ownInflight;
    if (this.revoked) throw this.revoked;
    return token;
  }

  /** The imported signing key; a key that fails to import is retried on the next call. */
  private signerFor(): Promise<Signer> {
    this.signer ??= importSigner(this.opts.signingKey).catch((e: unknown) => {
      this.signer = undefined;
      throw e;
    });
    return this.signer;
  }

  private async withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ac = new AbortController();
    const ms = this.opts.timeoutMs ?? 10_000;
    const timer = setTimeout(() => ac.abort(), ms);
    try {
      return await fn(ac.signal);
    } catch (err) {
      if (err instanceof RealtimeError) throw err;
      throw new RealtimeError(ac.signal.aborted ? Code.Timeout : Code.Unavailable, { message: ac.signal.aborted ? `no answer within ${ms} ms` : 'request failed', local: true, cause: err });
    } finally {
      clearTimeout(timer);
    }
  }
}
