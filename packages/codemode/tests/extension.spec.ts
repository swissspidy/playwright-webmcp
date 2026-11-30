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
 * QuickJS loaded from the extension's own files, driving a tab through chrome.debugger.
 *
 * Puppeteer installs the extension over CDP (Extensions.loadUnpacked, which needs a pipe
 * connection), because branded Chrome ignores --load-extension.
 */

type Extension = { browser: Browser; worker: WebWorker };

const test = base.extend<{}, { extension: Extension }>({
  extension: [
    async ({}, use) => {
      const dir = mkdtempSync(join(tmpdir(), "codemode-extension-"));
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
          permissions: ["debugger", "tabs"],
          background: { service_worker: "sw.js", type: "module" },
          // QuickJS is WebAssembly, which the default MV3 policy does not allow.
          content_security_policy: { extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'" },
        }),
      );
      const browser = await puppeteer.launch({
        executablePath: process.env.PW_CHROMIUM ?? chromium.executablePath(),
        headless: true,
        pipe: true,
        enableExtensions: true,
        args: ["--enable-features=WebMCP", "--no-sandbox"],
      });
      try {
        const id = await browser.installExtension(dir);
        const target = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${id}/`), {
          timeout: 10_000,
        });
        await use({ browser, worker: (await target.worker())! });
      } finally {
        await browser.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
    { scope: "worker" },
  ],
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

test("runs scripts across navigations from an extension service worker", async ({ extension, baseURL }) => {
  const { page, tabId } = await openTab(extension, `${baseURL}/`);
  const { worker } = extension;
  const tools = await worker.evaluate((tabId) => (self as any).attach(tabId), tabId);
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

test("keeps the session when the tab moves to another site", async ({ extension, baseURL }) => {
  // localhost and 127.0.0.1 are different sites, so the tab switches renderer processes.
  const other = baseURL!.replace("localhost", "127.0.0.1");
  const { page, tabId } = await openTab(extension, `${baseURL}/`);
  const { worker } = extension;
  await worker.evaluate((tabId) => (self as any).attach(tabId), tabId);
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

test("reports a detached debugger to the script", async ({ extension, baseURL }) => {
  const { page, tabId } = await openTab(extension, `${baseURL}/`);
  const { worker } = extension;
  await worker.evaluate((tabId) => (self as any).attach(tabId), tabId);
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
