/**
 * IndexedDB store for browsers: `@folkwaysio/realtime/stores/indexeddb`.
 *
 *   const client = new Folkways.Realtime({ url, authUrl, store: indexedDbStore() });
 *
 * Several tabs share one database: cursors only move forward and outbox
 * entries carry idempotency keys, so sharing is safe.
 */
import type { Store } from '../engine';

const STORE = 'kv';

function promisify<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** An IndexedDB implementation other than the global one (tests, workers). */
export interface IndexedDbImpl {
  readonly indexedDB: IDBFactory;
  readonly IDBKeyRange: typeof IDBKeyRange;
}

/** A persistent store in IndexedDB database `name` (default `folkways`). */
export function indexedDbStore(name = 'folkways', impl?: IndexedDbImpl): Store {
  const g = globalThis as Partial<IndexedDbImpl>;
  const idb = impl?.indexedDB ?? g.indexedDB;
  const Range = impl?.IDBKeyRange ?? g.IDBKeyRange;
  if (!idb || !Range) throw new Error('indexedDbStore needs IndexedDB (browsers); use memoryStore() or fileStore() elsewhere');
  let db: Promise<IDBDatabase> | undefined;
  const open = (): Promise<IDBDatabase> =>
    (db ??= new Promise<IDBDatabase>((resolve, reject) => {
      const req = idb.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE);
      req.onsuccess = () => {
        // The browser can close it, for example when the user clears the site's data: the next call opens it again.
        req.result.onclose = () => (db = undefined);
        resolve(req.result);
      };
      req.onerror = () => reject(req.error);
    }).catch((err) => {
      db = undefined;
      throw err;
    }));
  const tx = async (mode: IDBTransactionMode) => (await open()).transaction(STORE, mode).objectStore(STORE);
  /** Resolves at the commit: a write over the quota can fail that late, after the request itself succeeded. */
  const write = async (op: (store: IDBObjectStore) => void): Promise<void> => {
    const store = await tx('readwrite');
    await new Promise<void>((resolve, reject) => {
      const t = store.transaction;
      t.oncomplete = () => resolve();
      t.onabort = () => reject(t.error ?? new Error('IndexedDB transaction aborted'));
      op(store);
    });
  };
  const range = (prefix: string) => Range.bound(prefix, `${prefix}\uffff`);
  return {
    persistent: true,
    async get(key) {
      const v = await promisify((await tx('readonly')).get(key));
      return typeof v === 'string' ? v : undefined;
    },
    set: (key, value) => write((s) => s.put(value, key)),
    delete: (key) => write((s) => s.delete(key)),
    async keys(prefix) {
      return (await promisify((await tx('readonly')).getAllKeys(range(prefix)))).map(String);
    },
    clear: (prefix) => write((s) => s.delete(range(prefix))),
  };
}
