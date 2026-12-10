import { type StreamCloseEvent, type StreamConnection, type StreamTransport, TransportError } from './types';

/**
 * An event handler declared with method syntax, so its parameter is checked
 * bivariantly: implementations whose handlers take a narrower event (`ws`'s
 * `Event`, the DOM's `MessageEvent`) still fit.
 */
type Handler<E> = { handle(ev: E): void }['handle'];

/** The subset of the WebSocket API the transport uses (browser, Node 22+, `ws`, React Native). */
export interface WebSocketLike {
  binaryType: string;
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: ArrayBufferView | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  onopen: Handler<unknown> | null;
  onmessage: Handler<{ data: unknown }> | null;
  onerror: Handler<unknown> | null;
  onclose: Handler<{ code?: number; reason?: string; wasClean?: boolean }> | null;
}

export type WebSocketConstructor = new (url: string) => WebSocketLike;

interface TlsSocketLike {
  on(event: 'session', listener: (ticket: Uint8Array) => void): void;
}

interface ClientRequestLike {
  once(event: 'socket', listener: (socket: TlsSocketLike) => void): void;
  end(): void;
}

type NodeWebSocketConstructor = new (
  url: string,
  options?: {
    agent?: false;
    session?: Uint8Array;
    finishRequest?: (request: ClientRequestLike) => void;
  },
) => WebSocketLike;

declare const __FOLKWAYS_NODE_TLS__: boolean | undefined;
const NODE_TLS_ENABLED = typeof __FOLKWAYS_NODE_TLS__ === 'undefined' || __FOLKWAYS_NODE_TLS__;

const OPEN = 1;

function isNode(): boolean {
  return typeof window === 'undefined' &&
    (globalThis as { process?: { release?: { name?: string } } }).process?.release?.name === 'node';
}

function toBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  // `ws` delivers a list of Buffers when a message arrives in fragments.
  if (Array.isArray(data) && data.every((d) => ArrayBuffer.isView(d))) {
    const parts = data as ArrayBufferView[];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) {
      out.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at);
      at += p.byteLength;
    }
    return out;
  }
  return undefined;
}

class WsConnection implements StreamConnection {
  onPacket: (packet: Uint8Array) => void = () => {};
  onProtocolError: (message: string) => void = () => {};
  onClose: (e: StreamCloseEvent) => void = () => {};
  private closed = false;

  constructor(private readonly ws: WebSocketLike) {
    ws.onmessage = (ev) => {
      if (this.closed) return;
      const bytes = toBytes(ev.data);
      if (bytes) this.onPacket(bytes);
      else this.onProtocolError('received a non-binary WebSocket message');
    };
    ws.onerror = () => {
      // Followed by onclose, which reports the end of the connection.
    };
    ws.onclose = (ev) => this.finish({ code: ev.code ?? 1006, reason: ev.reason ?? '', wasClean: ev.wasClean ?? false });
  }

  get bufferedAmount(): number {
    return this.ws.bufferedAmount ?? 0;
  }

  send(packet: Uint8Array): void {
    if (this.closed || this.ws.readyState !== OPEN) return;
    this.ws.send(packet);
  }

  close(code = 1000, reason = ''): void {
    if (this.closed) return;
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.close();
    }
    // Do not wait for the close handshake: report the end now.
    this.finish({ code, reason, wasClean: true });
  }

  private finish(e: StreamCloseEvent): void {
    if (this.closed) return;
    this.closed = true;
    this.ws.onmessage = null;
    this.ws.onclose = null;
    this.ws.onerror = null;
    this.onClose(e);
  }
}

/** WebSocket transport: one Folkways packet per binary message. */
export class WebSocketTransport implements StreamTransport {
  readonly kind = 'websocket' as const;
  #tlsSessions = new Map<string, Uint8Array>();

  constructor(private readonly impl?: WebSocketConstructor, private readonly tlsSessionReuse = true) {}

  available(): boolean {
    return !!this.impl || typeof globalThis.WebSocket === 'function';
  }

  private create(Ctor: WebSocketConstructor, url: string): WebSocketLike {
    if (!NODE_TLS_ENABLED || !isNode() || !url.startsWith('wss:') || !Ctor.prototype || !('terminate' in Ctor.prototype)) return new Ctor(url);
    const Ws = Ctor as NodeWebSocketConstructor;
    // Own the cache per transport. The global HTTPS agent would otherwise keep its own tickets.
    if (!this.tlsSessionReuse) return new Ws(url, { agent: false });
    const { hostname } = new URL(url);
    const options = {
      agent: false as const,
      session: this.#tlsSessions.get(hostname),
      finishRequest: (request: ClientRequestLike) => {
        request.once('socket', (socket: TlsSocketLike) => {
          socket.on('session', (ticket: Uint8Array) => this.#tlsSessions.set(hostname, ticket));
        });
        request.end();
      },
    };
    return new Ws(url, options);
  }

  async connect(url: string, signal?: AbortSignal): Promise<StreamConnection> {
    const Ctor = this.impl ?? globalThis.WebSocket;
    if (!Ctor) return Promise.reject(new TransportError('no WebSocket implementation in this runtime'));
    return new Promise<StreamConnection>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new TransportError('connect aborted', true));
        return;
      }
      let ws: WebSocketLike;
      try {
        ws = this.create(Ctor, url);
      } catch (e) {
        reject(new TransportError(`cannot open ${url}`, false, e));
        return;
      }
      ws.binaryType = 'arraybuffer';
      const onAbort = () => {
        cleanup();
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new TransportError('connect aborted', true));
      };
      const cleanup = () => {
        signal?.removeEventListener('abort', onAbort);
        ws.onopen = null;
        ws.onclose = null;
        ws.onerror = null;
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      ws.onopen = () => {
        cleanup();
        resolve(new WsConnection(ws));
      };
      ws.onerror = () => {
        // onclose follows with the details.
      };
      ws.onclose = (ev) => {
        cleanup();
        reject(new TransportError(`WebSocket closed before opening (code ${ev.code ?? 1006})`));
      };
    });
  }
}
