import type { WireEvent } from '../transport';

/** Estimated logical bytes of a retained wire event, including headers. */
export function eventBytes(event: WireEvent): number {
  let bytes = event.payload.byteLength + 128 + 2 * ((event.name?.length ?? 0) + (event.key?.length ?? 0) + event.publisher.length);
  for (const [k, value] of event.headers ?? []) bytes += 2 * (k.length + value.length) + 32;
  return bytes;
}
