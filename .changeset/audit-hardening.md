---
"@swissspidy/webmcp-audit": patch
---

Harden `@swissspidy/webmcp-audit`: prevent browser/page leaks on teardown errors, report HTTP 4xx/5xx responses as failed pages, merge `--enable-features` flags without disabling WebMCP, simplify origin-scoped header forwarding across redirects, scope cross-page drift by origin, and make `cli.ts` safe to import.
