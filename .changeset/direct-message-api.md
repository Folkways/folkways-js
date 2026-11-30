---
"@folkwaysio/realtime": minor
---

Add typed backend direct and group message room opening with validated members and invitation metadata, scoped service authentication, and per-member duplicate indicators.

Invitation `data` follows JSON serialization for object properties set to `undefined`, which are left out. Values JSON cannot represent are still rejected: `undefined` array elements, functions, symbols, BigInt, non-finite numbers and circular references.
