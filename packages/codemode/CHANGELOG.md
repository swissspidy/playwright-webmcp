# @swissspidy/webmcp-codemode

## 0.3.0

### Minor Changes

- [#138](https://github.com/swissspidy/playwright-webmcp/pull/138) [`1e3f07c`](https://github.com/swissspidy/playwright-webmcp/commit/1e3f07c08bc42f921a3f998f0dd1216e0d17abc1) Thanks [@swissspidy](https://github.com/swissspidy)! - - `@swissspidy/webmcp-lint`: validate `outputSchema` in `schema-shape` and `schema-no-null-literals`, include and diff `outputSchema` in contracts, and validate tool results against declared `outputSchema` in smoke runs (`result-output-schema-mismatch`).
  - `@swissspidy/playwright-webmcp`: preserve `outputSchema` through the CDP fallback path (`CdpCollector` / `snapshot.ts`), add `supportsWaitForToolsUntil()` and make `settle()` wait for pending `document.modelContext.waitForToolsUntil()` promises, and update `native.spec.ts` for Chrome 161.
  - `@swissspidy/webmcp-codemode`: add `--read-only` and `--deny-consequential` safety flags to the CLI MCP server and fix standalone `npx` snippets to pass `-p playwright`.

## 0.2.1

### Patch Changes

- [#127](https://github.com/swissspidy/playwright-webmcp/pull/127) [`8858b0c`](https://github.com/swissspidy/playwright-webmcp/commit/8858b0ce58327370b54ce0ac3189d7a50b29311e) Thanks [@swissspidy](https://github.com/swissspidy)! - Harden `@swissspidy/webmcp-codemode` across the QuickJS/frame sandboxes, CDP `ToolRegistry`, `ChromeTabSource`, `CodeMode`, MCP server, and CLI:
  
  - **Sandboxes & Executors**: catch WASM out-of-memory errors when delivering host replies, isolate `ctx.dispose()`/`runtime.dispose()`, cache `compiledWasm` with a single fetch, capture guest/worker intrinsics against prototype tampering, handle null-prototype/throwing error objects, reject non-JSON host returns consistently, support CRLF fences and trailing `//` comments in `wrapUserCode`, guard `Object.prototype` lookup in shared `lookupProviderFn`, return cleanup from `serveSandboxFrame()`, add `SandboxedFrameExecutor.dispose()`, and extract shared `executeDetailed()`.
  - **Tool sources (`ToolRegistry` & `ChromeTabSource`)**: eliminate 10 ms busy-polling in `settle()` via shared `source-utils.ts`, track `Page.frameAttached` and clean up `loading` for untracked detached frames, use monotonic frame generations, honor `AbortSignal` in `invoke()`, return `navigated` when a call times out during navigation grace, reset `startPromise` on transient failures, classify only missing-method errors as `WebMcpUnsupportedError`, add `ToolRegistry.dispose()`, wake all pending waits on `ChromeTabSource.dispose()`, deduplicate concurrent `inject()`, and avoid O(N²) tool merging.
  - **CodeMode, MCP & CLI**: pass the script abort signal to `invoke()` and `browser.sleep()`, validate non-object tool arguments, cap remembered pages, catch rejections from `executor.execute()`, add `CodeMode.dispose()`, wait for in-flight MCP calls and survive closed pipes on shutdown, and validate CLI flags before launching Chromium.

## 0.2.0

### Minor Changes

- [#107](https://github.com/swissspidy/playwright-webmcp/pull/107) [`eedb04e`](https://github.com/swissspidy/playwright-webmcp/commit/eedb04ea04858212acb5334f0b316a6fed63a854) Thanks [@swissspidy](https://github.com/swissspidy)! - Run code mode in the browser and in Chrome extensions. The package entry point no longer imports Node built-ins, so it bundles for the browser. In an extension, `chromeTabSource(tabId)` reaches a tab's tools through content scripts and `document.modelContext`, with the `scripting` and `webNavigation` permissions, and `chromeDebuggerSession(tabId)` reaches them through `chrome.debugger`. `CodeMode.create()` now also takes any `ToolSource`, and a new `quickjs` option takes the QuickJS module to run scripts in, for bundles and extensions that load the wasm from their own files.

- [#110](https://github.com/swissspidy/playwright-webmcp/pull/110) [`43c2912`](https://github.com/swissspidy/playwright-webmcp/commit/43c291209cf763848900bc0b883b70b693b8535f) Thanks [@swissspidy](https://github.com/swissspidy)! - Make QuickJS's memory limit a hard limit. QuickJS refused a single allocation over `memoryLimitBytes`, but in its WebAssembly build it did not add up many small ones, so a script could use far more memory than the limit. Each script now runs in its own QuickJS instance whose WebAssembly memory cannot grow past the limit. The new `wasmLocation` option loads QuickJS's wasm from another place (for example a Chrome extension's own files) with the limit intact; a module passed as `quickjs` keeps a best-effort limit. Also: `browser.back()` over CDP now fails when the page does not load instead of reporting success, and returns at once for same-document and back/forward-cache entries; `waitForTool` returns at once for an aborted signal; and the CLI reports the package version to MCP clients.

- [#108](https://github.com/swissspidy/playwright-webmcp/pull/108) [`62188fe`](https://github.com/swissspidy/playwright-webmcp/commit/62188febe7b3b8bbe85581726e5871899a0e3056) Thanks [@swissspidy](https://github.com/swissspidy)! - Add `SandboxedFrameExecutor`, which runs scripts on V8 in a worker inside a sandboxed frame, such as a Chrome extension's manifest sandbox page (served by `serveSandboxFrame()` from `@swissspidy/webmcp-codemode/sandbox-frame`). `CodeMode` now uses any executor's `run()` method, so executors other than QuickJS can keep error names and log levels.

## 0.1.0

### Minor Changes

- [#94](https://github.com/swissspidy/playwright-webmcp/pull/94) [`0df1214`](https://github.com/swissspidy/playwright-webmcp/commit/0df121428d3a499230037969b31bb373a69718d6) Thanks [@swissspidy](https://github.com/swissspidy)! - First release of `@swissspidy/webmcp-codemode`: code mode for WebMCP. A model writes one script that calls a page's WebMCP tools; the script runs in a QuickJS sandbox in Node and drives Chromium through Playwright, Puppeteer or a CDP session, following the page across navigations and late tool registration. Ships a `webmcp-codemode` MCP server (`webmcp_execute` with the page's API in its description, and `webmcp_api`), the `CodeMode` library API, and an executor compatible with `@cloudflare/codemode`.
