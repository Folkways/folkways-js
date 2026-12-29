---
"@folkwaysio/realtime": patch
---

Resume at the start of a new epoch that has no event yet.

Newer nodes name the epoch that a gap leads to, even when it is still empty. The client then saves the start of that epoch as its position. After a reconnect or a reload it receives everything published since, without a second `gap` for the same loss, and it gets a `gap` if that epoch is lost too, even when the next one is empty. With nodes that do not name the epoch, nothing changes. No code changes are needed.
