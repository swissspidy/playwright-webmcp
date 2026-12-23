import { runInNewContext } from "node:vm";
import { test, expect } from "@playwright/test";
import { ChromeTabSource, CodeMode } from "../src/index.js";
import { tick } from "./fake-session.js";

/** A scripted stand-in for the parts of `chrome` that ChromeTabSource uses. */
function fakeChrome(options: { tabMissing?: boolean } = {}) {
  const events = new Map<string, Set<(...args: any[]) => void>>();
  const event = (name: string) => {
    if (!events.has(name)) events.set(name, new Set());
    const set = events.get(name)!;
    return { addListener: (l: any) => set.add(l), removeListener: (l: any) => set.delete(l) };
  };
  const emit = (name: string, ...args: any[]) => {
    for (const l of [...(events.get(name) ?? [])]) l(...args);
  };
  const listeners = () => [...events.values()].reduce((n, s) => n + s.size, 0);
  const chrome = {
    runtime: { onConnect: event("onConnect") },
    webNavigation: Object.fromEntries(
      ["onBeforeNavigate", "onCommitted", "onDOMContentLoaded", "onCompleted", "onErrorOccurred", "onHistoryStateUpdated", "onReferenceFragmentUpdated"].map(
        (n) => [n, event(n)],
      ),
    ),
    tabs: {
      onRemoved: event("onRemoved"),
      get: async () => {
        if (options.tabMissing) throw new Error("No tab with id: 1");
        return { url: "https://shop.example/", status: "complete" };
      },
      update: async () => ({}),
      goBack: async () => {},
      reload: async () => {},
    },
    // No agent connects in these tests; injection succeeds and nothing answers.
    scripting: { executeScript: async () => [] },
  };
  const nav = (name: string, details: Record<string, unknown>) => emit(name, { tabId: 1, frameId: 0, ...details });
  return { chrome, emit, nav, listeners };
}

test("navigate() is not ended by a completion of the previous document", async () => {
  const f = fakeChrome();
  const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
  await source.start();
  let done = false;
  const navigating = source.navigate("https://shop.example/next", 5000).then(() => (done = true));
  await tick();
  f.nav("onBeforeNavigate", { url: "https://shop.example/next" });
  // The old page finishing late, and its interrupted load: neither ends this navigation.
  f.nav("onCompleted", { url: "https://shop.example/", documentId: "old" });
  f.nav("onErrorOccurred", { url: "https://shop.example/", error: "net::ERR_ABORTED" });
  await tick(300);
  expect(done).toBe(false);
  f.nav("onCommitted", { url: "https://shop.example/next", documentId: "new" });
  f.nav("onCompleted", { url: "https://shop.example/next", documentId: "new" });
  await navigating;
  expect(source.url()).toBe("https://shop.example/next");
  source.dispose();
});

test("navigate(), back() and reload() report load errors", async () => {
  const f = fakeChrome();
  const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
  await source.start();
  const failing = source.navigate("https://shop.example/broken", 5000);
  await tick();
  f.nav("onErrorOccurred", { url: "https://shop.example/broken", error: "net::ERR_NAME_NOT_RESOLVED" });
  await expect(failing).rejects.toThrow("net::ERR_NAME_NOT_RESOLVED");

  const back = source.back(5000);
  await tick();
  f.nav("onErrorOccurred", { url: "https://shop.example/prev", error: "net::ERR_FAILED" });
  await expect(back).rejects.toThrow("net::ERR_FAILED");

  const reload = source.reload(5000);
  await tick();
  f.nav("onErrorOccurred", { url: "https://shop.example/", error: "net::ERR_CONNECTION_RESET" });
  await expect(reload).rejects.toThrow("net::ERR_CONNECTION_RESET");

  // A load that never ends fails instead of reporting success.
  await expect(source.back(100)).rejects.toThrow("did not finish loading");
  source.dispose();
});

test("a failed start removes every listener", async () => {
  const f = fakeChrome({ tabMissing: true });
  const source = new ChromeTabSource(1, { chrome: f.chrome });
  await expect(source.start()).rejects.toThrow("No tab with id");
  expect(f.listeners()).toBe(0);
  // Final: neither a second start nor CodeMode can use the source.
  await expect(source.start()).rejects.toThrow("has been disposed");
  await expect(CodeMode.create(source)).rejects.toThrow("has been disposed");
});

test("waitForTool returns nothing for an already-aborted signal", async () => {
  const f = fakeChrome();
  const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
  await source.start();
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  expect(await source.waitForTool("anything", 5000, controller.signal)).toBeUndefined();
  expect(Date.now() - started).toBeLessThan(100);
  source.dispose();
  expect(f.listeners()).toBe(0);
});

test("back() fails when another navigation interrupts it", async () => {
  const f = fakeChrome();
  const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
  await source.start();
  const back = source.back(5000);
  await tick();
  f.nav("onBeforeNavigate", { url: "https://shop.example/prev" });
  // The page starts another navigation, which aborts the back navigation, and then completes.
  f.nav("onBeforeNavigate", { url: "https://shop.example/elsewhere" });
  f.nav("onErrorOccurred", { url: "https://shop.example/prev", error: "net::ERR_ABORTED" });
  f.nav("onCommitted", { url: "https://shop.example/elsewhere", documentId: "elsewhere" });
  f.nav("onCompleted", { url: "https://shop.example/elsewhere", documentId: "elsewhere" });
  await expect(back).rejects.toThrow("Going back failed: net::ERR_ABORTED");
  source.dispose();
});

/** Runs the serialized `tabAgent` inside a VM context wired to `ChromeTabSource` through a fake port pair. */
function fakeChromeWithAgent(page: {
  tools: () => any[];
  executeTool?: (tool: any, input: unknown, opts?: { signal?: AbortSignal }) => Promise<unknown>;
  hasToolManager?: boolean;
  hasToolExecutionError?: boolean;
}) {
  const f = fakeChrome();
  const makeEvent = () => {
    const set = new Set<(...args: any[]) => void>();
    return {
      addListener: (l: any) => set.add(l),
      removeListener: (l: any) => set.delete(l),
      emit: (...args: any[]) => {
        for (const l of [...set]) l(...args);
      },
    };
  };
  const win: Record<string, any> = {};
  if (page.hasToolManager) win.toolManager = { registerTool() {} };
  const mc = {
    getTools: async () => page.tools(),
    ...(page.executeTool ? { executeTool: page.executeTool } : {}),
    addEventListener: () => {},
  };
  const ctx: Record<string, any> = {
    window: win,
    document: { modelContext: mc },
    location: { href: "https://shop.example/" },
    AbortController,
    addEventListener: () => {},
    chrome: {
      runtime: {
        connect: ({ name }: { name: string }) => {
          const toExt = makeEvent();
          const toPage = makeEvent();
          const discExt = makeEvent();
          const discPage = makeEvent();
          const clone = (msg: unknown) => JSON.parse(JSON.stringify(msg));
          const extPort = {
            name,
            sender: { tab: { id: 1 }, frameId: 0, documentId: "doc-1" },
            onMessage: toExt,
            onDisconnect: discExt,
            postMessage: (msg: unknown) => queueMicrotask(() => toPage.emit(clone(msg))),
            disconnect: () => discPage.emit(),
          };
          const pagePort = {
            name,
            onMessage: toPage,
            onDisconnect: discPage,
            postMessage: (msg: unknown) => queueMicrotask(() => toExt.emit(clone(msg))),
            disconnect: () => discExt.emit(),
          };
          f.emit("onConnect", extPort);
          return pagePort;
        },
      },
    },
  };
  if (page.hasToolExecutionError) {
    ctx.ToolExecutionError = class ToolExecutionError extends Error {};
  }
  f.chrome.scripting.executeScript = (async ({ func, args }: { func: (...a: any[]) => void; args: any[] }) => {
    const fn = runInNewContext(`(${func.toString()})`, ctx);
    fn(...args);
    return [];
  }) as any;
  return f;
}

test("tabAgent uses tool.execute() without double-parsing, skips non-nLP tools, and forwards debugging", async () => {
  let legacyCalls = 0;
  const f = fakeChromeWithAgent({
    hasToolManager: true,
    hasToolExecutionError: true,
    executeTool: async () => {
      legacyCalls++;
      throw new Error("should not call executeTool");
    },
    tools: () => [
      {
        name: "rpc_only",
        title: "",
        description: "",
        inputSchema: null,
        outputSchema: null,
        annotations: null,
        execute: async () => "secret",
      },
      {
        name: "echo",
        title: "Echo",
        description: "Echo a value.",
        inputSchema: { type: "object", properties: { value: {} } },
        outputSchema: {},
        annotations: { readOnlyHint: true, debugging: true },
        execute: async (input: { value: unknown }) => input.value,
      },
    ],
  });
  const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
  const cm = await CodeMode.create(source, { toolWaitMs: 100 });
  await source.settle(20, 1000);

  expect(source.list().map((t) => t.name)).toEqual(["echo"]);
  expect(source.get("echo")?.annotations).toEqual({ readOnly: true, debugging: true });

  const r = await cm.execute(`
    return [
      await tools.echo({ value: "123" }),
      await tools.echo({ value: "true" }),
      await tools.echo({ value: '{"a":1}' }),
      await tools.echo({ value: null }),
      await tools.echo({ value: { content: [{ type: "text", text: '{"b":2}' }] } }),
    ];
  `);
  expect(r.error).toBeUndefined();
  expect(r.result).toEqual(["123", "true", '{"a":1}', null, { b: 2 }]);
  expect(legacyCalls).toBe(0);
  source.dispose();
});

test("tabAgent falls back to executeTool() and keeps empty-description tools without window.toolManager", async () => {
  const f = fakeChromeWithAgent({
    hasToolManager: false,
    executeTool: async (_tool, input: any) => JSON.stringify(input.value),
    tools: () => [{ name: "legacy_echo", title: "", description: "", inputSchema: null, outputSchema: null, annotations: null }],
  });
  const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
  const cm = await CodeMode.create(source, { toolWaitMs: 100 });
  await source.settle(20, 1000);

  expect(source.list().map((t) => t.name)).toEqual(["legacy_echo"]);
  const r = await cm.execute(`return [await tools.legacy_echo({ value: 123 }), await tools.legacy_echo({ value: { ok: true } })];`);
  expect(r.error).toBeUndefined();
  expect(r.result).toEqual([123, { ok: true }]);
  source.dispose();
});

test("tabAgent classifies NotFoundError staleness using ToolExecutionError when present", async () => {
  const withTee = fakeChromeWithAgent({
    hasToolExecutionError: true,
    tools: () => [
      {
        name: "gone",
        description: "Gone.",
        execute: async () => {
          throw Object.assign(new Error("Registration expired"), { name: "NotFoundError" });
        },
      },
      {
        name: "user_fail",
        description: "Fails in userland.",
        execute: async () => {
          throw Object.assign(new Error("Tool was not found or is not accessible"), { name: "ToolExecutionError" });
        },
      },
    ],
  });
  const s1 = new ChromeTabSource(1, { chrome: withTee.chrome, firstToolWaitMs: 0 });
  await s1.start();
  await s1.settle(20, 1000);
  expect(await s1.invoke(s1.get("gone")!, {}, 1000)).toEqual({
    status: "error",
    error: "Registration expired",
    stale: true,
    errorName: "NotFoundError",
  });
  expect(await s1.invoke(s1.get("user_fail")!, {}, 1000)).toEqual({
    status: "error",
    error: "Tool was not found or is not accessible",
    errorName: "ToolExecutionError",
  });
  s1.dispose();

  // Without ToolExecutionError, only the known browser message counts as stale.
  const withoutTee = fakeChromeWithAgent({
    hasToolExecutionError: false,
    executeTool: async (tool) => {
      if (tool.name === "spoof") throw Object.assign(new Error("Item 42 missing"), { name: "NotFoundError" });
      throw Object.assign(new Error("Tool not found or is not accessible"), { name: "NotFoundError" });
    },
    tools: () => [
      { name: "spoof", description: "Userland NotFoundError." },
      { name: "gone", description: "Platform NotFoundError." },
    ],
  });
  const s2 = new ChromeTabSource(1, { chrome: withoutTee.chrome, firstToolWaitMs: 0 });
  await s2.start();
  await s2.settle(20, 1000);
  expect(await s2.invoke(s2.get("spoof")!, {}, 1000)).toEqual({ status: "error", error: "Item 42 missing", errorName: "NotFoundError" });
  expect(await s2.invoke(s2.get("gone")!, {}, 1000)).toEqual({
    status: "error",
    error: "Tool not found or is not accessible",
    stale: true,
    errorName: "NotFoundError",
  });
  s2.dispose();
});

test("tabAgent skips transitional undefined-outputSchema non-nLP tools, handles empty error messages, and preserves parsed output with unwrapResults: false / navigated", async () => {
  const f = fakeChromeWithAgent({
    hasToolManager: true,
    hasToolExecutionError: true,
    tools: () => [
      { name: "rpc_transitional", title: "", description: "", inputSchema: null, annotations: null, execute: async () => "hidden" },
      {
        name: "empty_err",
        description: "Throws empty message.",
        execute: async () => {
          const e = new Error("");
          e.name = "ToolExecutionError";
          throw e;
        },
      },
      {
        name: "raw_box",
        description: "Returns MCP content.",
        execute: async () => ({ content: [{ type: "text", text: '{"b":2}' }] }),
      },
    ],
  });
  const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
  const cm = await CodeMode.create(source, { toolWaitMs: 100, unwrapResults: false });
  await source.settle(20, 1000);

  expect(source.list().map((t) => t.name)).toEqual(["empty_err", "raw_box"]);
  const errOutcome = await source.invoke(source.get("empty_err")!, {}, 1000);
  expect(errOutcome).toEqual({ status: "error", error: "ToolExecutionError", errorName: "ToolExecutionError" });

  // unwrapResults: false returns the already-parsed payload verbatim without unwrapping MCP content.
  const rawRes = await cm.execute(`return await tools.raw_box({});`);
  expect(rawRes.error).toBeUndefined();
  expect(rawRes.result).toEqual({ content: [{ type: "text", text: '{"b":2}' }] });

  // navigated + parsed: true preserves numeric strings verbatim while still unwrapping MCP content (unless unwrapResults: false).
  const navTool = { name: "go", description: "Navigates and returns a value.", frameId: "main" };
  const makeNavSource = (output: unknown) => ({
    url: () => "https://shop.example/",
    list: () => [navTool],
    get: (name: string) => (name === "go" ? navTool : undefined),
    invoke: async () => ({ status: "navigated" as const, url: "https://shop.example/after", output, parsed: true }),
    waitForTool: async () => navTool,
    settle: async () => {},
    navigate: async () => {},
    back: async () => true,
    reload: async () => {},
    onChange: () => () => {},
  });
  const navCm = await CodeMode.create(makeNavSource("123"), { toolWaitMs: 100 });
  const navRes = await navCm.execute(`return await tools.go({});`);
  expect(navRes.error).toBeUndefined();
  expect(navRes.calls[0].outcome).toBe("navigated");
  expect(navRes.result).toBe("123");

  const navRawCm = await CodeMode.create(makeNavSource({ content: [{ type: "text", text: '{"b":2}' }] }), { toolWaitMs: 100, unwrapResults: false });
  const navRawRes = await navRawCm.execute(`return await tools.go({});`);
  expect(navRawRes.error).toBeUndefined();
  expect(navRawRes.calls[0].outcome).toBe("navigated");
  expect(navRawRes.result).toEqual({ content: [{ type: "text", text: '{"b":2}' }] });

  source.dispose();
});
