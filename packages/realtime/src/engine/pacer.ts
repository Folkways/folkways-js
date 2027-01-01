import type { Limits } from '../transport';

/** Stays under the node's rate, whose clock and count differ a little from ours. */
const SHARE = 0.9;
const MAX_TOPICS = 1_000;

/** The node's token bucket, as far as this client can follow it. */
class Bucket {
  constructor(
    private readonly perMs: number,
    private readonly size: number,
    private tokens: number,
    private at: number,
  ) {}

  waitMs(now: number): number {
    this.refill(now);
    return this.tokens >= 1 ? 0 : Math.ceil((1 - this.tokens) / this.perMs);
  }

  take(): void {
    this.tokens--;
  }

  empty(now: number): void {
    this.refill(now);
    this.tokens = Math.min(this.tokens, 0);
  }

  private refill(now: number): void {
    this.tokens = Math.min(this.size, this.tokens + Math.max(0, now - this.at) * this.perMs);
    this.at = now;
  }
}

function bucket(rate: number | undefined, burst: number | undefined, full: boolean, now: number): Bucket | undefined {
  if (!rate) return undefined;
  const size = Math.max(1, burst ?? rate);
  return new Bucket((rate * SHARE) / 1_000, size, full ? size : Math.max(1, Math.min(rate * SHARE, size)), now);
}

/**
 * Spaces publishes out under the rates the node announced for this session.
 * Sending a backlog at once would have the node refuse some and take later
 * ones, which then end up in front.
 */
export class Pacer {
  private readonly connection?: Bucket;
  private readonly segment?: Bucket;
  private readonly topics = new Map<string, Bucket | undefined>();

  constructor(
    private readonly limits: Limits,
    now: number,
  ) {
    this.connection = bucket(limits.publishPerSec, limits.publishBurst, true, now);
    // Others, and this client's earlier connection, draw on these too: they may not be full.
    this.segment = bucket(limits.segmentPublishPerSec, limits.segmentPublishBurst, false, now);
  }

  /** How long the next publish on `topic` should wait; 0: it can go now. */
  waitMs(topic: string, now: number): number {
    return Math.max(...this.all(topic, now).map((b) => b?.waitMs(now) ?? 0));
  }

  /** One goes out. */
  spend(topic: string, now: number): void {
    for (const b of this.all(topic, now)) b?.take();
  }

  /** The node refused one for its rate: it has nothing left. */
  refused(topic: string, now: number): void {
    for (const b of this.all(topic, now)) b?.empty(now);
  }

  private all(topic: string, now: number): (Bucket | undefined)[] {
    if (!this.topics.has(topic)) {
      if (this.topics.size >= MAX_TOPICS) this.topics.delete(this.topics.keys().next().value!);
      this.topics.set(topic, bucket(this.limits.topicPublishPerSec, this.limits.topicPublishBurst, false, now));
    }
    return [this.connection, this.segment, this.topics.get(topic)];
  }
}
