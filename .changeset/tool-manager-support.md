---
"@swissspidy/webmcp-lint": minor
"@swissspidy/playwright-webmcp": minor
"@swissspidy/eslint-plugin-webmcp": minor
---

Support `window.toolManager` (`ToolManager` / `ToolManagerTool`) alongside `document.modelContext`:

- `@swissspidy/webmcp-lint`: detect WebMCP via `window.toolManager`, `window.getTools()`, or `document.modelContext` in `collectFrame()`.
- `@swissspidy/playwright-webmcp`: wrap `registerTool()` and `waitForToolsUntil()` on both `window.toolManager` and `document.modelContext`, deduplicate `toolactivated`/`toolcancel` listeners when both objects exist (Chrome 161+), and add forward-compatible fallback for `window.getTools()` and `tool.execute()`.
- `@swissspidy/eslint-plugin-webmcp`: support `window.toolManager` in `valid-event-name` (`toolactivated`, `toolcancel`) and extract `ToolManagerTool` definitions using `naturalLanguageProperties`.
