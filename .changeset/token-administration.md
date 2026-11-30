---
"@folkwaysio/realtime": minor
---

Expose issued token identifiers as `jti` and add backend `kick(identity)` and `revoke(jti)` operations with input validation, service authentication, and terminal revocation handling.

`Rest.publish()` and the JSON service operations share one credential policy: after a 401 other than `AuthRevoked` the request is signed again and sent once more; `AuthRevoked` stays terminal; timeouts, network errors, 403, 429 and 5xx are never retried. Concurrent requests refused with the same credential mint one replacement.

Kick and revocation apply only on the node that handles the request: other nodes keep the identity's connections and still accept a revoked token, and a revocation is lost when the node restarts.

A replacement credential that the service also refuses with a 401 is dropped, so the next request signs a fresh one instead of starting with a credential known to be rejected.
