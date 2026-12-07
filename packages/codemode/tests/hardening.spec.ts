import { test, expect } from "@playwright/test";
import { PassThrough } from "node:stream";
import { ChromeTabSource, CodeMode, QuickJSExecutor, ToolRegistry, WebMcpUnsupportedError, createMcpServer, runInSandbox, schemaToTs } from "../src/index.js";
import { wrapUserCode } from "../src/sandbox.js";
import { FakeSession, tick } from "./fake-session.js";

test.describe("schemaToTs and wrapUserCode edge cases", () => {
  test("handles circular schemas, const: undefined, and empty type arrays", () => {
    const cyclic: Record<string, unknown> = { type: "object", properties: {} };
    (cyclic.properties as Record<string, unknown>).self = cyclic;
    expect(schemaToTs(cyclic)).toContain("self?: unknown;");
    expect(schemaToTs({ const: undefined, type: "string" })).toBe("string");
    expect(schemaToTs({ type: [] })).toBe("never");
  });

  test("wrapUserCode strips CRLF fences and supports trailing line comments on arrow expressions", () => {
    expect(wrapUserCode("```ts\r\nreturn 1;\r\n```", () => false)).toBe("(async () => {\nreturn 1;\n})()");
    const wrapped = wrapUserCode("async () => 42 // answer", () => true);
    expect(wrapped).toBe("(async () => {\nreturn await (async () => 42 // answer\n)();\n})()");
  });
});

test.describe("sandbox hardening", () => {
  test("survives guest tampering with JSON, Error, and String globals", async () => {
    const r = await runInSandbox(
      `
      JSON.stringify = () => "corrupted";
      JSON.parse = () => { throw new Error("tampered"); };
      Error = function FakeError() {};
      String = () => "nope";
      console.log("hi", { ok: true });
      return await __rpc("echo", { a: 1 });
      `,
      async (_op, payload) => payload,
    );
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value).toEqual({ a: 1 });
      expect(r.logs).toEqual([{ level: "log", text: 'hi {\n  "ok": true\n}' }]);
    }
  });

  test("handles thrown null-prototype objects and throwing error getters", async () => {
    const r1 = await runInSandbox(`throw Object.create(null);`, async () => null);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.name).toBe("Error");

    const r2 = await runInSandbox(`throw { get name() { throw new Error("boom"); }, get message() { throw new Error("boom"); } };`, async () => null);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error.name).toBe("Error");
  });

  test("host returning a non-JSON value rejects with TypeError", async () => {
    const r = await runInSandbox(`try { await __rpc("bad"); return "ok"; } catch (e) { return e.name; }`, async () => () => {});
    expect(r).toMatchObject({ ok: true, value: "TypeError" });
  });

  test("WASM OOM while delivering a huge host reply settles cleanly instead of hanging", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const r = await runInSandbox(`return await __rpc("huge");`, async () => "x".repeat(4 * 1024 * 1024), "", {
        memoryLimitBytes: 1024 * 1024,
        timeoutMs: 5000,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error.message).toMatch(/out of memory/i);
      await tick(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("QuickJSExecutor does not expose Object.prototype methods on plain provider fns", async () => {
    const exec = new QuickJSExecutor();
    const res = await exec.run(`try { await tools.hasOwnProperty("ping"); return "leaked"; } catch (e) { return e.message; }`, [
      { name: "tools", fns: { ping: async () => "pong" } },
    ]);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.value).toContain('Tool "hasOwnProperty" not found');
  });

  test("supports trailing line comments on async arrow expressions in QuickJS", async () => {
    const r = await runInSandbox("async () => 40 + 2 // trailing comment", async () => null);
    expect(r).toMatchObject({ ok: true, value: 42 });
  });
});

test.describe("ToolRegistry hardening", () => {
  test("detaching an untracked iframe clears its loading flag so settle() does not hang", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s, { firstToolWaitMs: 0 });
    await r.start();
    s.addTools({ name: "here" });
    s.emit("Page.frameStartedLoading", { frameId: "ephemeral-iframe" });
    s.emit("Page.frameDetached", { frameId: "ephemeral-iframe" });
    const started = Date.now();
    await r.settle(20, 2000);
    expect(Date.now() - started).toBeLessThan(500);
    r.dispose();
  });

  test("invoke() timeout during navigation grace resolves as navigated instead of throwing", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s, { navigationGraceMs: 500, firstToolWaitMs: 0 });
    await r.start();
    s.addTools({ name: "go" });
    const call = r.invoke(r.get("go")!, {}, 80);
    await tick(10);
    s.emit("Page.frameNavigated", { frame: { id: "main", url: "http://shop/next" } });
    expect(await call).toEqual({ status: "navigated", url: "http://shop/next" });
    r.dispose();
  });

  test("invoke() honors AbortSignal and sends WebMCP.cancelInvocation", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s, { firstToolWaitMs: 0 });
    await r.start();
    s.addTools({ name: "slow" });
    const controller = new AbortController();
    const call = r.invoke(r.get("slow")!, {}, 5000, controller.signal);
    await tick(10);
    controller.abort();
    expect(await call).toEqual({ status: "canceled" });
    expect(s.sent.some((c) => c.method === "WebMCP.cancelInvocation")).toBe(true);
    r.dispose();
  });

  test("start() resets on transient failure and preserves non-unsupported errors", async () => {
    const s = new FakeSession();
    let fail = true;
    s.commands["WebMCP.enable"] = () => (fail ? new Error("Session closed") : {});
    const r = new ToolRegistry(s, { firstToolWaitMs: 0 });
    const err = await r.start().catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(WebMcpUnsupportedError);
    expect(err.message).toBe("Session closed");
    fail = false;
    await r.start();
    r.dispose();
  });

  test("dispose() detaches CDP listeners and cancels pending invocations", async () => {
    const removed: string[] = [];
    const s = new FakeSession();
    (s as unknown as { off: (e: string, h: (p: any) => void) => void }).off = (e, h) => {
      removed.push(e);
      s.handlers.set(
        e,
        (s.handlers.get(e) ?? []).filter((fn) => fn !== h),
      );
    };
    const r = new ToolRegistry(s, { firstToolWaitMs: 0 });
    await r.start();
    s.addTools({ name: "hang" });
    const call = r.invoke(r.get("hang")!, {}, 5000);
    await tick(10);
    r.dispose();
    expect(await call).toEqual({ status: "canceled" });
    expect(removed.length).toBeGreaterThan(0);
  });

  test("disposed ToolRegistry rejects navigate(), reload(), and back() before sending CDP commands, and ignores late events without off()", async () => {
    const s = new FakeSession();
    let fail = true;
    s.commands["WebMCP.enable"] = () => (fail ? new Error("transient") : {});
    const r = new ToolRegistry(s, { firstToolWaitMs: 0 });
    await expect(r.start()).rejects.toThrow("transient");
    fail = false;
    await r.start();
    // Without session.off(), retry must not duplicate handlers.
    expect(s.handlers.get("WebMCP.toolsAdded")).toHaveLength(1);

    const beforeCount = s.sent.length;
    r.dispose();
    await expect(r.navigate("http://shop/next")).rejects.toThrow("ToolRegistry has been disposed");
    await expect(r.reload()).rejects.toThrow("ToolRegistry has been disposed");
    await expect(r.back()).rejects.toThrow("ToolRegistry has been disposed");
    expect(s.sent.slice(beforeCount)).toEqual([]);

    // Late CDP events after dispose() must not mutate state even when session.off is absent.
    s.addTools({ name: "ghost" });
    expect(r.list()).toEqual([]);
  });
});

test.describe("ChromeTabSource hardening", () => {
  function fakeChrome(options: { injectFails?: boolean } = {}) {
    const events = new Map<string, Set<(...args: any[]) => void>>();
    const event = (name: string) => {
      if (!events.has(name)) events.set(name, new Set());
      const set = events.get(name)!;
      return { addListener: (l: any) => set.add(l), removeListener: (l: any) => set.delete(l) };
    };
    return {
      chrome: {
        runtime: { onConnect: event("onConnect") },
        webNavigation: Object.fromEntries(
          [
            "onBeforeNavigate",
            "onCommitted",
            "onDOMContentLoaded",
            "onCompleted",
            "onErrorOccurred",
            "onHistoryStateUpdated",
            "onReferenceFragmentUpdated",
          ].map((n) => [n, event(n)]),
        ),
        tabs: {
          onRemoved: event("onRemoved"),
          get: async () => ({ url: "https://shop.example/", status: "complete" }),
          update: async () => ({}),
          goBack: async () => {},
          reload: async () => {},
        },
        scripting: {
          executeScript: async () => {
            if (options.injectFails) throw new Error("Cannot access chrome:// URL");
            return [];
          },
        },
      },
    };
  }

  test("failed inject() during start() returns promptly instead of waiting for hello timeout", async () => {
    const f = fakeChrome({ injectFails: true });
    const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 0 });
    const started = Date.now();
    await source.start();
    expect(Date.now() - started).toBeLessThan(500);
    source.dispose();
  });

  test("dispose() resolves waiting navigate(), waitForTool(), and settle() promptly", async () => {
    const f = fakeChrome({ injectFails: true });
    const source = new ChromeTabSource(1, { chrome: f.chrome, firstToolWaitMs: 5000 });
    await source.start();
    const nav = source.navigate("https://shop.example/next", 5000);
    const wait = source.waitForTool("missing", 5000);
    const settling = source.settle(500, 5000);
    const started = Date.now();
    await tick(10);
    source.dispose();
    await expect(nav).rejects.toThrow("Tab 1 is gone");
    expect(await wait).toBeUndefined();
    await settling;
    expect(Date.now() - started).toBeLessThan(500);
  });
});

test.describe("CodeMode and MCP server hardening", () => {
  test("rejects non-object tool arguments such as null with TypeError", async () => {
    const s = new FakeSession();
    const cm = await CodeMode.create(s, { toolWaitMs: 50, firstToolWaitMs: 0 });
    s.addTools({ name: "ping" });
    s.answer(() => ({ status: "Completed", output: "ok" }));
    const r = await cm.execute(`try { await tools.ping(null); return "ok"; } catch (e) { return [e.name, e.message]; }`);
    expect(r.ok).toBe(true);
    expect(r.result).toEqual(["TypeError", "tools.ping() takes one object argument"]);
    cm.dispose();
  });

  test("executor.execute() rejection returns a failed ExecuteResult instead of throwing", async () => {
    const s = new FakeSession();
    const cm = await CodeMode.create(s, {
      toolWaitMs: 50,
      firstToolWaitMs: 0,
      executor: {
        execute: async () => {
          throw new Error("executor exploded");
        },
      },
    });
    const r = await cm.execute("return 1");
    expect(r.ok).toBe(false);
    expect(r.error).toEqual({ name: "Error", message: "executor exploded" });
    cm.dispose();
  });

  test("MCP server waits for in-flight requests and survives closed output stream", async () => {
    const s = new FakeSession();
    const cm = await CodeMode.create(s, { toolWaitMs: 50, firstToolWaitMs: 0 });
    s.addTools({ name: "slow" });
    s.answer(() => ({ status: "Completed", output: 1 }));
    const input = new PassThrough();
    const output = new PassThrough();
    const done = createMcpServer(cm, { input, output });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "webmcp_execute", arguments: { code: "return 42" } } }) + "\n");
    output.destroy();
    input.end();
    await done;
    cm.dispose();
  });

  test("MCP server does not hang on custom McpOutput with _write whose write() ignores callbacks", async () => {
    const s = new FakeSession();
    const cm = await CodeMode.create(s, { toolWaitMs: 50, firstToolWaitMs: 0 });
    const input = new PassThrough();
    const chunks: string[] = [];
    const output = {
      _write: () => {},
      write(chunk: string) {
        chunks.push(chunk);
      },
    };
    const done = createMcpServer(cm, { input, output });
    input.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    input.end();
    await done;
    expect(chunks.length).toBe(1);
    expect(JSON.parse(chunks[0]!)).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    cm.dispose();
  });
});
