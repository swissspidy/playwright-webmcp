---
"@swissspidy/webmcp-codemode": minor
---

Run code mode in the browser. The package entry point no longer imports Node built-ins, so it bundles for the browser. `chromeDebuggerSession(tabId)` drives a tab from a Chrome extension through `chrome.debugger`, and a new `quickjs` option takes the QuickJS module to run scripts in, for bundles and extensions that load the wasm from their own files.
