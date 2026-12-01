import { Code } from '../shared/codes';
import { RealtimeError } from '../shared/errors';

/** Each iterator owns its own bounded queue; a stalled pull cannot block callbacks. */
export class AsyncInbox<M> {
  private readonly queue: { message: M; bytes: number }[] = [];
  private bytes = 0;
  private wake?: () => void;
  private closed = false;
  private error?: Error;

  offer(message: M, bytes: number): boolean {
    if (this.closed) return false;
    if (this.queue.length >= 256 || this.bytes + bytes > 2 * 1024 * 1024) {
      this.close(new RealtimeError(Code.QueueFull, { local: true, message: 'iterator backlog exceeded; resume using an explicit cursor' }));
      return false;
    }
    this.queue.push({ message, bytes });
    this.bytes += bytes;
    this.wake?.();
    return true;
  }

  close(error?: Error, drain = false): void {
    if (this.closed && drain) return;
    this.closed = true;
    this.error ??= error;
    if (!drain) { this.queue.length = 0; this.bytes = 0; }
    this.wake?.();
  }

  async *iterate(): AsyncGenerator<M> {
    try {
      for (;;) {
        const item = this.queue.shift();
        if (item) {
          this.bytes -= item.bytes;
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
