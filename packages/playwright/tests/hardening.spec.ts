import { mkdirSync, mkdtempSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serializeContract, type RecordedCall, type ToolSnapshot } from "@swissspidy/webmcp-lint";
import { CdpCollector, type CdpLikeSession } from "../src/cdp.js";
import { ATTACHMENTS, expect, requestFilter, runAgent, runSmoke, test } from "../src/index.js";
import { ObservationStore } from "../src/observations.js";
import { canonicalJson, decodeCdpOutput, normalizeCdpAnnotations } from "../src/protocol.js";
import Reporter from "../src/reporter.js";

test.describe("protocol helpers", () => {
  test("canonicalJson sorts nested keys, preserves sparse arrays and toJSON values, and handles circular structures", () => {
    expect(canonicalJson({ b: 2, a: { y: 1, x: 2 } })).toBe(canonicalJson({ a: { x: 2, y: 1 }, b: 2 }));
    expect(canonicalJson({ items: Array(1) })).toBe('{"items":[null]}');
    expect(canonicalJson({ when: new Date("2026-01-01T00:00:00.000Z") })).toBe('{"when":"2026-01-01T00:00:00.000Z"}');
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    expect(canonicalJson(cyclic)).toBe('{"a":1,"self":"[Circular]"}');
  });

  test("normalizeCdpAnnotations maps CDP spelling to page API Hint spelling without fabricating omitted hints", () => {
    expect(normalizeCdpAnnotations({ readOnly: true, consequential: false }, false)).toEqual({
      readOnlyHint: true,
      consequentialHint: false,
    });
    expect(normalizeCdpAnnotations({ autosubmit: true }, true)).toEqual({ autosubmit: true });
    expect(decodeCdpOutput("undefined")).toBeUndefined();
    expect(decodeCdpOutput({ ok: true })).toEqual({ ok: true });
  });

  test("ObservationStore normalizes both iframe registration and tool event timestamps against top timeOrigin", () => {
    const store = new ObservationStore();
    const topFrame = { isDetached: () => false, url: () => "https://shop.test/" } as never;
    const childFrame = { isDetached: () => false, url: () => "https://shop.test/reviews" } as never;
    const delivered: number[] = [];
    store.addEventListener((e) => delivered.push(e.at));

    store.handlePageReport(topFrame, JSON.stringify({ kind: "document", documentId: "top-1", isTop: true, timeOrigin: 1000 }));
    store.handlePageReport(childFrame, JSON.stringify({ kind: "document", documentId: "child-1", isTop: false, timeOrigin: 1250 }));
    store.handlePageReport(
      childFrame,
      JSON.stringify({
        kind: "registration",
        type: "registered",
        name: "list_reviews",
        id: "r1",
        at: 40,
        documentId: "child-1",
        isTop: false,
        timeOrigin: 1250,
        frameUrl: "https://shop.test/reviews",
      }),
    );
    store.handlePageReport(
      childFrame,
      JSON.stringify({
        kind: "event",
        type: "activated",
        name: "list_reviews",
        at: 85,
        documentId: "child-1",
        isTop: false,
        timeOrigin: 1250,
        frameUrl: "https://shop.test/reviews",
      }),
    );

    expect(store.timeline()).toEqual([{ type: "registered", name: "list_reviews", at: 290, frameUrl: "https://shop.test/reviews" }]);
    expect(store.events()).toEqual([{ type: "activated", name: "list_reviews", at: 335, frameUrl: "https://shop.test/reviews" }]);
    expect(delivered).toEqual([335]);
  });
});

test.describe("CdpCollector hardening", () => {
  class ScriptedSession implements CdpLikeSession {
    handlers = new Map<string, Array<(p: any) => void>>();
    removed: string[] = [];
    onSend?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
    async send(method: string, params?: Record<string, unknown>) {
      if (this.onSend) {
        const res = await this.onSend(method, params);
        if (res !== undefined) return res;
      }
      if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", url: "http://top/" }, childFrames: [] } };
      return {};
    }
    on(event: string, handler: (p: any) => void) {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
    }
    off(event: string, handler: (p: any) => void) {
      this.removed.push(event);
      this.handlers.set(
        event,
        (this.handlers.get(event) ?? []).filter((h) => h !== handler),
      );
    }
    emit(event: string, params: any) {
      for (const h of [...(this.handlers.get(event) ?? [])]) h(params);
    }
  }

  test("concurrent invoke() calls with reversed provisional claims resolve without clobbering each other", async () => {
    const calls: Array<{ call: RecordedCall; ours: boolean }> = [];
    const session = new ScriptedSession();
    const replies: Array<(v: { invocationId: string }) => void> = [];
    session.onSend = async (method) => {
      if (method === "WebMCP.invokeTool") {
        return new Promise((resolve) => replies.push(resolve));
      }
      return undefined;
    };
    const collector = new CdpCollector(session, { onCall: (call, meta) => calls.push({ call, ours: meta.ours }) });
    await collector.enable();
    session.emit("WebMCP.toolsAdded", { tools: [{ name: "search", description: "", frameId: "F1" }] });

    const p1 = collector.invoke("search", { q: "first" }, undefined, 1000, "fixture");
    const p2 = collector.invoke("search", { q: "second" }, undefined, 1000, "fixture");
    await new Promise((r) => setTimeout(r, 0));

    // Browser delivers inv-2 first (provisionally claimed by p1), then inv-1 (provisionally claimed by p2).
    session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "inv-2", input: '{"q":"second"}' });
    session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "inv-1", input: '{"q":"first"}' });

    // Command responses arrive out of order: p2 gets inv-2 first, then p1 gets inv-1.
    replies[1]({ invocationId: "inv-2" });
    await new Promise((r) => setTimeout(r, 0));
    replies[0]({ invocationId: "inv-1" });
    await new Promise((r) => setTimeout(r, 0));

    // Both tools respond after rebinding.
    session.emit("WebMCP.toolResponded", { invocationId: "inv-2", status: "Completed", output: { hit: 2 } });
    session.emit("WebMCP.toolResponded", { invocationId: "inv-1", status: "Completed", output: "undefined" });

    expect(await p2).toEqual({ ok: true, result: { hit: 2 }, error: undefined });
    expect(await p1).toEqual({ ok: true, result: undefined, error: undefined });
    expect(calls.every((c) => c.ours && c.call.via === "fixture")).toBe(true);
    expect(calls.find((c) => c.call.args.q === "first")?.call.result).toBeUndefined();
  });

  test("disable() detaches listeners, cancels confirmed invocations, and rejects pending invocations", async () => {
    const canceled: string[] = [];
    const session = new ScriptedSession();
    session.onSend = async (method, params) => {
      if (method === "WebMCP.invokeTool") return { invocationId: "inv-1" };
      if (method === "WebMCP.cancelInvocation") {
        canceled.push(String(params?.invocationId));
        return {};
      }
      return undefined;
    };
    const collector = new CdpCollector(session);
    await collector.enable();
    session.emit("WebMCP.toolsAdded", { tools: [{ name: "slow", description: "", frameId: "F1" }] });
    const pending = collector.invoke("slow", {}, undefined, 5000);
    await new Promise((r) => setTimeout(r, 0));
    await collector.disable();
    await expect(pending).rejects.toThrow("CDP collector disabled");
    expect(canceled).toEqual(["inv-1"]);
    expect(session.removed).toHaveLength(4);
  });

  test("stalled WebMCP.invokeTool times out, flushes parked completions as agent, and cancels late replies", async () => {
    const calls: Array<{ call: RecordedCall; ours: boolean }> = [];
    const canceled: string[] = [];
    const session = new ScriptedSession();
    let resolveLate!: (v: { invocationId: string }) => void;
    session.onSend = async (method, params) => {
      if (method === "WebMCP.invokeTool") {
        return new Promise((resolve) => {
          resolveLate = resolve;
        });
      }
      if (method === "WebMCP.cancelInvocation") {
        canceled.push(String(params?.invocationId));
        return {};
      }
      return undefined;
    };
    const collector = new CdpCollector(session, { onCall: (call, meta) => calls.push({ call, ours: meta.ours }) });
    await collector.enable();
    session.emit("WebMCP.toolsAdded", { tools: [{ name: "search", description: "", frameId: "F1" }] });

    const pending = collector.invoke("search", { q: "stalled" }, undefined, 60, "fixture");
    await new Promise((r) => setTimeout(r, 0));

    // One call claims the waiting ticket provisionally; a second external call completes unticketed and is parked in `held`.
    session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "ext-1", input: '{"q":"ext1"}' });
    session.emit("WebMCP.toolResponded", { invocationId: "ext-1", status: "Completed", output: { ext: 1 } });
    session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "ext-2", input: '{"q":"ext2"}' });
    session.emit("WebMCP.toolResponded", { invocationId: "ext-2", status: "Completed", output: { ext: 2 } });

    await expect(pending).rejects.toThrow('Tool "search" did not respond within 60 ms');
    expect(calls.map((c) => [c.call.args.q, c.call.via, c.ours])).toEqual([
      ["ext1", "agent", false],
      ["ext2", "agent", false],
    ]);

    // A late command reply after timeout triggers cancelInvocation.
    resolveLate({ invocationId: "inv-late" });
    await new Promise((r) => setTimeout(r, 0));
    expect(canceled).toEqual(["inv-late"]);
  });

  test("disable() rejects an invoke() whose WebMCP.invokeTool command has not replied yet", async () => {
    const session = new ScriptedSession();
    session.onSend = async (method) => (method === "WebMCP.invokeTool" ? new Promise(() => {}) : undefined);
    const collector = new CdpCollector(session);
    await collector.enable();
    session.emit("WebMCP.toolsAdded", { tools: [{ name: "hang", description: "", frameId: "F1" }] });

    const pending = collector.invoke("hang", {}, undefined, 5000);
    await new Promise((r) => setTimeout(r, 0));
    await collector.disable();
    await expect(pending).rejects.toThrow("CDP collector disabled");
  });
});

test.describe("SPA navigation, mocks, canonical dedup, and contract polling", () => {
  test("same-document pushState preserves registration timeline while full navigation resets it", async ({ page, webmcp }) => {
    await page.goto("/");
    await expect(webmcp).toHaveTool("search_products");
    await page.evaluate(async () => {
      history.pushState({}, "", "/spa-view");
      await document.modelContext!.registerTool({
        name: "spa_tool",
        description: "Registered after pushState.",
        inputSchema: { type: "object", properties: {} },
        execute: async () => ({ ok: true }),
      });
    });
    const spaTimeline = await webmcp.timeline();
    const names = spaTimeline.events.filter((e) => e.type === "registered").map((e) => e.name);
    expect(names).toContain("search_products");
    expect(names).toContain("spa_tool");

    await page.goto("/late.html");
    const nextTimeline = await webmcp.timeline();
    expect(nextTimeline.events.map((e) => e.name)).not.toContain("spa_tool");
  });

  test("mock() preserves null vs undefined results and rolls back on failure", async ({ page, webmcp }) => {
    await page.goto("/");
    await webmcp.mock("search_products", { result: null });
    expect(await webmcp.call("search_products", { query: "hat" })).toBeNull();

    await webmcp.mock("search_products", { result: undefined });
    expect(await webmcp.call("search_products", { query: "hat" })).toBeUndefined();

    // Failing to mock a declarative tool must not leave stale mock state.
    await expect(webmcp.mock("subscribe_newsletter", { result: { ok: true } })).rejects.toThrow(/cannot be mocked/);
    await webmcp.unmockAll();
  });

  test("deduplicates CDP and page observations with differently ordered argument keys and replays order-independently", async ({ page, webmcp }) => {
    await page.goto("/");
    const now = Date.now();
    webmcp.record({ name: "add_to_cart", args: { quantity: 2, productId: 1 }, result: { total: 40 }, startedAt: now, durationMs: 5, via: "api" });
    webmcp.record({
      name: "add_to_cart",
      args: { productId: 1, quantity: 2 },
      result: { total: 40 },
      startedAt: now + 10,
      durationMs: 6,
      via: "agent",
      source: "cdp",
    });
    expect(webmcp.calls()).toHaveLength(1);
    expect(webmcp.calls()[0].via).toBe("api");

    await webmcp.replay(webmcp.calls(), { strict: true });
    expect(await webmcp.call("add_to_cart", { quantity: 2, productId: 1 })).toEqual({ total: 40 });
  });

  test("toMatchToolContract attaches diff at most once on mismatch", async ({ page, webmcp }, testInfo) => {
    const mode = testInfo.config.updateSnapshots;
    test.skip(mode === "all" || mode === "changed", "mutates stored contract");
    const snapName = `single-attach-${process.pid}-${Date.now()}.json`;
    const snapPath = testInfo.snapshotPath(snapName);
    const snapDir = dirname(snapPath);
    try {
      await page.goto("/");
      await expect(webmcp).toHaveTool("search_products");
      mkdirSync(snapDir, { recursive: true });
      writeFileSync(snapPath, serializeContract(await webmcp.contract()));
      await page.goto("/late.html");
      await expect(async () => {
        await expect.configure({ timeout: 450 })(webmcp).toMatchToolContract(snapName);
      }).rejects.toThrow(/Tool contract differs/);
      const contractAttachments = testInfo.attachments.filter((a) => a.name === ATTACHMENTS.contract);
      expect(contractAttachments).toHaveLength(1);
    } finally {
      rmSync(snapPath, { force: true });
      try {
        rmdirSync(snapDir);
      } catch {
        // Leave the directory intact if other snapshot files exist in it.
      }
    }
  });

  test("toHaveTool on NativeWebMCP rethrows non-TimeoutError failures", async () => {
    let calls = 0;
    const flaky = {
      tools: async () => {
        calls++;
        if (calls === 1) return [];
        const err = new Error("Target page, context or browser has been closed");
        err.name = "TargetClosedError";
        throw err;
      },
      callTool: async () => undefined,
    };
    await expect(expect.configure({ timeout: 500 })(flaky).toHaveTool("missing")).rejects.toThrow(/Target page/);
  });
});

test.describe("smoke and reporter hardening", () => {
  test("requestFilter ignores stateful /g regex lastIndex and runSmoke isolates watch errors", async () => {
    const filter = requestFilter([/\/track\//g])!;
    expect(filter({ method: "POST", url: "https://shop.test/track/a" })).toBe(true);
    expect(filter({ method: "POST", url: "https://shop.test/track/b" })).toBe(true);

    const tool: ToolSnapshot = {
      name: "ping",
      description: "Ping",
      inputSchema: { type: "object", properties: {} },
      annotations: { readOnlyHint: true },
      origin: "https://shop.test",
      frame: 0,
      source: "imperative",
    };
    let reads = 0;
    await expect(
      runSmoke(
        [tool],
        async () => ({ ok: true }),
        { kinds: ["valid-minimal"] },
        () => {
          reads++;
          if (reads > 1) throw new Error("page closed");
          return "https://shop.test/";
        },
      ),
    ).rejects.toThrow("page closed");

    const cappedTool: ToolSnapshot = {
      name: "bulk_lookup",
      description: "Look up many items.",
      inputSchema: { type: "object", properties: { ids: { type: "array", items: { type: "string" }, minItems: 1001 } }, required: ["ids"] },
      annotations: { readOnlyHint: true },
      origin: "https://shop.test",
      frame: 0,
      source: "imperative",
    };
    const cappedReport = await runSmoke([cappedTool], async () => ({ ok: true }), { kinds: ["valid-minimal"] });
    expect(cappedReport.runs).toEqual([]);
    expect(cappedReport.skipped).toEqual(["bulk_lookup"]);
    expect(cappedReport.noInputs).toEqual(["bulk_lookup"]);
    expect(cappedReport.excludedByTools).toBeUndefined();

    const mixedReport = await runSmoke([tool, cappedTool], async () => ({ ok: true }), { tools: ["bulk_lookup"], kinds: ["valid-minimal"] });
    expect(mixedReport.runs).toEqual([]);
    expect(mixedReport.skipped).toEqual(["ping", "bulk_lookup"]);
    expect(mixedReport.noInputs).toEqual(["bulk_lookup"]);
    expect(mixedReport.excludedByTools).toEqual(["ping"]);
  });

  test("reporter reads disk-backed attachment paths and deduplicates retried tests", () => {
    const dir = mkdtempSync(join(tmpdir(), "webmcp-report-hardening-"));
    const reporter = new Reporter({ outputDir: dir });
    reporter.onBegin({ rootDir: "/" } as never);
    const snapPath = join(dir, "snap.json");
    const callsPath1 = join(dir, "calls-1.json");
    const callsPath2 = join(dir, "calls-2.json");
    const tool = {
      name: "search",
      description: "Search products.",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
      origin: "http://localhost:4173",
      frame: 0,
      source: "imperative",
    };
    writeFileSync(snapPath, JSON.stringify([tool]));
    writeFileSync(callsPath1, JSON.stringify([{ name: "search", args: { q: "first-attempt" }, startedAt: 1, durationMs: 1, via: "fixture" }]));
    writeFileSync(callsPath2, JSON.stringify([{ name: "search", args: { q: "retry-attempt" }, startedAt: 2, durationMs: 1, via: "fixture" }]));

    // Simulate a retried test with the same test.id: only the final attempt should be counted.
    reporter.onTestEnd(
      { id: "test-1", title: "flaky" } as never,
      {
        attachments: [
          { name: ATTACHMENTS.toolSnapshots, contentType: "application/json", path: snapPath },
          { name: ATTACHMENTS.calls, contentType: "application/json", path: callsPath1 },
        ],
      } as never,
    );
    reporter.onTestEnd(
      { id: "test-1", title: "flaky" } as never,
      {
        attachments: [
          { name: ATTACHMENTS.toolSnapshots, contentType: "application/json", path: snapPath },
          { name: ATTACHMENTS.calls, contentType: "application/json", path: callsPath2 },
        ],
      } as never,
    );
    reporter.onEnd();
    const coverage = JSON.parse(readFileSync(join(dir, "coverage.json"), "utf8"));
    expect(coverage.tools[0]).toMatchObject({ name: "search", calls: 1 });
    const docs = readFileSync(join(dir, "TOOLS.md"), "utf8");
    expect(docs).toContain("retry-attempt");
    expect(docs).not.toContain("first-attempt");
  });

  test("runAgent preserves partial evidence from an over-budget AgentRunner without reporting status ok", async () => {
    const fakeWebmcp = { calls: () => [] } as never;
    const call = { name: "search", args: { q: "hat" }, startedAt: 1, durationMs: 5 };
    const runner = {
      async run() {
        await new Promise((r) => setTimeout(r, 80));
        return {
          status: "ok" as const,
          responses: ["late answer"],
          calls: [call],
          toolsOffered: ["search"],
        };
      },
    };
    const res = await runAgent(fakeWebmcp, runner, { prompts: ["Find hats"], timeoutMs: 30 });
    expect(res.status).toBe("timeout");
    expect(res.reason).toContain("30 ms");
    expect(res.responses).toEqual(["late answer"]);
    expect(res.calls).toEqual([call]);

    const lateError = await runAgent(
      fakeWebmcp,
      {
        async run() {
          await new Promise((r) => setTimeout(r, 80));
          return { status: "error" as const, reason: "late boom", responses: ["partial"], calls: [call], toolsOffered: ["search"] };
        },
      },
      { prompts: ["Find hats"], timeoutMs: 30 },
    );
    expect(lateError.status).toBe("timeout");
    expect(lateError.calls).toEqual([call]);

    const lateThrow = await runAgent(
      fakeWebmcp,
      {
        async run() {
          await new Promise((r) => setTimeout(r, 80));
          throw new Error("late rejection");
        },
      },
      { prompts: ["Find hats"], timeoutMs: 30 },
    );
    expect(lateThrow.status).toBe("timeout");
  });
});
