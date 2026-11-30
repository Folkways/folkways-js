const NO_EXPIRY = (1n << 64n) - 1n;
const MAX_TTL = 0xffffffffn;

/** Elapsed local time for signal TTLs; independent of wall-clock corrections. */
export const signalNow = (): number => globalThis.performance?.now() ?? Date.now();

/**
 * Converts a service signal deadline to a local monotonic one without
 * comparing wall clocks. Undefined when the packet carries no usable
 * metadata (older services): the caller falls back to `signalTtlMs`.
 */
export function signalDeadlineFromPacket(expiry: bigint, serverTime: bigint, receivedAt: number): number | undefined {
  if (expiry === 0n) return undefined;
  if (expiry === NO_EXPIRY) return Infinity;
  if (serverTime === 0n) return undefined;
  const remaining = expiry - serverTime;
  return receivedAt + Number(remaining <= 0n ? 0n : remaining > MAX_TTL ? MAX_TTL : remaining);
}

