# @folkwaysio/realtime

## 0.2.0

0.2 makes memory use explicit and bounded, adds backend APIs for members, direct messages, personal topics, kick and revoke, and follows the node's rate limits and flow control. It has breaking changes: read [Migrating from 0.1](https://docs.folkways.io/docs/js-sdk/migration) before you upgrade.

**Breaking changes at a glance**

- Topic handles are lightweight addresses. Messages and values are kept only while a view is open (`messages.open()`, `values(event).open()`).
- `QueueFull` now comes from several budgets: pending publishes, a topic's inbound work and each iterator's buffer.
- `defineTopic().rule()` returns a new shape with options on each event. Export your rules again.
- `AuthRevoked` is terminal: the client stops reconnecting until you give it a new token.

### Minor Changes

- 9ddc91a: **Breaking:** make topic handles lightweight and reactive views explicitly owned. Headless publishers and subscribers no longer retain implicit message histories. Open view leases or use reactive subscription cleanup. Add bounded pending publishes, inbound work, live state and resident cache, isolated bounded iteration (iterator overflow throws QueueFull only for the affected iterator; terminal topic failure throws its error and discards buffered messages; explicit unsubscribe, client close and identity change finish iteration), identity cleanup and local resource diagnostics. See [Migrating from 0.1](https://docs.folkways.io/docs/js-sdk/migration) and [Client resource management](https://docs.folkways.io/docs/js-sdk/resource-management).
- deb13d8: **Breaking:** `defineTopic().rule()` returns a different `TopicRule` shape, matching what the service reads. Event options now sit on each event, and the separate maps are gone:

  - `events` maps each event name to `{ delivery, key_is_publisher?, ttl_ms? }` instead of a bare delivery type.
  - The top-level `keyIsPublisher` and `ttlMs` fields are removed.
  - `strict_events: true` is always set.

  Code that reads `rule().events[name]` as a string, or reads `rule().keyIsPublisher` or `rule().ttlMs`, must be updated. Rules exported in the old shape lost their key and lifetime options when pasted into the dashboard, so export them again. `defineTopic()` inputs are unchanged.

  Event names are validated against the 64-byte UTF-8 limit in definitions and in client and server publishing. The docs now separate cursors and display ids from the stable `uid`.

- 0547cb4: Add typed backend direct and group message room opening with validated members and invitation metadata, scoped service authentication, and per-member duplicate indicators.

  Invitation `data` follows JSON serialization for object properties set to `undefined`, which are left out. Values JSON cannot represent are still rejected: `undefined` array elements, functions, symbols, BigInt, non-finite numbers and circular references.

- 91bebb3: Allow authorized backend publishing to personal topics using `Rest.publish()`. Validate the single-level identity and preserve restrictions on other reserved topics and service-token permissions.

  Personal topics carry stream events only: `Rest.publish()` rejects `kv` delivery to `$user/…` locally with `InvalidArgument` instead of sending a request the service refuses.

- e5c31b1: Follow the node's rate limits and flow control:

  - `session.limits` shows the rate limits the node announces for the segment's plan and preset: `publishPerSec`, `publishBurst`, `topicPublishPerSec`, `topicPublishBurst`, `segmentPublishPerSec`, `segmentPublishBurst`, `inboundBytesPerSec`, `outboundBytesPerSec`, `maxSubscribersPerTopic`, `subscribesPerMin`, `topicCreatesPerMin` and `newConnectionsPerMin`. Each is absent when the node does not announce it (older nodes, and HTTP).
  - `Flow` from the node is honoured. While `throttled`, publishes go out in batches; while `paused`, they wait in the queue until the node resumes (their `publishTimeoutMs` still runs), up to `offlineQueue.maxSize` (beyond it, or with `offlineQueue: false`, they fail at once with `QueueFull`), and signals are dropped, as when offline. `client.connection.flow` and the `flow` event on `client.connection` show the state.
  - A `RateLimited` publish is resent with the same idempotency key after the node's `retry_after_ms`, until `publishTimeoutMs`, and no longer uses up `publishRetries`.
  - Waits the node asks for (`retry_after_ms`) get jitter on top, so clients turned away together, such as on `Close{RateLimited}` after `Hello`, do not all come back at the same moment.
  - A `RateLimited` (HTTP 429) answer from the publishable-key token exchange keeps its `retry_after_ms`, so reconnecting waits as long as the node asks.

- f7866af: Expose issued token identifiers as `jti` and add backend `kick(identity)` and `revoke(jti)` operations with input validation, service authentication, and terminal revocation handling.

  `Rest.publish()` and the JSON service operations share one credential policy: after a 401 other than `AuthRevoked` the request is signed again and sent once more; `AuthRevoked` stays terminal; timeouts, network errors, 403, 429 and 5xx are never retried. Concurrent requests refused with the same credential mint one replacement.

  Kick and revocation apply only on the node that handles the request: other nodes keep the identity's connections and still accept a revoked token, and a revocation is lost when the node restarts.

  A replacement credential that the service also refuses with a 401 is dropped, so the next request signs a fresh one instead of starting with a credential known to be rejected.

- 20a976a: Add typed backend topic membership APIs for adding, setting, removing, clearing and listing members, with service authentication, request validation, normalized JSON errors and timeouts.

### Patch Changes

- aca4f8d: Honor service-provided signal expiration metadata in live state and snapshots. Use the packet clock to estimate the remaining lifetime, preserve indefinite signals, prevent duplicate snapshots from renewing deadlines, and retain the configurable fallback for older services.
- d082881: Support configurable signal lifetimes in topic definitions and publish options. Validate KV and signal lifetimes against the protocol range, preserve KV-only keys and removal, and keep signal publishing fire-and-forget. Local signal views still use an independent expiry approximation.
- af474f9: Release expired signal state centrally with one timer per client. Honor the service-provided signal deadline (including explicit no-expiry signals), falling back to `signalTtlMs` for older services or missing metadata. Keep current signal views responsive while application handlers are blocked, and release signal state on subscription termination.
- e6bf5ee: Refresh existing state when an HTTP subscription expands its delivery filter, preserving the stream cursor and resuming normal delta polling after the snapshot.
- b585b83: Stop flooding the node with long polls after it restarts:

  - A snapshot of a topic that holds only kv values or signals (such as `$online/<identity>`) now replaces the topic's cursor and state version with the snapshot's, and clears them when the snapshot has none. Before, an empty snapshot kept the position from before the restart, which the node answered at once on every poll.
  - A long poll that comes back at once with nothing new now waits before the next one (about 250 ms, doubling to about 2 s, with jitter; reset by new data). No long-poll setting can make a poll group send more than a few requests a second.
  - A WebSocket failure only counts toward falling back to HTTP when HTTP works. When the node is down or restarting, the client keeps reconnecting over WebSocket instead of moving to HTTP for `webSocketRetryMs`.

- e37a9b5: Standardize public protocol naming and package metadata. The example token server now uses `FOLKWAYS_*` environment variables. Integration tests use a separately provisioned test service with explicit endpoints and signing credentials.
- d4482ac: Handle `AuthRevoked` as a terminal authentication error over WebSocket and HTTP. Stop automatic reconnects and retries; update the token explicitly before reconnecting a revoked client.

## 0.1.1

### Patch Changes

- ffb92d6: The SDK is now licensed under the Apache License, Version 2.0 (it was MIT). The package ships `LICENSE` and `NOTICE`, and `NOTICE` credits FlatBuffers, which the browser build bundles.
- 8a0ccdf: TypeScript projects that import the SDK as ES modules (`"module": "node16"` or `"nodenext"`) now get the ES module declarations (`.d.mts`) instead of the CommonJS ones.
- 528432b: Fix three issues found while checking the docs against the SDK:

  - `webSocket` now accepts `WebSocket` from the `ws` package (and the DOM `WebSocket`) under `strict` TypeScript.
  - `isRealtimeError` recognises errors from every entry point and build, so it returns `true` for errors thrown by `Rest` from `@folkwaysio/realtime/server`.
  - The public-key error from `Rest` now points to the key "the dashboard showed once".

- 158da83: The package is smaller: it no longer ships source maps or the wire schema (`proto/`), only the build, `README.md`, `LICENSE` and `NOTICE`.
