import type { Cursor } from '../shared/cursor';

/** A cursor as it is saved. */
export interface SavedCursor extends Cursor {
  /** The gap after it was handled, and led to an epoch with no event yet. */
  readonly epochGone?: boolean;
}

/**
 * Where the last processed cursor of each topic is kept, so a subscription
 * can resume after a reconnect or a reload. Methods may be async. Backed by
 * the store port (`ScopedStore.cursors()`).
 */
export interface CursorStore {
  retain?(topic: string): void;
  release?(topic: string): void;
  get(topic: string): SavedCursor | undefined | Promise<SavedCursor | undefined>;
  set(topic: string, cursor: SavedCursor): void | Promise<void>;
  delete?(topic: string): void | Promise<void>;
}

/** Keeps cursors in memory (tests). */
export function memoryCursorStore(): CursorStore {
  const map = new Map<string, SavedCursor>();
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
