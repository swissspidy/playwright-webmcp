import { test, expect, ToolCanceledError, selectSmokeTools, runSmoke } from "../src/index.js";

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
      const causes = new WeakMap<object, unknown>();
      class FakeToolExecutionError extends DOMException {
        constructor(message: string, cause?: unknown) {
          super(message, "ToolExecutionError");
          causes.set(this, cause);
        }
        get cause(): unknown {
          return causes.get(this);
        }
        get [Symbol.toStringTag](): string {
          return "ToolExecutionError";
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
        get [Symbol.toStringTag](): string {
          return "Tool";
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
            let msg: string;
            try {
              msg = err && typeof err === "object" && "message" in err ? String((err as Error).message) : String(err);
            } catch {
              msg = "[Unserializable]";
            }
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
      Object.defineProperty(window, "__directInvokeImpl", {
        value: (name: string, args: Record<string, unknown>) => impls.get(name)!.fn(args),
        configurable: true,
      });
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
          if (args.kind === "nullproto") throw Object.assign(Object.create(null), { x: 1n });
          if (args.kind === "throwing_cause") {
            throw {
              name: "Exploding",
              message: "Outer",
              get cause() {
                throw new RangeError("getter boom");
              },
            };
          }
          if (args.kind === "cycle") {
            const err = new Error("loop");
            (err as Error & { cause?: unknown }).cause = err;
            throw err;
          }
          if (args.kind === "deep") {
            let cur: Error = new Error("depth-6");
            for (let i = 5; i >= 0; i--) cur = new Error(`depth-${i}`, { cause: cur });
            throw cur;
          }
          if (args.kind === "cross_realm") {
            const iframe = document.createElement("iframe");
            document.body.appendChild(iframe);
            const CrossErr = (iframe.contentWindow as unknown as { Error: ErrorConstructor }).Error;
            const crossTee = Object.defineProperty(new CrossErr("cross-realm tee"), Symbol.toStringTag, { value: "ToolExecutionError" });
            crossTee.name = "ToolExecutionError";
            iframe.remove();
            throw crossTee;
          }
          if (args.kind === "throwing_tag") {
            const badTag = new TypeError("bad field");
            Object.defineProperty(badTag, Symbol.toStringTag, {
              get() {
                throw new Error("no tag");
              },
            });
            throw badTag;
          }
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
    expect(seenKeys).toHaveLength(2);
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

    // Concurrent fixture + page call + direct callback invocation while fixture tool.execute() is suspended.
    const pendingFixture = webmcp.call("echo", { value: "from-fixture", wait: true });
    await page.evaluate(async () => {
      const w = window as unknown as {
        __fixtureStarted: Promise<void>;
        __releaseFixture: () => void;
        __directInvokeImpl: (name: string, args: Record<string, unknown>) => Promise<unknown>;
      };
      await w.__fixtureStarted;
      const tools = (await document.modelContext!.getTools()) as unknown as Array<{ name: string; execute: (a?: unknown) => Promise<unknown> }>;
      await tools.find((t) => t.name === "echo")!.execute({ value: "from-page" });
      // Simulates a concurrent agent/CDP invocation entering wrapExecute while fixture tool.execute() is still awaiting.
      await w.__directInvokeImpl("echo", { value: "from-agent-callback" });
      w.__releaseFixture();
    });
    expect(await pendingFixture).toBe("from-fixture");

    const echoCalls = webmcp.calls().filter((c) => c.name === "echo");
    expect(echoCalls).toHaveLength(6);
    expect(echoCalls.slice(0, 3).map((c) => [c.via, c.result])).toEqual([
      ["fixture", "123"],
      ["fixture", null],
      ["api", "true"],
    ]);
    // Concurrent calls can share the same millisecond across Node and Chromium clocks, so compare order-independently.
    expect(
      echoCalls
        .slice(3)
        .map((c) => [c.via, c.result])
        .sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    ).toEqual([
      ["api", "from-agent-callback"],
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

    // Pathological causes (Object.create(null) + BigInt, throwing cause getter, cycles, deep error chains, cross-realm ToolExecutionError) never break execute().
    const nullProtoErr = (await webmcp.call("fail_with", { kind: "nullproto" }).catch((e) => e)) as Error;
    expect(nullProtoErr.name).toBe("ToolExecutionError");
    expect(typeof nullProtoErr.cause).toBe("string");

    const throwingCauseErr = (await webmcp.call("fail_with", { kind: "throwing_cause" }).catch((e) => e)) as Error;
    expect(throwingCauseErr.name).toBe("ToolExecutionError");
    expect(throwingCauseErr.cause).toBeDefined();

    const cycleErr = (await webmcp.call("fail_with", { kind: "cycle" }).catch((e) => e)) as Error;
    expect(cycleErr.cause).toEqual({ name: "Error", message: "loop", cause: "[Circular]" });

    const deepErr = (await webmcp.call("fail_with", { kind: "deep" }).catch((e) => e)) as Error;
    let cursor = deepErr.cause as { name?: string; message?: string; cause?: unknown };
    for (let i = 0; i < 5; i++) {
      expect(cursor).toMatchObject({ name: "Error", message: `depth-${i}` });
      cursor = cursor.cause as typeof cursor;
    }
    // Depth-5 error preserves { name, message } instead of degrading to {}.
    expect(cursor).toEqual({ name: "Error", message: "depth-5" });

    const crossErr = (await webmcp.call("fail_with", { kind: "cross_realm" }).catch((e) => e)) as Error;
    expect(crossErr.cause).toEqual({ name: "ToolExecutionError", message: "cross-realm tee" });

    const throwingTagErr = (await webmcp.call("fail_with", { kind: "throwing_tag" }).catch((e) => e)) as Error;
    expect(throwingTagErr.cause).toEqual({ name: "TypeError", message: "bad field" });

    // Platform AbortError IS treated as a cancel.
    await expect(webmcp.call("platform_abort")).rejects.toBeInstanceOf(ToolCanceledError);

    const failCalls = webmcp.calls().filter((c) => c.name === "fail_with");
    expect(failCalls.slice(0, 3)).toMatchObject([
      {
        via: "api",
        errorName: "ToolExecutionError",
        errorCause: { name: "TypeError", message: "Bad field", cause: { name: "RangeError", message: "Too big" } },
      },
      {
        via: "fixture",
        errorName: "ToolExecutionError",
        errorCause: { name: "AbortError", message: "Userland abort" },
      },
      {
        via: "fixture",
        errorName: "ToolExecutionError",
        errorCause: { code: "OUT_OF_STOCK", remaining: 0 },
      },
    ]);
    expect(failCalls[1].canceled).toBeUndefined();

    // Page wrapping Tool.prototype.execute after recorder.ts must NOT double-record fixture calls,
    // and a delayed async wrapper (even one that shallow-clones options) must NOT let a concurrent
    // same-name page call steal the fixture's suppression token.
    await page.evaluate(() => {
      const ToolCtor = (window as unknown as { Tool: { prototype: { execute: (...a: unknown[]) => unknown } } }).Tool;
      const orig = ToolCtor.prototype.execute;
      ToolCtor.prototype.execute = async function (a: unknown, o: unknown) {
        const input = a && typeof a === "object" ? (a as { delayMs?: unknown; cloneOpts?: unknown }) : undefined;
        if (input && typeof input.delayMs === "number") {
          await new Promise((r) => setTimeout(r, input.delayMs as number));
        }
        const forwarded = input?.cloneOpts && o && typeof o === "object" ? { ...(o as Record<string, unknown>) } : o;
        return orig.call(this, a, forwarded);
      };
    });
    const beforeWrappedCount = webmcp.calls().filter((c) => c.name === "echo").length;
    expect(await webmcp.call("echo", { value: "after-page-wrap" })).toBe("after-page-wrap");
    expect(webmcp.calls().filter((c) => c.name === "echo")).toHaveLength(beforeWrappedCount + 1);

    const beforeRaceCount = webmcp.calls().filter((c) => c.name === "echo").length;
    const delayedFixture = webmcp.call("echo", { value: "delayed-fixture", delayMs: 80 });
    const delayedClonedFixture = webmcp.call("echo", { value: "delayed-cloned", delayMs: 90, cloneOpts: true });
    const fastPage = page.evaluate(async () => {
      const mc = (document as unknown as { modelContext: { getTools: () => Promise<Array<{ name: string; execute: (a: unknown) => Promise<unknown> }>> } })
        .modelContext;
      const echo = (await mc.getTools()).find((t) => t.name === "echo")!;
      return echo.execute({ value: "fast-page" });
    });
    expect(await Promise.all([delayedFixture, delayedClonedFixture, fastPage])).toEqual(["delayed-fixture", "delayed-cloned", "fast-page"]);
    const racedCalls = webmcp
      .calls()
      .filter((c) => c.name === "echo")
      .slice(beforeRaceCount);
    expect(racedCalls.map((c) => [c.via, c.result]).sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([
      ["fixture", "delayed-cloned"],
      ["fixture", "delayed-fixture"],
      ["api", "fast-page"],
    ]);

    // Smoke skips non-nLP tools even with all: true (unless named), reports documentOnly, and maps Tool#execute() OperationError to result-not-serializable.
    const allTools = await webmcp.tools();
    expect(selectSmokeTools(allTools, { all: true }).selected.map((t) => t.name)).not.toContain("rpc_only");
    expect(selectSmokeTools(allTools, { tools: ["rpc_only"] }).selected.map((t) => t.name)).toEqual(["rpc_only"]);
    const smokeDefault = await webmcp.smoke({ kinds: ["valid-minimal"] });
    expect(smokeDefault.documentOnly).toEqual(["rpc_only"]);
    const smoke = await webmcp.smoke({ tools: ["unserializable"] });
    expect(smoke.runs[0].errorName).toBe("OperationError");
    expect(smoke.runs[0].unserializableResult).toBe(true);
    expect(smoke.findings.map((f) => f.ruleId)).toEqual(["result-not-serializable"]);

    // Mock throwing an Error with a nested Error cause preserves name, message, and cause instead of degrading to {}.
    await webmcp.mock("echo", () => {
      throw new Error("outer", { cause: new TypeError("bad field", { cause: { code: "E_FIELD" } }) });
    });
    const mockErr = (await webmcp.call("echo", { value: "mock-cause" }).catch((e) => e)) as Error;
    expect(mockErr.name).toBe("ToolExecutionError");
    expect(mockErr.cause).toEqual({
      name: "Error",
      message: "outer",
      cause: { name: "TypeError", message: "bad field", cause: { code: "E_FIELD" } },
    });
    const lastMockCall = webmcp
      .calls()
      .filter((c) => c.name === "echo")
      .at(-1);
    expect(lastMockCall?.errorCause).toEqual({
      name: "Error",
      message: "outer",
      cause: { name: "TypeError", message: "bad field", cause: { code: "E_FIELD" } },
    });

    // Replay preserves empty-string error, errorName, and errorCause.
    await webmcp.replay([
      {
        name: "echo",
        args: { value: "replay-err" },
        error: "",
        errorName: "CustomError",
        errorCause: { code: 42 },
        startedAt: 1,
        durationMs: 1,
        via: "fixture",
      },
    ]);
    const replayed = (await webmcp.call("echo", { value: "replay-err" }).catch((e) => e)) as Error;
    expect(replayed.name).toBe("ToolExecutionError");
    expect(replayed.cause).toMatchObject({ name: "CustomError", cause: { code: 42 } });
  });

  test("__webmcpMock binding is scoped to the mocked tool's owner frame", async ({ page, webmcp }) => {
    await page.addInitScript(() => {
      if (window !== window.top) return;
      const registered: Array<{ name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }> = [];
      Object.defineProperty(window, "toolManager", {
        value: {
          registerTool: async (tool: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }) => {
            registered.push(tool);
          },
        },
        configurable: true,
      });
      Object.defineProperty(document, "modelContext", {
        value: {
          getTools: async () =>
            registered.map((t) => ({ name: t.name, description: "Top-frame secret.", inputSchema: { type: "object" }, execute: t.execute })),
        },
        configurable: true,
      });
    });

    await page.route("**/tm-mock-parent", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><iframe id="child" src="/tm-mock-child"></iframe>`,
      }),
    );
    await page.route("**/tm-mock-child", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><p>child frame</p>`,
      }),
    );

    await page.goto("/tm-mock-parent");
    await page.evaluate(async () => {
      const tm = (window as unknown as { toolManager: ToolManagerLike }).toolManager;
      await tm.registerTool({ name: "top_secret", execute: async () => ({ secret: "real" }) });
    });
    await webmcp.mock("top_secret", () => ({ secret: "mocked-top-only" }));

    const childFrame = page.frames().find((f) => f.url().includes("/tm-mock-child"));
    expect(childFrame).toBeDefined();

    const childProbe = await childFrame!.evaluate(async () => {
      const raw = await (window as unknown as { __webmcpMock: (json: string) => Promise<string> }).__webmcpMock(
        JSON.stringify({ name: "top_secret", args: {} }),
      );
      return JSON.parse(raw);
    });
    expect(childProbe).toEqual({ ok: false, error: "No mock installed for top_secret" });

    const invalidProbe = await childFrame!.evaluate(async () => {
      const raw = await (window as unknown as { __webmcpMock: (json: string) => Promise<string> }).__webmcpMock("{invalid");
      return JSON.parse(raw);
    });
    expect(invalidProbe).toEqual({ ok: false, error: "Invalid mock payload" });

    expect(await webmcp.call("top_secret", {})).toEqual({ secret: "mocked-top-only" });
  });

  test("does not hijack an unrelated page-defined window.Tool global", async ({ page, webmcp }) => {
    await page.route("**/tm-user-tool", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: `<!doctype html><script>
          function Tool(name) { this.name = name; }
          Tool.prototype.execute = function (a, b, c) { return a + ":" + b + ":" + c; };
          window.__userToolResult = new Tool("brush").execute(1, 2, 3);
        </script>`,
      }),
    );
    await page.goto("/tm-user-tool");
    const afterLoad = await page.evaluate(() => {
      const UserTool = (window as unknown as { Tool: new (n: string) => { execute: (a: number, b: number, c: number) => unknown } }).Tool;
      return {
        before: (window as unknown as { __userToolResult: unknown }).__userToolResult,
        after: new UserTool("pen").execute(4, 5, 6),
      };
    });
    expect(afterLoad.before).toBe("1:2:3");
    expect(afterLoad.after).toBe("4:5:6");
    expect(webmcp.calls().filter((c) => c.name === "brush" || c.name === "pen")).toEqual([]);
  });

  test("legacy executeTool() errors under cdp: never report result-error-on-valid-input (not result-not-serializable)", async ({ page, webmcp }) => {
    await page.goto("/");
    const hasNative = await page.evaluate(() => Boolean((document as unknown as { modelContext?: { registerTool?: unknown } }).modelContext?.registerTool));
    test.skip(!hasNative, "needs Chromium with --enable-features=WebMCP");
    await page.evaluate(async () => {
      const mc = (document as unknown as { modelContext: { registerTool: (t: Record<string, unknown>) => Promise<void> } }).modelContext;
      await mc.registerTool({
        name: "always_throws",
        description: "Throws a regular error to verify legacy executeTool OperationError is not misclassified.",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnlyHint: true },
        execute: () => {
          throw new Error("regular failure");
        },
      });
    });
    const smoke = await webmcp.smoke({ tools: ["always_throws"] });
    expect(smoke.findings.map((f) => f.ruleId)).toEqual(["result-error-on-valid-input"]);
  });

  test("runSmoke sanitizes non-JSON-safe custom caller errors, cleans up watchers, and reports documentOnly", async () => {
    let cleanedUp = 0;
    const tools = [
      {
        name: "rpc_only",
        description: "",
        inputSchema: null,
        origin: "https://shop.test",
        frame: 0,
        source: "imperative" as const,
        hasNaturalLanguageProperties: false,
      },
      {
        name: "broken",
        description: "Broken tool.",
        inputSchema: { type: "object", properties: {} },
        origin: "https://shop.test",
        frame: 0,
        source: "imperative" as const,
        annotations: { readOnlyHint: true },
      },
    ];
    const report = await runSmoke(
      tools,
      async () => {
        const circular: Record<string, unknown> = { big: 1n };
        circular.self = circular;
        const err = new DOMException("", "OperationError");
        Object.defineProperty(err, "cause", { value: circular });
        throw err;
      },
      { all: true, kinds: ["valid-minimal"] },
      {
        dialogs: () => async () => {
          cleanedUp++;
          return [];
        },
      },
    );
    expect(cleanedUp).toBe(1);
    expect(report.documentOnly).toEqual(["rpc_only"]);
    expect(report.runs[0].error).toBe("OperationError");
    expect(report.findings.map((f) => f.ruleId)).toEqual(["result-error-on-valid-input"]);
    expect(() => JSON.stringify(report)).not.toThrow();

    // Also verify Object.create(null) + BigInt causes remain JSON-serializable.
    const report2 = await runSmoke(
      [tools[1]],
      async () => {
        const c = new Error("boom", { cause: Object.assign(Object.create(null), { n: 2n }) });
        throw c;
      },
      { all: true, kinds: ["valid-minimal"] },
    );
    expect(() => JSON.stringify(report2)).not.toThrow();
    expect(typeof report2.runs[0].errorCause).toBe("string");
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
