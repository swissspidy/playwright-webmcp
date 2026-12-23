---
"@swissspidy/webmcp-lint": minor
"@swissspidy/eslint-plugin-webmcp": minor
---

Complete `outputSchema` parity and harden invisible-character detection:

- `@swissspidy/webmcp-lint`: scan `outputSchema` recursively in `description-injection` (reporting `/outputSchema/...` paths), include `path: "/outputSchema"` when `schema-shape` flags a non-object `outputSchema`, and render `outputSchema` in `renderToolDocs()`. Expand `detectInjection()` to check Unicode `Default_Ignorable_Code_Point` (excluding routine emoji ZWJ/VS15/VS16/keycap sequences and without double-counting bidi overrides) and report lone UTF-16 surrogates as `kind: "lone-surrogate"`.
- `@swissspidy/eslint-plugin-webmcp`: extract `outputSchema` (both flat and under `naturalLanguageProperties`), route `/outputSchema/...` findings in `schema-shape`, `schema-no-null-literals`, and `description-injection` to `outputSchema` independently of `inputSchema`, and check `outputSchema` descriptions in `webmcp/no-interpolated-text` (adding `"output"` to its `fields` option, enabled by default).
