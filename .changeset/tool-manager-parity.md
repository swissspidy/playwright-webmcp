---
"@swissspidy/webmcp-lint": minor
"@swissspidy/playwright-webmcp": minor
"@swissspidy/eslint-plugin-webmcp": minor
---

Add `ToolManagerTool` parity, document-only tool handling, and `no-legacy-api` / `no-flat-tool-properties` ESLint rules.

- `@swissspidy/webmcp-lint`: unwrap `naturalLanguageProperties` in `snapshotFromTools()` / `lintTools()` (exporting `NaturalLanguagePropertiesLike`), record `hasNaturalLanguageProperties: false` in `collectFrame()` and `snapshotFromTools()` for `ToolManagerTool` registrations without `naturalLanguageProperties`, skip those document-to-document-only tools in agent-facing rules (`description-missing`, `description-length`, `description-when-to-use`, `similar-descriptions`, `naming-consistency`, `tool-title-missing`, `annotations-explicit`, `too-many-tools`, `capability-trifecta`, `tool-shadowing`), `toToolsSchema()`, and `computeCoverage()`, and preserve `hasNaturalLanguageProperties: false` in `toContract()` and `renderToolDocs()`.
- `@swissspidy/playwright-webmcp`: reconcile `hasNaturalLanguageProperties` during CDP snapshot collection (avoiding cross-frame fallback onto document-only tools and clearing the flag when same-frame CDP metadata establishes natural-language properties).
- `@swissspidy/eslint-plugin-webmcp`: treat `window.toolManager.registerTool()` calls and `ToolManagerTool`-typed literals without `naturalLanguageProperties` as document-only tools, and add two recommended `error` rules: `webmcp/no-flat-tool-properties` (flags top-level `title`, `description`, `inputSchema`, `outputSchema` and `annotations` that WebIDL silently ignores on `ToolManagerTool`) and `webmcp/no-legacy-api` (flags removed `navigator.modelContext`, `provideContext()`, `clearContext()` and `unregisterTool()`).
