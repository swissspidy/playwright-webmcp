---
"@swissspidy/webmcp-codemode": minor
---

Run code mode in the browser and in Chrome extensions. The package entry point no longer imports Node built-ins, so it bundles for the browser. In an extension, `chromeTabSource(tabId)` reaches a tab's tools through content scripts and `document.modelContext`, with the `scripting` and `webNavigation` permissions, and `chromeDebuggerSession(tabId)` reaches them through `chrome.debugger`. `CodeMode.create()` now also takes any `ToolSource`, and a new `quickjs` option takes the QuickJS module to run scripts in, for bundles and extensions that load the wasm from their own files.
