import { test, expect } from "../src/index.js";

test.describe("registration timeline", () => {
  test("measures time to first tool, late registrations and churn", async ({ page, webmcp }) => {
    await page.goto("/late.html");
    await page.waitForTimeout(1600);
    const report = await webmcp.timeline({ lateMs: 500 });
    expect(report.timeToFirstTool).toBeLessThan(500);
    expect(report.events.filter((e) => e.type === "registered").map((e) => e.name)).toContain("late_tool");
    expect(report.afterLoad).toContain("late_tool");
    const ids = report.findings.map((f) => f.ruleId);
    expect(ids).toContain("tool-churn");
    expect(ids).toContain("tools-after-load");
    expect(ids).not.toContain("tools-register-late");
    await expect(webmcp).toRegisterToolsWithin(500);
    await expect(webmcp).not.toRegisterToolsWithin(0);
  });

  test("a registration is dated when the page makes it, not when registerTool() settles", async ({ page, webmcp }) => {
    await page.goto("/");
    // registerTool() can settle seconds after the browser registered the tool (in a child frame under
    // load). Keep the page busy from the call until the earliest the promise can settle: the timeline
    // must date the registration before that.
    const busyUntil = await page.evaluate(async () => {
      const registering = document.modelContext!.registerTool({
        name: "dated_tool",
        description: "Registered while the page stays busy.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => ({}),
      });
      const until = performance.now() + 50;
      while (performance.now() < until) {}
      await registering;
      return until;
    });
    const report = await webmcp.timeline();
    expect(report.events.find((e) => e.name === "dated_tool")?.at).toBeLessThanOrEqual(busyUntil - 50);
  });

  test("a registration the browser rejects is taken back", async ({ page, webmcp }) => {
    await page.goto("/");
    await expect(webmcp).toHaveTool("search_products");
    // Registrations are reported as the page makes them, before the browser answers. A duplicate
    // name is refused, and that must not leave a second registration in the timeline.
    const rejected = await page.evaluate(async () => {
      try {
        await document.modelContext!.registerTool({
          name: "search_products",
          description: "A second tool under a name that is already registered.",
          inputSchema: { type: "object", properties: {} },
          execute: async () => ({}),
        });
        return false;
      } catch {
        return true;
      }
    });
    // The API rejects a name that is already registered; without that, the rest proves nothing.
    expect(rejected).toBe(true);
    const report = await webmcp.timeline();
    expect(report.events.filter((e) => e.name === "search_products")).toHaveLength(1);
  });

  test("timeline resets on navigation", async ({ page, webmcp }) => {
    await page.goto("/late.html");
    await page.goto("/");
    const report = await webmcp.timeline();
    expect(report.events.map((e) => e.name).sort()).toEqual(["add_to_cart", "list_reviews", "search_products"]);
  });

  test("settle() waits for document.modelContext.waitForToolsUntil() promises (Chrome 160+)", async ({ page, webmcp }) => {
    await page.goto("/");
    const supported = await webmcp.supportsWaitForToolsUntil();
    expect(typeof supported).toBe("boolean");
    test.skip(!supported, "needs Chrome 160+ with document.modelContext.waitForToolsUntil()");

    await page.evaluate(() => {
      const mc = document.modelContext as unknown as {
        waitForToolsUntil: (p: Promise<unknown>) => void;
        registerTool: (t: Record<string, unknown>) => Promise<void>;
      };
      const ready = new Promise<void>((resolve) => {
        setTimeout(async () => {
          await mc.registerTool({
            name: "awaited_tool",
            description: "Registered while waitForToolsUntil() is pending.",
            inputSchema: { type: "object", properties: {} },
            execute: async () => ({ ok: true }),
          });
          resolve();
        }, 350);
      });
      mc.waitForToolsUntil(ready);
    });

    // quietMs (50ms) is much shorter than the 350ms delay, so settle() only sees awaited_tool
    // because it waits for the pending waitForToolsUntil() promise.
    await webmcp.settle({ quietMs: 50, timeoutMs: 2000 });
    expect((await webmcp.tools()).map((t) => t.name)).toContain("awaited_tool");
  });
});
