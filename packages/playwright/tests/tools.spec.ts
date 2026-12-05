import { test, expect } from "../src/index.js";

test.describe("tool discovery", () => {
  test("finds imperative, declarative and iframe tools", async ({ page, webmcp }) => {
    await page.goto("/");
    // Registration is asynchronous (natively in particular); wait for the iframe's tool before a one-shot snapshot.
    await expect(webmcp).toHaveTool("list_reviews");
    const snapshot = await webmcp.snapshot();
    expect(snapshot.frames).toHaveLength(2);
    expect(snapshot.frames[0].api).toBe("native");
    const names = snapshot.tools.map((t) => t.name).sort();
    expect(names).toEqual(["add_to_cart", "list_reviews", "search_products", "subscribe_newsletter"]);
    expect(snapshot.tools.find((t) => t.name === "list_reviews")?.frame).toBe(1);
  });

  test("each frame reports only the tools it registered, as Chrome 161's getTools() lists them", async ({ page, webmcp }) => {
    await page.goto("/");
    await expect(webmcp).toHaveTool("list_reviews");
    // Chrome 161 lists every frame's tools in every frame and marks the registering document with
    // `source` only (no `window`); `source` is null once that document is gone. Make the top frame's
    // getTools() answer that way: its own tools, the iframe's tool and a stale registration.
    await page.evaluate(() => {
      const mc = (document as unknown as { modelContext: { getTools: () => Promise<object[]> } }).modelContext;
      const getTools = mc.getTools.bind(mc);
      mc.getTools = async () => {
        const plain = (t: Record<string, unknown>, source: Window | null) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: t.inputSchema,
          annotations: t.annotations,
          origin: t.origin,
          source,
        });
        const own = (await getTools()) as Record<string, unknown>[];
        const reviews = window.frames[0];
        return [
          ...own.filter((t) => t.name !== "list_reviews").map((t) => plain(t, window)),
          plain({ name: "list_reviews", description: "Lists reviews.", origin: location.origin }, reviews),
          plain({ name: "stale_tool", description: "From a document that was navigated away.", origin: location.origin }, null),
        ];
      };
    });
    const snapshot = await webmcp.snapshot();
    const byFrame = snapshot.tools.map((t) => `${t.frame} ${t.name}`).sort();
    expect(byFrame).toEqual(["0 add_to_cart", "0 search_products", "0 subscribe_newsletter", "1 list_reviews"]);
  });

  test("toHaveTool with partial schema and source", async ({ page, webmcp }) => {
    await page.goto("/");
    await expect(webmcp).toHaveTool("search_products", {
      description: /catalogue/,
      inputSchema: { type: "object", required: ["query"], properties: { query: { type: "string" } } },
      source: "imperative",
    });
    await expect(webmcp).toHaveTool("subscribe_newsletter", {
      source: "declarative",
      inputSchema: { properties: { email: { type: "string" }, frequency: { enum: ["weekly", "monthly"] } }, required: ["email"] },
    });
    await expect(page).toHaveTool("list_reviews");
    expect((await webmcp.tool("search_products"))?.title).toBe("Search products");
    await expect(webmcp).not.toHaveTool("checkout");
  });

  test("toHaveTool reports schema mismatches", async ({ page, webmcp }) => {
    await page.goto("/");
    await expect(async () => {
      await expect(webmcp).toHaveTool("add_to_cart", { inputSchema: { properties: { quantity: { type: "string" } } } });
    }).rejects.toThrow(/inputSchema\.properties\.quantity\.type/);
  });
});
