import type { Uuid128 } from '../transport';
import { peekJwt } from './token';

interface ResumeState {
  /** The token `resumeToken` was issued for, sent in the `Hello` that resumes. */
  helloToken: string;
  resumeToken: Uint8Array;
  sessionId: Uuid128;
  expiresAtMs: number;
}

/** Credentials belong to one client and must stay out of stores, public snapshots and diagnostics. */
export class SessionResume {
  #state?: ResumeState;
  #timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly enabled: boolean, private readonly now: () => number) {}

  get current(): ResumeState | undefined {
    if (this.#state && this.#state.expiresAtMs - this.now() <= 30_000) this.clear();
    return this.#state;
  }

  /** Renewals may extend a session, but must never restore a former identity or broader rights. */
  retainFor(token: string): void {
    const saved = this.#state;
    if (!saved || saved.helloToken === token) return;
    const a = peekJwt(saved.helloToken);
    const b = peekJwt(token);
    if (
      a.seg !== b.seg ||
      a.sub !== b.sub ||
      a.kind !== b.kind ||
      a.presence !== b.presence ||
      a.akid !== b.akid ||
      JSON.stringify(a.cap) !== JSON.stringify(b.cap)
    ) {
      this.clear();
    }
  }

  /** Keeps what a `Welcome`, or the answer to a renewal, resumes with. Its parts only work together. */
  replace(helloToken: string, next: { resumeToken?: Uint8Array; sessionId: Uuid128; expiresAtMs: number }): void {
    this.clear();
    const { resumeToken, sessionId, expiresAtMs } = next;
    const remaining = expiresAtMs - this.now() - 30_000;
    if (!this.enabled || !resumeToken?.length || remaining <= 0) return;
    this.#state = { helloToken, resumeToken: Uint8Array.from(resumeToken), sessionId, expiresAtMs };
    this.#timer = setTimeout(() => this.clear(), Math.min(remaining, 2_147_483_647));
  }

  clear(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#state = undefined;
  }
}
