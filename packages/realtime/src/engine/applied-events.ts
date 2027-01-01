import type { Logger } from '../shared/logger';
import { format128 } from '../shared/random';
import type { WireEvent } from '../transport';
import { KEYS, type ScopedStore } from './store';

/** How long a key that counts whoever published the event names one event. */
export const SHARED_KEY_WINDOW_MS = 600_000;

/**
 * The publisher's own name for an event, the same each time it was stored;
 * absent when the node did not send its key. Keys of different publishers
 * are independent, except shared ones.
 */
export function logicalIdOf(e: WireEvent): string | undefined {
  if (!e.idempotencyKey) return undefined;
  const key = format128(e.idempotencyKey);
  return e.idempotencyShared ? key : `${key}:${e.publisher}`;
}

export interface AppliedEventsOptions {
  /** Tells consumers of one topic apart: each remembers what it applied itself. */
  readonly name: string;
  readonly maxAgeMs: number;
  readonly maxEntries: number;
}

/** Events per stored block: each new event rewrites one block. */
const BLOCK = 64;

interface Block {
  readonly key: string;
  readonly events: [id: string, serverTsMs: number][];
}

/**
 * Remembers which events a consumer applied, by logical id, so that one that
 * was stored twice, under two cursors, is applied once. Kept next to the
 * cursors, in blocks, the oldest dropped first.
 */
export class AppliedEvents {
  private readonly seen = new Map<string, { at: number; block: Block }>();
  private readonly blocks: Block[] = [];
  private current?: Block;
  private newest = 0;
  private prefix?: string;
  private loading?: Promise<void>;

  constructor(
    private readonly store: ScopedStore,
    private readonly topic: string,
    private readonly opts: AppliedEventsOptions,
    private readonly log: Logger,
  ) {}

  /** Reads what an earlier session applied. Events wait for it. */
  load(): Promise<void> {
    return (this.loading ??= this.read().catch((err) => this.log.warn('applied events could not be read', { topic: this.topic, err })));
  }

  /** Whether this consumer already applied the event. */
  has(e: WireEvent): boolean {
    const id = logicalIdOf(e);
    const before = id === undefined ? undefined : this.seen.get(id);
    return !!before && (!e.idempotencyShared || Math.abs(e.serverTsMs - before.at) < SHARED_KEY_WINDOW_MS);
  }

  /** Records the event, applied now or before. Resolves once it is stored. */
  async add(e: WireEvent): Promise<void> {
    const id = logicalIdOf(e);
    if (id === undefined) return;
    // A repeat says nothing new about a key that always names the same event.
    if (!e.idempotencyShared && this.seen.has(id)) return;
    const block = this.current && this.current.events.length < BLOCK ? this.current : this.newBlock();
    block.events.push([id, e.serverTsMs]);
    this.remember(id, e.serverTsMs, block);
    await this.write(block);
  }

  private remember(id: string, at: number, block: Block): void {
    this.seen.set(id, { at, block });
    this.newest = Math.max(this.newest, at);
  }

  private newBlock(): Block {
    const order = Date.now().toString(36).padStart(9, '0');
    const block = { key: `${this.family}${order}-${Math.random().toString(36).slice(2, 10)}`, events: [] };
    this.blocks.push(block);
    this.current = block;
    this.dropOld();
    return block;
  }

  private get family(): string {
    return `${KEYS.applied}${encodeURIComponent(this.topic)}/${encodeURIComponent(this.opts.name)}/`;
  }

  /** Drops the oldest blocks that are past the limits. */
  private dropOld(): void {
    const tooOld = (b: Block) => b.events.every(([, at]) => at < this.newest - this.opts.maxAgeMs);
    while (this.blocks.length > 1) {
      const oldest = this.blocks[0]!;
      if (this.seen.size - oldest.events.length < this.opts.maxEntries && !tooOld(oldest)) return;
      this.blocks.shift();
      for (const [id] of oldest.events) if (this.seen.get(id)?.block === oldest) this.seen.delete(id);
      const { prefix } = this;
      if (prefix === undefined) continue;
      void (async () => this.store.store.delete(prefix + oldest.key))().catch((err) => this.log.warn('applied events not pruned', { err }));
    }
  }

  private async read(): Promise<void> {
    const prefix = (this.prefix = await this.store.scope());
    for (const full of (await this.store.store.keys(prefix + this.family)).sort()) {
      const value = await this.store.store.get(full);
      if (value === undefined) continue;
      let events: Block['events'];
      try {
        events = JSON.parse(value) as Block['events'];
      } catch {
        continue;
      }
      const block = { key: full.slice(prefix.length), events };
      this.blocks.push(block);
      for (const [id, at] of events) this.remember(id, at, block);
    }
    this.dropOld();
  }

  private async write(block: Block): Promise<void> {
    // Another identity signed in meanwhile: this one's data is gone.
    if (this.prefix === undefined || this.prefix !== this.store.prefix) return;
    try {
      await this.store.store.set(this.prefix + block.key, JSON.stringify(block.events));
      // Or while it was written, after the rest was wiped.
      if (this.prefix !== this.store.prefix) await this.store.store.delete(this.prefix + block.key);
    } catch (err) {
      this.log.warn('an applied event could not be recorded; it may be handled twice', { topic: this.topic, err });
    }
  }
}
