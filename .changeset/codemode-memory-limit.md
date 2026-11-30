---
"@swissspidy/webmcp-codemode": minor
---

Make QuickJS's memory limit a hard limit. QuickJS refused a single allocation over `memoryLimitBytes`, but in its WebAssembly build it did not add up many small ones, so a script could use far more memory than the limit. Each script now runs in its own QuickJS instance whose WebAssembly memory cannot grow past the limit. The new `wasmLocation` option loads QuickJS's wasm from another place (for example a Chrome extension's own files) with the limit intact; a module passed as `quickjs` keeps a best-effort limit. Also: `browser.back()` over CDP now fails when the page does not load instead of reporting success, and returns at once for same-document and back/forward-cache entries; `waitForTool` returns at once for an aborted signal; and the CLI reports the package version to MCP clients.
