---
"@folkwaysio/realtime": patch
---

Release expired signal state centrally with one timer per client. Honor the service-provided signal deadline (including explicit no-expiry signals), falling back to `signalTtlMs` for older services or missing metadata. Keep current signal views responsive while application handlers are blocked, and release signal state on subscription termination.
