/**
 * Layer 2: the engine. Layer 1 imports from here only; this module also
 * re-exports the few wire types layer 1 needs, so it never reaches layer 3.
 */
export { Engine, type ConnectionState, type EngineConfig, type EngineEvents, type PublishContext, type ReconnectInfo, type ReconnectOptions } from './engine';
export type { FlowState } from './publish-queue';
export { AppliedEvents, type AppliedEventsOptions, SHARED_KEY_WINDOW_MS, logicalIdOf } from './applied-events';
export type { SavedPublish, UnresolvedInfo } from './recoverable';
export type { CloseInfo, SessionInfo } from './session';
export type { ActiveInfo, DeliveredEvent, GapInfo, StoredValue, SubscribeSpec, TopicEntry, TopicListener, ValueMaps } from './subscriptions';
export { type CursorStore, memoryCursorStore } from './cursor-store';
export { KEYS, ScopedStore, type Store, type StoreCipher, memoryStore, scopePrefix } from './store';
export { type CacheLimits, MessageCache } from './cache';
export { type PeekedClaims, type TokenProvider, type TokenReason, type TokenSource, authUrlProvider, peekJwt, publishableKeyProvider } from './token';
export {
  AckMode,
  ContentType,
  DEFAULT_LIMITS,
  DeliveryClass,
  GapReason,
  OnGap,
  StartAt,
  type FetchLike,
  type Header,
  type Limits,
  type PubAck,
  type PublishBody,
  type RequestTransport,
  type StreamTransport,
  type TransportKind,
  type WebSocketConstructor,
  type WireEvent,
} from '../transport';
