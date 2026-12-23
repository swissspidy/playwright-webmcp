---
"@swissspidy/webmcp-lint": minor
"@swissspidy/eslint-plugin-webmcp": minor
---

Add `ToolManagerTool` parity, document-only tool handling, and `no-legacy-api` / `no-flat-tool-properties` ESLint rules.

- `@swissspidy/webmcp-lint`: unwrap `naturalLanguageProperties` in `snapshotFromTools()` / `lintTools()` (exporting `NaturalLanguagePropertiesLike`), record `hasNaturalLanguageProperties: false` in `collectFrame()` and `snapshotFromTools()` for `ToolManagerTool` registrations without `naturalLanguageProperties`, and skip those document-to-document-only tools in agent-facing rules (`description-missing`, `tool-title-missing`, `annotations-explicit`, `too-many-tools`, `capability-trifecta`, `tool-shadowing`).
- `@swissspidy/eslint-plugin-webmcp`: treat `window.toolManager.registerTool()` calls and `ToolManagerTool`-typed literals without `naturalLanguageProperties` as document-only tools, and add two recommended `error` rules: `webmcp/no-flat-tool-properties` (flags top-level `title`, `description`, `inputSchema`, `outputSchema` and `annotations` that WebIDL silently ignores on `ToolManagerTool`) and `webmcp/no-legacy-api` (flags removed `navigator.modelContext`, `provideContext()`, `clearContext()` and `unregisterTool()`).
