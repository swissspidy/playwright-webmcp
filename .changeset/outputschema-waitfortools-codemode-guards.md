---
"@swissspidy/webmcp-lint": minor
"@swissspidy/playwright-webmcp": minor
"@swissspidy/webmcp-codemode": minor
---

- `@swissspidy/webmcp-lint`: validate `outputSchema` in `schema-shape` and `schema-no-null-literals`, include and diff `outputSchema` in contracts, and validate tool results against declared `outputSchema` in smoke runs (`result-output-schema-mismatch`).
- `@swissspidy/playwright-webmcp`: preserve `outputSchema` through the CDP fallback path (`CdpCollector` / `snapshot.ts`), add `supportsWaitForToolsUntil()` and make `settle()` wait for pending `document.modelContext.waitForToolsUntil()` promises, and update `native.spec.ts` for Chrome 161.
- `@swissspidy/webmcp-codemode`: add `--read-only` and `--deny-consequential` safety flags to the CLI MCP server and fix standalone `npx` snippets to pass `-p playwright`.
