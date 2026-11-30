---
"@swissspidy/webmcp-codemode": minor
---

Add `SandboxedFrameExecutor`, which runs scripts on V8 in a worker inside a sandboxed frame, such as a Chrome extension's manifest sandbox page (served by `serveSandboxFrame()` from `@swissspidy/webmcp-codemode/sandbox-frame`). `CodeMode` now uses any executor's `run()` method, so executors other than QuickJS can keep error names and log levels.
