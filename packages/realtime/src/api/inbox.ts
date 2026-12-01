import { Code } from '../shared/codes';
import { RealtimeError } from '../shared/errors';

/** Each iterator owns its own bounded queue; a stalled pull cannot block callbacks. */
export interface IteratorBudget { bytes: number; count: number; owners: number; }

export class AsyncInbox<M> {
  private readonly queue: { message: M; bytes: number }[] = [];
  private bytes = 0;
  private wake?: () => void;
  private closed = false;
  private error?: Error;
  private released = false;

  constructor(private readonly budget: IteratorBudget) {
    if (budget.owners >= 1024) throw new RealtimeError(Code.QueueFull, { local: true, message: 'client iterator limit exceeded' });
    budget.owners++;
  }

  offer(message: M, bytes: number): boolean {
    if (this.closed) return false;
    if (this.queue.length >= 256 || this.bytes + bytes > 2 * 1024 * 1024 || this.budget.count >= 8192 || this.budget.bytes + bytes > 8 * 1024 * 1024) {
      this.close(new RealtimeError(Code.QueueFull, { local: true, message: 'iterator backlog exceeded; resume using an explicit cursor' }));
      return false;
    }
    this.queue.push({ message, bytes });
    this.bytes += bytes;
    this.budget.bytes += bytes;
    this.budget.count++;
    this.wake?.();
    return true;
  }

  close(error?: Error, drain = false): void {
    if (this.closed && drain) return;
    this.closed = true;
    this.error ??= error;
    if (!drain) {
      this.budget.count -= this.queue.length;
      this.budget.bytes -= this.bytes;
      this.queue.length = 0; this.bytes = 0;
    }
    if (!this.queue.length && !this.released) { this.released = true; this.budget.owners--; }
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
