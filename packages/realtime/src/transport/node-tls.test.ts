import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TLSSocket } from 'node:tls';
import { afterAll, beforeAll, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { WebSocketTransport } from './websocket';

let dir: string, key: Buffer, cert: Buffer;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'sdk-tls-'));
  const k = join(dir, 'key.pem'), c = join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', k, '-out', c], { stdio: 'ignore' });
  key = readFileSync(k);
  cert = readFileSync(c);
});
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

it.each(['TLSv1.2', 'TLSv1.3'] as const)('reuses %s tickets only on the same host with reuse enabled', async version => {
  const server = createServer({ key, cert, minVersion: version, maxVersion: version });
  const ws = new WebSocketServer({ server });
  const reused: boolean[] = [];
  ws.on('connection', (connection, request) => {
    reused.push((request.socket as TLSSocket).isSessionReused());
    connection.on('message', data => connection.send(data));
  });
  class TrustedSocket extends WebSocket {
    constructor(url: string, options?: WebSocket.ClientOptions) { super(url, { ...options, ca: cert, family: 4 }); }
  }
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const exchange = async (transport: WebSocketTransport, host: string) => {
    const conn = await transport.connect(`wss://${host}:${port}`);
    const reply = new Promise<void>(resolve => { conn.onPacket = () => resolve(); });
    conn.send(Uint8Array.of(1));
    await reply;
    conn.close();
  };
  try {
    const enabled = new WebSocketTransport(TrustedSocket);
    await exchange(enabled, 'localhost');
    await exchange(enabled, 'localhost');
    await exchange(enabled, '127.0.0.1');
    const disabled = new WebSocketTransport(TrustedSocket, false);
    await exchange(disabled, 'localhost');
    await exchange(disabled, 'localhost');
    expect(reused).toEqual([false, true, false, false, false]);
  } finally {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
