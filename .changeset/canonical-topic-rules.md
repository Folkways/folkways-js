---
"@folkwaysio/realtime": minor
---

**Breaking:** `defineTopic().rule()` returns a different `TopicRule` shape, matching what the service reads. Event options now sit on each event, and the separate maps are gone:

- `events` maps each event name to `{ delivery, key_is_publisher?, ttl_ms? }` instead of a bare delivery type.
- The top-level `keyIsPublisher` and `ttlMs` fields are removed.
- `strict_events: true` is always set.

Code that reads `rule().events[name]` as a string, or reads `rule().keyIsPublisher` or `rule().ttlMs`, must be updated. Rules exported in the old shape lost their key and lifetime options when pasted into the dashboard, so export them again. `defineTopic()` inputs are unchanged.

Event names are validated against the 64-byte UTF-8 limit in definitions and in client and server publishing. The docs now separate cursors and display ids from the stable `uid`.
