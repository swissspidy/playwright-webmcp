import { expect } from "@playwright/test";
import { openTab, test } from "./extension/fixture.js";

/**
 * Code mode inside a Chrome extension: bundled for the browser into an MV3 service worker, with
 * QuickJS loaded from the extension's own files, driving a tab through chrome.debugger (`debugger`)
 * or through content scripts (`content`, in an extension without the debugger permission).
 */

for (const transport of ["debugger", "content"] as const) {
  test.describe(transport, () => {
    test.use({ transport });

    test("runs scripts across navigations from an extension service worker", async ({ extension, transport, baseURL }) => {
      const { page, tabId } = await openTab(extension, `${baseURL}/`);
      const { worker } = extension;
      const tools = await worker.evaluate((tabId, transport) => (self as any).attach(tabId, transport), tabId, transport);
      expect(tools).toContain("search_products");
      expect(await worker.evaluate((tabId) => (self as any).declarations(tabId), tabId)).toContain("search_products(args: {");

      const r = await worker.evaluate(([tabId, code]) => (self as any).execute(tabId, code), [
        tabId,
        `
          const [grinder] = await tools.search_products({ query: "grinder" });
          await tools.open_product({ id: grinder.id });
          const product = await tools.get_product(); // registered after the product page loads
          await tools.add_to_cart({ quantity: 2 });
          await browser.goto("/cart");
          console.log("on", await browser.url());
          return { product, cart: await tools.get_cart() };
        `,
      ] as const);
      expect(r.error).toBeUndefined();
      expect(r.result).toEqual({
        product: { id: 2, name: "Burr grinder", category: "kitchen", price: 129 },
        cart: { lines: [{ name: "Burr grinder", quantity: 2, total: 258 }], total: 258 },
      });
      expect(r.calls.map((c: any) => [c.name, c.outcome])).toEqual([
        ["search_products", "completed"],
        ["open_product", "navigated"],
        ["get_product", "completed"],
        ["add_to_cart", "completed"],
        ["get_cart", "completed"],
      ]);
      expect(r.logs).toEqual([{ level: "log", text: `on ${baseURL}/cart` }]);
      expect(page.url()).toBe(`${baseURL}/cart`);
      expect(await worker.evaluate(() => (self as any).approvals().map((a: any) => a.name))).toEqual(
        expect.arrayContaining(["search_products", "open_product", "get_product", "add_to_cart", "get_cart"]),
      );
      await worker.evaluate((tabId) => (self as any).detach(tabId), tabId);
      await page.close();
    });

    test("keeps the session when the tab moves to another site", async ({ extension, transport, baseURL }) => {
      // localhost and 127.0.0.1 are different sites, so the tab switches renderer processes.
      const other = baseURL!.replace("localhost", "127.0.0.1");
      const { page, tabId } = await openTab(extension, `${baseURL}/`);
      const { worker } = extension;
      await worker.evaluate((tabId, transport) => (self as any).attach(tabId, transport), tabId, transport);
      const r = await worker.evaluate(([tabId, code]) => (self as any).execute(tabId, code), [
        tabId,
        `await browser.goto(${JSON.stringify(`${other}/product?id=3`)}); return await tools.get_product();`,
      ] as const);
      expect(r.error).toBeUndefined();
      expect(r.result).toMatchObject({ id: 3, name: "Desk lamp" });
      expect(r.url.after).toBe(`${other}/product?id=3`);
      await worker.evaluate((tabId) => (self as any).detach(tabId), tabId);
      await page.close();
    });
  });
}

test.describe("debugger only", () => {
  test.use({ transport: "debugger" });

  test("reports a detached debugger to the script", async ({ extension, transport, baseURL }) => {
    const { page, tabId } = await openTab(extension, `${baseURL}/`);
    const { worker } = extension;
    await worker.evaluate((tabId, transport) => (self as any).attach(tabId, transport), tabId, transport);
    const r = await worker.evaluate(async (tabId) => {
      const s = self as any;
      // Keep a handle on the CodeMode: detaching removes it from the map.
      const execute = (code: string) => s.execute(tabId, code);
      const pending = execute(`await browser.sleep(200); return await tools.search_products({ query: "lamp" });`);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await s.detach(tabId);
      return pending;
    }, tabId);
    expect(r.ok).toBe(false);
    expect(r.error.message).toMatch(/debugger detached/i);
    await page.close();
  });
});

test.describe("content scripts only", () => {
  test.use({ transport: "content" });

  test("a tool re-registered with the same definition is called through its current registration", async ({ extension, transport, baseURL }) => {
    const { page, tabId } = await openTab(extension, `${baseURL}/cart`);
    const { worker } = extension;
    await worker.evaluate((tabId, transport) => (self as any).attach(tabId, transport), tabId, transport);
    const execute = (code: string) => worker.evaluate((tabId, code) => (self as any).execute(tabId, code), tabId, code);
    expect((await execute(`return await tools.cart_version();`)).result).toBe(1);
    await page.evaluate(() => (window as any).reRegister());
    // The old snapshot is refused as stale, and the call is retried on the new registration.
    const second = await execute(`return await tools.cart_version();`);
    expect(second.error).toBeUndefined();
    expect(second.result).toBe(2);
    expect(second.calls).toEqual([expect.objectContaining({ name: "cart_version", outcome: "completed", invoked: true })]);
    await worker.evaluate((tabId) => (self as any).detach(tabId), tabId);
    await page.close();
  });

  test("back, reload, tool errors and pages registering late", async ({ extension, transport, baseURL }) => {
    const { page, tabId } = await openTab(extension, `${baseURL}/`);
    const { worker } = extension;
    await worker.evaluate((tabId, transport) => (self as any).attach(tabId, transport), tabId, transport);
    const execute = (code: string) => worker.evaluate((tabId, code) => (self as any).execute(tabId, code), tabId, code);
    const r = await execute(`
      await tools.open_product({ id: 4 });
      // By name, where CDP lists tools in registration order.
      const late = (await browser.tools()).map((t) => t.name);
      const wentBack = await browser.back();
      const onIndex = await browser.url();
      await browser.reload();
      let error;
      try { await tools.fail(); } catch (e) { error = e.name; }
      return { late, wentBack, onIndex, error, tools: (await browser.tools()).length };
    `);
    expect(r.error).toBeUndefined();
    expect(r.result).toEqual({
      late: ["add_to_cart", "back_to_search", "get_product"],
      wentBack: true,
      onIndex: `${baseURL}/`,
      error: "ToolError",
      tools: 6,
    });
    await worker.evaluate((tabId) => (self as any).detach(tabId), tabId);
    await page.close();
  });

  test("a call cut short by a closing tab fails instead of hanging", async ({ extension, transport, baseURL }) => {
    const { page, tabId } = await openTab(extension, `${baseURL}/`);
    const { worker } = extension;
    // A tool that records that it started, and never answers.
    await page.evaluate(() =>
      (document as any).modelContext.registerTool({
        name: "hold",
        description: "Starts and never answers.",
        execute: () => {
          (window as any).held = true;
          return new Promise(() => {});
        },
      }),
    );
    await worker.evaluate((tabId, transport) => (self as any).attach(tabId, transport), tabId, transport);
    const pending = worker.evaluate((tabId) => (self as any).execute(tabId, `return await tools.hold();`), tabId);
    // Close the tab only once the call is in flight in the page.
    await page.waitForFunction(() => (window as any).held === true);
    await page.close();
    const r = await pending;
    expect(r.ok).toBe(false);
    expect(r.error.message).toMatch(/is gone/);
    expect(r.calls).toEqual([expect.objectContaining({ name: "hold", outcome: "error", invoked: true })]);
  });
});
