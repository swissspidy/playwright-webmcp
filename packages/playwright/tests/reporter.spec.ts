import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { collectFrame, toToolsSchema, type ToolSnapshot } from "@swissspidy/webmcp-lint";
import Reporter from "../src/reporter.js";

test("reporter writes tools.json, coverage.json and TOOLS.md from attachments", async () => {
  const dir = mkdtempSync(join(tmpdir(), "webmcp-report-"));
  const reporter = new Reporter({ outputDir: dir, title: "Shop tools" });
  reporter.onBegin({ rootDir: "/" } as never);
  const attach = (name: string, body: unknown) => ({ name, contentType: "application/json", body: Buffer.from(JSON.stringify(body)) });
  const tool = {
    name: "add_to_cart",
    title: "Add to cart",
    description: "Add a product to the cart.",
    inputSchema: { type: "object", properties: { productId: { type: "number" }, quantity: { type: "number" } }, required: ["productId"] },
    origin: "http://localhost:4173",
    frame: 0,
    source: "imperative",
  };
  reporter.onTestEnd(
    { title: "checkout flow" } as never,
    {
      attachments: [
        attach("webmcp-tool-snapshots", [tool]),
        attach("webmcp-calls", [{ name: "add_to_cart", args: { productId: 1 }, result: { total: 20 }, startedAt: 1, durationMs: 1, via: "fixture" }]),
      ],
    } as never,
  );
  reporter.onEnd();
  const tools = JSON.parse(readFileSync(join(dir, "tools.json"), "utf8"));
  expect(tools.tools).toEqual([{ name: "add_to_cart", description: "Add a product to the cart.", inputSchema: tool.inputSchema, outputSchema: null }]);
  const coverage = JSON.parse(readFileSync(join(dir, "coverage.json"), "utf8"));
  expect(coverage.tools[0]).toMatchObject({ name: "add_to_cart", calls: 1, parametersNeverSet: ["quantity"] });
  const docs = readFileSync(join(dir, "TOOLS.md"), "utf8");
  expect(docs).toContain("# Shop tools");
  expect(docs).toContain("**Add to cart**");
  expect(docs).toContain('"productId": 1');
});

test("reporter preserves nested, undeclared, and empty outputSchema in tools.json", async () => {
  const dir = mkdtempSync(join(tmpdir(), "webmcp-report-out-"));
  const reporter = new Reporter({ outputDir: dir });
  reporter.onBegin({ rootDir: "/" } as never);
  const nested = {
    type: "object",
    properties: { colour: { type: "string", enum: ["red", "blue"] }, meta: { type: "object", properties: { ink: { type: "string" } } } },
    required: ["colour"],
  };
  const tools = [
    {
      name: "colour_declared",
      description: "Returns a colour.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: nested,
      origin: "http://localhost:4173",
      frame: 0,
      source: "imperative",
    },
    {
      name: "colour_undeclared",
      description: "No result schema.",
      inputSchema: { type: "object", properties: {} },
      origin: "http://localhost:4173",
      frame: 0,
      source: "imperative",
    },
    {
      name: "colour_empty",
      description: "Explicit empty result schema.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: {},
      origin: "http://localhost:4173",
      frame: 0,
      source: "imperative",
    },
  ] satisfies ToolSnapshot[];
  reporter.onTestEnd(
    { title: "outputSchema handoff" } as never,
    {
      attachments: [{ name: "webmcp-tool-snapshots", contentType: "application/json", body: Buffer.from(JSON.stringify(tools)) }],
    } as never,
  );
  // Do not read tools.json before onEnd.
  reporter.onEnd();
  const onDisk = JSON.parse(readFileSync(join(dir, "tools.json"), "utf8"));
  expect(onDisk).toEqual(
    toToolsSchema({
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
        ...(t.outputSchema !== undefined ? { outputSchema: t.outputSchema } : {}),
        origin: t.origin,
        frame: t.frame,
        source: t.source,
      })),
    }),
  );
  expect(onDisk.tools.map((t: { outputSchema: unknown }) => t.outputSchema)).toEqual([nested, null, {}]);
});

test("native page snapshot → reporter.onEnd writes full outputSchema equality", async ({ page }) => {
  const dir = mkdtempSync(join(tmpdir(), "webmcp-report-native-"));
  const nested = {
    type: "object",
    properties: { colour: { type: "string" }, meta: { type: "object", properties: { ink: { type: "string" } }, required: ["ink"] } },
    required: ["colour"],
  };

  // Secure http(s) origin required for native modelContext (about:blank is not enough).
  await page.goto("/");
  await page.evaluate(() => {
    document.title = "outputSchema native";
  });
  const registered = await page.evaluate(async (shape) => {
    const mc = document.modelContext;
    if (!mc || typeof mc.registerTool !== "function") {
      return {
        ok: false as const,
        reason: `modelContext unavailable (keys=${
          Object.keys(document)
            .filter((k) => /model|webmcp|context/i.test(k))
            .join(",") || "none"
        })`,
      };
    }
    await mc.registerTool({
      name: "colour_declared",
      description: "Declared nested result schema.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: shape,
      execute: async () => ({ colour: "red", meta: { ink: "blue" } }),
    } as never);
    await mc.registerTool({
      name: "colour_undeclared",
      description: "No result schema.",
      inputSchema: { type: "object", properties: {} },
      execute: async () => ({ ok: true }),
    } as never);
    await mc.registerTool({
      name: "colour_empty",
      description: "Explicit empty result schema.",
      inputSchema: { type: "object", properties: {} },
      outputSchema: {},
      execute: async () => ({}),
    } as never);
    const descriptor = (await mc.getTools()).find((t) => t.name === "colour_declared");
    if (!descriptor) throw new Error("Registered colour_declared tool was not found");
    return { ok: true as const, exposesSchema: "outputSchema" in descriptor && descriptor.outputSchema != null };
  }, nested);

  test.skip(!registered.ok, `native WebMCP unavailable: ${"reason" in registered ? registered.reason : "unknown"}`);

  if (registered.ok) test.skip(!registered.exposesSchema, "Native descriptors do not expose a declared outputSchema in this browser");

  const collected = await page.evaluate(collectFrame, {});
  expect(collected.frame.api).toBe("native");

  const focus = ["colour_declared", "colour_undeclared", "colour_empty"] as const;
  const focused = collected.tools.filter((t) => (focus as readonly string[]).includes(t.name));
  const byName = Object.fromEntries(focused.map((t) => [t.name, t]));
  expect(byName.colour_declared?.outputSchema).toEqual(nested);
  expect(byName.colour_undeclared?.outputSchema).toBeUndefined();
  expect(byName.colour_empty?.outputSchema).toEqual({});

  const reporter = new Reporter({ outputDir: dir });
  reporter.onBegin({ rootDir: "/" } as never);
  reporter.onTestEnd(
    { title: "native outputSchema" } as never,
    {
      attachments: [
        {
          name: "webmcp-tool-snapshots",
          contentType: "application/json",
          body: Buffer.from(JSON.stringify(focused)),
        },
      ],
    } as never,
  );
  reporter.onEnd();
  const onDisk = JSON.parse(readFileSync(join(dir, "tools.json"), "utf8"));
  const diskByName = Object.fromEntries(onDisk.tools.map((t: { name: string; outputSchema: unknown }) => [t.name, t.outputSchema]));
  expect(diskByName).toMatchObject({
    colour_declared: nested,
    colour_undeclared: null,
    colour_empty: {},
  });
});
