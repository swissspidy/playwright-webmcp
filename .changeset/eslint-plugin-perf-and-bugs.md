---
"@swissspidy/eslint-plugin-webmcp": patch
---

Cache per-file tool discovery, definition sites, and tool snapshots across rules (avoiding ~23× repeated AST discovery and `new URL()` exceptions per file), and fix edge cases in JSX form extraction, `consequential-abort-signal`, `valid-event-name`, `navigation-consequential`, `no-interpolated-text`, mutation tracking, and `derived` settings merging.
