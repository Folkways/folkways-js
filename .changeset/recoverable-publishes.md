---
"@folkwaysio/realtime": minor
---

Add recoverable publishes and help with events that were stored twice.

With a persistent store and `outbox: { recoverable: true }`, every `stream` publish is saved before it is sent and kept until its outcome is known. After a reload saved publishes go out first, in order and under their original idempotency keys. A publish that can't be saved rejects with the new `StoreFailed` code and is not sent. Publishes the SDK can't settle safely are kept in `client.unresolvedPublishes`, where the app calls `resend()` or `discard()`; their promises reject with the new `OutcomeUnknown` code when the event may have been published. Receipts report `level: 'committed'` where the node can confirm it. The option is off by default, and nothing changes without it.

Messages have a `logicalId`, the same for every copy of an event that was stored twice because its publisher retried after a node crash. `subscribe(handler, { skipDuplicates: true })` remembers handled events in the local store and skips the copies. `topic.messages` shows such an event once. Nodes that don't send the id behave as before.

`indexedDbStore()` now reports a write that fails when the browser commits it, for example because the disk quota is used up.
