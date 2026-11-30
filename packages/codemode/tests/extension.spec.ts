import { test as base, expect, chromium } from "@playwright/test";
import { build } from "esbuild";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer, { type Browser, type WebWorker } from "puppeteer-core";

/**
 * Code mode inside a Chrome extension: bundled for the browser into an MV3 service worker, with
 * QuickJS loaded from the extension's own files, driving a tab through chrome.debugger (`debugger`)
 * or through content scripts (`content`, in an extension without the debugger permission).
 *
 * Puppeteer installs the extension over CDP (Extensions.loadUnpacked, which needs a pipe
 * connection), because branded Chrome ignores --load-extension.
 */

type Transport = "debugger" | "content";
type Extension = { browser: Browser; worker: WebWorker };

/** Builds and launches the extension for a transport. */
async function launch(transport: Transport): Promise<Extension & { close: () => Promise<void> }> {
  const dir = mkdtempSync(join(tmpdir(), "codemode-extension-"));
  let browser: Browser | undefined;
  // Every step after the directory exists cleans up after itself, launch failures included.
  const close = async () => {
    try {
      await browser?.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  try {
    await build({
      entryPoints: [fileURLToPath(new URL("extension/sw.ts", import.meta.url))],
      bundle: true,
      format: "esm",
      platform: "browser",
      outfile: join(dir, "sw.js"),
      logLevel: "warning",
    });
    const quickjs = createRequire(createRequire(import.meta.url).resolve("quickjs-emscripten"));
    copyFileSync(quickjs.resolve("@jitl/quickjs-wasmfile-release-sync/wasm"), join(dir, "quickjs.wasm"));
    writeFileSync(
      join(dir, "manifest.json"),
      JSON.stringify({
        manifest_version: 3,
        name: "codemode test",
        version: "1",
        ...(transport === "debugger"
          ? { permissions: ["debugger", "tabs"] }
          : { permissions: ["scripting", "webNavigation", "tabs"], host_permissions: ["http://localhost/*", "http://127.0.0.1/*"] }),
        background: { service_worker: "sw.js", type: "module" },
        // QuickJS is WebAssembly, which the default MV3 policy does not allow.
        content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
      }),
    );
    browser = await puppeteer.launch({
      executablePath: process.env.PW_CHROMIUM ?? chromium.executablePath(),
      headless: true,
      pipe: true,
      enableExtensions: true,
      args: ["--enable-features=WebMCP", "--no-sandbox"],
    });
    const id = await browser.installExtension(dir);
    const target = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${id}/`), {
      timeout: 10_000,
    });
    return { browser, worker: (await target.worker())!, close };
  } catch (err) {
    await close();
    throw err;
  }
}

// One browser per transport and worker, launched when a test first needs it.
const test = base.extend<{ transport: Transport; extension: Extension }, { launched: (t: Transport) => Promise<Extension> }>({
  launched: [
    async ({}, use) => {
      const cache = new Map<Transport, ReturnType<typeof launch>>();
      try {
        await use((t) => {
          if (!cache.has(t)) cache.set(t, launch(t));
          return cache.get(t)!;
        });
      } finally {
        for (const e of cache.values()) await e.then((x) => x.close()).catch(() => {});
      }
    },
    { scope: "worker" },
  ],
  transport: ["debugger", { option: true }],
  extension: async ({ launched, transport }, use) => use(await launched(transport)),
});

async function openTab({ browser, worker }: Extension, url: string) {
  const page = await browser.newPage();
  await page.goto(url);
  await page.evaluate(() => localStorage.clear());
  const tabId = await worker.evaluate(async (href) => {
    const [tab] = await (globalThis as any).chrome.tabs.query({ url: href });
    return tab.id as number;
  }, page.url());
  return { page, tabId };
}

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
