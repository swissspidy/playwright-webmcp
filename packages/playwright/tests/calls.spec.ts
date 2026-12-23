import { test, expect } from "../src/index.js";
import { executeToolInPage } from "./helpers.js";

test.describe("calling and recording", () => {
  test("call() executes tools in any frame and records them", async ({ page, webmcp }) => {
    await page.goto("/");
    const search = await webmcp.call<{ products: { id: number }[] }>("search_products", { query: "shirt" });
    expect(search.products).toHaveLength(2);
    const cart = await webmcp.call<{ total: number }>("add_to_cart", { productId: search.products[0].id, quantity: 2 });
    expect(cart.total).toBe(40);
    const reviews = await webmcp.call<{ reviews: unknown[] }>("list_reviews", { productId: 1 });
    expect(reviews.reviews).toHaveLength(1);

    expect(webmcp).toHaveCalledTool("search_products", { query: { $contains: "shirt" } });
    expect(webmcp).toHaveCalledTool("add_to_cart", { quantity: { $gte: 2 } });
    expect(webmcp).not.toHaveCalledTool("add_to_cart", { quantity: { $gt: 2 } });
    expect(webmcp.calls()).toMatchCalls([
      { functionName: "search_products" },
      { unordered: [{ functionName: "list_reviews" }, { functionName: "add_to_cart", arguments: { productId: 1 } }] },
    ]);
    expect(webmcp).not.toMatchCalls([{ functionName: "add_to_cart" }, { functionName: "search_products" }]);
    expect(webmcp.calls().every((c) => c.via === "fixture")).toBe(true);
  });

  test("declarative tools fill and submit forms with respondWith", async ({ page, webmcp }) => {
    await page.goto("/");
    const result = await webmcp.call<{ subscribed: string; agent: boolean }>("subscribe_newsletter", {
      email: "a@example.com",
      frequency: "monthly",
    });
    expect(result).toEqual({ subscribed: "a@example.com", agent: true });
    await expect(page.locator("#newsletter-status")).toHaveText("Subscribed a@example.com");
    await expect(page.locator("select[name=frequency]")).toHaveValue("monthly");
  });

  test("calls made by page scripts are recorded as api calls", async ({ page, webmcp }) => {
    await page.goto("/");
    await executeToolInPage(page, "search_products", { query: "hat" });
    const calls = webmcp.calls();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ name: "search_products", via: "api", args: { query: "hat" } });
    expect(calls[0].result).toEqual({ products: [{ id: 3, name: "Green hat", price: 12 }] });
  });

  // Only the page-side path calls the page's executeTool. With the CDP domain
  // enabled -- which is what happens on Chrome -- call() invokes through it
  // and never touches the page's executeTool at all.
  test.describe("page-side executeTool", () => {
    test.use({ webmcpOptions: { cdp: "never" } });

    test("call() sends the input as an object, once", async ({ page, webmcp }) => {
      await page.goto("/");
      // The stub answers on its own rather than delegating, so the test does not depend on
      // what the browser underneath would have accepted; it only checks what was sent.
      await page.evaluate(() => {
        const mc = document.modelContext!;
        const toolProto = (window as unknown as { Tool?: { prototype?: { execute?: unknown } } }).Tool?.prototype;
        const seen: string[] = [];
        (globalThis as Record<string, unknown>).__attempts = seen;
        if (toolProto && typeof toolProto.execute === "function") {
          toolProto.execute = async (args: unknown) => {
            seen.push(typeof args);
            return { echoed: args };
          };
        } else {
          mc.executeTool = (async (_tool: never, args: unknown) => {
            seen.push(typeof args);
            return JSON.stringify({ echoed: args });
          }) as typeof mc.executeTool;
        }
      });
      expect(await webmcp.call("search_products", { query: "hat" })).toEqual({ echoed: { query: "hat" } });
      expect(await page.evaluate(() => (globalThis as Record<string, unknown>).__attempts as string[])).toEqual(["object"]);

      // An error from the tool is rethrown, not retried: a tool that writes must not run twice.
      await page.evaluate(() => {
        const mc = document.modelContext!;
        const toolProto = (window as unknown as { Tool?: { prototype?: { execute?: unknown } } }).Tool?.prototype;
        const seen = (globalThis as Record<string, unknown>).__attempts as string[];
        seen.length = 0;
        const fail = async () => {
          seen.push("attempt");
          throw new Error("the cart is closed");
        };
        if (toolProto && typeof toolProto.execute === "function") toolProto.execute = fail;
        else mc.executeTool = fail as typeof mc.executeTool;
      });
      await expect(webmcp.call("add_to_cart", { productId: 1 })).rejects.toThrow(/the cart is closed/);
      expect(await page.evaluate(() => (globalThis as Record<string, unknown>).__attempts as string[])).toEqual(["attempt"]);
    });

    test("call() times out and aborts a hung tool even when it ignores AbortSignal", async ({ page, webmcp }) => {
      await page.goto("/");
      await page.evaluate(() => {
        const mc = document.modelContext!;
        const toolProto = (window as unknown as { Tool?: { prototype?: { execute?: unknown } } }).Tool?.prototype;
        const state = { started: false, aborted: false, abortCalls: 0 };
        (globalThis as Record<string, unknown>).__hangState = state;
        const pageApi = window.__webmcpPage!;
        const origAbort = pageApi.abort.bind(pageApi);
        pageApi.abort = (token: string) => {
          state.abortCalls++;
          origAbort(token);
        };
        const hang = (opts?: { signal?: AbortSignal }) => {
          state.started = true;
          if (opts?.signal?.aborted) state.aborted = true;
          else opts?.signal?.addEventListener("abort", () => (state.aborted = true), { once: true });
          return new Promise(() => {});
        };
        if (toolProto && typeof toolProto.execute === "function") {
          toolProto.execute = (_args: unknown, opts?: { signal?: AbortSignal }) => hang(opts);
        } else {
          mc.executeTool = ((_tool: never, _args: unknown, opts?: { signal?: AbortSignal }) => hang(opts)) as typeof mc.executeTool;
        }
      });

      const controller = new AbortController();
      await expect(webmcp.call("search_products", { query: "hat" }, { callTimeoutMs: 300, signal: controller.signal })).rejects.toThrow(
        'Tool "search_products" did not respond within 300 ms',
      );
      await expect
        .poll(() => page.evaluate(() => (globalThis as Record<string, unknown>).__hangState))
        .toEqual({ started: true, aborted: true, abortCalls: 1 });

      // Aborting the caller's signal after timeout does not send another in-page abort.
      controller.abort();
      await page.evaluate(() => new Promise((r) => setTimeout(r, 0)));
      expect(await page.evaluate(() => ((globalThis as Record<string, unknown>).__hangState as { abortCalls: number }).abortCalls)).toBe(1);
      expect(webmcp.calls()).toEqual([]);

      // Destroying the page context rejects the orphaned evaluate(); it must not surface as an unhandled rejection.
      await page.goto("about:blank");
    });
  });

  test("failures are recorded and rethrown", async ({ page, webmcp }) => {
    await page.goto("/");
    await expect(webmcp.call("add_to_cart", { productId: 999 })).rejects.toThrow(/Unknown product 999/);
    expect(webmcp.calls()[0].error).toMatch(/Unknown product/);
  });
});
