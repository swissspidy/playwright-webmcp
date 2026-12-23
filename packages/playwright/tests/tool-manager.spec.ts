import { test, expect, ToolCanceledError, selectSmokeTools } from "../src/index.js";

interface ToolManagerLike {
  registerTool(tool: Record<string, unknown>, options?: { signal?: AbortSignal; exposedTo?: string[] }): Promise<void>;
  waitForToolsUntil(promise: Promise<unknown>): void;
}

test.describe("window.toolManager", () => {
  test("discovers, calls, mocks, records timeline, and deduplicates events for tools registered on window.toolManager", async ({ page, webmcp }) => {
    await page.goto("/");
    const hasToolManager = await page.evaluate(() => Boolean((window as unknown as { toolManager?: unknown }).toolManager));
    test.skip(!hasToolManager, "needs Chrome 161+ with window.toolManager");

    await page.evaluate(async () => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      const ac = new AbortController();
      (window as unknown as { __tmAbort?: AbortController }).__tmAbort = ac;
      await tm.registerTool(
        {
          name: "tm_lookup",
          naturalLanguageProperties: {
            description: "Look up an item by id via window.toolManager.",
            inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string", description: "Item identifier." } } },
            outputSchema: { type: "object", properties: { id: { type: "string" }, found: { type: "boolean" } } },
            annotations: { readOnlyHint: true },
          },
          execute: async (args: { id: string }) => ({ id: args.id, found: true }),
        },
        { signal: ac.signal },
      );
    });

    await expect(webmcp).toHaveTool("tm_lookup", {
      description: /window\.toolManager/,
      inputSchema: { type: "object", required: ["id"], properties: { id: { type: "string" } } },
    });

    // Call recorded and toolactivated fires exactly once (not duplicated across toolManager + modelContext).
    const res = await webmcp.call("tm_lookup", { id: "abc" });
    expect(res).toEqual({ id: "abc", found: true });
    expect(webmcp.calls().filter((c) => c.name === "tm_lookup")).toHaveLength(1);
    if (await webmcp.supportsToolEvents()) {
      const activated = webmcp.events().filter((e) => e.name === "tm_lookup" && e.type === "activated");
      expect(activated).toHaveLength(1);
    }

    // Mocking works on tools registered via window.toolManager.
    await webmcp.mock("tm_lookup", () => ({ id: "mocked", found: false }));
    const mocked = await webmcp.call("tm_lookup", { id: "abc" });
    expect(mocked).toEqual({ id: "mocked", found: false });

    // Timeline tracks registration and unregistration via AbortSignal.
    await page.evaluate(() => (window as unknown as { __tmAbort?: AbortController }).__tmAbort?.abort());
    const timeline = await webmcp.timeline();
    const tmEvents = timeline.events.filter((e) => e.name === "tm_lookup").map((e) => e.type);
    expect(tmEvents).toEqual(["registered", "unregistered"]);
  });

  test("settle() waits for window.toolManager.waitForToolsUntil() promises", async ({ page, webmcp }) => {
    await page.goto("/");
    const hasWait = await page.evaluate(
      () => typeof (window as unknown as { toolManager?: { waitForToolsUntil?: unknown } }).toolManager?.waitForToolsUntil === "function",
    );
    test.skip(!hasWait, "needs Chrome 161+ with window.toolManager.waitForToolsUntil()");

    await page.evaluate(() => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      const ready = new Promise<void>((resolve) => {
        setTimeout(async () => {
          await tm.registerTool({
            name: "tm_awaited",
            naturalLanguageProperties: {
              description: "Registered while window.toolManager.waitForToolsUntil() is pending.",
              inputSchema: { type: "object", properties: {} },
              outputSchema: { type: "object", properties: {} },
            },
            execute: async () => ({ ok: true }),
          });
          resolve();
        }, 350);
      });
      tm.waitForToolsUntil(ready);
    });

    await webmcp.settle({ quietMs: 50, timeoutMs: 2000 });
    expect((await webmcp.tools()).map((t) => t.name)).toContain("tm_awaited");
  });
});

test.describe("direct tool.execute() and ToolExecutionError", () => {
  test.use({ webmcpOptions: { cdp: "never" } });

  test("preserves string results verbatim and records fixture calls once (own-property execute)", async ({ page, webmcp }) => {
    await page.addInitScript(() => {
      // Simulate window.toolManager + document.modelContext.getTools() (without executeTool) + own-property tool.execute().
      const registered: Array<{ name: string; execute: (input?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<unknown> }> = [];
      Object.defineProperty(window, "toolManager", {
        value: {
          registerTool: async (tool: { name: string; execute: (input?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<unknown> }) => {
            registered.push(tool);
          },
        },
        configurable: true,
      });
      Object.defineProperty(document, "modelContext", {
        value: {
          getTools: async () => registered.map((t) => ({ name: t.name, description: "Echo input.", inputSchema: { type: "object" }, execute: t.execute })),
        },
        configurable: true,
      });
    });

    await page.goto("/");
    await page.evaluate(async () => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      await tm.registerTool({
        name: "echo_raw",
        execute: async (args: { value: unknown }) => args.value,
      });
    });

    expect(await webmcp.call("echo_raw", { value: "123" })).toBe("123");
    expect(await webmcp.call("echo_raw", { value: "null" })).toBe("null");
    expect(await webmcp.call("echo_raw", { value: "undefined" })).toBe("undefined");
    expect(webmcp.calls().filter((c) => c.name === "echo_raw")).toHaveLength(3);

    // A concurrent page-originated call while a fixture direct tool.execute() call is pending is still recorded.
    await page.evaluate(async () => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      let releaseFixture!: () => void;
      let markStarted!: () => void;
      const w = window as unknown as { __fixtureStarted?: Promise<void>; __releaseFixture?: () => void };
      w.__fixtureStarted = new Promise<void>((r) => {
        markStarted = r;
      });
      w.__releaseFixture = () => releaseFixture();
      await tm.registerTool({
        name: "slow_echo",
        execute: async (args: { tag: string }) => {
          if (args.tag === "fixture") {
            await new Promise<void>((r) => {
              releaseFixture = r;
              markStarted();
            });
          }
          return args.tag;
        },
      });
    });

    const fixtureCall = webmcp.call("slow_echo", { tag: "fixture" });
    await page.evaluate(async () => {
      const w = window as unknown as { __fixtureStarted: Promise<void>; __releaseFixture: () => void };
      await w.__fixtureStarted;
      const tools = (await document.modelContext!.getTools()) as unknown as Array<{ name: string; execute: (a: unknown) => Promise<unknown> }>;
      const slow = tools.find((t) => t.name === "slow_echo")!;
      await slow.execute({ tag: "page" });
      w.__releaseFixture();
    });
    expect(await fixtureCall).toBe("fixture");
    const slowCalls = webmcp.calls().filter((c) => c.name === "slow_echo");
    expect(slowCalls).toHaveLength(2);
    expect(slowCalls.map((c) => c.via).sort()).toEqual(["api", "fixture"]);
  });

  test("prefers Tool.prototype.execute, records without duplicates, and preserves ToolExecutionError", async ({ page, webmcp }) => {
    await page.addInitScript(() => {
      type ExecFn = (input?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<unknown>;
      class FakeToolExecutionError extends DOMException {
        readonly cause: unknown;
        constructor(message: string, cause?: unknown) {
          super(message, "ToolExecutionError");
          this.cause = cause;
        }
      }
      const impls = new Map<string, { fn: ExecFn; nlp: boolean }>();
      const meta = new Map<string, Record<string, unknown>>();
      const seenOptionKeys: string[][] = [];
      let legacyExecuteToolCalls = 0;

      class FakeTool {
        readonly name: string;
        readonly title: string;
        readonly description: string;
        readonly inputSchema: unknown;
        readonly outputSchema: unknown;
        readonly annotations: unknown;
        readonly source = window;
        constructor(name: string, info: Record<string, unknown>) {
          this.name = name;
          this.title = (info.title as string) ?? "";
          this.description = (info.description as string) ?? "";
          this.inputSchema = info.inputSchema ?? null;
          this.outputSchema = info.outputSchema ?? null;
          this.annotations = info.annotations ?? null;
        }
        async execute(input?: Record<string, unknown>, opts?: { signal?: AbortSignal }) {
          if (opts) seenOptionKeys.push(Object.keys(opts));
          if (this.name === "platform_abort") throw new DOMException("Canceled by browser", "AbortError");
          if (this.name === "unserializable") throw new DOMException("Result contains BigInt", "OperationError");
          const entry = impls.get(this.name);
          if (!entry) throw new DOMException("Tool is gone", "NotFoundError");
          try {
            const out = await entry.fn(input ?? {}, opts);
            // Spec #426: nLP tools coerce undefined to null; non-nLP tools keep undefined.
            return entry.nlp && out === undefined ? null : out;
          } catch (err) {
            const msg = err && typeof err === "object" && "message" in err ? String((err as Error).message) : String(err);
            throw new FakeToolExecutionError(msg, err);
          }
        }
      }

      // An unwrapped tool (simulating a declarative or cross-frame tool not registered through registerTool here).
      impls.set("external_echo", { fn: async (args) => args?.value ?? "ok", nlp: true });
      meta.set("external_echo", { description: "External tool.", inputSchema: { type: "object" }, outputSchema: {} });
      impls.set("platform_abort", { fn: async () => "never", nlp: true });
      meta.set("platform_abort", { description: "Aborts at platform level.", inputSchema: { type: "object" }, outputSchema: {} });
      impls.set("unserializable", { fn: async () => "never", nlp: true });
      meta.set("unserializable", {
        description: "Fails to serialize its result.",
        inputSchema: { type: "object", properties: {} },
        outputSchema: { type: "object" },
        annotations: { readOnlyHint: true },
      });

      Object.defineProperty(window, "Tool", { value: FakeTool, configurable: true });
      Object.defineProperty(window, "ToolExecutionError", { value: FakeToolExecutionError, configurable: true });
      Object.defineProperty(window, "__legacyExecuteToolCalls", { get: () => legacyExecuteToolCalls, configurable: true });
      Object.defineProperty(window, "__seenOptionKeys", { get: () => seenOptionKeys, configurable: true });
      Object.defineProperty(window, "toolManager", {
        value: {
          registerTool: async (tool: { name: string; naturalLanguageProperties?: Record<string, unknown>; execute: ExecFn }) => {
            const nlp = tool.naturalLanguageProperties !== undefined;
            impls.set(tool.name, { fn: tool.execute, nlp });
            meta.set(tool.name, tool.naturalLanguageProperties ?? {});
          },
        },
        configurable: true,
      });
      Object.defineProperty(document, "modelContext", {
        value: {
          getTools: async () => [...meta.entries()].map(([name, info]) => new FakeTool(name, info)),
          // Present to confirm Tool#execute() is preferred over legacy executeTool().
          executeTool: async () => {
            legacyExecuteToolCalls++;
            throw new Error("legacy executeTool should not be called");
          },
        },
        configurable: true,
      });
    });

    await page.route("**/tm-blank", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>blank</title>" }));
    await page.goto("/tm-blank");
    await page.evaluate(async () => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      let releaseFixture!: () => void;
      let markStarted!: () => void;
      const w = window as unknown as { __fixtureStarted?: Promise<void>; __releaseFixture?: () => void };
      w.__fixtureStarted = new Promise<void>((r) => (markStarted = r));
      w.__releaseFixture = () => releaseFixture();

      await tm.registerTool({
        name: "echo",
        naturalLanguageProperties: { description: "Echo a value verbatim.", inputSchema: { type: "object" }, outputSchema: {} },
        execute: async (args: { value?: unknown; wait?: boolean }) => {
          if (args.wait) {
            await new Promise<void>((r) => {
              releaseFixture = r;
              markStarted();
            });
          }
          return args.value;
        },
      });
      await tm.registerTool({
        name: "fail_with",
        naturalLanguageProperties: { description: "Throw different errors.", inputSchema: { type: "object" }, outputSchema: {} },
        execute: async (args: { kind: string }) => {
          if (args.kind === "abort") throw new DOMException("Userland abort", "AbortError");
          if (args.kind === "nested") throw new TypeError("Bad field", { cause: new RangeError("Too big") });
          throw { code: "OUT_OF_STOCK", remaining: 0 };
        },
      });
      // Document-only (non-nLP) tool.
      await tm.registerTool({
        name: "rpc_only",
        execute: async () => undefined,
      });
    });

    // Fixture call prefers Tool#execute(), strips __playwrightWebmcp, keeps string verbatim, and records once.
    expect(await webmcp.call("echo", { value: "123" })).toBe("123");
    expect(await webmcp.call("echo", {})).toBeNull();
    expect(await page.evaluate(() => (window as unknown as { __legacyExecuteToolCalls: number }).__legacyExecuteToolCalls)).toBe(0);
    const seenKeys = await page.evaluate(() => (window as unknown as { __seenOptionKeys: string[][] }).__seenOptionKeys);
    expect(seenKeys.every((keys) => !keys.includes("__playwrightWebmcp"))).toBe(true);

    // Page-originated calls to both wrapped and unwrapped tools are recorded once with verbatim strings.
    await page.evaluate(async () => {
      const tools = (await document.modelContext!.getTools()) as unknown as Array<{ name: string; execute: (a?: unknown) => Promise<unknown> }>;
      await tools.find((t) => t.name === "echo")!.execute({ value: "true" });
      await tools.find((t) => t.name === "external_echo")!.execute({ value: "42" });
      await tools.find((t) => t.name === "rpc_only")!.execute();
      await tools
        .find((t) => t.name === "fail_with")!
        .execute({ kind: "nested" })
        .catch(() => {});
    });

    // Concurrent fixture + page call on the same Tool.prototype.execute tool.
    const pendingFixture = webmcp.call("echo", { value: "from-fixture", wait: true });
    await page.evaluate(async () => {
      const w = window as unknown as { __fixtureStarted: Promise<void>; __releaseFixture: () => void };
      await w.__fixtureStarted;
      const tools = (await document.modelContext!.getTools()) as unknown as Array<{ name: string; execute: (a?: unknown) => Promise<unknown> }>;
      await tools.find((t) => t.name === "echo")!.execute({ value: "from-page" });
      w.__releaseFixture();
    });
    expect(await pendingFixture).toBe("from-fixture");

    const echoCalls = webmcp.calls().filter((c) => c.name === "echo");
    expect(echoCalls.map((c) => [c.via, c.result])).toEqual([
      ["fixture", "123"],
      ["fixture", null],
      ["api", "true"],
      ["fixture", "from-fixture"],
      ["api", "from-page"],
    ]);
    expect(webmcp.calls().filter((c) => c.name === "external_echo")).toMatchObject([{ via: "api", result: "42" }]);
    const [rpcCall] = webmcp.calls().filter((c) => c.name === "rpc_only");
    expect(rpcCall).toMatchObject({ via: "api", args: {} });
    expect(rpcCall.result).toBeUndefined();

    // Userland AbortError wrapped in ToolExecutionError is NOT treated as a platform cancel.
    const abortErr = (await webmcp.call("fail_with", { kind: "abort" }).catch((e) => e)) as Error;
    expect(abortErr).not.toBeInstanceOf(ToolCanceledError);
    expect(abortErr.name).toBe("ToolExecutionError");
    expect(abortErr.cause).toEqual({ name: "AbortError", message: "Userland abort" });

    // Plain object cause is preserved.
    const objErr = (await webmcp.call("fail_with", { kind: "object" }).catch((e) => e)) as Error;
    expect(objErr.name).toBe("ToolExecutionError");
    expect(objErr.cause).toEqual({ code: "OUT_OF_STOCK", remaining: 0 });

    // Platform AbortError IS treated as a cancel.
    await expect(webmcp.call("platform_abort")).rejects.toBeInstanceOf(ToolCanceledError);

    const failCalls = webmcp.calls().filter((c) => c.name === "fail_with");
    expect(failCalls).toHaveLength(3);
    expect(failCalls[0]).toMatchObject({
      via: "api",
      errorName: "ToolExecutionError",
      errorCause: { name: "TypeError", message: "Bad field", cause: { name: "RangeError", message: "Too big" } },
    });
    expect(failCalls[1]).toMatchObject({
      via: "fixture",
      errorName: "ToolExecutionError",
      errorCause: { name: "AbortError", message: "Userland abort" },
    });
    expect(failCalls[1].canceled).toBeUndefined();
    expect(failCalls[2]).toMatchObject({
      via: "fixture",
      errorName: "ToolExecutionError",
      errorCause: { code: "OUT_OF_STOCK", remaining: 0 },
    });

    // Smoke skips non-nLP tools even with all: true (unless named), and maps OperationError to result-not-serializable.
    const allTools = await webmcp.tools();
    expect(selectSmokeTools(allTools, { all: true }).selected.map((t) => t.name)).not.toContain("rpc_only");
    expect(selectSmokeTools(allTools, { tools: ["rpc_only"] }).selected.map((t) => t.name)).toEqual(["rpc_only"]);
    const smoke = await webmcp.smoke({ tools: ["unserializable"] });
    expect(smoke.runs[0].errorName).toBe("OperationError");
    expect(smoke.findings.map((f) => f.ruleId)).toEqual(["result-not-serializable"]);
  });

  test("ignores an unrelated window.getTools global", async ({ page, webmcp }) => {
    await page.addInitScript(() => {
      let called = false;
      Object.defineProperty(window, "__windowGetToolsCalled", { get: () => called, configurable: true });
      Object.defineProperty(window, "getTools", {
        value: async () => {
          called = true;
          return [{ name: "not_webmcp", description: "Unrelated page helper." }];
        },
        configurable: true,
      });
      Object.defineProperty(document, "modelContext", { value: undefined, configurable: true });
      Object.defineProperty(window, "toolManager", { value: undefined, configurable: true });
    });

    await page.route("**/tm-no-api", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>blank</title>" }));
    await page.goto("/tm-no-api");
    const snap = await webmcp.snapshot();
    expect(snap.frames[0].api).toBe("none");
    expect(snap.tools).toEqual([]);
    expect(await page.evaluate(() => window.__webmcpPage!.available())).toBe(false);
    expect(await page.evaluate(() => window.__webmcpPage!.listTools())).toEqual([]);
    expect(await page.evaluate(() => (window as unknown as { __windowGetToolsCalled: boolean }).__windowGetToolsCalled)).toBe(false);
  });
});
