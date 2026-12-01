import { Code } from '../shared/codes';
import { RealtimeError } from '../shared/errors';

/** Each iterator owns its own bounded queue; a stalled pull cannot block callbacks. */
export interface IteratorBudget { bytes: number; count: number; owners: Set<AsyncInbox<unknown>>; }

export class AsyncInbox<M> {
  private readonly queue: { message: M; bytes: number }[] = [];
  private bytes = 0;
  private wake?: () => void;
  private closed = false;
  private error?: Error;


  constructor(private readonly budget: IteratorBudget) {
    if (budget.owners.size >= 1024) throw new RealtimeError(Code.QueueFull, { local: true, message: 'client iterator limit exceeded' });
    budget.owners.add(this);
  }

  offer(message: M, bytes: number): boolean {
    if (this.closed) return false;
    if (this.queue.length >= 256 || this.bytes + bytes > 2 * 1024 * 1024) return this.overflow();
    const budget = this.budget;
    while (budget.count >= 8192 || budget.bytes + bytes > 8 * 1024 * 1024) {
      const bytePressure = budget.bytes + bytes > 8 * 1024 * 1024;
      let victim: AsyncInbox<unknown> = this;
      for (const candidate of budget.owners) {
        if (bytePressure ? candidate.bytes > victim.bytes : candidate.queue.length > victim.queue.length) victim = candidate;
      }
      if (victim === this) return this.overflow();
      victim.overflow();
    }
    this.queue.push({ message, bytes });
    this.bytes += bytes;
    this.budget.bytes += bytes;
    this.budget.count++;
    this.wake?.();
    return true;
  }

  private overflow(): false {
    this.close(new RealtimeError(Code.QueueFull, { local: true, message: 'iterator backlog exceeded; resume using an explicit cursor' }));
    return false;
  }

  close(error?: Error): void {
    this.closed = true;
    this.error ??= error;
    this.budget.count -= this.queue.length;
    this.budget.bytes -= this.bytes;
    this.queue.length = 0; this.bytes = 0;
    this.budget.owners.delete(this);
    this.wake?.();
  }

  async *iterate(): AsyncGenerator<M> {
    try {
      for (;;) {
        const item = this.queue.shift();
        if (item) {
          this.bytes -= item.bytes;
          this.budget.bytes -= item.bytes;
          this.budget.count--;
          yield item.message;
          continue;
        }
        if (this.closed) break;
        await new Promise<void>((resolve) => { this.wake = resolve; });
        this.wake = undefined;
      }
      if (this.error) throw this.error;
    } finally { this.close(); }
  }
}
