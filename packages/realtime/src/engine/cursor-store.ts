import type { Cursor } from '../shared/cursor';

/**
 * Where the last processed cursor of each topic is kept, so a subscription
 * can resume after a reconnect or a reload. Methods may be async. Backed by
 * the store port (`ScopedStore.cursors()`).
 */
export interface CursorStore {
  retain?(topic: string): void;
  release?(topic: string): void;
  get(topic: string): Cursor | undefined | Promise<Cursor | undefined>;
  set(topic: string, cursor: Cursor): void | Promise<void>;
  delete?(topic: string): void | Promise<void>;
}

/**
 * Where the cursor of a topic is kept a second time once the gap after it was
 * handled and led to an epoch with no event yet. It counts while it equals the
 * topic's own cursor, whose stored form older versions of the SDK read too. No
 * topic name ends in a newline.
 */
export const epochGoneKey = (topic: string): string => `${topic}\n`;

/** Keeps cursors in memory (tests). */
export function memoryCursorStore(): CursorStore {
  const map = new Map<string, Cursor>();
  return {
    get: (topic) => map.get(topic),
    set: (topic, c) => {
      map.set(topic, c);
    },
    delete: (topic) => {
      map.delete(topic);
    },
  };
}
