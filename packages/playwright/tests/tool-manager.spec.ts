import { test, expect } from "../src/index.js";

interface ToolManagerLike {
  registerTool(tool: Record<string, unknown>, options?: { signal?: AbortSignal; exposedTo?: string[] }): Promise<void>;
  waitForToolsUntil(promise: Promise<unknown>): void;
}

test.describe("window.toolManager", () => {
  test("discovers, calls, mocks, records timeline, and deduplicates events for tools registered on window.toolManager", async ({ page, webmcp }) => {
    await page.goto("/");
    const hasToolManager = await page.evaluate(() => Boolean((window as unknown as { toolManager?: unknown }).toolManager));
    test.skip(!hasToolManager, "needs Chrome 161+ with window.toolManager");

    await page.evaluate(async () => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      const ac = new AbortController();
      (window as unknown as { __tmAbort?: AbortController }).__tmAbort = ac;
      await tm.registerTool(
        {
          name: "tm_lookup",
          naturalLanguageProperties: {
            description: "Look up an item by id via window.toolManager.",
            inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string", description: "Item identifier." } } },
            outputSchema: { type: "object", properties: { id: { type: "string" }, found: { type: "boolean" } } },
            annotations: { readOnlyHint: true },
          },
          execute: async (args: { id: string }) => ({ id: args.id, found: true }),
        },
        { signal: ac.signal },
      );
    });

    await expect(webmcp).toHaveTool("tm_lookup", {
      description: /window\.toolManager/,
      inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    });

    // Call recorded and toolactivated fires exactly once (not duplicated across toolManager + modelContext).
    const res = await webmcp.call("tm_lookup", { id: "abc" });
    expect(res).toEqual({ id: "abc", found: true });
    expect(webmcp.calls().filter((c) => c.name === "tm_lookup")).toHaveLength(1);
    if (await webmcp.supportsToolEvents()) {
      const activated = webmcp.events().filter((e) => e.name === "tm_lookup" && e.type === "activated");
      expect(activated).toHaveLength(1);
    }

    // Mocking works on tools registered via window.toolManager.
    await webmcp.mock("tm_lookup", () => ({ id: "mocked", found: false }));
    const mocked = await webmcp.call("tm_lookup", { id: "abc" });
    expect(mocked).toEqual({ id: "mocked", found: false });

    // Timeline tracks registration and unregistration via AbortSignal.
    await page.evaluate(() => (window as unknown as { __tmAbort?: AbortController }).__tmAbort?.abort());
    const timeline = await webmcp.timeline();
    const tmEvents = timeline.events.filter((e) => e.name === "tm_lookup").map((e) => e.type);
    expect(tmEvents).toEqual(["registered", "unregistered"]);
  });

  test("settle() waits for window.toolManager.waitForToolsUntil() promises", async ({ page, webmcp }) => {
    await page.goto("/");
    const hasWait = await page.evaluate(
      () => typeof (window as unknown as { toolManager?: { waitForToolsUntil?: unknown } }).toolManager?.waitForToolsUntil === "function",
    );
    test.skip(!hasWait, "needs Chrome 161+ with window.toolManager.waitForToolsUntil()");

    await page.evaluate(() => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      const ready = new Promise<void>((resolve) => {
        setTimeout(async () => {
          await tm.registerTool({
            name: "tm_awaited",
            naturalLanguageProperties: {
              description: "Registered while window.toolManager.waitForToolsUntil() is pending.",
              inputSchema: { type: "object", properties: {} },
              outputSchema: { type: "object", properties: {} },
            },
            execute: async () => ({ ok: true }),
          });
          resolve();
        }, 350);
      });
      tm.waitForToolsUntil(ready);
    });

    await webmcp.settle({ quietMs: 50, timeoutMs: 2000 });
    expect((await webmcp.tools()).map((t) => t.name)).toContain("tm_awaited");
  });
});
