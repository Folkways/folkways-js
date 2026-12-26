---
"@folkwaysio/realtime": patch
---

Report a lost epoch once over HTTP long-polling.

When a topic started a new epoch and had no new event yet, a client on HTTP long-polling emitted the same `gap` event about every two seconds until the next event arrived. That event could also reach the client late, because the node could not hold the polls. The client now emits `gap` once and waits for the first event of the new epoch. WebSocket clients are not affected. No code changes are needed.
