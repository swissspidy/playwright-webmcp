---
"@swissspidy/webmcp-audit": patch
"@swissspidy/playwright-webmcp": patch
---

Handle remaining audit and smoke edge cases: force HTTP 303 on cross-origin/hop-limit redirect handoff after a `POST`-to-`GET` rewrite, avoid swallowing following flags after a bare `--enable-features`, surface `context.close()` errors for caller-owned browsers in `audit()`, and include 0-case selected tools in `SmokeReport.skipped`.
