---
"@swissspidy/webmcp-lint": minor
"@swissspidy/playwright-webmcp": minor
"@swissspidy/webmcp-codemode": minor
---

Prepare for `Tool#execute()`, `ToolExecutionError`, and `undefined` → `null` coercion, and drop the speculative `window.getTools()` probe.

- `@swissspidy/webmcp-lint`: remove the non-standard `window.getTools()` probe from `collectFrame()`; add optional `errorName` and `errorCause` fields to `RecordedCall` and `SmokeRun`; report `OperationError` rejections as `result-not-serializable` in `judgeRun()`; and clarify `result-contains-null` guidance for top-level `null` (noting that `Tool.execute()` coerces `undefined` return values to `null`).
- `@swissspidy/playwright-webmcp`: switch `PageTool` from deprecated `WebMCP.RegisteredTool` to `WebMCP.Tool`; remove the `window.getTools()` probe; prefer `tool.execute()` over `document.modelContext.executeTool()` when present; wrap `window.Tool.prototype.execute` in the in-page recorder without double-recording wrapped or fixture calls; preserve `errorName` and JSON-safe `errorCause` (including `Error`/`DOMException` causes) across `PageApi`, `recorder`, `ObservationStore`, `webmcp.call()`, and `runSmoke()` while keeping `canceled` strictly for top-level `AbortError`; and skip document-only tools (`hasNaturalLanguageProperties: false`) in `selectSmokeTools()` unless explicitly chosen via `tools`.
- `@swissspidy/webmcp-codemode`: prefer `tool.execute()` over `document.modelContext.executeTool()` in `tabAgent` and mark its already-decoded output with `parsed: true` so `unwrapResult()` does not double-parse literal strings such as `"123"` or `"true"`; treat `NotFoundError` from `tool.execute()` as `stale` without a message regex when `ToolExecutionError` exists (and forward `errorName` on `InvokeOutcome`); skip document-only (non-nLP) `ToolManagerTool` registrations; and forward the `debugging` annotation.
