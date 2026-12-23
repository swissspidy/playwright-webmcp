/**
 * @swissspidy/eslint-plugin-webmcp: the tool-scoped rules of `webmcp-lint`,
 * run statically against `registerTool()` literals and `<form toolname>` in
 * JSX, plus a few rules that only the source can answer.
 *
 *   // eslint.config.js
 *   import webmcp from "@swissspidy/eslint-plugin-webmcp";
 *   export default [webmcp.configs.recommended];
 *
 * Page-level rules (duplicate names, similar descriptions, tool count,
 * cross-origin frames) need a live page; run those with
 * `@swissspidy/playwright-webmcp` or `@swissspidy/webmcp-audit`.
 */
import { createRequire } from "node:module";
import type { ESLint, Linter, Rule as ESLintRule } from "eslint";

import { builtinRules, type Rule as LintRule } from "@swissspidy/webmcp-lint";
import { noInterpolatedText } from "./interpolation.js";
import { noFlatToolProperties, noLegacyApi, validEventName } from "./api-usage.js";
import { navigationConsequential } from "./navigation.js";
import { consequentialAbortSignal } from "./abort-signal.js";
import { createRule } from "./rule.js";

export { createRule } from "./rule.js";
export { noInterpolatedText, interpolationOf } from "./interpolation.js";
export { noFlatToolProperties, noLegacyApi, validEventName } from "./api-usage.js";
export { navigationConsequential } from "./navigation.js";
export { consequentialAbortSignal } from "./abort-signal.js";
export { toolsFromCall, toolObjectsFromCall, staticValue, DYNAMIC, type ExtractedTool, type ToolObject, type Resolver } from "./extract.js";
export { formTool, type ExtractedForm } from "./jsx.js";
export { DEFAULT_DEFINITION_SITES, definitionSites, type DefinitionSite, type DefinitionSiteSetting, type WebMCPSettings } from "./settings.js";

function packageMeta(): { name: string; version: string } {
  const require = createRequire(import.meta.url);
  // dist/index.js in the published package; dist-test/src/index.js under test.
  for (const candidate of ["../package.json", "../../package.json"]) {
    try {
      const pkg = require(candidate) as { name?: string; version?: string };
      if (pkg.name === "@swissspidy/eslint-plugin-webmcp" && pkg.version) return { name: pkg.name, version: pkg.version };
    } catch {
      /* try the next location */
    }
  }
  return { name: "@swissspidy/eslint-plugin-webmcp", version: "0.0.0" };
}

const { name, version } = packageMeta();

/** The webmcp-lint rules this plugin exposes: every tool-scoped rule. Declarative rules apply to `<form toolname>` in JSX. */
export const staticRules: LintRule[] = builtinRules.filter((r) => r.scope === "tool");

/**
 * Rules with no `webmcp-lint` counterpart, because they judge the source that
 * built a definition rather than the definition. By the time the engine sees a
 * tool, an interpolated description is just a string, a listener for an event
 * nothing fires has simply never run, and what `execute` does is not part of
 * the declaration at all.
 */
const sourceOnlyRules: Record<string, { rule: ESLintRule.RuleModule; recommended: Linter.RuleSeverity }> = {
  // Interpolation is not by itself a bug; it is a question about provenance.
  "no-interpolated-text": { rule: noInterpolatedText, recommended: "warn" },
  "valid-event-name": { rule: validEventName, recommended: "error" },
  "no-legacy-api": { rule: noLegacyApi, recommended: "error" },
  "no-flat-tool-properties": { rule: noFlatToolProperties, recommended: "error" },
  // Detection is a heuristic over the source, and false is a legitimate answer: a warning.
  "navigation-consequential": { rule: navigationConsequential, recommended: "warn" },
  // Whether a cancel can arrive mid-call is read from the source, and the side effect may sit behind a helper: a warning.
  "consequential-abort-signal": { rule: consequentialAbortSignal, recommended: "warn" },
};

const rules: Record<string, ESLintRule.RuleModule> = {
  ...Object.fromEntries(staticRules.map((r) => [r.id, createRule(r)])),
  ...Object.fromEntries(Object.entries(sourceOnlyRules).map(([id, entry]) => [id, entry.rule])),
};

const level = (r: LintRule): Linter.RuleSeverity => (r.severity === "error" ? "error" : "warn");

const plugin = {
  meta: { name, version },
  rules,
  configs: {} as { recommended: Linter.Config; all: Linter.Config },
} satisfies ESLint.Plugin;

/** Every rule that is on by default, at the severity webmcp-lint gives it: errors as errors, warnings as warnings. */
plugin.configs.recommended = {
  name: "webmcp/recommended",
  plugins: { webmcp: plugin },
  rules: {
    ...Object.fromEntries(staticRules.filter((r) => r.enabled).map((r) => [`webmcp/${r.id}`, level(r)])),
    ...Object.fromEntries(Object.entries(sourceOnlyRules).map(([id, entry]) => [`webmcp/${id}`, entry.recommended])),
  },
};

/** Every rule, the opt-in ones included, as an error. */
plugin.configs.all = {
  name: "webmcp/all",
  plugins: { webmcp: plugin },
  rules: Object.fromEntries(Object.keys(rules).map((id) => [`webmcp/${id}`, "error" as const])),
};

export default plugin;
