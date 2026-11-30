---
"@folkwaysio/realtime": minor
---

Breaking change: make topic handles lightweight and reactive views explicitly owned. Headless publishers and subscribers no longer retain implicit message histories. Open view leases or use reactive subscription cleanup. Add bounded pending publishes, inbound work, live state and resident cache, backpressure-aware iteration, identity cleanup and local resource diagnostics. See the README migration notes before upgrading.
