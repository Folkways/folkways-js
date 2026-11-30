---
"@folkwaysio/realtime": minor
---

Allow authorized backend publishing to personal topics using `Rest.publish()`. Validate the single-level identity and preserve restrictions on other reserved topics and service-token permissions.

Personal topics carry stream events only: `Rest.publish()` rejects `kv` delivery to `$user/…` locally with `InvalidArgument` instead of sending a request the service refuses.
