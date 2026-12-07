---
"@swissspidy/webmcp-lint": patch
---

Harden lint rules, schema traversal, and test/runtime helpers in `@swissspidy/webmcp-lint`:

- Centralize cycle-safe schema traversal (`propertySchemas`, `walkSubschemas`, `schemaRequired`) and scan the full `inputSchema` in `description-injection`, nested properties in `sensitive-params` and `param-description-missing`, and only true subschemas in `schema-unsupported-keywords`.
- Fix `capability-trifecta` on `snake_case`/`camelCase` names, `annotations-explicit` on CDP-spelled hints, `declarative-autosubmit-sensitive` case-insensitivity, `description-missing` on declarative tools without DOM metadata, `isPotentiallyTrustworthy` for multi-label `.localhost` and `127.0.0.0/8`, `naming-consistency` excluding `"mixed"` as dominant, and `schema-shape` own-property checks.
- Precompute vectors in `similar-descriptions` (and support Unicode tokenization) and `confusableForm`/`registrationOrigin` in `tool-shadowing`.
- Validate severities in `lint()` and raw tool inputs / merged `--rule` flags in the CLI.
- Fix edge cases in `trajectory`, `matcher`, `reconcile`, `generate`, `collect`, `codegen`, `contract`, and `docs`.
