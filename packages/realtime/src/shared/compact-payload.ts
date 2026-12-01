/** Detach a retained payload only when its backing allocation is substantially larger.
 * A typed-array constructor always copies, including Node Buffer subviews.
 * Small or already compact allocations remain zero-copy.
 */
export function compactPayload(payload: Uint8Array): Uint8Array {
  const size = payload.buffer.byteLength;
  return size - payload.byteLength >= 4096 && payload.byteLength <= size / 4
    ? new Uint8Array(payload)
    : payload;
}
