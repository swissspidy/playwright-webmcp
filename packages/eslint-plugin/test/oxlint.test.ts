/**
 * Loads the plugin through oxlint's JS plugin runner and checks that the
 * rules report the same findings as under ESLint. Runs the real oxlint
 * binary against a fixture in a temporary directory.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
// Under `pnpm test` this file runs from dist-test/test, next to dist-test/src/index.js.
const pluginPath = resolve(here, "../src/index.js");

function runOxlint(files: Record<string, string>, config: object): { status: number | null; stdout: string; stderr: string } {
  const dir = mkdtempSync(join(tmpdir(), "eslint-plugin-webmcp-oxlint-"));
  writeFileSync(join(dir, ".oxlintrc.json"), JSON.stringify(config));
  for (const [name, code] of Object.entries(files)) writeFileSync(join(dir, name), code);
  const bin = resolve(here, "../../node_modules/oxlint/bin/oxlint");
  const result = spawnSync(process.execPath, [bin, "-c", ".oxlintrc.json", "--format", "json", ...Object.keys(files)], { cwd: dir, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function diagnostics(stdout: string): Array<{ rule: string; message: string; line: number; column: number }> {
  const parsed = JSON.parse(stdout) as { diagnostics: Array<{ code: string; message: string; labels: Array<{ span: { line: number; column: number } }> }> };
  return parsed.diagnostics.map((d) => ({ rule: d.code, message: d.message, line: d.labels[0]?.span.line ?? 0, column: d.labels[0]?.span.column ?? 0 }));
}

test("oxlint loads the plugin and reports the tool-scoped rules", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "shop.js": `const mc = document.modelContext;
mc.registerTool({
  name: "add to cart",
  description: "Add.",
  inputSchema: { type: "object", properties: { apiKey: { type: "string", default: null } }, required: ["apiKey"] },
  execute: () => ({}),
});
`,
    },
    {
      jsPlugins: [{ name: "webmcp", specifier: pluginPath }],
      rules: {
        "webmcp/tool-name-valid": "error",
        "webmcp/description-length": "warn",
        "webmcp/param-description-missing": "warn",
        "webmcp/sensitive-params": "warn",
        "webmcp/schema-no-null-literals": "error",
      },
    },
  );
  assert.equal(status, 1, stderr);
  const found = diagnostics(stdout);
  const byRule = new Map(found.map((d) => [d.rule, d]));
  assert.deepEqual([...byRule.keys()].sort(), [
    "webmcp(description-length)",
    "webmcp(param-description-missing)",
    "webmcp(schema-no-null-literals)",
    "webmcp(sensitive-params)",
    "webmcp(tool-name-valid)",
  ]);
  assert.equal(byRule.get("webmcp(tool-name-valid)")?.line, 3);
  assert.equal(byRule.get("webmcp(schema-no-null-literals)")?.column, 83);
  assert.match(byRule.get("webmcp(tool-name-valid)")?.message ?? "", /not a valid WebMCP tool name/);
});

test("oxlint passes settings.webmcp.definitions and rule options through", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "hooks.js": `import { useWebMCP } from "use-webmcp-tool";
const tool = { name: "search", description: "Short one.", inputSchema: { type: "object", properties: {} } };
export function Tools() {
  useWebMCP(tool);
  defineAgentTool({ name: "bad name", description: "A perfectly long description of what this tool does." });
  return null;
}
`,
    },
    {
      jsPlugins: [{ name: "webmcp", specifier: pluginPath }],
      settings: { webmcp: { definitions: ["defineAgentTool"] } },
      rules: {
        "webmcp/tool-name-valid": "error",
        "webmcp/description-length": ["warn", { min: 5 }],
      },
    },
  );
  assert.equal(status, 1, stderr);
  const found = diagnostics(stdout);
  assert.deepEqual(
    found.map((d) => [d.rule, d.line]),
    [["webmcp(tool-name-valid)", 5]],
  );
});

test("oxlint lints JSX form tools with the declarative rules", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "Newsletter.jsx": `export function Newsletter() {
  return (
    <form toolname="subscribe_newsletter" toolautosubmit>
      <input name="email" type="email" />
      <input name="password" type="password" aria-label="Password" />
    </form>
  );
}
`,
    },
    {
      jsPlugins: [{ name: "webmcp", specifier: pluginPath }],
      rules: {
        "webmcp/declarative-description": "error",
        "webmcp/declarative-field-description": "warn",
        "webmcp/declarative-autosubmit-sensitive": "error",
      },
    },
  );
  assert.equal(status, 1, stderr);
  assert.deepEqual(
    diagnostics(stdout)
      .map((d) => [d.rule, d.line])
      .sort(),
    [
      ["webmcp(declarative-autosubmit-sensitive)", 3],
      ["webmcp(declarative-description)", 3],
      ["webmcp(declarative-field-description)", 4],
    ],
  );
});

test("oxlint runs the source-only rule, which reads scopes and JSX", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "shop.jsx": `const mc = document.modelContext;
const blurb = \`Search \${siteName} for products.\`;
mc.registerTool({ name: "search", description: blurb, execute: () => ({}) });
export const Form = () => <form toolname="subscribe" tooldescription={\`Join \${listName}.\`} />;
`,
    },
    { jsPlugins: [{ name: "webmcp", specifier: pluginPath }], rules: { "webmcp/no-interpolated-text": "error" } },
  );
  assert.equal(status, 1, stderr);
  // oxlint lists diagnostics in the order rules report them, which is not source order: sort them.
  const found = diagnostics(stdout).sort((a, b) => a.line - b.line);
  assert.deepEqual(
    found.map((d) => d.rule),
    ["webmcp(no-interpolated-text)", "webmcp(no-interpolated-text)"],
  );
  // The binding is followed to the template it holds, as it is under ESLint.
  assert.equal(found[0].line, 2);
  assert.equal(found[1].line, 4);
});

test("oxlint finds tool objects outside a definition site, by shape or by type", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "tools.ts": `import type { ModelContextTool } from "webmcp-types";
export const shaped = { name: "bad name!", inputSchema: {}, execute: () => "ok" };
export const typed = { name: "also bad!" } satisfies ModelContextTool;
export const annotated: ModelContextTool = { name: "bad too!", description: "x" } as never;
export const declared: ModelContextTool = { name: "still bad!", description: "x" };
export const command = { name: "not a tool!", execute: () => "ok" };
export const constant = { name: "const bad!", description: "x" } as const satisfies ModelContextTool;
export const constDeclared: ModelContextTool = { name: "const too!", description: "x" } as const;
`,
    },
    { jsPlugins: [{ name: "webmcp", specifier: pluginPath }], rules: { "webmcp/tool-name-valid": "error" } },
  );
  assert.equal(status, 1, stderr);
  assert.deepEqual(
    diagnostics(stdout)
      .map((d) => d.line)
      .sort((a, b) => a - b),
    [2, 3, 4, 5, 7, 8],
  );
});

test("oxlint reads a typed tool whose name is computed", () => {
  const { status, stdout, stderr } = runOxlint(
    { "tools.ts": 'export const t = { name: `search_${site}`, description: "Search." } satisfies ModelContextTool;\n' },
    { jsPlugins: [{ name: "webmcp", specifier: pluginPath }], rules: { "webmcp/no-interpolated-text": "error" } },
  );
  assert.equal(status, 1, stderr);
  assert.deepEqual(
    diagnostics(stdout).map((d) => d.rule),
    ["webmcp(no-interpolated-text)"],
  );
});

test("oxlint reports consequential-abort-signal as ESLint does", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "order.js": `const mc = document.modelContext;
async function placeOrder(args) {
  await fetch("/api/orders", { method: "POST", body: JSON.stringify(args) });
}
mc.registerTool({
  name: "place_order",
  description: "Places the order in the cart.",
  inputSchema: { type: "object", properties: {} },
  annotations: { consequentialHint: true },
  execute: placeOrder,
});
mc.registerTool({
  name: "cancel_order",
  description: "Cancels an order that has not shipped yet.",
  inputSchema: { type: "object", properties: {} },
  annotations: { consequentialHint: true },
  async execute(args, { signal }) {
    await fetch("/api/orders/cancel", { method: "POST", signal });
  },
});
`,
    },
    { jsPlugins: [{ name: "webmcp", specifier: pluginPath }], rules: { "webmcp/consequential-abort-signal": "error" } },
  );
  assert.equal(status, 1, stderr);
  assert.deepEqual(
    diagnostics(stdout).map((d) => [d.rule, d.line]),
    [["webmcp(consequential-abort-signal)", 10]],
  );
});

test("oxlint finds Angular's WebMCP tools in TypeScript sources without settings", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "app.config.ts": `import { ApplicationConfig, inject, provideExperimentalWebMcpTools } from "@angular/core";
import { Catalog } from "./catalog";

export const appConfig: ApplicationConfig = {
  providers: [
    provideExperimentalWebMcpTools([
      {
        name: "search catalog",
        description: "Searches the catalogue by keyword and returns matching products with prices.",
        inputSchema: {
          type: "object",
          properties: { query: { type: "string", description: "Keyword to search for" } },
          required: ["query"],
          additionalProperties: false,
        },
        execute: ({ query }) => inject(Catalog).search(query),
      },
    ]),
  ],
};
`,
      "counter.service.ts": `import { Injectable, declareExperimentalWebMcpTool, signal } from "@angular/core";

@Injectable({ providedIn: "root" })
export class Counter {
  readonly count = signal(0);
  constructor() {
    declareExperimentalWebMcpTool({
      name: "getCounter",
      description: "Reads.",
      execute: () => ({ content: [{ type: "text", text: String(this.count()) }] }),
    });
  }
}
`,
      "registration.component.ts": `import { Component, signal } from "@angular/core";
import { form, required } from "@angular/forms/signals";

@Component({ selector: "app-registration", template: "" })
export class Registration {
  readonly model = signal({ firstName: "", lastName: "", age: 0 });
  readonly registration = form(
    this.model,
    (p) => {
      required(p.firstName);
    },
    {
      experimentalWebMcpTool: { name: "register user", description: "Registers a new user account with the details given." },
      submission: { action: async (value) => console.log(value) },
    },
  );
}
`,
    },
    {
      jsPlugins: [{ name: "webmcp", specifier: pluginPath }],
      rules: { "webmcp/tool-name-valid": "error", "webmcp/description-length": "warn", "webmcp/tool-title-missing": "warn" },
    },
  );
  assert.equal(status, 1, stderr);
  const parsed = JSON.parse(stdout) as { diagnostics: Array<{ code: string; filename: string; labels: Array<{ span: { line: number } }> }> };
  const found = parsed.diagnostics.map((d) => `${d.filename} ${d.code}`).sort();
  assert.deepEqual(found, [
    // The provider array's tool has an invalid name and no title.
    "app.config.ts webmcp(tool-name-valid)",
    "app.config.ts webmcp(tool-title-missing)",
    // The declared tool's description is too short, and it has no title either.
    "counter.service.ts webmcp(description-length)",
    "counter.service.ts webmcp(tool-title-missing)",
    // The form tool has an invalid name; a title is not asked of it, since Angular's option takes none.
    "registration.component.ts webmcp(tool-name-valid)",
  ]);
});

test("oxlint handles TypeScript this parameters, TS-wrapped mutations, and as const event names", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "ts-edges.ts": `const mc = document?.modelContext;
mc?.addEventListener("tooladded" as const, () => {});

const draft = { name: "search", inputSchema: {}, execute() {} };
(draft as any).description = "Search the catalogue.";
mc?.registerTool(draft);

mc?.registerTool({
  name: "place_order",
  description: "Place the order.",
  annotations: { consequentialHint: true },
  execute: async function (this: unknown, args: Record<string, unknown>) {
    await fetch("/order", { method: "POST", body: JSON.stringify(args) });
  },
});
`,
    },
    {
      jsPlugins: [{ name: "webmcp", specifier: pluginPath }],
      rules: {
        "webmcp/valid-event-name": "error",
        "webmcp/description-missing": "error",
        "webmcp/consequential-abort-signal": "error",
      },
    },
  );
  assert.equal(status, 1, stderr);
  assert.deepEqual(
    diagnostics(stdout)
      .map((d) => [d.rule, d.line])
      .sort(),
    [
      ["webmcp(consequential-abort-signal)", 12],
      ["webmcp(valid-event-name)", 2],
    ],
  );
});

test("oxlint runs no-legacy-api, no-flat-tool-properties, and non-nLP ToolManagerTool checks on TypeScript", () => {
  const { status, stdout, stderr } = runOxlint(
    {
      "tm.ts": `import type { ModelContextTool, ToolManager, ToolManagerTool } from "webmcp-types";
export const rpc = { name: "sync_state", execute() {} } satisfies ToolManagerTool;
export const flatSatisfies = { name: "search", description: "Search items.", execute() {} } satisfies ToolManagerTool;
export const flatTyped: ToolManagerTool = { name: "lookup", title: "Lookup", naturalLanguageProperties: { description: "Look up an item by id.", inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", properties: {} } }, execute() {} };
window.toolManager.registerTool(flatTyped);
export const hasLegacy = "modelContext" in navigator;
const mc = navigator.modelContext;
mc.provideContext({ tools: [] });
document.modelContext.unregisterTool("sync_state");
export function ok(navigator: { modelContext: unknown }) { return navigator.modelContext; }
export function reg(tm: ToolManager) {
  const t: ToolManagerTool = { name: "rpc_param", execute() {} };
  tm.registerTool(t);
  tm.registerTool({ name: "rpc_sat", execute() {} } satisfies ToolManagerTool);
  const flat: ToolManagerTool = { name: "rpc_flat", description: "short", execute() {} };
  tm.registerTool(flat);
}
export const outerWins = ({ name: "cast_tool", description: "short", execute() {} } satisfies ModelContextTool) as unknown as ToolManagerTool;
export const mut: ToolManagerTool = { name: "mut_tool", description: "short", execute() {} };
delete (mut as Record<string, unknown>).description;
`,
    },
    {
      jsPlugins: [{ name: "webmcp", specifier: pluginPath }],
      rules: {
        "webmcp/description-missing": "error",
        "webmcp/description-length": "error",
        "webmcp/no-flat-tool-properties": "error",
        "webmcp/no-legacy-api": "error",
      },
    },
  );
  assert.equal(status, 1, stderr);
  const found = diagnostics(stdout)
    .map((d) => [d.rule, d.line] as const)
    .sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
  assert.deepEqual(found, [
    ["webmcp(no-flat-tool-properties)", 3],
    // flatTyped is both typed and passed to registerTool(), so it is reported once.
    ["webmcp(no-flat-tool-properties)", 4],
    ["webmcp(no-legacy-api)", 6],
    ["webmcp(no-legacy-api)", 7],
    ["webmcp(no-legacy-api)", 8],
    ["webmcp(no-legacy-api)", 9],
    // reg(): flat gets no-flat-tool-properties only (no contradictory description-length), and rpc_param / rpc_sat skip description-missing.
    ["webmcp(no-flat-tool-properties)", 15],
    // outerWins uses the outermost ToolManagerTool wrapper; mut is skipped because it is mutated in place.
    ["webmcp(no-flat-tool-properties)", 18],
  ]);

  // settings.webmcp.toolObjects: false disables standalone ToolManagerTool checks in no-flat-tool-properties.
  const disabled = runOxlint(
    {
      "disabled.ts": `import type { ToolManagerTool } from "webmcp-types";
export const flat: ToolManagerTool = { name: "search", description: "Search items.", execute() {} };
`,
    },
    {
      jsPlugins: [{ name: "webmcp", specifier: pluginPath }],
      settings: { webmcp: { toolObjects: false } },
      rules: { "webmcp/no-flat-tool-properties": "error" },
    },
  );
  assert.equal(disabled.status, 0, disabled.stderr);
  assert.deepEqual(diagnostics(disabled.stdout), []);
});
