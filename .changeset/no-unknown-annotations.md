---
"@swissspidy/webmcp-lint": minor
"@swissspidy/eslint-plugin-webmcp": minor
---

Add the `no-unknown-annotations` rule (warning, on by default):

- `@swissspidy/webmcp-lint`: flag own enumerable annotation keys outside WebMCP's `ToolAnnotations` (and CDP-domain spellings), with tailored guidance for MCP-only annotations (`destructiveHint` → replace with `consequentialHint` or remove when already set, `idempotentHint` and `openWorldHint` → remove, `title` → move to the tool's `title` field or remove) and an `allow` option for extra keys. Consolidate the known annotation keys in `annotations.ts`, export `SPEC_ANNOTATION_KEYS`, `KNOWN_ANNOTATION_KEYS`, and `SpecAnnotationKey`, and restrict `toolHints()` (and therefore `isReadOnlyTool()`) to own properties.
- `@swissspidy/eslint-plugin-webmcp`: expose `webmcp/no-unknown-annotations` in `configs.recommended` and resolve its `/annotations/<key>` paths directly as single annotation keys (including keys containing `/` or `""`) so findings point at the offending annotation value and are not suppressed by a dynamic `inputSchema`.
