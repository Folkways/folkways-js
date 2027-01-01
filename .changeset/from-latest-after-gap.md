---
"@folkwaysio/realtime": patch
---

Keep receiving events after a gap with `onGap: 'from-latest'`.

After a gap, a client on HTTP long-polling asked for events after its old position again. The node answered with the same gap and skipped to live again, so the client emitted `gap` repeatedly and never received the events published after it. A WebSocket client that lost its connection right after the gap, before the next event, missed the events published while it was away. Both now continue from the position the gap skipped to, and save it once the gap has been handled, so an app that reloads before the next event does not get the same gap again. If the new epoch held no event yet, the client remembers that too, and after a reconnect or a reload it receives everything published since. A second `gap` comes before those events, unless the node names the epoch, because the client can't know whether yet another one was lost in between; while the epoch stays empty, the gap is not repeated. The default, `onGap: 'from-oldest'`, had the same problem only when no event was left to replay, for example after a laptop slept for longer than the node keeps events: a long-polling client then emitted the same `gap` about once a second until the next event. It now emits it once.

With either setting, a client on HTTP long-polling now also reports a gap when a new epoch was empty at its last poll and some of its events expired before the next one. No code changes are needed.
