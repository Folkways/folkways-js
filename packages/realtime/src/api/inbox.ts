/** A consumer owns each delivery until its next iteration or cancellation.
 * Outstanding offers remain charged to the engine's inbound budget. */
export class AsyncInbox<M> {
  private readonly queue: { message: M; release: () => void }[] = [];
  private wake?: () => void;
  private current?: () => void;
  private closed = false;
  private error?: Error;

  offer(message: M): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((release) => {
      this.queue.push({ message, release });
      this.wake?.();
    });
  }

  close(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.error = error;
    this.current?.();
    this.current = undefined;
    for (const item of this.queue) item.release();
    this.queue.length = 0;
    this.wake?.();
  }

  async *iterate(): AsyncGenerator<M> {
    try {
      while (!this.closed) {
        const item = this.queue.shift();
        if (!item) {
          await new Promise<void>((resolve) => { this.wake = resolve; });
          this.wake = undefined;
          continue;
        }
        this.current = item.release;
        try { yield item.message; }
        finally { item.release(); this.current = undefined; }
      }
      if (this.error) throw this.error;
    } finally { this.close(); }
  }
}
