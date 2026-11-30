import { expect } from "@playwright/test";
import type { Page } from "puppeteer-core";
import { openTab, test, type Extension } from "./extension/fixture.js";

/**
 * SandboxedFrameExecutor next to QuickJSExecutor, both in an extension page (host.html) of an
 * extension without the debugger permission: the same scripts on both, what the frame isolates,
 * code mode end to end, and a timing comparison.
 */

test.use({ transport: "content" });

const kinds = ["quickjs", "frame"] as const;
type Kind = (typeof kinds)[number];

async function hostPage(extension: Extension): Promise<Page> {
  const page = await extension.browser.newPage();
  await page.goto(`chrome-extension://${extension.id}/host.html`);
  await page.waitForFunction(() => typeof (self as any).run === "function");
  return page;
}

const run = (page: Page, kind: Kind, code: string, timeoutMs?: number) =>
  page.evaluate((kind, code, timeoutMs) => (self as any).run(kind, code, timeoutMs), kind, code, timeoutMs);

for (const kind of kinds) {
  test.describe(`${kind} executor`, () => {
    test("runs bodies and async arrows, with host calls, errors and console", async ({ extension }) => {
      const page = await hostPage(extension);
      expect(await run(page, kind, "return 6 * 7")).toEqual({ ok: true, value: 42, logs: [] });
      expect(await run(page, kind, "async () => codemode.add({ a: 2, b: 40 })")).toMatchObject({ ok: true, value: 42 });
      expect(await run(page, kind, "```js\nreturn await codemode.echo(1, 'two', { three: 3 })\n```")).toMatchObject({
        ok: true,
        value: [1, "two", { three: 3 }],
      });
      // Host errors keep their name and extra properties.
      expect(await run(page, kind, `try { await codemode.fail(); } catch (e) { return [e.name, e.message, e.available]; }`)).toMatchObject({
        value: ["ToolUnavailableError", "nope", ["add"]],
      });
      expect(await run(page, kind, `console.log("a", { b: 1 }); console.warn("careful"); return null;`)).toMatchObject({
        logs: [
          { level: "log", text: 'a {\n  "b": 1\n}' },
          { level: "warn", text: "careful" },
        ],
      });
      // Independent calls run concurrently.
      const concurrent = await run(page, kind, `const t = Date.now(); await Promise.all([1, 2, 3, 4, 5].map((n) => codemode.slow(n))); return Date.now() - t;`);
      expect(concurrent.value).toBeLessThan(400);
      await page.close();
    });

    test("reports syntax errors, unserializable results and busy loops", async ({ extension }) => {
      const page = await hostPage(extension);
      expect(await run(page, kind, "return {")).toMatchObject({ ok: false, error: { name: "SyntaxError" } });
      expect(await run(page, kind, "const a = {}; a.a = a; return a;")).toMatchObject({ ok: false, error: { name: "TypeError" } });
      expect(await run(page, kind, `throw new RangeError("out")`)).toMatchObject({ ok: false, error: { name: "RangeError", message: "out" } });
      const started = Date.now();
      // The same executor runs both scripts: a global set before the timeout must not reach the next one.
      expect(await run(page, kind, "globalThis.leftover = 1; while (true) {}", 500)).toMatchObject({ ok: false, error: { name: "TimeoutError" } });
      expect(Date.now() - started).toBeLessThan(3000);
      expect(await run(page, kind, "return typeof leftover", 500)).toMatchObject({ ok: true, value: "undefined" });
      // A host value that JSON cannot carry rejects the call instead of leaving it pending.
      expect(await run(page, kind, `try { await codemode.fn(); return "resolved"; } catch (e) { return e.name; }`, 2000)).toMatchObject({
        ok: true,
        value: "TypeError",
      });
      await page.close();
    });

    test("drives a tab through content scripts with code mode", async ({ extension, baseURL }) => {
      const page = await hostPage(extension);
      const tab = await openTab(extension, `${baseURL}/`);
      await page.evaluate((tabId, kind) => (self as any).attach(tabId, kind, { toolWaitMs: 500 }), tab.tabId, kind);
      const r = await page.evaluate(
        (tabId, kind, code) => (self as any).execute(tabId, kind, code),
        tab.tabId,
        kind,
        `
        const [grinder] = await tools.search_products({ query: "grinder" });
        await tools.open_product({ id: grinder.id });
        const product = await tools.get_product();
        await tools.add_to_cart({ quantity: 2 });
        await browser.goto("/cart");
        let missing;
        try { await tools.search_products({ query: "x" }); } catch (e) { missing = e.name; }
        return { product, cart: await tools.get_cart(), missing };
      `,
      );
      expect(r.error).toBeUndefined();
      expect(r.result).toEqual({
        product: { id: 2, name: "Burr grinder", category: "kitchen", price: 129 },
        cart: { lines: [{ name: "Burr grinder", quantity: 2, total: 258 }], total: 258 },
        missing: "ToolUnavailableError",
      });
      await tab.page.close();
      await page.close();
    });
  });
}

test("QuickJS's memory limit holds in the extension, where its wasm is loaded from the extension", async ({ extension }) => {
  const page = await hostPage(extension);
  // About 160 MB in 80 KB pieces against the default 64 MiB limit.
  const r = await run(page, "quickjs", "const a = []; for (let i = 0; i < 2000; i++) a.push(new Float64Array(1e4)); return a.length;", 10_000);
  expect(r).toMatchObject({ ok: false, error: { message: "out of memory" } });
  expect(await run(page, "quickjs", "return 6 * 7")).toMatchObject({ ok: true, value: 42 });
  await page.close();
});

test("a sandbox page that never answers fails the script and leaves no frame behind", async ({ extension, baseURL }) => {
  const page = await hostPage(extension);
  const tab = await openTab(extension, `${baseURL}/`);
  const r = await page.evaluate((tabId) => (self as any).unanswered(tabId), tab.tabId);
  expect(r.results).toEqual([
    { ok: false, error: { name: "Error", message: "The sandbox page did not answer within 300 ms" } },
    { ok: false, error: { name: "Error", message: "The sandbox page did not answer within 300 ms" } },
  ]);
  expect(r.frames).toBe(0);
  await tab.page.close();
  await page.close();
});

test("the frame's worker has no network, storage, DOM or extension APIs", async ({ extension, baseURL }) => {
  const page = await hostPage(extension);
  const r = await run(
    page,
    "frame",
    `
    const attempt = async (f) => { try { await f(); return "allowed"; } catch (e) { return e.name; } };
    return {
      origin: self.origin,
      fetch: await attempt(() => fetch(${JSON.stringify(`${baseURL}/`)}, { mode: "no-cors" })),
      importScripts: await attempt(() => importScripts(${JSON.stringify(`${baseURL}/shop.js`)})),
      websocket: await attempt(() => new Promise((resolve, reject) => { const ws = new WebSocket("ws://localhost:4175/"); ws.onopen = resolve; ws.onerror = () => reject(new Error("blocked")); })),
      indexedDB: await attempt(() => new Promise((resolve, reject) => { const r = indexedDB.open("x"); r.onsuccess = resolve; r.onerror = () => reject(r.error); })),
      document: typeof document,
      chrome: typeof chrome,
    };
  `,
  );
  expect(r).toMatchObject({
    ok: true,
    value: {
      origin: "null",
      fetch: "TypeError",
      importScripts: "NetworkError",
      websocket: "Error",
      indexedDB: expect.not.stringMatching(/^allowed$/),
      document: "undefined",
      chrome: "undefined",
    },
  });
  await page.close();
});

test("timings: QuickJS against V8 in a sandboxed worker", async ({ extension }, testInfo) => {
  const page = await hostPage(extension);
  const scripts = {
    // Spin-up cost: a trivial script.
    "trivial script": "return 1",
    // Interpreter against JIT: number crunching like the benchmark's canvas and spreadsheet tasks.
    "sum of primes below 300k": `
      let sum = 0;
      for (let n = 2; n < 300000; n++) { let prime = true; for (let d = 2; d * d <= n; d++) if (n % d === 0) { prime = false; break; } if (prime) sum += n; }
      return sum;`,
    "sort and group 50k rows": `
      const rows = Array.from({ length: 50000 }, (_, i) => ({ region: "r" + (i % 7), revenue: (i * 7919) % 1000 }));
      const by = {};
      for (const r of rows.sort((a, b) => a.revenue - b.revenue)) by[r.region] = (by[r.region] ?? 0) + r.revenue;
      return Object.keys(by).length;`,
    // Boundary crossings: sequential host calls.
    "200 sequential host calls": `let s = 0; for (let i = 0; i < 200; i++) s = await codemode.add({ a: s, b: 1 }); return s;`,
  };
  const rows: string[] = [];
  for (const [label, code] of Object.entries(scripts)) {
    const median: Record<string, number> = {};
    let value: unknown;
    for (const kind of kinds) {
      await run(page, kind, code, 60_000); // warm-up
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t = Date.now();
        const r = await run(page, kind, code, 60_000);
        times.push(Date.now() - t);
        expect(r.ok).toBe(true);
        if (value === undefined) value = r.value;
        else expect(r.value).toEqual(value);
      }
      median[kind] = times.sort((a, b) => a - b)[2];
    }
    rows.push(`${label}: quickjs ${median.quickjs} ms, frame ${median.frame} ms`);
  }
  // Informational: numbers depend on the machine, so nothing is asserted about them.
  testInfo.annotations.push({ type: "timings", description: rows.join("; ") });
  console.log(rows.join("\n"));
  await page.close();
});
