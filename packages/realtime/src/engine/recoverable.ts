import { Code } from '../shared/codes';
import { type RealtimeError, localError } from '../shared/errors';
import type { Logger } from '../shared/logger';
import { format128, random128 } from '../shared/random';
import type { PublishBody, Uuid128 } from '../transport';
import { decodeBody, encodeBody } from './outbox';
import type { OwnerLocks } from './owner-locks';
import { KEYS, type Store, type StoreCipher } from './store';

/** Why a saved publish needs the app's decision. */
export interface UnresolvedInfo {
  /**
   * `uncertain`: the node could not tell whether it has the event.
   * `expired`: its time to be sent ran out. `rejected`: the node refused it.
   */
  readonly reason: 'uncertain' | 'expired' | 'rejected';
  /** An earlier attempt may have reached the node. */
  readonly maybeDelivered: boolean;
  readonly code: number;
  readonly message: string;
}

/** One recoverable publish as kept in the store. */
export interface SavedPublish {
  /** Under the scope; starts with the order it was saved in. */
  readonly key: string;
  readonly topic: string;
  readonly body: PublishBody;
  readonly createdAt: number;
  /** Measured offset to the node's clock at `createdAt`, when known. */
  readonly clockOffset?: number;
  /**
   * The node accepted it at `at` (Unix ms, this device's clock), without
   * saying that it is on disk. No `cursor`: the node has lost it since.
   */
  readonly accepted?: { readonly at: number; readonly cursor?: string };
  readonly unresolved?: UnresolvedInfo;
}

/** Where a publish stands while it is being saved: given up, its copy goes unless it was `left` for a later page. */
export type SaveFate = 'wanted' | 'left' | 'dropped';

export interface RecoverableOptions {
  /** How long after its creation a publish may still be sent or answered. */
  readonly maxAgeMs: number;
  readonly cipher?: StoreCipher;
  readonly logger: Logger;
  readonly locks: OwnerLocks;
  /** The offset to the node's clock, once measured. */
  readonly clockOffset: () => number | undefined;
  /** Takes over saved publishes whose client is gone, oldest first. */
  readonly adopt: (items: SavedPublish[]) => void;
  /** The list of unresolved publishes changed. */
  readonly changed: () => void;
}

/** How often to look for publishes left by a tab that closed or crashed. */
const SWEEP_MS = 30_000;
/** A creation time further ahead than this means the clock was set back: the age is unknown. */
const CLOCK_SLACK_MS = 5_000;

/** One identity's saved publishes. Writes stay bound to it when the identity changes. */
class SavedScope {
  /** Producers whose publishes this client handles, with what releases each. */
  readonly owned = new Map<string, () => void>();
  readonly unresolved = new Map<string, SavedPublish>();
  loading?: Promise<void>;
  loaded = false;
  producer?: Promise<Uuid128>;
  ended = false;
  /** Publishes on their way into the store. */
  readonly saving = new Set<Promise<unknown>>();

  constructor(readonly prefix: string) {}

  get anonymous(): boolean {
    return this.prefix.endsWith('/~anon/');
  }
}

/** `p/{order}-{producer}-{sequence}`: sorts by the order of saving, and names the owner without reading the value. */
function savedKey(stamp: number, producer: Uuid128, seq: bigint): string {
  return `${KEYS.saved}${stamp.toString(36).padStart(9, '0')}-${format128(producer)}-${seq.toString(36).padStart(8, '0')}`;
}

function parseKey(key: string): { stamp: number; producer: string } | undefined {
  const m = /^p\/([0-9a-z]{9})-([0-9a-f]{32})-[0-9a-z]+$/.exec(key);
  return m ? { stamp: parseInt(m[1]!, 36), producer: m[2]! } : undefined;
}

/**
 * The store side of recoverable publishes: each one is saved with everything
 * a retry needs before its first send, and stays until its outcome is known.
 * What can no longer be sent safely is kept as unresolved, for the app.
 *
 * Every client numbers its own publishes under its own producer id, and
 * holds a lock on that id. A client takes over the publishes of another only
 * when it can take the lock: the other one is gone.
 */
export class RecoverableOutbox {
  private scopeValue?: SavedScope;
  private waiting: { resolve: (s: SavedScope) => void; reject: (e: RealtimeError) => void }[] = [];
  private seq = 0n;
  private lastStamp = 0;
  private sweepTimer?: ReturnType<typeof setInterval>;
  /** The last write of each key still under way. */
  private readonly writes = new Map<string, Promise<unknown>>();
  /** Settled copies the store refused to delete. */
  private readonly undeleted = new Set<string>();
  private closed?: RealtimeError;

  constructor(
    private readonly store: Store,
    private readonly opts: RecoverableOptions,
  ) {}

  /** Publishes that wait for the app, oldest first. */
  get unresolved(): readonly SavedPublish[] {
    return [...(this.scopeValue?.unresolved.values() ?? [])].sort((a, b) => (a.key < b.key ? -1 : 1));
  }

  get unresolvedCount(): number {
    return this.scopeValue?.unresolved.size ?? 0;
  }

  get maxAgeMs(): number {
    return this.opts.maxAgeMs;
  }

  get prefix(): string | undefined {
    return this.scopeValue?.prefix;
  }

  /** Whose publishes these are, once known. Another identity's stay saved for its return. */
  setScope(prefix: string | undefined): void {
    if (this.closed || this.scopeValue?.prefix === prefix) return;
    this.endScope();
    if (prefix === undefined) return;
    const scope = new SavedScope(prefix);
    this.scopeValue = scope;
    for (const w of this.waiting.splice(0)) w.resolve(scope);
    if (scope.anonymous) return;
    this.load(scope).catch((err) => this.opts.logger.warn('saved publishes could not be read', { err }));
    this.sweepTimer = setInterval(() => {
      (scope.loaded ? this.takeOver(scope) : this.load(scope)).catch((err) => this.opts.logger.warn('saved publishes could not be read', { err }));
    }, SWEEP_MS);
    (this.sweepTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** How long `item` may still wait for an answer; negative when its window is over. */
  remainingMs(item: SavedPublish): number {
    const now = this.opts.clockOffset();
    let age = Date.now() - item.createdAt;
    if (now !== undefined && item.clockOffset !== undefined) age += now - item.clockOffset;
    return age < -CLOCK_SLACK_MS ? -1 : this.opts.maxAgeMs - age;
  }

  /**
   * Saves a publish under the next number, before it is sent. Resolves with
   * undefined when it was given up meanwhile. `replaces`: the key of the
   * unresolved one whose place in the store it takes, in the same write.
   */
  async save(topic: string, body: PublishBody, createdAt: number, fate: () => SaveFate, replaces?: string): Promise<SavedPublish | undefined> {
    const scope = this.scopeValue ?? (await this.nextScope());
    // Given up before it was known whose it is.
    if (fate() !== 'wanted') return undefined;
    const done = this.saveIn(scope, topic, body, createdAt, fate, replaces);
    scope.saving.add(done);
    try {
      return await done;
    } finally {
      scope.saving.delete(done);
    }
  }

  private async saveIn(scope: SavedScope, topic: string, body: PublishBody, createdAt: number, fate: () => SaveFate, replaces?: string): Promise<SavedPublish | undefined> {
    const seq = ++this.seq;
    if (scope.anonymous) throw localError(Code.InvalidArgument, 'recoverable publishes need a signed-in identity');
    let item: SavedPublish;
    try {
      // What an earlier page left is read first, so that this one is ordered after it.
      await this.load(scope);
      const producerId = await this.producerOf(scope);
      if (fate() === 'dropped') return undefined;
      const old = replaces === undefined ? undefined : scope.unresolved.get(replaces);
      this.lastStamp = Math.max(this.lastStamp, Date.now());
      item = {
        key: old?.key ?? savedKey(this.lastStamp, producerId, seq),
        topic,
        body: { ...body, producerId, producerSeq: seq },
        createdAt,
        clockOffset: this.opts.clockOffset(),
      };
      const undo = () => {
        if (old) this.update(scope, old);
        else this.erase(scope.prefix + item.key);
      };
      try {
        await this.write(scope, item);
      } catch (err) {
        // A store can report a failure after writing: nothing may be left to send later.
        undo();
        throw err;
      }
      const now = fate();
      if (now === 'dropped') undo();
      if (now !== 'wanted') return undefined;
      if (old && scope.unresolved.delete(old.key)) this.opts.changed();
      this.replaceUnresolved(scope, item);
    } catch (err) {
      throw localError(Code.StoreFailed, 'the publish could not be saved, so it was not sent', err);
    }
    return item;
  }

  /** The node accepted it. Its copy stays until the event can be taken to be on the node's disk. */
  keepAccepted(item: SavedPublish, accepted: NonNullable<SavedPublish['accepted']>): SavedPublish {
    const scope = this.scopeOf(item);
    if (!scope || (item.accepted?.at === accepted.at && item.accepted.cursor === accepted.cursor)) return item;
    const kept = { ...item, accepted };
    this.update(scope, kept);
    return kept;
  }

  /** The publish is settled: its copy goes. */
  remove(item: SavedPublish): void {
    const scope = this.scopeOf(item);
    if (!scope) return;
    if (scope.unresolved.delete(item.key)) this.opts.changed();
    this.erase(scope.prefix + item.key);
  }

  /** Keeps the publish for the app to decide on. */
  keepUnresolved(item: SavedPublish, info: UnresolvedInfo): void {
    const scope = this.scopeOf(item);
    if (!scope) return;
    const kept = { ...item, unresolved: info };
    scope.unresolved.set(item.key, kept);
    this.opts.logger.warn('a publish needs a decision', { topic: item.topic, reason: info.reason, maybeDelivered: info.maybeDelivered });
    this.opts.changed();
    this.update(scope, kept);
  }

  /** Lets go of everything, leaving the saved copies in the store. Resolves when the store is no longer written to. */
  async close(err: RealtimeError): Promise<void> {
    this.closed ??= err;
    for (const w of this.waiting.splice(0)) w.reject(err);
    const scope = this.scopeValue;
    this.endScope();
    if (!scope) return;
    await this.written(scope);
    this.releaseAll(scope);
  }

  /** The app publishes an unresolved one again under its old key: the new copy takes its place. */
  private replaceUnresolved(scope: SavedScope, item: SavedPublish): void {
    const key = item.body.idempotencyKey!;
    for (const u of scope.unresolved.values()) {
      const k = u.body.idempotencyKey!;
      if (u.topic === item.topic && k.hi === key.hi && k.lo === key.lo) this.remove(u);
    }
  }

  // ---------------------------------------------------------------- scope

  private nextScope(): Promise<SavedScope> {
    if (this.closed) return Promise.reject(this.closed);
    return new Promise((resolve, reject) => this.waiting.push({ resolve, reject }));
  }

  private endScope(): void {
    const scope = this.scopeValue;
    clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    this.scopeValue = undefined;
    if (!scope) return;
    scope.ended = true;
    if (scope.unresolved.size > 0) this.opts.changed();
    // Another tab may take over only once nothing here writes to those copies.
    void this.written(scope).then(() => this.releaseAll(scope));
  }

  /** Resolves when nothing of this scope is being saved or written. */
  private async written(scope: SavedScope): Promise<void> {
    for (;;) {
      const busy = [...scope.saving, ...[...this.writes].flatMap(([key, w]) => (key.startsWith(scope.prefix) ? [w] : []))];
      if (busy.length === 0) return;
      await Promise.allSettled(busy);
    }
  }

  private releaseAll(scope: SavedScope): void {
    for (const release of scope.owned.values()) release();
    scope.owned.clear();
  }

  /** The scope an item belongs to, if this client still handles it. */
  private scopeOf(item: SavedPublish): SavedScope | undefined {
    const scope = this.scopeValue;
    const producer = parseKey(item.key)?.producer;
    return scope && producer && scope.owned.has(producer) ? scope : undefined;
  }

  // ------------------------------------------------------------ ownership

  private producerOf(scope: SavedScope): Promise<Uuid128> {
    return (scope.producer ??= this.newProducer(scope).catch((err) => {
      scope.producer = undefined;
      throw err;
    }));
  }

  /** Without its lock, another tab would take this client for gone and send its publishes too. */
  private async newProducer(scope: SavedScope): Promise<Uuid128> {
    const id = random128();
    const name = format128(id);
    const release = await this.opts.locks.tryAcquire(lockName(name));
    if (!release) throw new Error('the lock on a new producer id is taken');
    scope.owned.set(name, release);
    return id;
  }

  /** Reads what is saved, once; a failed read is tried again by the next caller. */
  private load(scope: SavedScope): Promise<void> {
    return (scope.loading ??= this.takeOver(scope).then(
      () => {
        scope.loaded = true;
      },
      (err) => {
        scope.loading = undefined;
        throw err;
      },
    ));
  }

  /** Takes over the publishes whose client is gone. */
  private async takeOver(scope: SavedScope): Promise<void> {
    const list = async () => (await this.store.keys(scope.prefix + KEYS.saved)).map((k) => k.slice(scope.prefix.length)).sort();
    const taken = new Map<string, () => void>();
    const items: SavedPublish[] = [];
    try {
      for (const key of await list()) {
        const k = parseKey(key);
        if (!k) continue;
        // New ones sort after it, even if the clock was set back.
        this.lastStamp = Math.max(this.lastStamp, k.stamp + 1);
        if (scope.owned.has(k.producer) || taken.has(k.producer)) continue;
        const release = await this.opts.locks.tryAcquire(lockName(k.producer));
        if (release) taken.set(k.producer, release);
      }
      // Listed again: the former owner may have settled some before it let go.
      if (taken.size > 0) {
        for (const key of await list()) {
          if (!taken.has(parseKey(key)?.producer ?? '')) continue;
          const item = await this.read(scope, key);
          if (item) items.push(item);
        }
      }
    } catch (err) {
      for (const release of taken.values()) release();
      throw err;
    }
    if (scope.ended) {
      for (const release of taken.values()) release();
      return;
    }
    for (const [producer, release] of taken) scope.owned.set(producer, release);
    if (items.length === 0) return;
    const pending: SavedPublish[] = [];
    for (const item of items) {
      if (item.unresolved) scope.unresolved.set(item.key, item);
      else pending.push(item);
    }
    if (items.some((i) => i.unresolved)) this.opts.changed();
    if (pending.length > 0) this.opts.adopt(pending);
  }

  // ---------------------------------------------------------------- store

  private async read(scope: SavedScope, key: string): Promise<SavedPublish | undefined> {
    let value = await this.store.get(scope.prefix + key);
    if (value === undefined) return undefined;
    try {
      if (this.opts.cipher) value = await this.opts.cipher.decrypt(value);
      const o = JSON.parse(value) as Omit<SavedPublish, 'key' | 'body'> & { body: Record<string, unknown> };
      const body = decodeBody(o.body);
      if (!body.idempotencyKey || !body.producerId || !body.producerSeq || typeof o.createdAt !== 'number') throw new Error('incomplete record');
      return { key, topic: o.topic, body, createdAt: o.createdAt, clockOffset: o.clockOffset, accepted: o.accepted, unresolved: o.unresolved };
    } catch (err) {
      // Kept: with the right cipher it may be readable again.
      this.opts.logger.error('a saved publish cannot be read; left in the store', { key, err });
      return undefined;
    }
  }

  private write(scope: SavedScope, item: SavedPublish): Promise<void> {
    const { key, body, ...rest } = item;
    return this.inOrder(scope.prefix + key, async (k) => {
      let value = JSON.stringify({ ...rest, body: encodeBody(body) });
      if (this.opts.cipher) value = await this.opts.cipher.encrypt(value);
      await this.store.set(k, value);
    });
  }

  /** Rewrites a copy with what was learned since. If that fails, a reload finds the copy as it was and learns it again. */
  private update(scope: SavedScope, item: SavedPublish): void {
    this.write(scope, item).catch((err) => this.opts.logger.warn('a saved publish was not updated in the store', { err }));
  }

  /** Deletes a settled copy, and with it those the store refused to delete before. */
  private erase(key: string): void {
    for (const k of new Set([...this.undeleted, key])) {
      this.undeleted.delete(k);
      this.inOrder(k, async () => this.store.delete(k)).catch((err) => {
        this.undeleted.add(k);
        this.opts.logger.warn('a settled publish could not be deleted from the store', { err });
      });
    }
  }

  /** Runs `op` after the writes of the same key that came before it. */
  private inOrder(key: string, op: (key: string) => Promise<void>): Promise<void> {
    const before = this.writes.get(key);
    const done = (before ? before.then(() => op(key), () => op(key)) : op(key)).finally(() => {
      if (this.writes.get(key) === done) this.writes.delete(key);
    });
    this.writes.set(key, done);
    return done;
  }
}

const lockName = (producer: string): string => `folkways:publishes:${producer}`;
