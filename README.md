# Folkways Realtime for JavaScript

Live chat, locations, typing indicators and feeds for web, mobile and Node.js apps.
`@folkwaysio/realtime` connects your app to Folkways and keeps it in sync: it picks a transport, reconnects after
network drops, refreshes tokens and restores subscriptions from their saved positions when history is available.

**[Documentation](https://docs.folkways.io/docs/js-sdk)** ·
[Quick start](https://docs.folkways.io/docs/js-sdk/quick-start) ·
[API reference](https://docs.folkways.io/docs/js-sdk/reference/client-options) ·
[Example app](https://github.com/Folkways/folkways-js/tree/main/apps/react-example)

## Features

- **Three delivery types on one topic:** ordered, replayable `stream` events; shared `kv` state; short-lived `signal`s.
- **Reconnect and resume:** reconnects with backoff, replays retained stream events and refreshes current state. Reports gaps when history is unavailable.
- **Retry-aware publishing:** queues stream and KV publishes within configured limits and reuses idempotency keys on retries.
- **WebSocket with HTTP fallback:** switches to long-polling where WebSockets are blocked, and back.
- **UI-ready live views:** message lists and current values that plug into React, Svelte or Vue.
- **Typed:** written in TypeScript, with event maps that type every payload.
- **Runs everywhere:** browsers, React Native, Node.js 20+, Deno and Bun. One small dependency.

## Install

```bash
npm install @folkwaysio/realtime
```

## Quick start

You need a segment set up in the Folkways dashboard and a backend endpoint that issues tokens for your signed-in
users. [Set up the dashboard](https://docs.folkways.io/docs/js-sdk/prerequisites) and
[issue tokens from your backend](https://docs.folkways.io/docs/js-sdk/server-tokens) explain both, and the
[example token server](https://github.com/Folkways/folkways-js/tree/main/apps/token-server) is one you can run.

```ts
import { Folkways } from '@folkwaysio/realtime';

const client = new Folkways.Realtime({
  url: 'https://realtime.example.com',  // your node URL, from the segment's Connect tab
  authUrl: '/api/realtime-token',  // your backend's token endpoint
});
await client.connect();

const lobby = client.topic<{ message: { text: string } }>('chat/lobby');

// Receive the last 20 messages, then every new one.
lobby.subscribe((msg) => console.log(`${msg.publisher}: ${msg.data.text}`), { from: { last: 20 } });

// Send one. The receipt confirms the level of acknowledgement reached.
await lobby.publish('message', { text: 'Hello!' });
```

## Delivery types

| Type | What Folkways keeps | Use it for |
| --- | --- | --- |
| `stream` (default) | Ordered events within the configured retention limits | Chat, feeds, orders |
| `kv` | Latest value per event name and key | Locations, read receipts, status, scores |
| `signal` | Latest short-lived signal per event name and publisher | Typing indicators, live cursors |

One topic can carry all three types. Configure a rule matching `rooms/*` in the dashboard with `message` (Stream),
`read` (KV) and `typing` (Signal), and grant the user the corresponding operations and subscription access.

```ts
const room = client.topic('rooms/42');
const sub = room.subscribe({ from: { last: 20 } });
await sub.ready;

const receipt = await room.publish('message', { text: 'Hello!' });
if (receipt.uid) {
  await room.publish('read', { messageUid: receipt.uid }, { delivery: 'kv' });
}
void room.publish('typing', { on: true }, { delivery: 'signal', ttlMs: 3_000 });
```

Topic handles are lightweight addresses. Publishing and callback subscriptions are headless by default: they do not retain message history. Open a view lease before receiving or publishing if you need reactive history or current values. Dispose it when you no longer need it. UI bindings using `view.subscribe` acquire a lease automatically and release it on unsubscribe.

```ts
const messages = room.messages.open();
const typing = room.values('typing').open();
// Read messages.getSnapshot() and typing.getSnapshot() while the leases are active.
messages.dispose();
typing.dispose();
```

Views of the same topic share active state. A passive view address does not retain history; opening a message view does not replay historical events by itself.

### Migrating from 0.1.x

- Keep a view lease open while you need history or current values, or use the view's `subscribe` cleanup function in a UI binding. Open the lease before subscribing if you need the initial replay. In React, memoize the topic and view address by client, topic name and event; e.g. `useMemo(() => client.topic(name).messages, [client, name])`, then use `useSyncExternalStore(view.subscribe, view.getSnapshot)`. Active message views have a one-tick remount grace period; after final disposal history is released.
- Topic handles are addresses, not singleton objects. Compare their names rather than object identity.
- Headless publishing returns receipts without allocating optimistic messages. Optimistic messages require an active message view. Pending messages have their own budget and settled history is a bounded display window, not durable storage.
- `for await` consumers have isolated buffers (256 messages / 2 MiB each, 8,192 messages / 8 MiB across the client). Iterator overflow throws `QueueFull` for the affected iterator only; aggregate pressure sheds the largest backlog first. Topic failures throw the terminal error and discard buffered items; save your own last consumed cursor for replay, because the shared cursor tracks callback delivery and enqueueing, not iterator consumption. Unsubscribe, client close and identity change finish iteration normally; a topic-set member ending does not terminate the set.
- An identity change clears all existing view data and invalidates pending sends, while retaining reactive view leases. Subscribe again after `updateToken()` resolves to receive data authorized for the new identity. Client close disposes leases.

### Local resource limits

`client.diagnostics()` returns local, payload-free counts and estimated bytes. It does not make a network request. These are resource counters, not exact JavaScript heap measurements.

Acknowledged publishes reject with `QueueFull` when the pending publish budget is exhausted (defaults: 1,000 operations, 8 MiB, configurable through `pendingPublishes`). Offline or over-budget signals are best effort. Inbound callback work defaults to 4,096 items / 4 MiB per topic, with a 65,536-item / 32 MiB client-wide backstop. Committed KV/signal state and temporary snapshot assembly each have a 65,536-item / 32 MiB ceiling. Size `stateCount` and `stateBytes` for one copy of each view, not two: replacements reserve the larger of committed and staged state per topic. During atomic replacement both copies may temporarily coexist (up to twice the state budget in aggregate). The last complete state remains visible until the snapshot commits. Configure `inbound.perTopicCount`, `perTopicBytes`, `maxCount`, `maxBytes`, `stateCount` and `stateBytes` for your workload, especially large presence views. On overload the affected subscription fails explicitly. Increase the applicable limit before resubscribing if the current-state snapshot itself exceeds the budget; for stream backlog, recover from the last processed cursor or choose an explicit starting point. Do not assume unprocessed stream events were handled. If a topic is resubscribed while a previous subscription generation drains, accepted events may still reach the old handler but do not enter the replacement generation's shared view or client-wide observers. These limits are independent of the service's quotas.

Message views keep up to 100 settled entries, subject to estimated byte limits (2 MiB per topic and 8 MiB across the client). Old settled display entries may be evicted; pending sends are never silently evicted to admit another optimistic send. The SDK limits view leases to 1,024 per client. The default memory store keeps at most 1,024 inactive cursor entries, in addition to active cursors; after eviction, use an explicit starting position if replay matters. Optional resident cache entries are bounded by their configured byte budget and 256 topics, and may be evicted as whole topics. Evicted cached topics are deleted from persistent storage; serialized cache size is separately bounded with encoding overhead using a one-time per-scope reconciliation and incremental accounting. Independent clients sharing the same persistent namespace can invalidate each other's size estimates; use one cache owner per namespace. Close makes a best-effort flush (up to one second). Cached values are provisional until confirmed by live state.


In mixed-type topics, only stream events receive stream sequence numbers. Single-type KV and signal topics can also carry sequence positions. Use the event's `uid` for lasting references such as read receipts, rather than its cursor or display `id`. Signal events have no UID; their unnumbered IDs are best-effort display keys, not durable identifiers.

Event names must contain 1–64 UTF-8 bytes. `defineTopic().rule()` exports a JSON-ready rule with event-local `delivery`, `key_is_publisher` and `ttl_ms` options and `strict_events: true`. Paste the result into the dashboard's topic-rule editor; there are no separate event-option maps.

Read more in [Topics and events](https://docs.folkways.io/docs/js-sdk/topics-and-events).

## Delivery guarantees

- **Acknowledgements:** stream and KV publishes return a receipt. `accepted` means the node accepted the event, not that it has committed it to durable storage. When disk-backed stream storage is enabled, a crash may still lose recently accepted events.
- **Replay and retention:** stream history is bounded by the topic's retention limit and a maximum of 24 hours. Disk-backed history can survive a restart when enabled and intact; in-memory history cannot. The SDK reports a gap when the requested history is no longer available. Store business-critical records in your own durable system.
- **Idempotency:** retries reuse the same key. The node remembers keys for up to 10 minutes, with at most 10,000 entries per topic, scoped to the publisher and topic. Retries outside that window, or after the scope is lost, may apply again. A publish timeout does not establish that the event failed to reach the node.
- **Current state:** KV and signals are held in memory on the node. Subscribers receive current values, not a history of every intermediate update. KV deletions and expiry are represented by tombstones; signals expire silently. Signal lifetime defaults to five seconds unless configured by a rule or overridden by a positive publish `ttlMs`. The SDK uses the service-provided expiry and packet clock, when available, to estimate remaining lifetime on a local monotonic clock. Signals that explicitly have no expiry remain until replaced, removed or the subscription ends. For older services or missing clock metadata, `signalTtlMs` is a finite local fallback (5,000 ms by default; zero disables retained state for legacy signals only). Network transit and queue delays can extend the estimated local lifetime; expiry is not an exact synchronized client deadline.
- **Reconnect:** the SDK resubscribes rather than restoring a server session. Stream replay is limited to retained history; applications should handle gaps and make durable side effects idempotent. Offline signals are dropped rather than queued or retried.

See [Publishing](https://docs.folkways.io/docs/js-sdk/publishing), [Subscribing](https://docs.folkways.io/docs/js-sdk/subscribing) and [Current limitations](https://docs.folkways.io/docs/js-sdk/limitations).

## Personal topics

A backend using `@folkwaysio/realtime/server` can send a stream event to `$user/{identity}` with `Rest.publish()`. Personal topics carry stream events only; `kv` delivery is rejected locally with `InvalidArgument`. The identity must be a single valid topic level (for example `user:42`). Grant the service token `publish` on the intended personal topic or a deliberately scoped pattern such as `$user/>`. The service enforces authorization; allowing the topic syntax in the SDK does not grant rights. Online and presence topics remain unavailable for backend publishing through this API.

## Topic membership

Use the backend SDK to manage a topic configured with `access: members`. With a `Rest` instance named `folkways` and a service token granting `publish` on the topic, call:

- `await folkways.members.add('private/room', ['alice', 'bob'], ['subscribe', 'publish'])`
- `await folkways.members.set('private/room', 'bob', ['subscribe'])`
- `await folkways.members.list('private/room')` returns the topic and its members with their operations.
- `await folkways.members.remove('private/room', ['bob'])`
- `await folkways.members.clear('private/room')` removes every member.

Both add and set replace the specified identities' operations, rather than merging them. Membership does not override token or topic-rule restrictions. Changes are acknowledged after storage; if a mutation fails with Unavailable or times out, removals may already apply and grants may not. Inspect the current list or explicitly retry the intended change. The SDK repeats a backend request only once, after a 401 other than `AuthRevoked`, with a freshly signed service credential: the service refuses those before changing anything. It never repeats a request after a timeout, a network error, a 403, a 429 or a 5xx.

## Direct and group messages

Open a room from your trusted backend with `await folkways.dm.open(['alice', 'bob'], { data: { startedBy: 'alice' } })`. The service returns the room topic, sorted distinct members and one invitation receipt per member. It sends an `invite` stream event on each member's personal topic. Clients can subscribe to their own personal topic and then to the returned room, subject to token and rule permissions.

Use a rule matching `dm/>` (or your custom prefix). The backend needs `publish` on both the room and every member's personal topic. Rooms are stable for the same segment, prefix and member set; room names are not access credentials. A members-only rule adds missing members without resetting existing permissions. Two to fifty distinct members are supported.

Repeat the same request after a partial failure to recover unsent invitations within the service's bounded deduplication window (up to ten minutes, subject to retained idempotency state). Each invitation has a `duplicate` flag. Changing the invitation data can send new invitations to the same room. Apart from the single credential refresh after a 401, the SDK does not automatically repeat a failed request.

## Disconnecting clients and revoking tokens

The backend SDK exposes `issued.jti` on the result of `createToken()`. Keep the token identifier and expiration in your application's authorized session records when you need to revoke a specific credential later; there is no need to store the raw JWT for that purpose.

- `await folkways.kick('user:42')` disconnects the identity's WebSockets. It needs service `publish` permission on `$user/user:42`. The token itself remains valid.
- `await folkways.revoke(issued.jti)` refuses the specific token and disconnects WebSockets using it. It needs service `publish` permission on all personal topics (`$user/>` or a broader permission).

These operations return no value on success and do not confirm that an identity or token existed.

> **Both operations are local to one node.** In a deployment with several nodes:
>
> - A kick closes only the connections on the node that handled the request.
> - A revocation is enforced only by that node. Other nodes still accept the token, so a client can reconnect through them.
> - Revocations are held in that node's memory and are lost when it restarts.
> - A kick never invalidates a token.
>
> Do not treat either as a ban. To cut off access, stop issuing credentials for the identity and keep token lifetimes short, so outstanding tokens expire soon.

The client treats `AuthRevoked` as terminal, including after a kick; provide an explicitly authorized fresh token before reconnecting. Apart from the single credential refresh after a 401, the backend does not automatically retry kick or revoke requests. Revocation of its own credential stops authenticated operations on that SDK instance.

## Entry points

| Import | Use it in |
| --- | --- |
| `@folkwaysio/realtime` | Your app: browsers, React Native, Node.js, Deno, Bun |
| `@folkwaysio/realtime/server` | Your backend only: issues tokens and publishes over HTTP |
| `@folkwaysio/realtime/stores/indexeddb` | Browsers: keep state across reloads |
| `@folkwaysio/realtime/stores/async-storage` | React Native: keep state across restarts |
| `@folkwaysio/realtime/stores/file` | Node.js: keep state in a directory |
| `@folkwaysio/realtime/iife` | A `<script>` bundle that defines a global `Folkways` |

## Documentation

The full documentation is at **[docs.folkways.io](https://docs.folkways.io)**:

- [Key concepts](https://docs.folkways.io/docs/js-sdk/concepts): segments, topics, events, identities and tokens
- [How authentication works](https://docs.folkways.io/docs/js-sdk/authentication): signing keys, publishable keys and permissions
- [Publishing](https://docs.folkways.io/docs/js-sdk/publishing) and [subscribing](https://docs.folkways.io/docs/js-sdk/subscribing)
- [Using it with React](https://docs.folkways.io/docs/js-sdk/react)
- [Errors and troubleshooting](https://docs.folkways.io/docs/js-sdk/errors)
- [API reference](https://docs.folkways.io/docs/js-sdk/reference/client-options)

## Contributing and support

- [Getting help and reporting issues](https://github.com/Folkways/folkways-js/blob/main/docs/SUPPORT.md)
- [Security policy](https://github.com/Folkways/folkways-js/blob/main/docs/SECURITY.md): report vulnerabilities to [support@folkways.io](mailto:support@folkways.io), never in a public issue
- [Contributing guide](https://github.com/Folkways/folkways-js/blob/main/docs/CONTRIBUTING.md)
- [Development guide](https://github.com/Folkways/folkways-js/blob/main/docs/DEVELOPMENT.md): set up, build, test and bundle the SDK

## License

Licensed under the [Apache License, Version 2.0](https://github.com/Folkways/folkways-js/blob/main/LICENSE). See [NOTICE](https://github.com/Folkways/folkways-js/blob/main/NOTICE) for attributions.
The license does not grant permission to use the Folkways name or logo.
