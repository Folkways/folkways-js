import type { Uuid128, Welcome } from '../transport';
import { peekJwt } from './token';

interface ResumeState {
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

  replace(helloToken: string, welcome: Welcome): void {
    this.clear();
    const { resumeToken, sessionId, expiresAtMs } = welcome;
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
