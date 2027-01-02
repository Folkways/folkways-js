<p align="center">
  <a href="https://docs.folkways.io/docs/js-sdk">
    <img src="https://raw.githubusercontent.com/Folkways/folkways-js/main/.github/assets/folkways-realtime-banner.png" alt="Folkways Realtime: realtime that doesn't drop. Streams, live values and signals that pick up where they left off." width="100%">
  </a>
</p>

# Folkways Realtime SDK for JS/TS

Live chat, feeds, read receipts, typing indicators and presence for web, mobile and Node.js apps.

`@folkwaysio/realtime` connects your app to Folkways and keeps it in sync. It chooses a transport, reconnects after
network drops, refreshes tokens before they expire and resumes each subscription from where it left off.

**[Documentation](https://docs.folkways.io/docs/js-sdk)** ·
[Get started](https://docs.folkways.io/docs/get-started) ·
[API reference](https://docs.folkways.io/docs/js-sdk/reference/client) ·
[Chat room example](https://docs.folkways.io/docs/examples/chat-room) ·
[Upgrading from 0.1](https://docs.folkways.io/docs/js-sdk/migration)

## Features

- **Three delivery types on one topic:** ordered, replayable `stream` events, a latest value per key (`kv`) and
  short-lived `signal`s.
- **Reconnect and resume:** reconnects with backoff, replays the stream events you missed and refreshes current
  values. If the history you need is gone, it reports a gap.
- **Safe retries:** stream and KV publishes wait in a queue while you're offline and retry with the same idempotency
  key.
- **WebSocket with HTTP fallback:** switches to long-polling where WebSockets are blocked, and switches back later.
- **Live views for your UI:** message lists and current values that plug into React, Svelte or Vue.
- **Bounded memory:** every queue and cache has a size limit you can configure, and `client.diagnostics()` shows
  what is in use.
- **Typed:** written in TypeScript, with event maps that type every payload.
- **Runs everywhere:** browsers, React Native, Node.js 20+, Deno and Bun. One runtime dependency.

## Install

```bash
npm install @folkwaysio/realtime
```

Node.js 20 has no built-in global `WebSocket`: install `ws` and pass it as `webSocket` when you want TLS ticket
reuse. Node.js 22+ has a built-in `WebSocket` and works without `ws`, but its native implementation does not expose
TLS ticket reuse. React Native needs a `crypto.getRandomValues` polyfill. [Installation](https://docs.folkways.io/docs/js-sdk/installation)
covers both, plus the `<script>` bundle.

For Node.js 20 with TLS ticket reuse:

```ts
import WebSocket from 'ws';
import { Realtime } from '@folkwaysio/realtime';

const nodeRealtimeClient = new Realtime({
  url: 'wss://realtime.example.com/v1/ws',
  token: 'your-token',
  webSocket: WebSocket,
});
```

## Quick start

Getting connected takes three steps. The [Get started](https://docs.folkways.io/docs/get-started) guide walks
through each one.

### 1. Set up a segment

In the Folkways Console, create a segment, add a signing key and add a topic rule for `chat/lobby`. See
[Set up in the Console](https://docs.folkways.io/docs/get-started/console-setup).

### 2. Add a token endpoint to your backend

Your backend signs a short-lived token for each signed-in user. The private key stays on your server, and signing
makes no network call.

```ts
import { Rest } from '@folkwaysio/realtime/server';

const folkways = new Rest({
  url: 'https://realtime.folkways.net',           // the Realtime URL from the segment's Connect tab
  segment: process.env.FOLKWAYS_SEGMENT_ID!,      // the segment ID (a UUID)
  signingKey: {
    kid: process.env.FOLKWAYS_KEY_ID!,            // the signing key's ID
    privateKey: process.env.FOLKWAYS_PRIVATE_KEY!,
  },
});

// Run this in your POST /api/realtime-token handler, behind your login, and reply with { token }.
const { token } = await folkways.createToken({
  identity: 'user:42',
  capabilities: [{ topics: 'chat/>', ops: ['subscribe', 'publish'] }],
});
```

Express, Next.js and Hono versions are in
[Issue tokens from your backend](https://docs.folkways.io/docs/js-sdk/server). The
[example token server](https://github.com/Folkways/folkways-js/tree/main/apps/token-server) is a complete one you
can run. No backend? Public, read-only pages can use a
[publishable key](https://docs.folkways.io/docs/get-started/public-apps) instead.

### 3. Connect your app

```ts
import { Folkways } from '@folkwaysio/realtime';

const client = new Folkways.Realtime({
  url: 'https://realtime.folkways.net', // the Realtime URL from the segment's Connect tab
  authUrl: '/api/realtime-token',       // your token endpoint from step 2
});
await client.connect();

const lobby = client.topic<{ message: { text: string } }>('chat/lobby');

// Receive the last 20 messages, then every new one.
lobby.subscribe((msg) => console.log(`${msg.publisher}: ${msg.data.text}`), { from: { last: 20 } });

// Send one. The receipt says how far the publish got.
await lobby.publish('message', { text: 'Hello!' });
```

Open the app in two browsers, signed in as different users. A message sent from one shows up in both.

## Reconnects and session resume

On a WebSocket reconnect, the SDK sends its latest session credential in `Hello`, with the token that credential was issued for. Each token refresh brings a new credential, so a client that stays connected for hours can still resume. With a node that sends none on a refresh, the client resumes until its original token expires and then signs in normally. The same packet includes active subscriptions by topic name and their last received cursors. Subscriptions beyond the node's packet limits follow `Welcome`. A node that accepts the credential returns a new session ID. An older node, or one with resume disabled, can authenticate the same connection normally.

`client.connection.on('reconnected', ({ resumed, sessionId }) => { /* ... */ })` fires after a subsequent connection opens. Read the same fields on `client.connection` or its snapshot. HTTP connections report `false` and `null`. On a node change, ordered stream replay requires the destination to retain the requested history. A subscription's `gap` event reports an unavailable cursor.

| Option | Default | Behaviour |
| --- | --- | --- |
| `sessionResume` | `true` | Keeps the latest credential in memory for this client. Closing the client or reloading the page discards it. Setting it to `false` still restores subscriptions from their cursors. |
| `tlsSessionReuse` | `true` | Pass the `ws` constructor through `webSocket` to reuse TLS tickets in Node.js. Node.js 22+ works with its native `WebSocket` but does not expose ticket reuse. The receiving TLS endpoint must accept the ticket. Browsers manage TLS themselves. |
| `pingIntervalMs` | `15_000` | Sends a ping after inbound silence, with ±20% jitter, or earlier if the node requests a shorter heartbeat. |
| `maxMissedPongs` | `2` | Starts failover after this many unanswered probes. Each waits `pongTimeoutMs` (default `5_000`). With the defaults a silent peer is detected in about 25 seconds. |

Reconnects use exponential backoff with full jitter, starting at 0–1 second and growing to 30 seconds by default. A server retry hint sets a minimum wait. Draining uses that hint as its base and spreads clients after it. A connection that stays up for 60 seconds resets the backoff.

Renewing a token for the same identity and rights preserves its original handshake credential until 30 seconds before expiry. After that the SDK uses the current token for a fresh handshake. A rejected reconnect discards the credential and asks a token provider once for a replacement. A revoked token returned again by the provider ends the attempt.

## Recoverable publishes

With a persistent store, the SDK keeps a copy of each unsent publish as well as it can, and deletes it when the promise settles, whatever the outcome. For messages that must not get lost on the way, make stream publishes recoverable:

```ts
import { indexedDbStore } from '@folkwaysio/realtime/stores/indexeddb';

const reliable = new Folkways.Realtime({
  url: 'https://realtime.folkways.net',
  authUrl: '/api/realtime-token',
  store: indexedDbStore(),
  outbox: { recoverable: true },
});
```

Every `stream` publish is then saved before it is sent. If it can't be saved, for example because storage is full, `publish()` rejects with `StoreFailed` and nothing is sent. The copy stays until the outcome is known. After a reload, or the next sign-in of the same user, saved publishes go out first, in their original order and under their original keys. Of several open tabs, one sends each publish. That takes [Web Locks](https://developer.mozilla.org/docs/Web/API/Web_Locks_API), which browsers offer on HTTPS and localhost: where a browser can't say which tab owns the copies, `publish()` rejects with `StoreFailed` and saved publishes wait. Outside browsers the clients of one process are kept apart, so give each process its own store. The order holds per topic; only when the node refuses publishes for their rate can one that it refused end up behind a few sent together with it.

The promise settles when the outcome is known, or when `outbox.maxAgeMs` (10 minutes at most) is over. `publishTimeoutMs` and `publishRetries` don't end it. An abort before the first send drops the publish. After it, or after `close()`, the promise rejects but the copy stays and the next client sends it. Wait for `close()` to resolve, so that the last publishes are saved too. `close({ clear: true })` deletes the copies.

`receipt.level` tells what the node confirmed:

- **`committed`:** the event is on the node's disk. The copy is deleted.
- **`accepted`:** the node has the event but can't confirm that it is on disk, as with older nodes. A crash in the next moments can still lose it, so the copy stays for about 10 seconds more. If the connection is lost or the page reloads before that, the SDK asks the node again under the same key, within `maxAgeMs`: a node that still has the event changes nothing, and one that lost it stores it again. Over HTTP it always asks once more, and an event stored again can then come after newer ones. A node that was down for longer than `maxAgeMs` is not asked. An older node remembers the last 10,000 keys of a topic and can't say when one is gone: asked again after more events than that, it stores the event twice.

Some publishes can't be settled safely: no answer came in time, the node can't tell whether it has the event, or it refused a publish nobody was waiting for any more. The SDK neither sends these again nor drops them. Show them to the user, or decide in code:

```ts
reliable.unresolvedPublishes.subscribe(() => {
  for (const p of reliable.unresolvedPublishes.getSnapshot()) {
    // `maybeDelivered: false` means that sending it again can't publish it twice.
    if (p.reason === 'expired' && !p.maybeDelivered) void p.resend().catch(() => {});
    // Otherwise ask the user, then call p.resend() or p.discard().
  }
});
```

Recoverable publishes need a persistent store and a signed-in identity. The store adapters survive a reload or an app crash; a power cut can still lose the last writes. KV events and signals are not affected by the option.

When a node crashes, an event may reach subscribers, get lost and arrive again under a new cursor once its publisher retries. Both copies have the same `message.logicalId`. Pass `skipDuplicates: true` to `subscribe()` to have the SDK remember what your handler processed and skip the copy. If your handler throws, the event isn't remembered, so the copy reaches it again; the SDK doesn't repeat an event by itself. This is not exactly-once processing: if the app dies between handling an event and recording it, or the store can't take the record, your handler can get an event again after a reload. For effects that must happen exactly once, save `logicalId` together with the effect.

## Delivery types

| Type | What Folkways keeps | Use it for |
| --- | --- | --- |
| `stream` (default) | Ordered events, within the topic's retention limit | Chat, feeds, orders |
| `kv` | The latest value per event name and key | Read receipts, locations, status, scores |
| `signal` | The latest short-lived value per event name and publisher | Typing indicators, live cursors |

One topic can carry all three. The topic rule in the Console says which event uses which type, and the user's token
must allow each operation. See [Primitives](https://docs.folkways.io/docs/primitives) for what the service
guarantees for each type.

## Show live data in your UI

A topic handle is only an address. Subscribing and publishing don't keep any history in memory. To show messages or
current values, open a **view** while the screen is visible, and dispose it when the screen closes.

```ts
const room = client.topic('rooms/42');

// Open views before subscribing, so they receive the replay.
const messages = room.messages.open();
const typing = room.values('typing').open();

const sub = room.subscribe({ from: { last: 20 } });
await sub.ready;

const receipt = await room.publish('message', { text: 'Hello!' });
if (receipt.uid) {
  await room.publish('read', { messageUid: receipt.uid }, { delivery: 'kv' });
}
void room.publish('typing', { on: true }, { delivery: 'signal', ttlMs: 3_000 });

console.log(messages.getSnapshot(), typing.getSnapshot());

// When the screen closes:
await sub.unsubscribe();
messages.dispose();
typing.dispose();
```

In React, a view's `subscribe` opens and releases the view for you:

```tsx
const view = useMemo(() => client.topic(name).messages, [client, name]);
const messages = useSyncExternalStore(view.subscribe, view.getSnapshot);
```

More in [Using it with React](https://docs.folkways.io/docs/js-sdk/react) and
[Client resource management](https://docs.folkways.io/docs/js-sdk/resource-management).

## From your backend

`@folkwaysio/realtime/server` runs on Node.js 20+, Deno, Bun and edge runtimes, and refuses to run in a browser.
Besides signing tokens, it can:

| Task | Call | Guide |
| --- | --- | --- |
| Publish a stream or KV event | `folkways.publish(topic, event, data, options?)` | [Issue tokens from your backend](https://docs.folkways.io/docs/js-sdk/server) |
| Message one user on their personal topic | `folkways.publish('$user/user:42', …)` | [Personal topics](https://docs.folkways.io/docs/js-sdk/personal-topics) |
| Manage who can use a members-only topic | `folkways.members.add / set / remove / clear / list` | [Private topics](https://docs.folkways.io/docs/js-sdk/private-topics) |
| Open a direct or group message room | `folkways.dm.open(members, options?)` | [Direct messages](https://docs.folkways.io/docs/js-sdk/direct-messages) |
| Disconnect a user, or revoke one token | `folkways.kick(identity)`, `folkways.revoke(jti)` | [Kick and revoke](https://docs.folkways.io/docs/js-sdk/kick-and-revoke) |

## What to rely on

- **Acknowledged isn't stored forever.** A publish receipt means the node accepted the event. Stream history is
  limited by the topic's retention (at most 24 hours), so keep business records in your own database.
- **Retries are idempotent for 10 minutes.** The SDK retries with the same key, and the node remembers keys for up to
  10 minutes. A publish that times out may still have arrived.
  [Recoverable publishes](#recoverable-publishes) tell you so instead of leaving you to guess.
- **Plan for gaps.** After a reconnect the SDK replays what the topic still holds. If events are gone, you get a gap,
  so make durable side effects idempotent.
- **KV and signals are current state.** Subscribers get the latest values, not every change. Signals expire (after
  five seconds by default) and are dropped, not queued, while you're offline.

The full details are in [Concepts](https://docs.folkways.io/docs/concepts) and
[Current limitations](https://docs.folkways.io/docs/concepts/limitations).

## Upgrading from 0.1

0.2 makes memory use explicit and bounded. The main changes:

- **Views hold data, topics don't.** Messages and values are kept only while a view is open: `messages.open()` and
  `values(event).open()`. Publishing alone no longer adds to a message list.
- **Compare topic handles by name.** Handles are lightweight addresses, not long-lived objects.
- **`QueueFull` can come from several budgets:** pending publishes, a topic's inbound work or an iterator's buffer.
  Each `for await` loop has its own buffer, so save your own cursor as you process events.
- **Signing in as someone else clears view data.** After `updateToken()` with a new identity, subscribe again.
- **`defineTopic().rule()` has a new shape.** Options now sit on each event. Export your rules again before pasting
  them into the Console.
- **The backend has new APIs.** Use `folkways.members`, `folkways.dm`, `folkways.kick()` and `folkways.revoke()`
  instead of calling those endpoints yourself. `createToken()` now returns the token's `jti`.

Step-by-step instructions are in [Migrating from 0.1](https://docs.folkways.io/docs/js-sdk/migration), and every
change is in the [changelog](https://github.com/Folkways/folkways-js/blob/main/packages/realtime/CHANGELOG.md).

## Entry points

| Import | Use it in |
| --- | --- |
| `@folkwaysio/realtime` | Your app: browsers, React Native, Node.js, Deno, Bun |
| `@folkwaysio/realtime/server` | Your backend only: signs tokens, publishes over HTTP, manages members, DMs, kicks and revokes |
| `@folkwaysio/realtime/stores/indexeddb` | Browsers: keep cursors, unsent messages and a cache across reloads |
| `@folkwaysio/realtime/stores/async-storage` | React Native: the same, in AsyncStorage |
| `@folkwaysio/realtime/stores/file` | Node.js: the same, in a directory |
| `@folkwaysio/realtime/iife` | A `<script>` bundle that defines a global `Folkways` |

## Documentation

Everything lives at **[docs.folkways.io](https://docs.folkways.io/docs/js-sdk)**.

**Start**
[Get started](https://docs.folkways.io/docs/get-started) ·
[Installation](https://docs.folkways.io/docs/js-sdk/installation) ·
[Concepts](https://docs.folkways.io/docs/concepts) ·
[Primitives](https://docs.folkways.io/docs/primitives)

**In your app**
[Authentication](https://docs.folkways.io/docs/js-sdk/authentication) ·
[Connection and reconnects](https://docs.folkways.io/docs/js-sdk/connection) ·
[Topics and typed events](https://docs.folkways.io/docs/js-sdk/topics) ·
[Publishing](https://docs.folkways.io/docs/js-sdk/publishing) ·
[Subscribing](https://docs.folkways.io/docs/js-sdk/subscribing) ·
[KV](https://docs.folkways.io/docs/js-sdk/kv) ·
[Signals](https://docs.folkways.io/docs/js-sdk/signals) ·
[Presence](https://docs.folkways.io/docs/js-sdk/presence) ·
[React](https://docs.folkways.io/docs/js-sdk/react) ·
[Offline and local storage](https://docs.folkways.io/docs/js-sdk/local-storage)

**In your backend**
[Issue tokens](https://docs.folkways.io/docs/js-sdk/server) ·
[Private topics](https://docs.folkways.io/docs/js-sdk/private-topics) ·
[Direct messages](https://docs.folkways.io/docs/js-sdk/direct-messages) ·
[Kick and revoke](https://docs.folkways.io/docs/js-sdk/kick-and-revoke)

**Operating**
[Resource management](https://docs.folkways.io/docs/js-sdk/resource-management) ·
[Rate limits and flow control](https://docs.folkways.io/docs/js-sdk/rate-limits) ·
[Errors and troubleshooting](https://docs.folkways.io/docs/js-sdk/errors)

**Reference**
[Client](https://docs.folkways.io/docs/js-sdk/reference/client) ·
[Client options](https://docs.folkways.io/docs/js-sdk/reference/client-options) ·
[Topics](https://docs.folkways.io/docs/js-sdk/reference/topics) ·
[Server](https://docs.folkways.io/docs/js-sdk/reference/server)

## Examples

- [React chat](https://github.com/Folkways/folkways-js/tree/main/apps/react-example): messages, read receipts, typing
  and presence on one topic.
- [Token server](https://github.com/Folkways/folkways-js/tree/main/apps/token-server): an Express backend that signs
  tokens for signed-in users.

## Contributing and support

- [Getting help and reporting issues](https://github.com/Folkways/folkways-js/blob/main/docs/SUPPORT.md)
- [Security policy](https://github.com/Folkways/folkways-js/blob/main/docs/SECURITY.md): report vulnerabilities to
  [support@folkways.io](mailto:support@folkways.io), never in a public issue.
- [Contributing guide](https://github.com/Folkways/folkways-js/blob/main/docs/CONTRIBUTING.md)
- [Development guide](https://github.com/Folkways/folkways-js/blob/main/docs/DEVELOPMENT.md): set up, build, test and
  bundle the SDK.

## License

Licensed under the [Apache License, Version 2.0](https://github.com/Folkways/folkways-js/blob/main/LICENSE). See
[NOTICE](https://github.com/Folkways/folkways-js/blob/main/NOTICE) for attributions. The license does not grant
permission to use the Folkways name or logo.
