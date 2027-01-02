---
"@folkwaysio/realtime": patch
---

Keep resuming WebSocket sessions after the token was refreshed.

A client could resume its session only until the token it first connected with expired. One that had been connected for longer signed in again in full after a network drop or a node restart, and counted against the limit on new connections, even though it had refreshed its token meanwhile. Newer nodes now send a new session credential with each refresh. The client keeps it in memory together with the new token, and resumes with that token's identity and rights. With older nodes nothing changes. No code changes are needed.
