---
"@swissspidy/playwright-webmcp": patch
---

Fix concurrency, SPA navigation, snapshot reconciliation, and performance issues in `@swissspidy/playwright-webmcp`, and modularize the `WebMCP` fixture:

- **Modularization**: extract internal `protocol.ts`, `observations.ts`, and `snapshot.ts` modules from `fixture.ts`.
- **CDP collector (`cdp.ts`)**: fix concurrent `invoke()` ticket rebinding races, detach CDP listeners (`off`) and reject pending invocations in `disable()`, and decode CDP `"undefined"` output consistently.
- **SPA & timeline tracking (`recorder.ts`, `observations.ts`, `fixture.ts`)**: key page reports by `documentId` so same-document `history.pushState`/hash navigations preserve timeline and tool events while real navigations/reloads reset and filter stale reports; normalize iframe timestamps against the top document's `timeOrigin`; pass `load: undefined` when `loadEventEnd === 0`; use per-tool suppression counts and emit `canceled: true` on `AbortError` in `wrapExecute`.
- **Snapshot, mocks, matchers & agents (`snapshot.ts`, `fixture.ts`, `matchers.ts`, `prompt-api.ts`, `agent.ts`, `page-api.ts`, `smoke.ts`, `reporter.ts`)**: pre-index CDP frame tools in O(F+T), parallelize lagging retries, normalize CDP annotations in enrichment, preserve DOM declarative tools on `getTools()` errors, deduplicate/replay arguments with recursive key-sorted `canonicalJson`, preserve `null` mock results and roll back failed mocks, avoid duplicate contract diff attachments during polling, rethrow non-`TimeoutError` failures in `toHaveTool(page.webmcp)`, forward `AbortSignal` in `promptApi`/`runAgent`, skip child/cross-origin iframe tools in `promptApi` `expectedTools`, skip launching an unused browser under `WEBMCP_CDP`, strip `/g`/`/y` flags in `requestFilter()`, and support disk-backed attachment paths and retry deduplication in `WebMCPReporter`.
