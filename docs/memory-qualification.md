# Memory qualification

Do not publish the new SDK release until the complete qualification matrix passes and results are reviewed.

## Local CI

Validation builds and tests the SDK and examples, checks public package contents, and reports base/head ESM and IIFE raw, gzip and Brotli bytes. The Memory soak workflow runs one minute of actual fake-transport publishes, snapshots, deliveries, subscriptions, view leases and iterators on pull requests, five minutes on manual dispatch, and thirty minutes weekly. It checks bounded resource counters and post-GC heap/external/array-buffer growth against a warm baseline. It is synthetic and does not establish service capacity or real network memory behavior.

## Real test service

Use a dedicated test segment with the existing integration fixtures; never run a load test against a production segment. Set the existing `FOLKWAYS_TEST_WS_URL`, `FOLKWAYS_TEST_HTTP_URL`, `FOLKWAYS_TEST_SEGMENT_ID`, `FOLKWAYS_TEST_KEY_ID`, and `FOLKWAYS_TEST_PRIVATE_KEY` environment variables securely. Run the integration suite against both transports:

```sh
FOLKWAYS_INTEGRATION=1 pnpm --filter @folkwaysio/realtime test:integration
```

Run the opt-in soak from a dedicated tester. Start small, verify test-segment capacity, then increase clients and duration deliberately. Example 200-client test:

```sh
FOLKWAYS_MEMORY_SOAK=1 FOLKWAYS_SOAK_MODE=staging \
FOLKWAYS_SOAK_TRANSPORT=websocket FOLKWAYS_SOAK_CLIENTS=200 \
FOLKWAYS_SOAK_DURATION_MS=1800000 \
pnpm --filter @folkwaysio/realtime exec node --expose-gc node_modules/vitest/vitest.mjs run test/memory-soak.test.ts
```

Repeat with HTTP. Capture output and compare post-warm-up heapUsed, external, arrayBuffers, RSS, resource counts, and publish p50/p99. The harness is headless, grouped-chat traffic; it is not a server throughput benchmark. Take separate heap snapshots at the 200-client baseline and steady state on the tester; do not commit snapshots or credentials. Qualify 5,000 chat clients on the dedicated 16 GB tester only after smaller runs pass. A 24-hour soak requires a dedicated machine rather than the hosted CI job. Set duration to 86400000 for that run and ensure token refresh and segment quotas support it.

## Release evidence

- Deterministic resource regression suite and one-minute PR smoke; run the five-minute manual workflow before release.
- Thirty-to-sixty-minute scheduled soak with plateau evidence.
- Real WebSocket and HTTP integration, gap/overflow recovery, identity-switch isolation.
- 200-client heap comparison, 5,000-client chat qualification and 24-hour soak.
- Review compressed browser size deltas and CPU/latency cost of retained-payload compaction.
- Review the public migration documentation, examples and changelog.

A completed build is not proof of memory qualification. Record results and resolve failures before approval; the release remains blocked until the evidence exists.
