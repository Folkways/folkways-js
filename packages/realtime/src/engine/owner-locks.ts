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

/**
 * A page or a worker of a browser: others of its origin can share its storage,
 * whatever store the app uses. `window` says nothing, React Native has one.
 */
function inBrowser(): boolean {
  const g = globalThis as { document?: unknown; WorkerGlobalScope?: unknown };
  return g.document !== undefined || g.WorkerGlobalScope !== undefined;
}

function webLock(name: string): Promise<(() => void) | undefined> {
  const locks = (globalThis as { navigator?: { locks?: WebLocks } }).navigator?.locks;
  if (typeof locks?.request !== 'function') {
    // Outside browsers this process is all there is to ask.
    if (!inBrowser()) return Promise.resolve(() => {});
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
