---
"@swissspidy/webmcp-lint": patch
"@swissspidy/playwright-webmcp": patch
---

Preserve declared `outputSchema` from page tool descriptors through snapshots and the Playwright reporter's `tools.json` (including nested schemas, undeclared `null`, and explicit `{}`).
