/** Elapsed local time for signal TTLs; independent of wall-clock corrections. */
export const signalNow = (): number => globalThis.performance?.now() ?? Date.now();
