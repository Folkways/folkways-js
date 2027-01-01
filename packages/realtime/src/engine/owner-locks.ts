/** Marks which client owns something in a store that several tabs share. */
export interface OwnerLocks {
  /** Takes `name` if nobody holds it. The result releases it; undefined when it is taken. */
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
  const locks = (globalThis as { navigator?: { locks?: WebLocks } }).navigator?.locks;
  // Without Web Locks nobody else can be asked: the clients of this process are all there is to check.
  const alone = () => {};
  if (typeof locks?.request !== 'function') return Promise.resolve(alone);
  return new Promise((resolve) => {
    locks
      .request(name, { ifAvailable: true }, (lock) => {
        if (lock) return new Promise<void>((release) => resolve(release));
        resolve(undefined);
        return undefined;
      })
      .catch(() => resolve(alone));
  });
}

/**
 * Locks between the clients of this process and, where the runtime has Web
 * Locks, between the tabs of an origin. The browser releases a tab's locks
 * when it closes or crashes.
 */
export const ownerLocks: OwnerLocks = {
  async tryAcquire(name) {
    const held = heldHere();
    if (held.has(name)) return undefined;
    held.add(name);
    const release = await webLock(name);
    if (!release) {
      held.delete(name);
      return undefined;
    }
    return () => {
      held.delete(name);
      release();
    };
  },
};
