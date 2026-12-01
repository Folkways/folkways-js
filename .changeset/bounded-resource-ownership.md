---
"@folkwaysio/realtime": minor
---

Breaking change: make topic handles lightweight and reactive views explicitly owned. Headless publishers and subscribers no longer retain implicit message histories. Open view leases or use reactive subscription cleanup. Add bounded pending publishes, inbound work, live state and resident cache, isolated bounded iteration (iterator overflow throws QueueFull only for the affected iterator; terminal topic failure throws its error and discards buffered messages; explicit unsubscribe, client close and identity change finish iteration), identity cleanup and local resource diagnostics. See the README migration notes before upgrading.
