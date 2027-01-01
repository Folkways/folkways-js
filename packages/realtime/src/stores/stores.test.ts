import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { IDBFactory, IDBKeyRange, IDBObjectStore } from 'fake-indexeddb';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { type Store, memoryStore } from '../engine';
import { asyncStorageStore } from './async-storage';
import { fileStore } from './file';
import { indexedDbStore } from './indexeddb';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

function fakeAsyncStorage() {
  const m = new Map<string, string>();
  return {
    getItem: async (k: string) => m.get(k) ?? null,
    setItem: async (k: string, v: string) => void m.set(k, v),
    removeItem: async (k: string) => void m.delete(k),
    getAllKeys: async () => [...m.keys()],
    raw: m,
  };
}

const cases: [string, () => Promise<Store>][] = [
  ['memoryStore', async () => memoryStore()],
  [
    'fileStore',
    async () => {
      const d = await mkdtemp(join(tmpdir(), 'fw-store-'));
      dirs.push(d);
      return fileStore(join(d, 'nested'));
    },
  ],
  ['asyncStorageStore', async () => asyncStorageStore(fakeAsyncStorage())],
  ['indexedDbStore', async () => indexedDbStore(`t${Math.random()}`, { indexedDB: new IDBFactory(), IDBKeyRange })],
];

describe.each(cases)('%s follows the store contract', (_name, make) => {
  it('gets, sets, lists by prefix, deletes and clears by prefix', async () => {
    const s = await make();
    expect(await s.get('fw/a/b/c/x')).toBeUndefined();
    await s.set('fw/a/b/c/chat%2F1', '1:2');
    await s.set('fw/a/b/c/chat%2F2', '1:3');
    await s.set('fw/a/b/o/0001-key', '{"x":1}');
    await s.set('fw/a/other/c/y', 'z');
    expect(await s.get('fw/a/b/c/chat%2F1')).toBe('1:2');
    expect((await s.keys('fw/a/b/c/')).sort()).toEqual(['fw/a/b/c/chat%2F1', 'fw/a/b/c/chat%2F2']);
    await s.set('fw/a/b/c/chat%2F1', '1:9');
    expect(await s.get('fw/a/b/c/chat%2F1')).toBe('1:9');
    await s.delete('fw/a/b/c/chat%2F2');
    expect(await s.keys('fw/a/b/c/')).toEqual(['fw/a/b/c/chat%2F1']);
    await s.clear('fw/a/b/');
    expect(await s.keys('fw/a/b/')).toEqual([]);
    expect(await s.get('fw/a/other/c/y')).toBe('z');
  });
});

describe('adapters', () => {
  it('are persistent, except the memory store', async () => {
    expect(memoryStore().persistent).toBe(false);
    for (const [name, make] of cases.slice(1)) expect([name, (await make()).persistent]).toEqual([name, true]);
  });

  it('namespaces AsyncStorage keys so other app data is untouched', async () => {
    const as = fakeAsyncStorage();
    as.raw.set('app:settings', '{}');
    const s = asyncStorageStore(as);
    await s.set('fw/x', '1');
    await s.clear('');
    expect([...as.raw.keys()]).toEqual(['app:settings']);
  });

  it('reads back what another file store instance wrote (a restart)', async () => {
    const d = await mkdtemp(join(tmpdir(), 'fw-store-'));
    dirs.push(d);
    await fileStore(d).set('fw/s/u/o/1-k', 'kept');
    expect(await fileStore(d).get('fw/s/u/o/1-k')).toBe('kept');
  });

  describe('indexedDbStore', () => {
    const setup = () => {
      const impl = { indexedDB: new IDBFactory(), IDBKeyRange };
      return { impl, s: indexedDbStore('t', impl) };
    };
    /** Has the browser abort the transaction after its request succeeded, as when the quota is used up at the commit. */
    const abortAtCommit = (method: 'put' | 'delete') => {
      const original = IDBObjectStore.prototype[method] as (...a: unknown[]) => IDBRequest;
      return vi.spyOn(IDBObjectStore.prototype, method).mockImplementation(function (this: IDBObjectStore, ...args: unknown[]) {
        const req = original.apply(this, args);
        req.addEventListener('success', () => this.transaction.abort());
        return req as never;
      });
    };

    it.each([
      ['set', 'put', (s: Store) => s.set('fw/x', '2')],
      ['delete', 'delete', (s: Store) => s.delete('fw/x')],
      ['clear', 'delete', (s: Store) => s.clear('fw/')],
    ] as const)('reports a %s that fails at the commit, and works again after it', async (_n, method, op) => {
      const { s } = setup();
      await s.set('fw/x', '1');
      const broken = abortAtCommit(method);
      await expect(op(s)).rejects.toThrow();
      broken.mockRestore();
      expect(await s.get('fw/x')).toBe('1');
      await op(s);
      expect(await s.get('fw/x')).not.toBe('1');
    });

    it('keeps writes that are under way at the same time apart: one that fails takes no other with it', async () => {
      const { s } = setup();
      const { put } = IDBObjectStore.prototype;
      const broken = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (this: IDBObjectStore, value, key) {
        const req = put.call(this, value, key);
        if (key === 'k/7') req.addEventListener('success', () => this.transaction.abort());
        return req;
      });
      const done = await Promise.allSettled([...Array(20).keys()].map((i) => s.set(`k/${i}`, String(i))));
      broken.mockRestore();
      expect(done.flatMap((d, i) => (d.status === 'rejected' ? [i] : []))).toEqual([7]);
      expect(await s.keys('k/')).toHaveLength(19);
    });

    it('opens the database again after the browser closed it', async () => {
      const { impl, s } = setup();
      const opened: IDBDatabase[] = [];
      const { open } = impl.indexedDB;
      impl.indexedDB.open = (...a) => {
        const req = open.apply(impl.indexedDB, a);
        req.addEventListener('success', () => opened.push(req.result));
        return req;
      };
      await s.set('fw/x', '1');
      const [db] = opened;
      db!.close();
      await expect(s.set('fw/x', '2')).rejects.toThrow();
      db!.onclose!(new Event('close'));
      await s.set('fw/x', '3');
      expect(await s.get('fw/x')).toBe('3');
      expect(opened).toHaveLength(2);
    });

    it('tries again after the database could not be opened', async () => {
      const { impl, s } = setup();
      const { open } = impl.indexedDB;
      impl.indexedDB.open = () => {
        const req = { error: new DOMException('no', 'UnknownError') } as unknown as IDBOpenDBRequest;
        queueMicrotask(() => req.onerror!(new Event('error')));
        return req;
      };
      await expect(s.set('fw/x', '1')).rejects.toThrow();
      impl.indexedDB.open = open;
      await s.set('fw/x', '1');
      expect(await s.get('fw/x')).toBe('1');
    });
  });

  it('explains when IndexedDB is missing', () => {
    expect(() => indexedDbStore()).toThrow(/IndexedDB/);
  });
});
