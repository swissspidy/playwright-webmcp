---
"@swissspidy/playwright-webmcp": minor
"@swissspidy/webmcp-lint": minor
---

Breaking: remove the experimental on-device Prompt API harness (`promptApi` fixture, `PromptApiHarness`, `normalizeRunOptions`, `PromptApiRunOptions`, `PromptApiRunResult`, `PromptApiCall`) and `fakeLanguageModelSource` (`FakeLanguageModelPlan`, `FakeTurn`) from `@swissspidy/playwright-webmcp`, along with `ATTACHMENTS.promptApi` and the `prompt` option on `toPlaywrightTest()` in `@swissspidy/webmcp-lint`. Use `toolsForAgent()`, `runAgent()`, and `expect(webmcp).toPassEval(evalCase, { agent })` to drive agents from Node instead.
