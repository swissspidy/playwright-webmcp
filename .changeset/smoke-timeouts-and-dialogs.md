---
"@swissspidy/webmcp-lint": minor
"@swissspidy/playwright-webmcp": minor
"@swissspidy/webmcp-audit": patch
---

Add per-call invocation timeouts, cancel timed-out CDP invocations, and dismiss and report browser dialogs during smoke runs:

- `@swissspidy/webmcp-lint`: add `SmokeDialog`, `SmokeRun.dialogs`, and the `result-opens-dialog` smoke rule (`warning`), checked on every run including invalid input.
- `@swissspidy/playwright-webmcp`: cancel the invocation and detach the abort listener when `CdpCollector.invoke()` times out waiting for a response, add `callTimeoutMs` (default 30,000 ms) to `CallOptions` and `SmokeOptions`, enforce the same timeout and in-page abort on the non-CDP `call()` path, and add `SmokeWatch.dialogs` (implemented in `watchPage()`) to record and dismiss dialogs opened during or right after a smoke call.
- `@swissspidy/webmcp-audit`: forward `smokeOptions.callTimeoutMs` to `webmcp.call()` during smoke runs.
