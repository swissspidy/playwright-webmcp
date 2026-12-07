---
"@swissspidy/webmcp-codemode": patch
---

Harden `@swissspidy/webmcp-codemode` across the QuickJS/frame sandboxes, CDP `ToolRegistry`, `ChromeTabSource`, `CodeMode`, MCP server, and CLI:

- **Sandboxes & Executors**: catch WASM out-of-memory errors when delivering host replies, isolate `ctx.dispose()`/`runtime.dispose()`, cache `compiledWasm` with a single fetch, capture guest/worker intrinsics against prototype tampering, handle null-prototype/throwing error objects, reject non-JSON host returns consistently, support CRLF fences and trailing `//` comments in `wrapUserCode`, guard `Object.prototype` lookup in shared `lookupProviderFn`, return cleanup from `serveSandboxFrame()`, add `SandboxedFrameExecutor.dispose()`, and extract shared `executeDetailed()`.
- **Tool sources (`ToolRegistry` & `ChromeTabSource`)**: eliminate 10 ms busy-polling in `settle()` via shared `source-utils.ts`, track `Page.frameAttached` and clean up `loading` for untracked detached frames, use monotonic frame generations, honor `AbortSignal` in `invoke()`, return `navigated` when a call times out during navigation grace, reset `startPromise` on transient failures, classify only missing-method errors as `WebMcpUnsupportedError`, add `ToolRegistry.dispose()`, wake all pending waits on `ChromeTabSource.dispose()`, deduplicate concurrent `inject()`, and avoid O(N²) tool merging.
- **CodeMode, MCP & CLI**: pass the script abort signal to `invoke()` and `browser.sleep()`, validate non-object tool arguments, cap remembered pages, catch rejections from `executor.execute()`, add `CodeMode.dispose()`, wait for in-flight MCP calls and survive closed pipes on shutdown, and validate CLI flags before launching Chromium.
