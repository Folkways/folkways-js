# React example

A chat on `chat/lobby` built with `@folkwaysio/realtime` and React's `useSyncExternalStore`, styled with the Folkways
"Unbroken" design tokens. You sign in with a name through the [example token server](../token-server), which signs a
token for you.

- **Messages**: stream event `message`, the last 50 on join, sending status and retry.
- **Read positions**: KV event `read`, keyed by publisher, referencing a message UID and retained for 24 hours.
- **Typing**: signal event `typing`, expires after three seconds. All three events share `chat/lobby`.
- **Who's here** from `$presence/chat/lobby`: live WebSocket subscribers by identity, with connection counts. HTTP clients can read presence but do not appear in it.
- **Your connections** from `$online/user:<name>`: sign in with the same name in another tab or browser and you are
  one person connected in two places.

Every tab is its own sign-in (kept in `sessionStorage`), so one browser can hold several people, or the same person
several times.

## Before you start

In the [Folkways dashboard](https://docs.folkways.io/docs/get-started/console-setup), set up a segment with:

- a signing key, which the token server uses to sign your tokens;
- one mixed topic rule for `chat/lobby`, with presence enabled. Grant subscribe, history, publish, set, signal and presence in the rule. Paste this JSON into the topic-rule editor:

```json
{
  "pattern": "chat/lobby",
  "types": [
    "kv",
    "signal",
    "stream"
  ],
  "events": {
    "message": {
      "delivery": "stream"
    },
    "read": {
      "delivery": "kv",
      "key_is_publisher": true,
      "ttl_ms": 86400000
    },
    "typing": {
      "delivery": "signal",
      "ttl_ms": 3000
    }
  },
  "strict_events": true,
  "access": "token",
  "presence": true
}
```

If migrating an older example, replace its separate `chat/>` and `typing/>` rules for this demo rather than leaving overlapping incompatible rules.

Then set up the token server as its [README](../token-server/README.md) explains.

## Run it

The app has no settings of its own. Your segment's details (node URL, segment ID, signing key) go only in the token
server's `apps/token-server/.env`; the app asks the token server which node to connect to.

From the repository root, start the SDK, the token server and the app together:

```bash
pnpm install
pnpm dev
```

Open the page and sign in with a name. Open a second tab and sign in with another name, or the same one, and chat.

The dev server forwards `/api` to the token server at `http://127.0.0.1:8787`, so the app and the token endpoint
share one origin. Set `TOKEN_SERVER_URL` in `apps/react-example/.env.local` only if the token server runs elsewhere.

## Try both transports and reconnect

By default the SDK prefers WebSocket and can fall back to HTTP. Add `?transport=websocket` or `?transport=http` to the app URL to force one transport. With two identities, verify messages, read positions and typing expiry over each transport. On WebSocket, also verify connection counts; HTTP clients do not appear in service-maintained presence. Go offline and return online; verify reconnect, retained replay and current state. The app reports history gaps.

The read marker demonstrates per-identity state for the latest confirmed message in the open room, not proof that a human read it. Multiple tabs may overwrite one another's position; applications needing monotonic receipts must enforce their own progress rules.

## What to look at

| File | What it shows |
| --- | --- |
| `src/App.tsx` | Sign-in, and one client connected with a `token` function that asks the token server |
| `src/Chat.tsx` | `topic.messages`, `topic.values()` for read positions, typing, presence and your connections, and `client.connection` |
| `src/api.ts` | The calls to the token server: where to connect, sign-in and tokens |
| `src/styles/tokens.css` | The design tokens, copied from folkways.io |
| `vite.config.ts` | The `/api` proxy to the token server |

The guide [Using it with React](https://docs.folkways.io/docs/js-sdk/react) explains each part.
