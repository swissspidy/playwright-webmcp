# @swissspidy/playwright-webmcp

## 0.9.0

### Minor Changes

- [#159](https://github.com/swissspidy/playwright-webmcp/pull/159) [`5947be9`](https://github.com/swissspidy/playwright-webmcp/commit/5947be9da32ead2610e8d7f4693e40100c4b4682) Thanks [@swissspidy](https://github.com/swissspidy)! - Breaking: remove the experimental on-device Prompt API harness (`promptApi` fixture, `PromptApiHarness`, `normalizeRunOptions`, `PromptApiRunOptions`, `PromptApiRunResult`, `PromptApiCall`) and `fakeLanguageModelSource` (`FakeLanguageModelPlan`, `FakeTurn`) from `@swissspidy/playwright-webmcp`, along with `ATTACHMENTS.promptApi` and the `prompt` option on `toPlaywrightTest()` in `@swissspidy/webmcp-lint`. Use `toolsForAgent()`, `runAgent()`, and `expect(webmcp).toPassEval(evalCase, { agent })` to drive agents from Node instead.

- [#155](https://github.com/swissspidy/playwright-webmcp/pull/155) [`e592db0`](https://github.com/swissspidy/playwright-webmcp/commit/e592db02e931f3009f2e509ea6b1216f704d288f) Thanks [@swissspidy](https://github.com/swissspidy)! - Prepare for `Tool#execute()`, `ToolExecutionError`, and `undefined` → `null` coercion, and drop the speculative `window.getTools()` probe.
  
  - `@swissspidy/webmcp-lint`: remove the non-standard `window.getTools()` probe from `collectFrame()`; add optional `errorName`, `errorCause`, and `unserializableResult` fields to `RecordedCall` / `SmokeRun`; report `unserializableResult` rejections as `result-not-serializable` in `judgeRun()`; and clarify `result-contains-null` guidance for top-level `null` (noting that `Tool#execute()` coerces `undefined` return values on natural-language tools to `null`, shifting void nLP tools from `result-undefined` (`warning`) to `result-contains-null` (`error`)).
  - `@swissspidy/playwright-webmcp`: switch `PageTool` from deprecated `WebMCP.RegisteredTool` to `WebMCP.Tool`; remove the `window.getTools()` probe; prefer `tool.execute()` over `document.modelContext.executeTool()` on the page-API path; wrap WebIDL `window.Tool.prototype.execute` in the in-page recorder using one-shot suppression tokens (without hijacking unrelated page-defined `Tool` globals or double-recording wrapped/fixture calls); preserve `errorName` and JSON-safe `errorCause` (including `Error`/`DOMException`/`ToolExecutionError` causes, cycles, and throwing getters) across `PageApi`, `recorder`, `ObservationStore`, `webmcp.call()` (page-API path, since CDP does not yet expose `ToolExecutionError.cause`), `replay()`, and `runSmoke()` while keeping `canceled` strictly for platform `AbortError` or aborted signals; flag `unserializableResult` only when `Tool#execute()` rejects with `OperationError` in a build with `ToolExecutionError`; and skip document-only tools (`hasNaturalLanguageProperties: false`) in `selectSmokeTools()` (reported as `documentOnly` on `runSmoke()`).
  - `@swissspidy/webmcp-audit`: report document-only smoke skips clearly in `renderMarkdown()` instead of suggesting `readOnlyHint` or `--all-tools`.
  - `@swissspidy/webmcp-codemode`: prefer `tool.execute()` over `document.modelContext.executeTool()` in `tabAgent` and mark its already-decoded output with `parsed: true` so `unwrapResult()` does not double-parse literal strings such as `"123"` or `"true"`; treat `NotFoundError` from `tool.execute()` as `stale` without a message regex when `ToolExecutionError` exists (and forward `errorName` on `InvokeOutcome`); skip document-only (non-nLP) `ToolManagerTool` registrations; fall back to `String(err)` when `ToolExecutionError.message` is empty; and forward the `debugging` annotation.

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

### Minor Changes

- [#143](https://github.com/swissspidy/playwright-webmcp/pull/143) [`ba36338`](https://github.com/swissspidy/playwright-webmcp/commit/ba363380fc507e7122d3c48d47f0f830d65320bc) Thanks [@swissspidy](https://github.com/swissspidy)! - Add per-call invocation timeouts, cancel timed-out CDP invocations, and dismiss and report browser dialogs during smoke runs:
  
  - `@swissspidy/webmcp-lint`: add `SmokeDialog`, `SmokeRun.dialogs`, and the `result-opens-dialog` smoke rule (`warning`), checked on every run including invalid input.
  - `@swissspidy/playwright-webmcp`: cancel the invocation and detach the abort listener when `CdpCollector.invoke()` times out waiting for a response, add `callTimeoutMs` (default 30,000 ms) to `CallOptions` and `SmokeOptions`, enforce the same timeout and in-page abort on the non-CDP `call()` path, and add `SmokeWatch.dialogs` (implemented in `watchPage()`) to record and dismiss dialogs opened during or right after a smoke call.
  - `@swissspidy/webmcp-audit`: forward `smokeOptions.callTimeoutMs` to `webmcp.call()` during smoke runs.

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

### Minor Changes

- [#138](https://github.com/swissspidy/playwright-webmcp/pull/138) [`1e3f07c`](https://github.com/swissspidy/playwright-webmcp/commit/1e3f07c08bc42f921a3f998f0dd1216e0d17abc1) Thanks [@swissspidy](https://github.com/swissspidy)! - - `@swissspidy/webmcp-lint`: validate `outputSchema` in `schema-shape` and `schema-no-null-literals`, include and diff `outputSchema` in contracts, and validate tool results against declared `outputSchema` in smoke runs (`result-output-schema-mismatch`).
  - `@swissspidy/playwright-webmcp`: preserve `outputSchema` through the CDP fallback path (`CdpCollector` / `snapshot.ts`), add `supportsWaitForToolsUntil()` and make `settle()` wait for pending `document.modelContext.waitForToolsUntil()` promises, and update `native.spec.ts` for Chrome 161.
  - `@swissspidy/webmcp-codemode`: add `--read-only` and `--deny-consequential` safety flags to the CLI MCP server and fix standalone `npx` snippets to pass `-p playwright`.

### Patch Changes

- Updated dependencies [[`1e3f07c`](https://github.com/swissspidy/playwright-webmcp/commit/1e3f07c08bc42f921a3f998f0dd1216e0d17abc1)]:
  - @swissspidy/webmcp-lint@0.6.0

## 0.5.3

### Patch Changes

- [#134](https://github.com/swissspidy/playwright-webmcp/pull/134) [`af7c454`](https://github.com/swissspidy/playwright-webmcp/commit/af7c45478507b44d6adfa18562bdcd47d848eada) Thanks [@rajudandigam](https://github.com/rajudandigam)! - Preserve declared `outputSchema` from page tool descriptors through snapshots and the Playwright reporter's `tools.json` (including nested schemas, undeclared `null`, and explicit `{}`).
- Updated dependencies [[`af7c454`](https://github.com/swissspidy/playwright-webmcp/commit/af7c45478507b44d6adfa18562bdcd47d848eada)]:
  - @swissspidy/webmcp-lint@0.5.3

## 0.5.2

### Patch Changes

- [#130](https://github.com/swissspidy/playwright-webmcp/pull/130) [`1b757c1`](https://github.com/swissspidy/playwright-webmcp/commit/1b757c169b511f13d0e2d7c5e42bb426a88bd969) Thanks [@swissspidy](https://github.com/swissspidy)! - Handle remaining audit and smoke edge cases: force HTTP 303 on cross-origin/hop-limit redirect handoff after a `POST`-to-`GET` rewrite, avoid swallowing following flags after a bare `--enable-features`, surface `context.close()` errors for caller-owned browsers in `audit()`, and include 0-case selected tools in `SmokeReport.skipped`.

- [#128](https://github.com/swissspidy/playwright-webmcp/pull/128) [`19aa0ed`](https://github.com/swissspidy/playwright-webmcp/commit/19aa0eda6c1575e4f995a39ad2e92da13f901031) Thanks [@swissspidy](https://github.com/swissspidy)! - Fix concurrency, SPA navigation, snapshot reconciliation, and performance issues in `@swissspidy/playwright-webmcp`, and modularize the `WebMCP` fixture:
  
  - **Modularization**: extract internal `protocol.ts`, `observations.ts`, and `snapshot.ts` modules from `fixture.ts`.
  - **CDP collector (`cdp.ts`)**: fix concurrent `invoke()` ticket rebinding races, detach CDP listeners (`off`) and reject pending invocations in `disable()`, and decode CDP `"undefined"` output consistently.
  - **SPA & timeline tracking (`recorder.ts`, `observations.ts`, `fixture.ts`)**: key page reports by `documentId` so same-document `history.pushState`/hash navigations preserve timeline and tool events while real navigations/reloads reset and filter stale reports; normalize iframe timestamps against the top document's `timeOrigin`; pass `load: undefined` when `loadEventEnd === 0`; use per-tool suppression counts and emit `canceled: true` on `AbortError` in `wrapExecute`.
  - **Snapshot, mocks, matchers & agents (`snapshot.ts`, `fixture.ts`, `matchers.ts`, `prompt-api.ts`, `agent.ts`, `page-api.ts`, `smoke.ts`, `reporter.ts`)**: pre-index CDP frame tools in O(F+T), parallelize lagging retries, normalize CDP annotations in enrichment, preserve DOM declarative tools on `getTools()` errors, deduplicate/replay arguments with recursive key-sorted `canonicalJson`, preserve `null` mock results and roll back failed mocks, avoid duplicate contract diff attachments during polling, rethrow non-`TimeoutError` failures in `toHaveTool(page.webmcp)`, forward `AbortSignal` in `promptApi`/`runAgent`, skip child/cross-origin iframe tools in `promptApi` `expectedTools`, skip launching an unused browser under `WEBMCP_CDP`, strip `/g`/`/y` flags in `requestFilter()`, and support disk-backed attachment paths and retry deduplication in `WebMCPReporter`.

- [#131](https://github.com/swissspidy/playwright-webmcp/pull/131) [`4550862`](https://github.com/swissspidy/playwright-webmcp/commit/4550862aed62cd8038073a48b890ddca7f8da65b) Thanks [@swissspidy](https://github.com/swissspidy)! - Record tools excluded by explicit `smokeOptions.tools` filters in `excludedByTools` from `runSmoke()`, and use it in `@swissspidy/webmcp-audit`'s `renderMarkdown()` so empty smoke runs with explicit tool selection do not misattribute excluded tools to missing `readOnlyHint` or suggest `--all-tools`.
- Updated dependencies [[`ec22aa9`](https://github.com/swissspidy/playwright-webmcp/commit/ec22aa974bf24f34cba1a86058beb92574f36246)]:
  - @swissspidy/webmcp-lint@0.5.2

## 0.5.1

### Patch Changes

- Updated dependencies [[`1093603`](https://github.com/swissspidy/playwright-webmcp/commit/1093603fdb4af37edecbd6ebc79d4f8cb01a5e1e)]:
  - @swissspidy/webmcp-lint@0.5.1

## 0.5.0

### Minor Changes

- [#96](https://github.com/swissspidy/playwright-webmcp/pull/96) [`7667476`](https://github.com/swissspidy/playwright-webmcp/commit/766747633eb52fc3b2eceaf3109f607b9dc7ce5d) Thanks [@swissspidy](https://github.com/swissspidy)! - Everything the fixture, the recorder and the Prompt API harness run in the page now goes through one in-page API facade (`src/page-api.ts`): listing, finding, executing and canceling tools, and decoding `executeTool()` results. Behaviour is unchanged.
  
  Breaking: `runPromptApiInPage` is no longer exported. Use the `promptApi` fixture (`PromptApiHarness`) instead.

- [#77](https://github.com/swissspidy/playwright-webmcp/pull/77) [`38d5c2a`](https://github.com/swissspidy/playwright-webmcp/commit/38d5c2a8527835c881e6f2d58437f88ba0ed298a) Thanks [@swissspidy](https://github.com/swissspidy)! - Breaking: `isReadOnly` is no longer exported from `@swissspidy/playwright-webmcp`; it was a deprecated alias of `isReadOnlyTool` from `@swissspidy/webmcp-lint`.
  
  A rule option that takes one of a fixed set of values now rejects anything else: `tool-name-style` with a `style` it does not know throws from `lint()`, is a usage error in the `webmcp-lint` CLI and fails ESLint's option validation, where it used to report nothing. Rules declare such options with `enums`.
  
  `@swissspidy/webmcp-lint` exports `findingsAtOrAbove()` (what `failOn` and `--fail-on` mean) and `UsageError`.

### Patch Changes

- [#77](https://github.com/swissspidy/playwright-webmcp/pull/77) [`38d5c2a`](https://github.com/swissspidy/playwright-webmcp/commit/38d5c2a8527835c881e6f2d58437f88ba0ed298a) Thanks [@swissspidy](https://github.com/swissspidy)! - Fixes from a pass over the whole repository.
  
  - `@swissspidy/webmcp-lint`: `lint()`, `diffContracts()`, `generateArguments()` and `renderToolDocs()` no longer throw on an `inputSchema` whose property is `null`. A clean page with full coverage scores 100 instead of 99. Lenient `reconcileCalls()` finds the assignment in an unordered group where a loose expectation could take a stricter one's call. Smoke inputs match their labels: no empty string under `minLength`, no "wrong type" that the declared types accept, no string of `maxLength` beyond 100,000 characters. `result-string-json` fires only for a string that encodes an object or an array. The `webmcp-lint` CLI exits 2 on an unknown `--rule` id and on a `tools` entry that is not a tool. Generated code keeps a quote inside an argument key, and `TOOLS.md` keeps a multi-line parameter description on one table row.
  - `@swissspidy/webmcp-audit`: with `--smoke`, links are read before tools are called, so a tool that navigates no longer sends the crawl to the wrong page's links. The browser is closed when setup fails. The CLI rejects a URL that is not http(s) and `--max-pages 0`, and creates `--out` before the crawl.
  - `@swissspidy/eslint-plugin-webmcp`: a tool-shaped literal that is changed after it is written (`tool.description = ...`) is left alone. `navigation-consequential` no longer takes `args.location.replace()`, a `location` or `history` parameter, or `state.location = ...` for navigation. In JSX forms, a spread on the `<form>` may carry the description, a `<label htmlFor>` outside the form counts, a radio group is one parameter, and an empty `aria-label` is not a label. A null `title` inside `inputSchema` is reported at the schema.
  - `@swissspidy/playwright-webmcp`: a `promptApi` run that times out says so in `reason`.
  - A declarative tool's `formLocator` no longer ends in an `:nth-of-type()` that did not identify the form. The ESLint plugin extracts each file's tools once instead of once per rule. The audit no longer installs the in-page recorder it never read, and its help says that `--header` requests each page twice.

- [#100](https://github.com/swissspidy/playwright-webmcp/pull/100) [`6d01ba3`](https://github.com/swissspidy/playwright-webmcp/commit/6d01ba30125ca1172d0b4ec8b6e9e11e90b7d06b) Thanks [@swissspidy](https://github.com/swissspidy)! - Smoke runs no longer miss a write that a read-only tool sends without awaiting it. After each call, the request watch keeps listening until no new request has arrived for 100 ms (at most a second), where it used to stop after one round trip to the page, before the browser's event for a routed request or one on a busy machine could reach Playwright.
- Updated dependencies [[`38d5c2a`](https://github.com/swissspidy/playwright-webmcp/commit/38d5c2a8527835c881e6f2d58437f88ba0ed298a), [`38d5c2a`](https://github.com/swissspidy/playwright-webmcp/commit/38d5c2a8527835c881e6f2d58437f88ba0ed298a)]:
  - @swissspidy/webmcp-lint@0.5.0

## 0.4.0

### Minor Changes

- [#67](https://github.com/swissspidy/playwright-webmcp/pull/67) [`9e84ed5`](https://github.com/swissspidy/playwright-webmcp/commit/9e84ed50a6f9d8ca04488afbea672642a4f23af6) Thanks [@swissspidy](https://github.com/swissspidy)! - `toHaveTool` and `toPassLint` accept Playwright's own `page.webmcp` and `frame.webmcp` (Playwright 1.64 and later). The README compares the native API with the `webmcp` fixture.
  
  Breaking: Chrome and Chromium 154 and earlier are no longer supported. `executeTool()` input is always sent as an object, `inputSchema` and annotations returned as JSON strings are no longer parsed, and `webmcp.inputShape()`, `executeToolInputShape()`, `chromiumMajor()` and the `ExecuteToolInputShape` type are removed.

### Patch Changes

- Updated dependencies [[`9e84ed5`](https://github.com/swissspidy/playwright-webmcp/commit/9e84ed50a6f9d8ca04488afbea672642a4f23af6)]:
  - @swissspidy/webmcp-lint@0.4.0

## 0.3.0

### Minor Changes

- [#46](https://github.com/swissspidy/playwright-webmcp/pull/46) [`fa14c0b`](https://github.com/swissspidy/playwright-webmcp/commit/fa14c0bf3f23b2c2079ec8f75aedcc80d5694672) Thanks [@swissspidy](https://github.com/swissspidy)! - Smoke reports `result-writes` (error) when a tool that declares `readOnlyHint` sends a request other than GET, HEAD or OPTIONS to the page's origin during the call, and `result-writes-cross-origin` (warning) when the request goes to another origin. `firstPartyOrigins` (`--first-party-origin` in the audit CLI) marks a backend on another host as the site's own. `runSmoke()` takes a `SmokeWatch` (`watchPage(page)` for a Playwright page) as its fourth argument; a bare URL getter still works. Requests the page sends on its own, such as analytics, can be left out with `ignoreRequests` (URL globs, regular expressions or a predicate that also gets the request body), or `--ignore-request <glob>` in the audit CLI.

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
