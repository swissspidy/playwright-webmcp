---
"@swissspidy/webmcp-lint": minor
"@swissspidy/eslint-plugin-webmcp": minor
---

Add the `no-unknown-annotations` rule (warning, on by default):

- `@swissspidy/webmcp-lint`: flag annotation keys outside WebMCP's `ToolAnnotations` (and CDP-domain spellings), with tailored guidance for MCP-only annotations (`destructiveHint` → replace with `consequentialHint` or remove when already set, `idempotentHint` and `openWorldHint` → remove, `title` → move to the tool's `title` field or remove) and an `allow` option for extra keys. Consolidate the known annotation keys in `annotations.ts` and export `SPEC_ANNOTATION_KEYS`, `KNOWN_ANNOTATION_KEYS`, and `SpecAnnotationKey`.
- `@swissspidy/eslint-plugin-webmcp`: expose `webmcp/no-unknown-annotations` in `configs.recommended` and map its `/annotations/<key>` paths as tool-level annotation paths so findings point at the annotation value and are not suppressed by a dynamic `inputSchema`.
