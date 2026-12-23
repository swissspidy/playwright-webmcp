import { test } from "node:test";
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import { lintTools, snapshotFromFrames, snapshotFromTools, toSnapshot } from "../src/from-tools.js";
import { lint } from "../src/lint.js";
import { builtinRules } from "../src/rules/index.js";
import { collectFrame, type FrameCollectResult } from "../src/collect.js";

const good = {
  name: "search_products",
  title: "Search products",
  description: "Search the product catalogue by keyword and return matching products.",
  inputSchema: { type: "object", properties: { query: { type: "string", description: "Keyword to search for" } }, required: ["query"] },
  annotations: { readOnlyHint: true },
  execute: () => ({}),
};

test("snapshotFromTools builds a single-frame snapshot from definitions", () => {
  const s = snapshotFromTools([good, { name: "bad name!", exposedTo: ["http://partner.example"] }], { url: "https://shop.test/" });
  assert.equal(s.frames.length, 1);
  assert.equal(s.frames[0].origin, "https://shop.test");
  assert.equal(s.tools[0].title, "Search products");
  assert.deepEqual(s.tools[0].annotations, { readOnlyHint: true });
  assert.equal(s.tools[0].frame, 0);
  assert.equal(s.tools[1].description, "");
  assert.equal(s.tools[1].inputSchema, null);
  assert.deepEqual(s.tools[1].exposedTo, ["http://partner.example"]);
  assert.ok(!("execute" in s.tools[0]));
});

test("snapshotFromTools accepts the webmcp-evals tools file shape", () => {
  const s = snapshotFromTools({ tools: [{ name: "a", description: "Does a thing for the user in detail.", inputSchema: null, outputSchema: null }] });
  assert.equal(s.url, "about:blank");
  assert.equal(s.tools[0].name, "a");
});

test("lintTools runs the same rules as lint()", () => {
  const defs = [good, { name: "bad name!", description: "" }];
  const viaHelper = lintTools(defs, { url: "https://shop.test/" });
  const viaLint = lint(snapshotFromTools(defs, { url: "https://shop.test/" }));
  assert.deepEqual(viaHelper.findings, viaLint.findings);
  assert.ok(viaHelper.findings.some((f) => f.ruleId === "tool-name-valid"));
  assert.ok(viaHelper.findings.some((f) => f.ruleId === "description-missing"));
  assert.ok(viaHelper.findings.some((f) => f.ruleId === "exposed-to-secure-origins") === false);
});

test("lintTools passes a snapshot through and rejects other shapes", () => {
  const snap = snapshotFromTools([good]);
  assert.equal(toSnapshot(snap), snap);
  assert.throws(() => lintTools({} as never), TypeError);
  assert.throws(() => lintTools("nope" as never), TypeError);
});

test("every built-in rule declares a scope and scope: tool skips page rules", () => {
  for (const rule of builtinRules) assert.ok(rule.scope === "tool" || rule.scope === "page", `${rule.id} has no scope`);
  const dup = { ...good };
  const all = lintTools([dup, dup]);
  assert.ok(all.rulesRun.includes("duplicate-tool-name"));
  assert.ok(all.findings.some((f) => f.ruleId === "duplicate-tool-name"));
  const toolOnly = lintTools([dup, dup], { scope: "tool" });
  assert.ok(!toolOnly.rulesRun.includes("duplicate-tool-name"));
  assert.ok(!toolOnly.rulesRun.includes("no-tools"));
  assert.ok(toolOnly.rulesRun.includes("tool-name-valid"));
  assert.equal(toolOnly.findings.length, 0);
  const pageOnly = lintTools([], { scope: "page" });
  assert.ok(pageOnly.findings.some((f) => f.ruleId === "no-tools"));
  assert.ok(!pageOnly.rulesRun.includes("tool-name-valid"));
});

test("snapshotFromFrames assembles frames like the Playwright fixture", () => {
  const top: FrameCollectResult = {
    frame: { url: "https://shop.test/", origin: "https://shop.test", isTop: true, api: "native" },
    tools: [
      { name: "search", description: "Search the catalogue for products by keyword.", inputSchema: null, origin: "https://shop.test", source: "imperative" },
    ],
  };
  const partner: FrameCollectResult = {
    frame: { url: "https://partner.test/widget", origin: "https://partner.test", isTop: false, api: "native" },
    tools: [
      {
        name: "quote",
        description: "Get a shipping quote for the current cart contents.",
        inputSchema: null,
        origin: "https://partner.test",
        source: "imperative",
      },
    ],
  };
  const s = snapshotFromFrames([top, partner]);
  assert.equal(s.url, "https://shop.test/");
  assert.equal(s.frames[1].crossOriginFromTop, true);
  assert.equal(s.tools[1].frame, 1);
  assert.equal(s.tools[1].origin, "https://partner.test");
  const r = lint(s);
  assert.ok(!r.findings.some((f) => f.severity === "error"));
});

test("a malformed inputSchema is kept so schema-shape can report it", () => {
  const snapshot = snapshotFromTools([{ name: "ok_tool", description: "A description that is long enough.", inputSchema: "not a schema" as never }]);
  assert.equal(snapshot.tools[0].inputSchema as unknown, "not a schema");
  const result = lintTools([{ name: "ok_tool", description: "A description that is long enough.", inputSchema: "not a schema" as never }], { scope: "tool" });
  assert.ok(result.findings.some((f) => f.ruleId === "schema-shape" && f.message.includes("not an object")));
});

test("snapshotFromTools and lintTools unwrap ToolManagerTool naturalLanguageProperties exclusively", () => {
  const tmTool = {
    name: "search_products",
    // Flat fields are ignored once naturalLanguageProperties is present.
    title: "Ignored title",
    description: "Ignored flat description that should never be read.",
    annotations: { destructiveHint: true },
    naturalLanguageProperties: {
      title: "Search products",
      description: "Search the product catalogue by keyword and return matching products.",
      inputSchema: { type: "object", properties: { query: { type: "string", description: "Keyword to search for" } }, required: ["query"] },
      outputSchema: { type: "object", properties: { items: { type: "array" } } },
      annotations: { readOnlyHint: true, consequentialHint: false },
    },
    execute: () => ({ items: [] }),
  };
  const snap = snapshotFromTools([tmTool]);
  assert.equal(snap.tools[0].title, "Search products");
  assert.equal(snap.tools[0].description, tmTool.naturalLanguageProperties.description);
  assert.deepEqual(snap.tools[0].outputSchema, tmTool.naturalLanguageProperties.outputSchema);
  assert.deepEqual(snap.tools[0].annotations, { readOnlyHint: true, consequentialHint: false });
  assert.equal(snap.tools[0].hasNaturalLanguageProperties, undefined);
  assert.equal(lintTools([tmTool], { rules: { "annotations-explicit": true, "tool-title-missing": true } }).findings.length, 0);

  // Empty or null naturalLanguageProperties is still agent-facing and does not fall back to flat fields.
  for (const nlp of [{}, null]) {
    const res = lintTools([{ name: "broken", description: "Ignored flat description.", naturalLanguageProperties: nlp }], { scope: "tool" });
    assert.ok(res.findings.some((f) => f.ruleId === "description-missing"));
  }

  // Legacy flat definition without naturalLanguageProperties remains agent-facing.
  assert.ok(lintTools([{ name: "ok" }], { scope: "tool" }).findings.some((f) => f.ruleId === "description-missing"));
});

test("document-only (non-nLP) tools skip agent-facing rules while keeping shared checks", () => {
  const rpc = { name: "sync_state", description: "Ignored flat text.", hasNaturalLanguageProperties: false };
  const snap = snapshotFromTools([rpc]);
  assert.equal(snap.tools[0].hasNaturalLanguageProperties, false);
  assert.equal(snap.tools[0].description, "");

  const clean = lintTools([rpc], { rules: { "tool-title-missing": true, "annotations-explicit": true } });
  assert.deepEqual(clean.findings, []);

  // Still checks tool name validity, exposedTo, and duplicate names; does not trigger no-tools.
  const bad = lintTools([
    { name: "bad name!", hasNaturalLanguageProperties: false, exposedTo: ["http://partner.example"] },
    { name: "sync_state", hasNaturalLanguageProperties: false },
    { name: "sync_state", hasNaturalLanguageProperties: false },
  ]);
  const ids = new Set(bad.findings.map((f) => f.ruleId));
  assert.ok(ids.has("tool-name-valid"));
  assert.ok(ids.has("exposed-to-secure-origins"));
  assert.ok(ids.has("duplicate-tool-name"));
  assert.ok(!ids.has("description-missing"));
  assert.ok(!ids.has("no-tools"));

  // Does not count toward too-many-tools.
  const many = Array.from({ length: 25 }, (_, i) => ({ name: `rpc_${i}`, hasNaturalLanguageProperties: false }));
  assert.ok(!lintTools(many).findings.some((f) => f.ruleId === "too-many-tools"));

  // Does not participate in capability-trifecta (neither as sink nor as source).
  const trifecta = lintTools([
    { name: "read_comments", description: "Read user comments posted on the current article.", annotations: { readOnlyHint: true } },
    { name: "send_email", hasNaturalLanguageProperties: false },
  ]);
  assert.ok(!trifecta.findings.some((f) => f.ruleId === "capability-trifecta"));

  // Does not trigger tool-shadowing across frames.
  const crossFrame = snapshotFromFrames([
    {
      frame: { url: "https://shop.test/", origin: "https://shop.test", isTop: true, api: "native" },
      tools: [
        {
          name: "get_order",
          description: "Fetch the details of an order by its identifier.",
          inputSchema: null,
          origin: "https://shop.test",
          source: "imperative",
        },
      ],
    },
    {
      frame: { url: "https://partner.test/", origin: "https://partner.test", isTop: false, api: "native" },
      tools: [
        {
          name: "getOrder",
          description: "",
          inputSchema: null,
          origin: "https://partner.test",
          source: "imperative",
          hasNaturalLanguageProperties: false,
        },
      ],
    },
  ]);
  assert.ok(!lint(crossFrame).findings.some((f) => f.ruleId === "tool-shadowing"));

  // Does not skew naming-consistency for agent-facing tools.
  const mixedNames = lintTools([
    { name: "search_products", description: "Search the catalogue by keyword and return matches." },
    { name: "get_cart", description: "Return the current items and totals in the shopping cart." },
    { name: "widget.sync", hasNaturalLanguageProperties: false },
    { name: "widget.ping", hasNaturalLanguageProperties: false },
    { name: "widget.close", hasNaturalLanguageProperties: false },
  ]);
  assert.ok(!mixedNames.findings.some((f) => f.ruleId === "naming-consistency"));

  // Hand-crafted PageSnapshot carrying descriptions on document-only tools still skips description rules.
  const manualSnap = {
    url: "https://shop.test/",
    capturedAt: "",
    frames: [{ url: "https://shop.test/", origin: "https://shop.test", isTop: true, api: "native" as const }],
    tools: [
      {
        name: "rpc_a",
        description: "Short.",
        inputSchema: null,
        origin: "https://shop.test",
        frame: 0,
        source: "imperative" as const,
        hasNaturalLanguageProperties: false,
      },
      {
        name: "rpc_b",
        description: "Short.",
        inputSchema: null,
        origin: "https://shop.test",
        frame: 0,
        source: "imperative" as const,
        hasNaturalLanguageProperties: false,
      },
    ],
  };
  const manualIds = new Set(lint(manualSnap, { rules: { "description-when-to-use": true } }).findings.map((f) => f.ruleId));
  assert.ok(!manualIds.has("similar-descriptions"));
  assert.ok(!manualIds.has("description-length"));
  assert.ok(!manualIds.has("description-when-to-use"));

  // Declarative tools cannot be document-only; inherited naturalLanguageProperties getters are read.
  const declBad = lintTools([{ name: "form_tool", source: "declarative", hasNaturalLanguageProperties: false }], { scope: "tool" });
  assert.ok(declBad.findings.some((f) => f.ruleId === "description-missing"));

  class InheritedNlpTool {
    [key: string]: unknown;
    name = "class_tool";
    get naturalLanguageProperties() {
      return { description: "Search the product catalogue by keyword and return matches." };
    }
  }
  const classSnap = snapshotFromTools([new InheritedNlpTool()]);
  assert.equal(classSnap.tools[0].description, "Search the product catalogue by keyword and return matches.");
});

test("collectFrame marks empty ToolManager tools as document-only (hasNaturalLanguageProperties: false)", async () => {
  const run = async (withToolManager: boolean, listed: unknown[]): Promise<FrameCollectResult> => {
    const win: Record<string, unknown> = {};
    win.top = win;
    if (withToolManager) win.toolManager = { registerTool() {} };
    const ctx = {
      window: win,
      location: { href: "https://shop.test/", origin: "https://shop.test" },
      document: {
        modelContext: { getTools: async () => listed },
        querySelectorAll: () => [],
      },
      setTimeout,
      clearTimeout,
    };
    const fn = runInNewContext(`(${collectFrame.toString()})`, ctx) as typeof collectFrame;
    return await fn();
  };

  const bare = { name: "sync_state", title: "", description: "", inputSchema: null, outputSchema: null, annotations: null };
  // Transitional builds that omit outputSchema/annotations still count as document-only.
  const transitional = { name: "sync_transitional", title: "", description: "", inputSchema: null, annotations: null };
  const withSchema = { name: "empty_desc", title: "", description: "", inputSchema: { type: "object" }, outputSchema: null, annotations: null };

  const withTm = await run(true, [bare, transitional, withSchema]);
  assert.equal(withTm.tools[0].hasNaturalLanguageProperties, false);
  assert.equal(withTm.tools[1].hasNaturalLanguageProperties, false);
  assert.equal(withTm.tools[2].hasNaturalLanguageProperties, undefined);

  // Without window.toolManager, an empty description is a legacy tool missing its description.
  const withoutTm = await run(false, [bare]);
  assert.equal(withoutTm.tools[0].hasNaturalLanguageProperties, undefined);
});

test("collectFrame ignores an unrelated window.getTools global", async () => {
  let called = false;
  const win: Record<string, unknown> = {
    getTools: async () => {
      called = true;
      return [{ name: "page_global_tool", description: "Not WebMCP." }];
    },
  };
  win.top = win;
  const run = async (modelContext?: unknown): Promise<FrameCollectResult> => {
    const fn = runInNewContext(`(${collectFrame.toString()})`, {
      window: win,
      location: { href: "https://shop.test/", origin: "https://shop.test" },
      document: { modelContext, querySelectorAll: () => [] },
      setTimeout,
      clearTimeout,
    }) as typeof collectFrame;
    return await fn();
  };

  const withoutApi = await run(undefined);
  assert.equal(withoutApi.frame.api, "none");
  assert.equal(withoutApi.tools.length, 0);
  assert.equal(called, false);

  const withApi = await run({ getTools: async () => [{ name: "real_tool", description: "Real WebMCP tool." }] });
  assert.equal(withApi.frame.api, "native");
  assert.deepEqual(
    Array.from(withApi.tools, (t) => t.name),
    ["real_tool"],
  );
  assert.equal(called, false);
});
