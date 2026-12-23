import { test, expect } from "@playwright/test";
import { CdpCollector, type CdpLikeSession } from "../src/cdp.js";
import { toolFromRegistry } from "../src/snapshot.js";
import type { RecordedCall } from "@swissspidy/webmcp-lint";

class FakeSession implements CdpLikeSession {
  handlers = new Map<string, Array<(p: any) => void>>();
  sent: Array<{ method: string; params?: Record<string, unknown> }> = [];
  supported = true;
  nextInvocation = 1;
  async send(method: string, params?: Record<string, unknown>) {
    this.sent.push({ method, params });
    if (method === "WebMCP.enable" && !this.supported) throw new Error("'WebMCP.enable' wasn't found");
    if (method === "Page.getFrameTree")
      return { frameTree: { frame: { id: "F1", url: "http://top/" }, childFrames: [{ frame: { id: "F2", url: "http://top/frame.html" } }] } };
    if (method === "WebMCP.invokeTool") return { invocationId: `inv-${this.nextInvocation++}` };
    return {};
  }
  on(event: string, handler: (p: any) => void) {
    this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler]);
  }
  emit(event: string, params: any) {
    for (const h of this.handlers.get(event) ?? []) h(params);
  }
}

test("enable() returns false when the domain is missing", async () => {
  const session = new FakeSession();
  session.supported = false;
  const collector = new CdpCollector(session);
  expect(await collector.enable()).toBe(false);
  expect(collector.enabled).toBe(false);
});

test("tracks registrations, frames and locations", async () => {
  const session = new FakeSession();
  const collector = new CdpCollector(session);
  expect(await collector.enable()).toBe(true);
  session.emit("WebMCP.toolsAdded", {
    tools: [
      {
        name: "search",
        description: "Search",
        inputSchema: { type: "object", properties: {} },
        annotations: { readOnly: true },
        frameId: "F1",
        stackTrace: { callFrames: [{ url: "http://top/app.js", lineNumber: 41, columnNumber: 4 }] },
      },
      { name: "subscribe", description: "Form", frameId: "F2", backendNodeId: 7, annotations: { autosubmit: true } },
    ],
  });
  expect(collector.list().map((t) => t.name)).toEqual(["search", "subscribe"]);
  expect(collector.find("search")?.location).toEqual({ url: "http://top/app.js", line: 42, column: 5 });
  expect(collector.frameUrl("F2")).toBe("http://top/frame.html");
  session.emit("WebMCP.toolsRemoved", { tools: [{ name: "subscribe", frameId: "F2" }] });
  expect(collector.list().map((t) => t.name)).toEqual(["search"]);
});

test("records external invocations as agent calls and own invocations as fixture calls", async () => {
  const calls: RecordedCall[] = [];
  const session = new FakeSession();
  const collector = new CdpCollector(session, { onCall: (c) => calls.push(c) });
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "search", description: "", frameId: "F1" }] });

  // Something else (Chrome's agent) invokes the tool.
  session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "ext-1", input: '{"query":"hat"}' });
  session.emit("WebMCP.toolResponded", { invocationId: "ext-1", status: "Completed", output: { products: [] } });

  // We invoke it through the collector. CDP delivers the invokeTool response
  // before the tool events, so let that response settle before emitting them.
  const pending = collector.invoke("search", { query: "shirt" });
  await new Promise((r) => setTimeout(r, 0));
  session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "inv-1", input: '{"query":"shirt"}' });
  session.emit("WebMCP.toolResponded", { invocationId: "inv-1", status: "Error", errorText: "boom" });
  const outcome = await pending;

  expect(outcome).toEqual({ ok: false, result: undefined, error: "boom" });
  expect(calls.map((c) => [c.name, c.via, c.source, c.args])).toEqual([
    ["search", "agent", "cdp", { query: "hat" }],
    ["search", "fixture", "cdp", { query: "shirt" }],
  ]);
  expect(calls[0].result).toEqual({ products: [] });
  expect(calls[1].error).toBe("boom");
  expect(session.sent.find((s) => s.method === "WebMCP.invokeTool")?.params).toEqual({ frameId: "F1", toolName: "search", input: { query: "shirt" } });
});

test("invoke() resolves when the tool events are dispatched before the command response settles", async () => {
  const calls: RecordedCall[] = [];
  const session = new FakeSession();
  // Deliver toolInvoked and toolResponded synchronously inside send(), before the
  // response promise resolves, as happens when Chrome writes them in one chunk.
  session.send = async function (method: string, params?: Record<string, unknown>) {
    this.sent.push({ method, params });
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", url: "http://top/" }, childFrames: [] } };
    if (method === "WebMCP.invokeTool") {
      const invocationId = `inv-${this.nextInvocation++}`;
      this.emit("WebMCP.toolInvoked", { toolName: params!.toolName, frameId: "F1", invocationId, input: JSON.stringify(params!.input) });
      this.emit("WebMCP.toolResponded", { invocationId, status: "Completed", output: { fast: true } });
      return { invocationId };
    }
    return {};
  };
  const collector = new CdpCollector(session, { onCall: (c) => calls.push(c) });
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "search", description: "", frameId: "F1" }] });

  const outcome = await collector.invoke("search", { query: "shirt" }, undefined, 500, "agent");
  expect(outcome).toEqual({ ok: true, result: { fast: true }, error: undefined });
  expect(calls.map((c) => [c.name, c.via, c.source])).toEqual([["search", "agent", "cdp"]]);
});

test("invoke() hands back an invocation another client started when the response names a different id", async () => {
  const calls: Array<[RecordedCall, boolean]> = [];
  const session = new FakeSession();
  session.send = async function (method: string, params?: Record<string, unknown>) {
    this.sent.push({ method, params });
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", url: "http://top/" }, childFrames: [] } };
    if (method === "WebMCP.invokeTool") {
      // Someone else's invocation of the same tool lands, start to finish, before our command's response.
      this.emit("WebMCP.toolInvoked", { toolName: params!.toolName, frameId: "F1", invocationId: "inv-theirs", input: '{"query":"hat"}' });
      this.emit("WebMCP.toolResponded", { invocationId: "inv-theirs", status: "Completed", output: { theirs: true } });
      return { invocationId: "inv-ours" };
    }
    return {};
  };
  const collector = new CdpCollector(session, { onCall: (c, meta) => calls.push([c, meta.ours]) });
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "search", description: "", frameId: "F1" }] });

  const pending = collector.invoke("search", { query: "shirt" }, undefined, 500);
  await new Promise((r) => setTimeout(r, 0));
  session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "inv-ours", input: '{"query":"shirt"}' });
  session.emit("WebMCP.toolResponded", { invocationId: "inv-ours", status: "Completed", output: { ours: true } });
  expect(await pending).toEqual({ ok: true, result: { ours: true }, error: undefined });
  expect(calls.map(([c, ours]) => [c.args, c.via, ours])).toEqual([
    [{ query: "hat" }, "agent", false],
    [{ query: "shirt" }, "fixture", true],
  ]);
});

test("an aborted signal cancels the invocation through the browser, and a Canceled response is recorded as such", async () => {
  const calls: RecordedCall[] = [];
  const session = new FakeSession();
  const collector = new CdpCollector(session, { onCall: (c) => calls.push(c) });
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "checkout", description: "", frameId: "F1" }] });

  const controller = new AbortController();
  const pending = collector.invoke("checkout", {}, undefined, undefined, "fixture", controller.signal);
  await new Promise((r) => setTimeout(r, 0));
  session.emit("WebMCP.toolInvoked", { toolName: "checkout", frameId: "F1", invocationId: "inv-1", input: "{}" });
  controller.abort();
  expect(session.sent.filter((s) => s.method === "WebMCP.cancelInvocation").map((s) => s.params)).toEqual([{ invocationId: "inv-1" }]);
  session.emit("WebMCP.toolResponded", { invocationId: "inv-1", status: "Canceled", errorText: "" });

  expect(await pending).toEqual({ ok: false, result: undefined, error: "Canceled", canceled: true });
  expect(calls).toMatchObject([{ name: "checkout", via: "fixture", canceled: true, error: "Canceled" }]);
});

test("invoke() handles a synchronous cancellation response when signal aborts before invokeTool settles", async () => {
  const calls: Array<[RecordedCall, boolean]> = [];
  const session = new FakeSession();
  const controller = new AbortController();
  session.send = async function (method: string, params?: Record<string, unknown>) {
    this.sent.push({ method, params });
    if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "F1", url: "http://top/" }, childFrames: [] } };
    if (method === "WebMCP.invokeTool") {
      const invocationId = `inv-${this.nextInvocation++}`;
      this.emit("WebMCP.toolInvoked", { toolName: params!.toolName, frameId: "F1", invocationId, input: JSON.stringify(params!.input) });
      controller.abort();
      return { invocationId };
    }
    if (method === "WebMCP.cancelInvocation") {
      this.emit("WebMCP.toolResponded", { invocationId: params!.invocationId, status: "Canceled", errorText: "" });
      return {};
    }
    return {};
  };
  const collector = new CdpCollector(session, { onCall: (c, meta) => calls.push([c, meta.ours]) });
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "checkout", description: "", frameId: "F1" }] });

  const outcome = await collector.invoke("checkout", {}, undefined, 500, "fixture", controller.signal);
  expect(outcome).toEqual({ ok: false, result: undefined, error: "Canceled", canceled: true });
  expect(calls).toHaveLength(1);
  expect(calls[0][1]).toBe(true);
  expect(calls[0][0]).toMatchObject({ name: "checkout", via: "fixture", canceled: true, error: "Canceled" });
});

test("cancelPending() cancels every pending invocation of a tool, whoever started it, and waits for one", async () => {
  const session = new FakeSession();
  const collector = new CdpCollector(session);
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "checkout", description: "", frameId: "F1" }] });

  expect(await collector.cancelPending("checkout", 50)).toBe(0);
  const waiting = collector.cancelPending("checkout", 1000);
  session.emit("WebMCP.toolInvoked", { toolName: "checkout", frameId: "F1", invocationId: "agent-1", input: "{}" });
  session.emit("WebMCP.toolInvoked", { toolName: "checkout", frameId: "F1", invocationId: "agent-2", input: "{}" });
  session.emit("WebMCP.toolInvoked", { toolName: "search", frameId: "F1", invocationId: "agent-3", input: "{}" });
  expect(await waiting).toBe(2);
  expect(session.sent.filter((s) => s.method === "WebMCP.cancelInvocation").map((s) => s.params?.invocationId)).toEqual(["agent-1", "agent-2"]);
});

test("a settled invocation is not canceled when its signal aborts later", async () => {
  const session = new FakeSession();
  const collector = new CdpCollector(session);
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "checkout", description: "", frameId: "F1" }] });

  const controller = new AbortController();
  const pending = collector.invoke("checkout", {}, undefined, undefined, "fixture", controller.signal);
  await new Promise((r) => setTimeout(r, 0));
  session.emit("WebMCP.toolInvoked", { toolName: "checkout", frameId: "F1", invocationId: "inv-1", input: "{}" });
  session.emit("WebMCP.toolResponded", { invocationId: "inv-1", status: "Completed", output: { ok: true } });
  expect((await pending).ok).toBe(true);

  controller.abort();
  expect(session.sent.filter((s) => s.method === "WebMCP.cancelInvocation")).toEqual([]);
});

test("a response-wait timeout cancels the invocation and detaches its abort listener", async () => {
  const calls: RecordedCall[] = [];
  const session = new FakeSession();
  const collector = new CdpCollector(session, { onCall: (c) => calls.push(c) });
  await collector.enable();
  session.emit("WebMCP.toolsAdded", { tools: [{ name: "slow", description: "", frameId: "F1" }] });

  const controller = new AbortController();
  const pending = collector.invoke("slow", {}, undefined, 50, "fixture", controller.signal);
  await new Promise((r) => setTimeout(r, 0));
  session.emit("WebMCP.toolInvoked", { toolName: "slow", frameId: "F1", invocationId: "inv-1", input: "{}" });

  await expect(pending).rejects.toThrow('Tool "slow" did not respond within 50 ms');
  const cancels = () => session.sent.filter((s) => s.method === "WebMCP.cancelInvocation").map((s) => s.params);
  expect(cancels()).toEqual([{ invocationId: "inv-1" }]);

  // Aborting after timeout must not send a second cancelInvocation, and a late response is ignored.
  controller.abort();
  expect(cancels()).toEqual([{ invocationId: "inv-1" }]);
  session.emit("WebMCP.toolResponded", { invocationId: "inv-1", status: "Canceled", errorText: "" });
  expect(calls).toEqual([]);
});

test("preserves outputSchema through CdpCollector and toolFromRegistry", async () => {
  const session = new FakeSession();
  const collector = new CdpCollector(session);
  await collector.enable();
  const outputSchema = { type: "object", required: ["id"], properties: { id: { type: "string" } } };
  session.emit("WebMCP.toolsAdded", {
    tools: [
      { name: "create_item", description: "Create item", inputSchema: { type: "object", properties: {} }, outputSchema, frameId: "F1" },
      { name: "ping", description: "Ping", frameId: "F1" },
    ],
  });
  const created = collector.find("create_item")!;
  expect(created.outputSchema).toEqual(outputSchema);
  expect(toolFromRegistry(created, "http://top").outputSchema).toEqual(outputSchema);

  const ping = collector.find("ping")!;
  expect(ping.outputSchema).toBeUndefined();
  expect("outputSchema" in toolFromRegistry(ping, "http://top")).toBe(false);
});
