# @swissspidy/eslint-plugin-webmcp

## 0.9.0

### Minor Changes

- [#150](https://github.com/swissspidy/playwright-webmcp/pull/150) [`d578dbc`](https://github.com/swissspidy/playwright-webmcp/commit/d578dbcc8730f46067c00be85c9d11efa2d21758) Thanks [@swissspidy](https://github.com/swissspidy)! - Add the `no-unknown-annotations` rule (warning, on by default):
  
  - `@swissspidy/webmcp-lint`: flag own enumerable annotation keys outside WebMCP's `ToolAnnotations` (and CDP-domain spellings), with tailored guidance for MCP-only annotations (`destructiveHint` → replace with `consequentialHint` or remove when already set, `idempotentHint` and `openWorldHint` → remove, `title` → move to the tool's `title` field or remove) and an `allow` option for extra keys. Consolidate the known annotation keys in `annotations.ts`, export `SPEC_ANNOTATION_KEYS`, `KNOWN_ANNOTATION_KEYS`, and `SpecAnnotationKey`, and restrict `toolHints()` (and therefore `isReadOnlyTool()`) to own properties.
  - `@swissspidy/eslint-plugin-webmcp`: expose `webmcp/no-unknown-annotations` in `configs.recommended` and resolve its `/annotations/<key>` paths directly as single annotation keys (including keys containing `/` or `""`) so findings point at the offending annotation value and are not suppressed by a dynamic `inputSchema`.

- [#152](https://github.com/swissspidy/playwright-webmcp/pull/152) [`9ba85a3`](https://github.com/swissspidy/playwright-webmcp/commit/9ba85a316552356a6f04672df275a30b540d2a4c) Thanks [@swissspidy](https://github.com/swissspidy)! - Complete `outputSchema` parity and harden invisible-character detection:
  
  - `@swissspidy/webmcp-lint`: scan `outputSchema` recursively in `description-injection` (reporting `/outputSchema/...` paths), include `path: "/outputSchema"` when `schema-shape` flags a non-object `outputSchema`, and render `outputSchema` in `renderToolDocs()`. Expand `detectInjection()` to check Unicode `Default_Ignorable_Code_Point` (excluding routine emoji ZWJ/VS15/VS16/keycap sequences and without double-counting bidi overrides) and report lone UTF-16 surrogates as `kind: "lone-surrogate"`.
  - `@swissspidy/eslint-plugin-webmcp`: extract `outputSchema` (both flat and under `naturalLanguageProperties`), route `/outputSchema/...` findings in `schema-shape`, `schema-no-null-literals`, and `description-injection` to `outputSchema` independently of `inputSchema`, and check `outputSchema` descriptions in `webmcp/no-interpolated-text` (adding `"output"` to its `fields` option, enabled by default).

- [#153](https://github.com/swissspidy/playwright-webmcp/pull/153) [`0ab789b`](https://github.com/swissspidy/playwright-webmcp/commit/0ab789bc9dcda90cf62b78bcc50e908168d11670) Thanks [@swissspidy](https://github.com/swissspidy)! - Add `ToolManagerTool` parity, document-only tool handling, and `no-legacy-api` / `no-flat-tool-properties` ESLint rules.
  
  - `@swissspidy/webmcp-lint`: unwrap `naturalLanguageProperties` in `snapshotFromTools()` / `lintTools()` (exporting `NaturalLanguagePropertiesLike`), record `hasNaturalLanguageProperties: false` in `collectFrame()` and `snapshotFromTools()` for `ToolManagerTool` registrations without `naturalLanguageProperties`, skip those document-to-document-only tools in agent-facing rules (`description-missing`, `description-length`, `description-when-to-use`, `similar-descriptions`, `naming-consistency`, `tool-title-missing`, `annotations-explicit`, `too-many-tools`, `capability-trifecta`, `tool-shadowing`), `toToolsSchema()`, and `computeCoverage()`, and preserve `hasNaturalLanguageProperties: false` in `toContract()` and `renderToolDocs()`.
  - `@swissspidy/playwright-webmcp`: reconcile `hasNaturalLanguageProperties` during CDP snapshot collection (avoiding cross-frame fallback onto document-only tools and clearing the flag when same-frame CDP metadata establishes natural-language properties).
  - `@swissspidy/eslint-plugin-webmcp`: treat `window.toolManager.registerTool()` calls and `ToolManagerTool`-typed literals without `naturalLanguageProperties` as document-only tools, and add two recommended `error` rules: `webmcp/no-flat-tool-properties` (flags top-level `title`, `description`, `inputSchema`, `outputSchema` and `annotations` that WebIDL silently ignores on `ToolManagerTool`) and `webmcp/no-legacy-api` (flags removed `navigator.modelContext`, `provideContext()`, `clearContext()` and `unregisterTool()`).

### Patch Changes

- Updated dependencies [[`5947be9`](https://github.com/swissspidy/playwright-webmcp/commit/5947be9da32ead2610e8d7f4693e40100c4b4682), [`d578dbc`](https://github.com/swissspidy/playwright-webmcp/commit/d578dbcc8730f46067c00be85c9d11efa2d21758), [`9ba85a3`](https://github.com/swissspidy/playwright-webmcp/commit/9ba85a316552356a6f04672df275a30b540d2a4c), [`e592db0`](https://github.com/swissspidy/playwright-webmcp/commit/e592db02e931f3009f2e509ea6b1216f704d288f), [`0ab789b`](https://github.com/swissspidy/playwright-webmcp/commit/0ab789bc9dcda90cf62b78bcc50e908168d11670)]:
  - @swissspidy/webmcp-lint@0.9.0

## 0.8.1

### Patch Changes

- Updated dependencies [[`4985665`](https://github.com/swissspidy/playwright-webmcp/commit/4985665d43c8942cba53c6fd7405ec5cb2c70fe1)]:
  - @swissspidy/webmcp-lint@0.8.1

## 0.8.0

### Patch Changes

- Updated dependencies [[`ba36338`](https://github.com/swissspidy/playwright-webmcp/commit/ba363380fc507e7122d3c48d47f0f830d65320bc)]:
  - @swissspidy/webmcp-lint@0.8.0

## 0.7.0

### Minor Changes

- [#140](https://github.com/swissspidy/playwright-webmcp/pull/140) [`e92379d`](https://github.com/swissspidy/playwright-webmcp/commit/e92379d5fd0a00c1ba4ff2f0fad5457cba6c7789) Thanks [@swissspidy](https://github.com/swissspidy)! - Support `window.toolManager` (`ToolManager` / `ToolManagerTool`) alongside `document.modelContext`:
  
  - `@swissspidy/webmcp-lint`: detect WebMCP via `window.toolManager`, `window.getTools()`, or `document.modelContext` in `collectFrame()`.
  - `@swissspidy/playwright-webmcp`: wrap `registerTool()` and `waitForToolsUntil()` on both `window.toolManager` and `document.modelContext`, deduplicate `toolactivated`/`toolcancel` listeners when both objects exist (Chrome 161+), and add forward-compatible fallback for `window.getTools()` and `tool.execute()`.
  - `@swissspidy/eslint-plugin-webmcp`: support `window.toolManager` in `valid-event-name` (`toolactivated`, `toolcancel`) and extract `ToolManagerTool` definitions using `naturalLanguageProperties`.

### Patch Changes

- Updated dependencies [[`e92379d`](https://github.com/swissspidy/playwright-webmcp/commit/e92379d5fd0a00c1ba4ff2f0fad5457cba6c7789)]:
  - @swissspidy/webmcp-lint@0.7.0

## 0.6.0

### Patch Changes

- Updated dependencies [[`1e3f07c`](https://github.com/swissspidy/playwright-webmcp/commit/1e3f07c08bc42f921a3f998f0dd1216e0d17abc1)]:
  - @swissspidy/webmcp-lint@0.6.0

## 0.5.3

### Patch Changes

- Updated dependencies [[`af7c454`](https://github.com/swissspidy/playwright-webmcp/commit/af7c45478507b44d6adfa18562bdcd47d848eada)]:
  - @swissspidy/webmcp-lint@0.5.3

## 0.5.2

### Patch Changes

- [#125](https://github.com/swissspidy/playwright-webmcp/pull/125) [`2691e29`](https://github.com/swissspidy/playwright-webmcp/commit/2691e29340f8c16750e598b37547f1b4c8e996d8) Thanks [@swissspidy](https://github.com/swissspidy)! - Cache per-file tool discovery, definition sites, and tool snapshots across rules (avoiding ~23× repeated AST discovery and `new URL()` exceptions per file), and fix edge cases in JSX form extraction, `consequential-abort-signal`, `valid-event-name`, `navigation-consequential`, `no-interpolated-text`, mutation tracking, and `derived` settings merging.
- Updated dependencies [[`ec22aa9`](https://github.com/swissspidy/playwright-webmcp/commit/ec22aa974bf24f34cba1a86058beb92574f36246)]:
  - @swissspidy/webmcp-lint@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies [[`1093603`](https://github.com/swissspidy/playwright-webmcp/commit/1093603fdb4af37edecbd6ebc79d4f8cb01a5e1e)]:
  - @swissspidy/webmcp-lint@0.5.1

## 0.5.0

### Minor Changes

- [#98](https://github.com/swissspidy/playwright-webmcp/pull/98) [`eb96345`](https://github.com/swissspidy/playwright-webmcp/commit/eb9634549223c79e50eec1922d33893ff99fef75) Thanks [@swissspidy](https://github.com/swissspidy)! - Angular's WebMCP APIs are definition sites out of the box: each tool in `provideExperimentalWebMcpTools([...])`, the tool passed to `declareExperimentalWebMcpTool()`, and the `experimentalWebMcpTool` option of Signal Forms' `form()`. A form tool's input schema, title and annotations come from Angular, so findings about them are not reported for it.
  
  Definition sites in `settings.webmcp.definitions` take an array of tools as their argument, a `property` that holds one tool on an options object (searched in every argument unless `argument` is given), and `derived`, the fields a framework fills in at that site.

### Patch Changes

- [#77](https://github.com/swissspidy/playwright-webmcp/pull/77) [`38d5c2a`](https://github.com/swissspidy/playwright-webmcp/commit/38d5c2a8527835c881e6f2d58437f88ba0ed298a) Thanks [@swissspidy](https://github.com/swissspidy)! - Fixes from a pass over the whole repository.
  
  - `@swissspidy/webmcp-lint`: `lint()`, `diffContracts()`, `generateArguments()` and `renderToolDocs()` no longer throw on an `inputSchema` whose property is `null`. A clean page with full coverage scores 100 instead of 99. Lenient `reconcileCalls()` finds the assignment in an unordered group where a loose expectation could take a stricter one's call. Smoke inputs match their labels: no empty string under `minLength`, no "wrong type" that the declared types accept, no string of `maxLength` beyond 100,000 characters. `result-string-json` fires only for a string that encodes an object or an array. The `webmcp-lint` CLI exits 2 on an unknown `--rule` id and on a `tools` entry that is not a tool. Generated code keeps a quote inside an argument key, and `TOOLS.md` keeps a multi-line parameter description on one table row.
  - `@swissspidy/webmcp-audit`: with `--smoke`, links are read before tools are called, so a tool that navigates no longer sends the crawl to the wrong page's links. The browser is closed when setup fails. The CLI rejects a URL that is not http(s) and `--max-pages 0`, and creates `--out` before the crawl.
  - `@swissspidy/eslint-plugin-webmcp`: a tool-shaped literal that is changed after it is written (`tool.description = ...`) is left alone. `navigation-consequential` no longer takes `args.location.replace()`, a `location` or `history` parameter, or `state.location = ...` for navigation. In JSX forms, a spread on the `<form>` may carry the description, a `<label htmlFor>` outside the form counts, a radio group is one parameter, and an empty `aria-label` is not a label. A null `title` inside `inputSchema` is reported at the schema.
  - `@swissspidy/playwright-webmcp`: a `promptApi` run that times out says so in `reason`.
  - A declarative tool's `formLocator` no longer ends in an `:nth-of-type()` that did not identify the form. The ESLint plugin extracts each file's tools once instead of once per rule. The audit no longer installs the in-page recorder it never read, and its help says that `--header` requests each page twice.

- [#99](https://github.com/swissspidy/playwright-webmcp/pull/99) [`99c627a`](https://github.com/swissspidy/playwright-webmcp/commit/99c627a681d2db5f7a2e05bfd1e4d8e7dada01de) Thanks [@swissspidy](https://github.com/swissspidy)! - `tool-title-missing` and `annotations-explicit` report a missing field at the tool's name. When the tool had an input schema, they pointed into it, at the schema's own `title` when it had one.
- Updated dependencies [[`38d5c2a`](https://github.com/swissspidy/playwright-webmcp/commit/38d5c2a8527835c881e6f2d58437f88ba0ed298a), [`38d5c2a`](https://github.com/swissspidy/playwright-webmcp/commit/38d5c2a8527835c881e6f2d58437f88ba0ed298a)]:
  - @swissspidy/webmcp-lint@0.5.0

## 0.4.0

### Patch Changes

- Updated dependencies [[`9e84ed5`](https://github.com/swissspidy/playwright-webmcp/commit/9e84ed50a6f9d8ca04488afbea672642a4f23af6)]:
  - @swissspidy/webmcp-lint@0.4.0

## 0.3.0

### Minor Changes

- [#48](https://github.com/swissspidy/playwright-webmcp/pull/48) [`1476e1b`](https://github.com/swissspidy/playwright-webmcp/commit/1476e1b34c8901f94052fbd61846ee3242845388) Thanks [@swissspidy](https://github.com/swissspidy)! - The fixture records `toolactivated` and `toolcancel` events (`events()`, `waitForEvent()`, and `toolEvents` in `timeline()`), and can cancel calls: `call()` takes a `signal` and `cancelAfter` (milliseconds, or `"activated"`), and `cancel(name)` cancels pending calls, an agent's included when the browser has the CDP `WebMCP` domain. A canceled call rejects with `ToolCanceledError` and is recorded with `canceled: true`.
  
  New ESLint rule `webmcp/consequential-abort-signal` (warning, in `recommended`): a tool that declares `consequentialHint` and waits in its `execute` should read the abort signal it is given, so a canceled call stops instead of carrying out its side effect.

### Patch Changes

- Updated dependencies [[`fa14c0b`](https://github.com/swissspidy/playwright-webmcp/commit/fa14c0bf3f23b2c2079ec8f75aedcc80d5694672), [`1476e1b`](https://github.com/swissspidy/playwright-webmcp/commit/1476e1b34c8901f94052fbd61846ee3242845388)]:
  - @swissspidy/webmcp-lint@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies []:
  - @swissspidy/webmcp-lint@0.2.0

## 0.1.0

### Minor Changes

- [#16](https://github.com/swissspidy/playwright-webmcp/pull/16) [`7d0d42e`](https://github.com/swissspidy/playwright-webmcp/commit/7d0d42e4e662c9e84b3e683a4bbdf964fa7f1818) Thanks [@swissspidy](https://github.com/swissspidy)! - Initial release.
  
  - `@swissspidy/webmcp-lint`: the rule engine (tool and page rules, injection scanning, `capability-trifecta`, `tool-shadowing`, `third-party-registration`, and the opt-in `tool-name-style`, `tool-title-missing`, `description-when-to-use` and `annotations-explicit`), `lintTools()`, `snapshotFromFrames()`, a `webmcp-lint` CLI, schema-driven smoke checks, tool contracts, coverage, scoring, codegen, docs, and the `webmcp-evals` argument and trajectory matchers.
  - `@swissspidy/playwright-webmcp`: `test`/`expect` with the `webmcp` fixture (discovery in every frame, `call()`, recording, lint, smoke, contracts, mocks, timeline), the CDP `WebMCP` collector, the `promptApi` fixture on Chromium's Prompt API tool-use protocol, `toolsForAgent()`/`runAgent()`/`toPassEval` for agents you run from Node, and a reporter that writes `tools.json`, `coverage.json` and `TOOLS.md`.
  - `@swissspidy/webmcp-audit`: a crawler and CLI that lints every page, runs smoke calls, detects cross-page drift, compares with a baseline and scores agent readiness.
  - `@swissspidy/eslint-plugin-webmcp`: the tool-scoped rules as ESLint rules for `registerTool()`, `useWebMCP()`, your own wrappers, tool-shaped object literals exported for registration elsewhere, and `<form toolname>` in JSX, plus `valid-event-name`, `no-interpolated-text` and `navigation-consequential`; loads in oxlint.
  
  Every rule has a generated reference page under `docs/rules/`, which is also where a finding's `url` points from the ESLint plugin.
  
  Everything runs against the browser's own WebMCP implementation (`document.modelContext`): Playwright's Chromium with `--enable-features=WebMCP`, or Chrome Beta and Canary.

### Patch Changes

- Updated dependencies [[`7d0d42e`](https://github.com/swissspidy/playwright-webmcp/commit/7d0d42e4e662c9e84b3e683a4bbdf964fa7f1818)]:
  - @swissspidy/webmcp-lint@0.1.0
