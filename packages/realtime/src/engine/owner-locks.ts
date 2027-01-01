/** Marks which client owns something in a store that several tabs share. */
export interface OwnerLocks {
  /**
   * Takes `name` if nobody holds it. The result releases it; undefined when
   * it is taken. Rejects when that cannot be found out: nothing is held then.
   */
  tryAcquire(name: string): Promise<(() => void) | undefined>;
}

interface WebLocks {
  request(name: string, opts: { ifAvailable: true }, held: (lock: unknown) => Promise<void> | undefined): Promise<unknown>;
}

// Shared by every copy of the SDK in this process (ESM and CJS builds).
const HELD = Symbol.for('folkways.ownerLocks');

function heldHere(): Set<string> {
  const g = globalThis as { [HELD]?: Set<string> };
  return (g[HELD] ??= new Set());
}

function webLock(name: string): Promise<(() => void) | undefined> {
  const g = globalThis as { navigator?: { locks?: WebLocks }; indexedDB?: unknown };
  const locks = g.navigator?.locks;
  if (typeof locks?.request !== 'function') {
    // Browsers have IndexedDB, which the tabs of an origin share. Elsewhere this process is all there is to ask.
    if (!g.indexedDB) return Promise.resolve(() => {});
    return Promise.reject(new Error('this browser has no Web Locks, which need a secure context (HTTPS or localhost)'));
  }
  return new Promise((resolve, reject) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (lock) return new Promise<void>((release) => resolve(release));
        resolve(undefined);
        return undefined;
      })
      .catch(reject);
  });
}

/**
 * Locks between the clients of this process and, in browsers, between the
 * tabs of an origin. The browser releases a tab's locks when it closes or
 * crashes.
 */
export const ownerLocks: OwnerLocks = {
  async tryAcquire(name) {
    const held = heldHere();
    if (held.has(name)) return undefined;
    held.add(name);
    let release: (() => void) | undefined;
    try {
      release = await webLock(name);
    } finally {
      if (!release) held.delete(name);
    }
    return (
      release &&
      (() => {
        held.delete(name);
        release();
      })
    );
  },
};
