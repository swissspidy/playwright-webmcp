---
"@swissspidy/playwright-webmcp": patch
"@swissspidy/webmcp-audit": patch
---

Record tools excluded by explicit `smokeOptions.tools` filters in `excludedByTools` from `runSmoke()`, and use it in `@swissspidy/webmcp-audit`'s `renderMarkdown()` so empty smoke runs with explicit tool selection do not misattribute excluded tools to missing `readOnlyHint` or suggest `--all-tools`.
