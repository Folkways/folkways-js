# Pull request validation

The Validation workflow runs on pull requests and pushes to main. It uses read-only permissions and does not publish packages.

- SDK and examples: frozen dependency install, workspace build, lint and tests, README TypeScript examples, recoverable publishes in headless Chrome and Firefox (several tabs, a full disk, a tab that dies), release package inspection and ESM/CommonJS entry-point smoke tests.
- Protocol bindings: build the pinned FlatBuffers 24.3.25 compiler, regenerate bindings, normalize the pinned compiler's barrel export paths, and fail on any tracked or untracked differences.

The public boundary check rejects newly introduced non-public repository references, endpoints, embedded key material and machine-specific paths without logging matched content. Both source and package checks run without baseline exemptions. This is a limited heuristic, not a substitute for secret scanning or review.

Run locally from the repository root after installing dependencies:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm lint
pnpm test
node scripts/check-readme.mjs
node --test scripts/check-public-boundary.test.mjs
node scripts/check-public-boundary.mjs source --strict
pnpm --filter @folkwaysio/realtime proto
git status --short
```

The browser tests use the browsers and WebDrivers of the CI machine. To run them locally, build first and name a WebDriver whose browser is installed:

```bash
FOLKWAYS_BROWSER=chrome FOLKWAYS_WEBDRIVER=/path/to/chromedriver pnpm --filter @folkwaysio/realtime test:browser
```

`FOLKWAYS_BROWSER=firefox` takes a geckodriver. Without `FOLKWAYS_BROWSER`, `pnpm test` skips them.

The README TypeScript blocks are compiled together as a single example using the built package's public types. They are not executed against a live service.

The protocol step needs FlatBuffers 24.3.25. See [Development guide](DEVELOPMENT.md#wire-protocol-bindings) for local setup. Live-service tests require a separately configured isolated test environment and are not a public pull request job. Keep credentials and service provisioning out of this repository.

Maintainers should require both validation jobs before merging. The same strict source boundary check runs on every pull request, push to main and manual workflow run.
