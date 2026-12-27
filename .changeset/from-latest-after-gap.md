---
"@folkwaysio/realtime": patch
---

Keep receiving events after a gap with `onGap: 'from-latest'`.

After a gap, a client on HTTP long-polling asked for events after its old position again. The node answered with the same gap and skipped to live again, so the client emitted `gap` repeatedly and never received the events published after it. A WebSocket client that lost its connection right after the gap, before the next event, missed the events published while it was away. Both now continue from the position the gap skipped to. The default, `onGap: 'from-oldest'`, is not affected. No code changes are needed.
