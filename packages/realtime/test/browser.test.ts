/**
 * Recoverable publishes in real browsers: several tabs of one origin share
 * IndexedDB and Web Locks, which no stand-in shows faithfully. Needs a
 * browser and its WebDriver:
 *
 *   pnpm build && FOLKWAYS_BROWSER=chrome FOLKWAYS_WEBDRIVER=/path/to/chromedriver pnpm exec vitest run test/browser.test.ts
 *
 * `FOLKWAYS_BROWSER=firefox` takes a geckodriver.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';

import { AckMode, DEFAULT_LIMITS, type PublishBody, type ServerFrame } from '../src/transport/wire/model';
import { decodeClientPacket, encodeServerPacket } from './support/server-codec';
import { DEV_SEGMENT, mintToken } from './support/token';
import { Browser } from './support/webdriver';

const name = process.env.FOLKWAYS_BROWSER as 'chrome' | 'firefox' | undefined;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A node that remembers what it got, per connection, and answers only while `answers`. */
class Node {
  answers = true;
  conns = 0;
  readonly got: { conn: number; i: number; key: string }[] = [];
  private readonly open = new Set<() => void>();

  accept(ws: WebSocket): void {
    const conn = ++this.conns;
    const waiting: (() => void)[] = [];
    const flush = () => {
      if (this.answers) for (const f of waiting.splice(0)) f();
    };
    this.open.add(flush);
    ws.on('close', () => this.open.delete(flush));
    const send = (...frames: ServerFrame[]) => ws.send(encodeServerPacket(frames));
    ws.on('message', (data: Buffer) => {
      for (const { corr, msg } of decodeClientPacket(new Uint8Array(data))) {
        if (msg.type === 'hello') {
          send({ corr, msg: {
            type: 'welcome', protoMinor: 0, server: 'test', serverTimeMs: Date.now(), sessionId: { hi: 1n, lo: BigInt(conn) }, resumed: false, identity: 'alice',
            expiresAtMs: Date.now() + 600_000, limits: { ...DEFAULT_LIMITS, publishPerSec: 0, maxPayloadBytes: 1 << 20, maxFrameBytes: 2 << 20 }, features: ['producer-seq'],
            anonymous: false, segmentId: DEV_SEGMENT, environment: '', capabilities: [],
          } });
        } else if (msg.type === 'ping') send({ corr, msg: { type: 'pong', nonce: msg.nonce, tsMs: Date.now() } });
        else if (msg.type === 'publish') {
          const p: PublishBody = msg.publish;
          const key = `${p.idempotencyKey!.hi}:${p.idempotencyKey!.lo}`;
          const before = this.got.findIndex((g) => g.key === key);
          this.got.push({ conn, i: (JSON.parse(new TextDecoder().decode(p.payload)) as { i: number }).i, key });
          const seq = BigInt(before < 0 ? this.got.length : before + 1);
          waiting.push(() => send({ corr, msg: {
            type: 'pubAck', topicId: 1n, level: AckMode.Committed, cursor: { epoch: 7n, seq }, duplicate: before >= 0, serverTsMs: Date.now(), producerSeq: p.producerSeq,
          } }));
          flush();
        }
      }
    });
  }

  answer(on: boolean): void {
    this.answers = on;
    for (const flush of this.open) flush();
  }
}

/** Runs in the page before each test's own code. */
const SETUP = `
  const { indexedDbStore } = await import('/indexeddb.mjs');
  const store = window.store ??= indexedDbStore('t');
  const saved = async () => (await store.keys('fw/')).filter((k) => k.includes('/p/'));
  const open = (token) => window.client ??= new Folkways.Realtime({
    endpoints: { websocket: location.origin.replace('http', 'ws') }, transports: ['websocket'], token, store, outbox: { recoverable: true },
    publishTimeoutMs: 300000,
  });
  const until = async (fn, seconds = 15) => {
    for (const end = Date.now() + seconds * 1000; Date.now() < end; ) { if (await fn()) return; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error('timed out: ' + fn);
  };
`;

describe.runIf(name)(`recoverable publishes in ${name}`, () => {
  let node = new Node();
  let browser: Browser;
  let driver: ChildProcess;
  let origin: string;
  const page = '<!doctype html><script src="/sdk.js"></script>';
  const server = createServer((q, s) => {
    const file = { '/sdk.js': 'index.global.js', '/indexeddb.mjs': 'stores/indexeddb.mjs' }[q.url!];
    if (!file) return void s.setHeader('content-type', 'text/html').end(page);
    void readFile(new URL(`../dist/${file}`, import.meta.url)).then((b) => s.setHeader('content-type', 'text/javascript').end(b));
  });
  new WebSocketServer({ server }).on('connection', (ws) => node.accept(ws));

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://localhost:${(server.address() as AddressInfo).port}/`;
    const port = 20_000 + Math.floor(Math.random() * 20_000);
    driver = spawn(process.env.FOLKWAYS_WEBDRIVER!, [`--port=${port}`], { stdio: 'inherit' });
    browser = await Browser.start(`http://127.0.0.1:${port}`, name!);
  }, 60_000);

  afterAll(async () => {
    await browser?.quit();
    driver?.kill();
    server.closeAllConnections();
    server.close();
  });

  const tab = () => browser.open(origin);
  const publish = (from: number, n: number) => `
    const c = open(args[0]);
    c.connect().catch(() => {});
    for (let i = ${from}; i < ${from + n}; i++) c.topic('chat/1').publish('message', { i }).catch(() => {});
  `;

  beforeEach(async () => {
    node = new Node();
    const t = await tab();
    await t.run(`${SETUP} await store.clear('');`);
    await t.close();
  });

  it('sends the publishes of an open tab from that tab only, and another takes them over once it is gone', async () => {
    const token = mintToken('alice');
    node.answers = false;
    const a = await tab();
    await a.run(`${SETUP} ${publish(0, 5)} await until(async () => (await saved()).length === 5);`, token);
    const b = await tab();
    await b.run(`${SETUP} ${publish(5, 1)} await until(async () => (await saved()).length === 6);`, token);
    await sleep(2_000);
    const sentBy = (i: number) => new Set(node.got.filter((g) => g.i === i).map((g) => g.conn)).size;
    expect([0, 1, 2, 3, 4].map(sentBy)).toEqual([1, 1, 1, 1, 1]);
    // As when the tab crashes: nothing in the page gets to clean up.
    await a.close();
    node.answer(true);
    // It looks for such copies every 30 seconds.
    await b.run(`${SETUP} await until(async () => (await saved()).length === 0, 45);`);
    expect([0, 1, 2, 3, 4, 5].map(sentBy)).toEqual([2, 2, 2, 2, 2, 1]);
    const again = node.got.slice(6).map((g) => g.i);
    expect(again).toEqual([0, 1, 2, 3, 4]);
    await b.close();
  }, 90_000);

  it('lets one of several tabs that open at once take a backlog', async () => {
    const token = mintToken('alice');
    node.answers = false;
    const a = await tab();
    await a.run(`${SETUP} ${publish(0, 20)} await until(async () => (await saved()).length === 20);`, token);
    await a.close();
    await sleep(500);
    node = new Node();
    const tabs = [await tab(), await tab(), await tab()];
    // All start at the same moment, whenever their scripts arrive.
    const at = Date.now() + 2_000;
    for (const t of tabs) await t.run(`${SETUP} setTimeout(() => open(args[0]).connect().catch(() => {}), args[1] - Date.now());`, token, at);
    await sleep(2_500);
    await tabs[0]!.run(`${SETUP} await until(async () => (await saved()).length === 0);`);
    expect(node.got.map((g) => g.i)).toEqual([...Array(20).keys()]);
    expect(new Set(node.got.map((g) => g.conn)).size).toBe(1);
    for (const t of tabs) await t.close();
  }, 60_000);

  it('loses no saved publish when the page dies in the middle of its writes', async () => {
    const token = mintToken('alice');
    node.answers = false;
    const a = await tab();
    await a.run(`${SETUP} ${publish(0, 300)} await until(async () => (await saved()).length > 20);`, token);
    await a.close();
    const sent = new Set(node.got.map((g) => g.i));
    const b = await tab();
    const left = (await b.run(`${SETUP} return (await Promise.all((await saved()).map((k) => store.get(k)))).map((v) => JSON.parse(v).topic).length;`)) as number;
    expect(left).toBeGreaterThan(20);
    node.answer(true);
    await b.run(`${SETUP} open(args[0]).connect().catch(() => {}); await until(async () => (await saved()).length === 0);`, token);
    const keys = new Map<number, Set<string>>();
    for (const g of node.got) keys.set(g.i, (keys.get(g.i) ?? new Set()).add(g.key));
    // Whatever had gone out was saved first, and every repeat used the same key.
    for (const i of sent) expect(node.got.filter((g) => g.i === i).length).toBeGreaterThan(1);
    expect(keys.size).toBe(left);
    expect([...keys.values()].every((k) => k.size === 1)).toBe(true);
    await b.close();
  }, 60_000);

  it('keeps writes of two tabs at the same time', async () => {
    const tabs = [await tab(), await tab()];
    for (const [n, t] of tabs.entries()) {
      await t.run(`${SETUP} window.done = Promise.allSettled([...Array(200).keys()].map((i) => store.set('w/' + args[0] + '/' + i, 'x'.repeat(2000))));`, n);
    }
    for (const t of tabs) expect(await t.run('return (await window.done).filter((d) => d.status === "rejected").length;')).toBe(0);
    expect(await tabs[0]!.run(`${SETUP} return (await store.keys('w/')).length;`)).toBe(400);
    for (const t of tabs) await t.close();
  }, 30_000);

  it('refuses a publish that the full disk cannot take, sends nothing, and goes on once there is room', async () => {
    const token = mintToken('alice');
    // Chrome keeps the free space of a site that stored something for up to 30 seconds, so this takes one that has not.
    const t = await browser.open(origin.replace('localhost', '127.0.0.1'));
    await t.quota(20 << 20);
    const full = await t.run(`${SETUP}
      // Noise, as a browser may compress what it stores.
      let noise = '';
      while (noise.length < 4 << 20) noise += btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(3000))));
      // The first error counts: after it, Firefox takes only deletes in the next transaction and refuses a put with InvalidStateError.
      let n = 0;
      for (const size of [4 << 20, 1 << 20, 1 << 18, 1 << 15]) for (;;) {
        try { await store.set('junk/' + n, noise.slice(0, size)); n++; } catch (e) { window.full ??= e.name; break; }
        if (n > 200) throw new Error('never full: ' + JSON.stringify(await navigator.storage.estimate()));
      }
      await open(args[0]).connect();
      const result = await window.client.topic('chat/1').publish('message', { i: 1, pad: noise.slice(0, 300000) }).then(() => 'sent', (e) => [e.codeName, e.cause?.name]);
      return [window.full, result, (await saved()).length];
    `, token);
    expect(full).toEqual(['QuotaExceededError', ['StoreFailed', 'QuotaExceededError'], 0]);
    expect(node.got).toEqual([]);
    await t.run(`${SETUP} await store.clear('junk/');`);
    await t.quota(undefined);
    await t.run(`${SETUP} await until(() => window.client.topic('chat/1').publish('message', { i: 2 }).then(() => true, () => false));`);
    expect(node.got[node.got.length - 1]!.i).toBe(2);
    await t.close();
  }, 60_000);

  it.runIf(name === 'chrome')('works again after the browser closed the database, as when site data is cleared', async () => {
    const token = mintToken('alice');
    const t = await tab();
    await t.run(`${SETUP} await store.set('x', '1');`);
    await t.clearSiteData(origin);
    await t.run(`${SETUP} await until(() => store.set('x', '2').then(() => true, () => false)); await open(args[0]).connect(); await window.client.topic('chat/1').publish('message', { i: 3 });`, token);
    expect(node.got[node.got.length - 1]!.i).toBe(3);
    await t.close();
  }, 30_000);
});
