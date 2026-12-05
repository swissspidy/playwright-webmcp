---
"@swissspidy/webmcp-lint": patch
---

Snapshots no longer report each tool once per frame on Chrome 161. `getTools()` lists every frame's tools, and Chrome 161 marks the frame that registered a tool only with `source`, not `window`. `collectFrame()` now keeps a frame's own tools by `source`, and falls back to `window` on older builds.
