import { formatCursor, parseCursor } from '../shared/cursor';
import type { Logger } from '../shared/logger';
import { topicMatches } from '../shared/topic';
import type { WireCapability } from '../transport';
import type { CursorStore, SavedCursor } from './cursor-store';

/**
 * The local store port: a small string key-value interface.
 * Methods may be async. Only the engine writes to it.
 */
export interface Store {
  get(key: string): string | undefined | Promise<string | undefined>;
  set(key: string, value: string): void | Promise<void>;
  delete(key: string): void | Promise<void>;
  /** Every key starting with `prefix`. */
  keys(prefix: string): string[] | Promise<string[]>;
  /** Deletes every key starting with `prefix`. */
  clear(prefix: string): void | Promise<void>;
  /** True when data survives a reload (turns on the persistent outbox). */
  readonly persistent: boolean;
}

/** Optional encryption at rest for payloads written to a persistent store. */
export interface StoreCipher {
  encrypt(plain: string): string | Promise<string>;
  decrypt(cipher: string): string | Promise<string>;
}

/** Keeps everything in memory for the client's lifetime (the default). */
export function memoryStore(): Store {
  const map = new Map<string, string>();
  return {
    persistent: false,
    get: (k) => map.get(k),
    set: (k, v) => {
      map.set(k, v);
    },
    delete: (k) => {
      map.delete(k);
    },
    keys: (prefix) => [...map.keys()].filter((k) => k.startsWith(prefix)),
    clear: (prefix) => {
      for (const k of [...map.keys()]) if (k.startsWith(prefix)) map.delete(k);
    },
  };
}

/** Where one segment/identity's data lives: `fw/{segment}/{identity}/`. Anonymous sessions share `~anon`. */
export function scopePrefix(segment: string | undefined, identity: string | undefined, anonymous: boolean): string {
  const who = anonymous || !identity ? '~anon' : encodeURIComponent(identity);
  return `fw/${encodeURIComponent(segment ?? '~')}/${who}/`;
}

/** Key families under a scope. */
export const KEYS = { cursor: 'c/', outbox: 'o/', messages: 'm/', values: 'v/', saved: 'p/', applied: 'd/' } as const;

/**
 * The store as the engine uses it: every key under the current
 * segment/identity scope, which is known from the token's claims or, at
 * the latest, from Welcome. Reads and writes wait until it is known.
 */
export class ScopedStore {
  private prefixValue?: string;
  private waiters: ((p: string) => void)[] = [];
  private generation = 0;
  private readonly activeCursors = new Set<string>();
  private readonly inactiveCursors = new Map<string, true>();

  get inactiveCursorCount(): number { return this.inactiveCursors.size; }

  constructor(
    readonly store: Store,
    private readonly log: Logger,
  ) {}

  get prefix(): string | undefined {
    return this.prefixValue;
  }

  /** Sets the scope; returns the previous one when it changed. */
  setScope(prefix: string): string | undefined {
    const prev = this.prefixValue;
    if (prev === prefix) return undefined;
    if (prev !== undefined) { this.generation++; this.inactiveCursors.clear(); }
    this.prefixValue = prefix;
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r(prefix);
    return prev;
  }

  /** Forgets the scope (identity changing); reads wait for the next one. */
  unsetScope(): void {
    this.generation++;
    this.prefixValue = undefined;
    this.activeCursors.clear();
    this.inactiveCursors.clear();
  }

  scope(): Promise<string> {
    if (this.prefixValue !== undefined) return Promise.resolve(this.prefixValue);
    return new Promise((r) => this.waiters.push(r));
  }

  async get(key: string): Promise<string | undefined> {
    return this.store.get((await this.scope()) + key);
  }

  async set(key: string, value: string): Promise<void> {
    await this.store.set((await this.scope()) + key, value);
  }

  async delete(key: string): Promise<void> {
    await this.store.delete((await this.scope()) + key);
  }

  /** Keys under the scope starting with `family`, without the scope prefix. */
  async keys(family: string): Promise<string[]> {
    const p = await this.scope();
    return (await this.store.keys(p + family)).map((k) => k.slice(p.length));
  }

  /** Wipes everything of a scope (default: the current one). */
  async wipe(prefix = this.prefixValue): Promise<void> {
    if (prefix === undefined) return;
    try {
      await this.store.clear(prefix);
    } catch (err) {
      this.log.warn('store clear failed', { err });
    }
  }

  /** Wipes a scope except the recoverable publishes saved in it. */
  async wipeExceptSaved(prefix = this.prefixValue): Promise<void> {
    if (prefix === undefined) return;
    for (const family of Object.values(KEYS)) if (family !== KEYS.saved) await this.wipe(prefix + family);
  }

  /** Drops data of topics the current rights no longer allow reading. */
  async prune(capabilities: readonly WireCapability[]): Promise<void> {
    if (capabilities.length === 0 || this.prefixValue === undefined) return;
    const allowed = (topic: string) => capabilities.some((c) => c.ops.includes('subscribe') && topicMatches(c.topic, topic));
    for (const family of [KEYS.cursor, KEYS.messages, KEYS.values, KEYS.applied]) {
      for (const key of await this.keys(family)) {
        const topic = decodeURIComponent(key.slice(family.length).split('/')[0]!);
        if (!allowed(topic)) await this.delete(key);
      }
    }
  }

  /**
   * Cursors per topic, as the subscription registry reads and writes them.
   * `epochGone` is a space after the cursor: part of the same record, so both
   * are saved or neither is, and ignored by older versions of the SDK.
   */
  cursors(): CursorStore {
    const key = (topic: string) => KEYS.cursor + encodeURIComponent(topic);
    const rememberInactive = (topic: string, prefix: string) => {
      if (this.store.persistent || this.activeCursors.has(topic)) return;
      this.inactiveCursors.delete(topic);
      this.inactiveCursors.set(topic, true);
      while (this.inactiveCursors.size > 1024) {
        const oldest = this.inactiveCursors.keys().next().value!;
        this.inactiveCursors.delete(oldest);
        void Promise.resolve(this.store.delete(prefix + key(oldest))).catch((err) => this.log.warn('cursor eviction failed', { err }));
      }
    };
    return {
      retain: (topic) => { this.activeCursors.add(topic); this.inactiveCursors.delete(topic); },
      release: (topic) => {
        this.activeCursors.delete(topic);
        if (this.prefixValue !== undefined) rememberInactive(topic, this.prefixValue);
      },
      get: async (topic) => {
        const gen = this.generation;
        const prefix = await this.scope();
        if (gen !== this.generation) return undefined;
        const value = await this.store.get(prefix + key(topic));
        const c = gen === this.generation ? parseCursor(value) : undefined;
        return c && value!.endsWith(' ') ? { ...c, epochGone: true } : c;
      },
      set: async (topic, c: SavedCursor) => {
        const gen = this.generation;
        const prefix = await this.scope();
        if (gen !== this.generation) return;
        // Pin the prefix across asynchronous reads and writes.
        const prev = parseCursor(await this.store.get(prefix + key(topic)));
        if (gen !== this.generation) return;
        if (prev && prev.epoch === c.epoch && (prev.seq > c.seq || (prev.seq === c.seq && !c.epochGone))) return;
        await this.store.set(prefix + key(topic), formatCursor(c) + (c.epochGone ? ' ' : ''));
        if (gen === this.generation) rememberInactive(topic, prefix);
      },
      delete: async (topic) => {
        const gen = this.generation;
        const prefix = await this.scope();
        if (gen !== this.generation) return;
        this.inactiveCursors.delete(topic);
        await this.store.delete(prefix + key(topic));
      },
    };
  }
}
