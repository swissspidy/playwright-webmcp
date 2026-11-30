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
