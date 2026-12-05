import { test as base, chromium } from "@playwright/test";
import { build } from "esbuild";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer, { type Browser, type WebWorker } from "puppeteer-core";

/**
 * The test extension for extension.spec.ts and sandbox-frame.spec.ts: code mode bundled for the
 * browser into an MV3 service worker, with QuickJS loaded from the extension's own files, driving a
 * tab through chrome.debugger (`debugger`) or through content scripts (`content`, in an extension
 * without the debugger permission).
 *
 * The extension also has an extension page (host.html, which can run code mode in a document) and
 * a manifest sandbox page (sandbox.html) for SandboxedFrameExecutor.
 *
 * Puppeteer installs the extension over CDP (Extensions.loadUnpacked, which needs a pipe
 * connection), because branded Chrome ignores --load-extension.
 */

export type Transport = "debugger" | "content";
export type Extension = { browser: Browser; worker: WebWorker; id: string };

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
      entryPoints: ["sw.ts", "host.ts", "sandbox.ts"].map((f) => fileURLToPath(new URL(f, import.meta.url))),
      bundle: true,
      format: "esm",
      platform: "browser",
      outdir: dir,
      logLevel: "warning",
    });
    writeFileSync(join(dir, "host.html"), `<!doctype html><title>host</title><script type="module" src="host.js"></script>`);
    writeFileSync(join(dir, "sandbox.html"), `<!doctype html><title>sandbox</title><script type="module" src="sandbox.js"></script>`);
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
        sandbox: { pages: ["sandbox.html"] },
        content_security_policy: {
          extension_pages: "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'",
          // Model code may be evaluated here, in blob: workers; nothing here may reach the network.
          sandbox: "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-eval'; worker-src blob:; connect-src 'none'",
        },
      }),
    );
    browser = await puppeteer.launch({
      executablePath: process.env.PW_CHROMIUM ?? chromium.executablePath(),
      headless: true,
      pipe: true,
      enableExtensions: true,
      args: ["--enable-features=WebMCP", "--no-sandbox"],
    });
    const { id } = await browser.installExtension(dir);
    const target = await browser.waitForTarget((t) => t.type() === "service_worker" && t.url().startsWith(`chrome-extension://${id}/`), {
      timeout: 10_000,
    });
    return { browser, worker: (await target.worker())!, id, close };
  } catch (err) {
    await close();
    throw err;
  }
}

// One browser per transport and worker, launched when a test first needs it.
export const test = base.extend<{ transport: Transport; extension: Extension }, { launched: (t: Transport) => Promise<Extension> }>({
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

export async function openTab({ browser, worker }: Extension, url: string) {
  const page = await browser.newPage();
  await page.goto(url);
  await page.evaluate(() => localStorage.clear());
  const tabId = await worker.evaluate(async (href) => {
    const [tab] = await (globalThis as any).chrome.tabs.query({ url: href });
    return tab.id as number;
  }, page.url());
  return { page, tabId };
}
