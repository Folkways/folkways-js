import { afterEach, describe, expect, it, vi } from 'vitest';

import { ownerLocks } from './owner-locks';

type Held = (lock: unknown) => Promise<void> | undefined;

/** The lock manager that the tabs of an origin share. `crash` ends a tab: the browser lets go of its locks. */
function manager() {
  const held = new Map<string, () => void>();
  return {
    held,
    crash: () => held.clear(),
    request: vi.fn(async (name: string, _o: { ifAvailable: true }, cb: Held) => {
      if (held.has(name)) return cb(null);
      held.set(name, () => {});
      await cb({ name });
      held.delete(name);
    }),
  };
}
/** Lets this process forget what it holds, which makes the next caller another tab. */
const otherTab = () => void delete (globalThis as Record<symbol, unknown>)[Symbol.for('folkways.ownerLocks')];

afterEach(() => {
  vi.unstubAllGlobals();
  otherTab();
});

const turn = () => new Promise((r) => setTimeout(r, 0));

describe('ownerLocks', () => {
  it('takes a free lock, asks for it without waiting, and gives it back', async () => {
    const m = manager();
    vi.stubGlobal('navigator', { locks: m });
    const release = await ownerLocks.tryAcquire('a');
    expect(m.request.mock.calls[0]!.slice(0, 2)).toEqual(['a', { ifAvailable: true }]);
    expect([...m.held.keys()]).toEqual(['a']);
    release!();
    await turn();
    expect(m.held.size).toBe(0);
    expect(await ownerLocks.tryAcquire('a')).toBeTypeOf('function');
  });

  it('says that a lock is taken, by this process or by another tab', async () => {
    const m = manager();
    vi.stubGlobal('navigator', { locks: m });
    const release = await ownerLocks.tryAcquire('b');
    expect(await ownerLocks.tryAcquire('b')).toBeUndefined();
    expect(m.request).toHaveBeenCalledTimes(1);
    otherTab();
    expect(await ownerLocks.tryAcquire('b')).toBeUndefined();
    expect(m.request).toHaveBeenCalledTimes(2);
    release!();
    await turn();
    expect(await ownerLocks.tryAcquire('b')).toBeTypeOf('function');
  });

  it('takes the lock of a tab that crashed', async () => {
    const m = manager();
    vi.stubGlobal('navigator', { locks: m });
    await ownerLocks.tryAcquire('c');
    otherTab();
    m.crash();
    expect(await ownerLocks.tryAcquire('c')).toBeTypeOf('function');
  });

  it('gives one of two that ask at the same time the lock', async () => {
    vi.stubGlobal('navigator', { locks: manager() });
    const first = ownerLocks.tryAcquire('d');
    otherTab();
    const got = await Promise.all([first, ownerLocks.tryAcquire('d')]);
    expect(got.filter(Boolean)).toHaveLength(1);
  });

  it.each([
    ['rejects', async () => Promise.reject(new DOMException('no', 'SecurityError'))],
    ['throws', () => { throw new DOMException('no', 'InvalidStateError'); }],
  ])('rejects when the request %s: that is not ownership, and not held either', async (_n, request) => {
    vi.stubGlobal('navigator', { locks: { request } });
    await expect(ownerLocks.tryAcquire('e')).rejects.toBeInstanceOf(DOMException);
    vi.stubGlobal('navigator', { locks: manager() });
    expect(await ownerLocks.tryAcquire('e')).toBeTypeOf('function');
  });

  it.each([
    ['Node', {}],
    ['React Native', { window: globalThis, navigator: { product: 'ReactNative' } }],
    ['a process with an IndexedDB of its own', { indexedDB: {} }],
  ])('asks only this process in %s, where there are no tabs', async (_n, globals) => {
    for (const [k, v] of Object.entries({ navigator: {}, ...globals })) vi.stubGlobal(k, v);
    const release = await ownerLocks.tryAcquire('f');
    expect(await ownerLocks.tryAcquire('f')).toBeUndefined();
    release!();
  });

  it.each(['document', 'WorkerGlobalScope'])('refuses without Web Locks where there is a %s, with or without IndexedDB', async (global) => {
    vi.stubGlobal('navigator', {});
    vi.stubGlobal(global, {});
    await expect(ownerLocks.tryAcquire('g')).rejects.toThrow(/secure context/);
    vi.stubGlobal('indexedDB', {});
    await expect(ownerLocks.tryAcquire('g')).rejects.toThrow(/secure context/);
  });
});
