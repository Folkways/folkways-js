---
"@folkwaysio/realtime": minor
---

Resume WebSocket sessions across reconnects, batch subscriptions with the handshake, and expose the negotiated session ID and resume result. Add jittered liveness probes and optional Node.js TLS ticket reuse.

The `ws` package is now an optional peer dependency. Node.js users who want TLS ticket reuse should install `ws` and pass its constructor as `webSocket`; Node.js 22+ can use its built-in `WebSocket` without it, but native WebSocket does not expose TLS ticket reuse.

The meaning of `pongTimeoutMs` has changed: it is now the timeout for each client probe (default 5 seconds), rather than extra silence tolerated after a missed heartbeat.
