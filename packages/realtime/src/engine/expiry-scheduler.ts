/** One deadline per key and one timer per scheduler. Updating a key replaces
 * its deadline in place, so frequent refreshes cannot accumulate stale heap nodes.
 * Kept independent of payloads: the registry owns signal values.
 */
export class ExpiryScheduler<K> {
  private readonly heap: { key: K; at: number }[] = [];
  private readonly positions = new Map<K, number>();
  private timer?: ReturnType<typeof setTimeout>;
  private armedAt?: number;

  constructor(private readonly now: () => number, private readonly expired: (keys: readonly K[]) => void) {}

  get size(): number { return this.heap.length; }

  set(key: K, at: number): void {
    if (!Number.isFinite(at)) throw new RangeError('expiry deadline must be finite');
    const i = this.positions.get(key);
    if (i === undefined) {
      this.positions.set(key, this.heap.length);
      this.heap.push({ key, at });
      this.up(this.heap.length - 1);
    } else {
      const old = this.heap[i]!.at;
      this.heap[i]!.at = at;
      if (at < old) this.up(i);
      else this.down(i);
    }
    this.arm();
  }

  delete(key: K): void {
    const i = this.positions.get(key);
    if (i === undefined) return;
    this.removeAt(i);
    this.arm();
  }

  clear(): void {
    this.heap.length = 0;
    this.positions.clear();
    clearTimeout(this.timer);
    this.timer = undefined;
    this.armedAt = undefined;
  }

  private removeAt(i: number): K {
    const removed = this.heap[i]!;
    const last = this.heap.pop()!;
    this.positions.delete(removed.key);
    if (i < this.heap.length) {
      this.heap[i] = last;
      this.positions.set(last.key, i);
      if (i > 0 && last.at < this.heap[Math.floor((i - 1) / 2)]!.at) this.up(i);
      else this.down(i);
    }
    return removed.key;
  }

  private swap(a: number, b: number): void {
    const left = this.heap[a]!;
    const right = this.heap[b]!;
    this.heap[a] = right;
    this.heap[b] = left;
    this.positions.set(right.key, a);
    this.positions.set(left.key, b);
  }

  private up(start: number): void {
    let i = start;
    while (i > 0) {
      const parent = Math.floor((i - 1) / 2);
      if (this.heap[parent]!.at <= this.heap[i]!.at) break;
      this.swap(parent, i);
      i = parent;
    }
  }

  private down(start: number): void {
    let i = start;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      if (left >= this.heap.length) return;
      const child = right < this.heap.length && this.heap[right]!.at < this.heap[left]!.at ? right : left;
      if (this.heap[i]!.at <= this.heap[child]!.at) return;
      this.swap(i, child);
      i = child;
    }
  }

  private arm(): void {
    const at = this.heap[0]?.at;
    // An already scheduled earlier wake is safe: it will recheck the heap.
    // Do not cancel/recreate a timer on every refresh of the earliest key.
    if (at !== undefined && this.timer !== undefined && this.armedAt !== undefined && this.armedAt <= at) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.armedAt = at;
    if (at === undefined) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.armedAt = undefined;
      const now = this.now();
      const keys: K[] = [];
      while (this.heap.length && this.heap[0]!.at <= now) keys.push(this.removeAt(0));
      try {
        if (keys.length) this.expired(keys);
      } finally {
        this.arm();
      }
    }, Math.min(2_147_483_647, Math.max(0, Math.ceil(at - this.now()))));
    // A timer for ephemeral state must not keep a Node process alive.
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }
}
