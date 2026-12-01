import type { Logger } from '../shared/logger';
import { format128, parse128 } from '../shared/random';
import { type DeliveryClass, type WireEvent } from '../transport';
import { KEYS, type ScopedStore, type StoreCipher } from './store';

export interface CacheLimits {
  /** Stream events kept per topic. */
  readonly messagesPerTopic: number;
  /** Estimated retained bytes of cached stream and KV events across all topics. */
  readonly maxBytes: number;
}

export interface CachedTopic {
  readonly messages: WireEvent[];
  readonly values: { readonly event: WireEvent; readonly delivery: DeliveryClass }[];
}

type Json = Record<string, unknown>;

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function encodeEvent(e: WireEvent): Json {
  return {
    ...e,
    topicId: e.topicId.toString(),
    epoch: e.epoch.toString(),
    seq: e.seq.toString(),
    version: e.version?.toString(),
    expiresAtMs: e.expiresAtMs?.toString(),
    payload: toBase64(e.payload),
    uid: e.uid ? format128(e.uid) : undefined,
  };
}

export function decodeEvent(o: Json): WireEvent {
  return {
    ...(o as object),
    topicId: BigInt(o.topicId as string),
    epoch: BigInt(o.epoch as string),
    seq: BigInt(o.seq as string),
    version: o.version == null ? undefined : BigInt(o.version as string),
    expiresAtMs: o.expiresAtMs == null ? undefined : BigInt(o.expiresAtMs as string),
    payload: fromBase64(o.payload as string),
    uid: o.uid ? parse128(o.uid as string) : undefined,
  } as WireEvent;
}

/**
 * A bounded cache of what the node already sent: recent stream
 * events per topic and kv values, in a persistent store, so a reload can
 * render at once and then catch up. Signals are never stored. Writes are
 * coalesced per topic.
 */
export class MessageCache {
  private readonly messages = new Map<string, WireEvent[]>();
  private readonly sizes = new Map<string, number>();
  private readonly valueSizes = new Map<string, number>();
  private readonly topics = new Map<string, true>();
  private total = 0;
  private readonly dirty = new Map<string, Set<'m' | 'v'>>();
  private readonly values = new Map<string, CachedTopic['values']>();
  private flushTimer?: ReturnType<typeof setTimeout>;
  private flushing?: Promise<void>;
  private readonly evicted = new Set<string>();
  private pruneUnknown = false;
  private readonly persisted = new Map<string, [number, number]>();
  private diskBytes = 0;
  private indexed = false;
  private generation = 0;

  get size(): number { return this.topics.size; }
  get bytes(): number { return this.total; }

  reset(): void {
    this.generation++;
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.messages.clear(); this.values.clear(); this.sizes.clear(); this.valueSizes.clear();
    this.topics.clear(); this.dirty.clear(); this.evicted.clear(); this.pruneUnknown = false; this.total = 0;
    this.persisted.clear(); this.diskBytes = 0; this.indexed = false;
  }

  constructor(
    private readonly store: ScopedStore,
    private readonly limits: CacheLimits,
    private readonly log: Logger,
    private readonly cipher?: StoreCipher,
  ) {}

  get enabled(): boolean {
    return this.store.store.persistent;
  }

  /** What an earlier page load cached for `topic`. */
  async load(topic: string): Promise<CachedTopic> {
    const empty: CachedTopic = { messages: [], values: [] };
    if (!this.enabled) return empty;
    try {
      const gen = this.generation;
      const prefix = await this.store.scope();
      if (gen !== this.generation) return empty;
      const [m, v] = await Promise.all([this.read(prefix, KEYS.messages, topic), this.read(prefix, KEYS.values, topic)]);
      if (gen !== this.generation || prefix !== this.store.prefix) return empty;
      const messages = ((m as Json[] | undefined) ?? []).slice(-this.limits.messagesPerTopic).map(decodeEvent);
      const values = ((v as { e: Json; d: DeliveryClass }[] | undefined) ?? []).map((x) => ({ event: decodeEvent(x.e), delivery: x.d }));
      this.touch(topic);
      if (!this.messages.has(topic)) this.setMessages(topic, messages);
      if (!this.values.has(topic)) this.replaceValues(topic, values);
      this.evict();
      return { messages: this.messages.get(topic) ?? [], values: this.values.get(topic) ?? [] };
    } catch (err) {
      this.log.warn('cache read failed', { topic, err });
      return empty;
    }
  }

  /** A stream event was delivered. */
  addMessage(topic: string, e: WireEvent): void {
    if (!this.enabled) return;
    const list = [...(this.messages.get(topic) ?? []), e].slice(-this.limits.messagesPerTopic);
    this.touch(topic);
    this.setMessages(topic, list);
    this.evict();
    if (this.topics.has(topic)) this.markDirty(topic, 'm');
  }

  /** The kv values of a topic changed. */
  setValues(topic: string, values: CachedTopic['values']): void {
    if (!this.enabled) return;
    this.touch(topic);
    this.replaceValues(topic, values);
    this.evict();
    if (this.topics.has(topic)) this.markDirty(topic, 'v');
  }

  /** Writes pending cache work serially; never lets overlapping flushes accumulate. */
  async flush(): Promise<void> {
    clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    if (this.flushing) await this.flushing;
    if (this.flushing) return this.flush();
    if (this.dirty.size === 0 && !this.evicted.size && !this.pruneUnknown) return;
    const gen = this.generation;
    this.flushing = this.flushWork(gen);
    try { await this.flushing; }
    finally {
      this.flushing = undefined;
      if (this.dirty.size || this.evicted.size || this.pruneUnknown) this.flushTimer ??= setTimeout(() => void this.flush(), 50);
    }
  }

  private async flushWork(gen: number): Promise<void> {
    try {
      const prefix = await this.store.scope();
      if (gen !== this.generation || prefix !== this.store.prefix) return;
      if (!this.indexed) await this.indexDisk(prefix, gen);
      if (gen !== this.generation || prefix !== this.store.prefix) return;
      const work = [...this.dirty];
      this.dirty.clear();
      const evicted = [...this.evicted]; this.evicted.clear();
      const pruneUnknown = this.pruneUnknown; this.pruneUnknown = false;
      if (pruneUnknown) {
        for (const topic of this.persisted.keys()) {
          if (gen !== this.generation || prefix !== this.store.prefix) return;
          if (!this.topics.has(topic)) await this.deleteTopic(prefix, gen, topic);
        }
      }
      for (const topic of evicted) {
        if (gen !== this.generation || prefix !== this.store.prefix) return;
        if (!this.topics.has(topic)) await this.deleteTopic(prefix, gen, topic);
      }
      for (const [topic, kinds] of work) {
        if (gen !== this.generation || prefix !== this.store.prefix) break;
        if (!this.topics.has(topic)) continue;
        try {
          if (kinds.has('m')) await this.write(prefix, gen, KEYS.messages, topic, (this.messages.get(topic) ?? []).map(encodeEvent));
          if (gen !== this.generation || prefix !== this.store.prefix) break;
          if (kinds.has('v')) await this.write(prefix, gen, KEYS.values, topic, (this.values.get(topic) ?? []).map((x) => ({ e: encodeEvent(x.event), d: x.delivery })));
        } catch (err) { this.log.warn('cache write failed', { topic, err }); }
      }
      // Eviction uses serialized lengths, never reads persisted values on the flush path.
      if (gen === this.generation && prefix === this.store.prefix) await this.pruneDisk(prefix, gen);
    } catch (err) { this.log.warn('cache flush failed', { err }); }
  }

  private current(prefix: string, gen: number): boolean {
    return gen === this.generation && prefix === this.store.prefix;
  }

  private account(topic: string, family: string, size: number): void {
    const sizes = this.persisted.get(topic) ?? [0, 0];
    const i = family === KEYS.messages ? 0 : 1;
    this.diskBytes += size - sizes[i]!;
    sizes[i] = size;
    if (sizes[0] || sizes[1]) this.persisted.set(topic, sizes);
    else this.persisted.delete(topic);
  }

  private async deleteTopic(prefix: string, gen: number, topic: string): Promise<void> {
    for (const family of [KEYS.messages, KEYS.values]) {
      if (!this.current(prefix, gen)) return;
      await this.store.store.delete(prefix + family + encodeURIComponent(topic));
      if (this.current(prefix, gen)) this.account(topic, family, 0);
    }
  }

  /** Reconcile once per identity scope, bounding the index while reading legacy keys. */
  private async indexDisk(prefix: string, gen: number): Promise<void> {
    for (const family of [KEYS.messages, KEYS.values]) {
      for (const key of await this.store.store.keys(prefix + family)) {
        if (!this.current(prefix, gen)) return;
        const topic = decodeURIComponent(key.slice(prefix.length + family.length));
        const value = await this.store.store.get(key);
        if (!this.current(prefix, gen)) return;
        this.account(topic, family, value?.length ?? 0);
        await this.pruneDisk(prefix, gen);
      }
    }
    if (this.current(prefix, gen)) this.indexed = true;
  }

  private async pruneDisk(prefix: string, gen: number): Promise<void> {
    while (this.diskBytes > this.limits.maxBytes * 2 || this.persisted.size > 256) {
      if (!this.current(prefix, gen)) return;
      let victim = this.persisted.keys().next().value as string;
      for (const topic of this.persisted.keys()) {
        if (!this.topics.has(topic)) { victim = topic; break; }
      }
      await this.deleteTopic(prefix, gen, victim);
    }
  }

  private eventBytes(e: WireEvent): number {
    return e.payload.byteLength + 128 + 2 * ((e.name?.length ?? 0) + (e.key?.length ?? 0) + e.publisher.length);
  }

  private touch(topic: string): void {
    this.topics.delete(topic);
    this.topics.set(topic, true);
  }

  private setMessages(topic: string, list: WireEvent[]): void {
    const size = list.reduce((n, e) => n + this.eventBytes(e), 0);
    this.total += size - (this.sizes.get(topic) ?? 0);
    this.sizes.set(topic, size);
    this.messages.set(topic, list);
  }

  private replaceValues(topic: string, values: CachedTopic['values']): void {
    const size = values.reduce((n, v) => n + this.eventBytes(v.event), 0);
    this.total += size - (this.valueSizes.get(topic) ?? 0);
    this.valueSizes.set(topic, size);
    this.values.set(topic, values);
  }

  /** Evict whole optional cache entries; never truncate the authoritative live KV state. */
  private evict(): void {
    while (this.total > this.limits.maxBytes || this.topics.size > 256) {
      const topic = this.topics.keys().next().value;
      if (topic === undefined) break;
      this.total -= (this.sizes.get(topic) ?? 0) + (this.valueSizes.get(topic) ?? 0);
      this.topics.delete(topic); this.sizes.delete(topic); this.valueSizes.delete(topic);
      this.messages.delete(topic); this.values.delete(topic); this.dirty.delete(topic);
      if (this.evicted.size < 256) this.evicted.add(topic);
      else this.pruneUnknown = true;
      if (!this.flushing) this.flushTimer ??= setTimeout(() => void this.flush(), 50);
    }
  }

  private markDirty(topic: string, kind: 'm' | 'v'): void {
    let kinds = this.dirty.get(topic);
    if (!kinds) this.dirty.set(topic, (kinds = new Set()));
    kinds.add(kind);
    if (!this.flushing) this.flushTimer ??= setTimeout(() => void this.flush(), 50);
  }

  private async read(prefix: string, family: string, topic: string): Promise<unknown> {
    let v = await this.store.store.get(prefix + family + encodeURIComponent(topic));
    if (v === undefined || v.length > this.limits.maxBytes * 4) return undefined;
    if (this.cipher) v = await this.cipher.decrypt(v);
    if (v.length > this.limits.maxBytes * 4) return undefined;
    return JSON.parse(v);
  }

  private async write(prefix: string, gen: number, family: string, topic: string, data: unknown): Promise<void> {
    let v = JSON.stringify(data);
    if (this.cipher) v = await this.cipher.encrypt(v);
    if (gen !== this.generation || prefix !== this.store.prefix) return;
    await this.store.store.set(prefix + family + encodeURIComponent(topic), v);
    if (this.current(prefix, gen)) this.account(topic, family, v.length);
  }
}
