---
"@folkwaysio/realtime": patch
---

Deliver events published while a subscriber that had received nothing yet was offline.

A subscription that lost its connection before its first event started over when it reconnected. With `from: 'latest'`, the default, it then skipped everything published in between, without a `gap`. It now continues from where the node first accepted it.

If the node lost that history meanwhile, such a subscriber now gets a `gap` like any other, and `onGap` applies to it: with `onGap: 'fail'` the subscription ends. On a topic that held no event yet, this needs a node that names the topic's epoch; with older nodes the client asks for everything the topic holds. The position is kept in memory only, so a page reload is still a new subscription. No code changes are needed.
