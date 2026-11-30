import { test, expect } from "@playwright/test";
import { declarations, pageKey, QuickJSExecutor, runInSandbox, schemaToTs, ToolRegistry, unwrapResult } from "../src/index.js";
import { newQuickJSWASMModule, RELEASE_SYNC } from "quickjs-emscripten";
import { wrapUserCode } from "../src/sandbox.js";
import { FakeSession } from "./fake-session.js";

const tool = (name: string, frameId = "main", extra: object = {}) => ({ name, description: name, frameId, inputSchema: { type: "object" }, ...extra });

test.describe("registry", () => {
  test("drops a frame's tools when it navigates, since Chromium sends no toolsRemoved", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s);
    await r.start();
    s.emit("WebMCP.toolsAdded", { tools: [tool("search"), tool("ad_click", "child")] });
    expect(r.list().map((t) => t.name)).toEqual(["search", "ad_click"]);
    s.emit("Page.frameNavigated", { frame: { id: "main", url: "http://shop/cart" } });
    // The child frame belonged to the old document too.
    expect(r.list()).toEqual([]);
    expect(r.url()).toBe("http://shop/cart");
  });

  test("prefers the main frame's tool when names collide", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s);
    await r.start();
    s.emit("WebMCP.toolsAdded", { tools: [tool("search", "child"), tool("search", "main")] });
    expect(r.get("search")?.frameId).toBe("main");
  });

  test("ignores a removal for an older registration of the same name", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s);
    await r.start();
    s.emit("WebMCP.toolsAdded", { tools: [tool("t", "main", { toolId: "a" })] });
    s.emit("WebMCP.toolsAdded", { tools: [tool("t", "main", { toolId: "b" })] });
    s.emit("WebMCP.toolsRemoved", { tools: [{ name: "t", frameId: "main", toolId: "a" }] });
    expect(r.get("t")?.toolId).toBe("b");
    const call = r.invoke(r.get("t")!, {}, 1000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(s.sent.at(-1)).toMatchObject({ method: "WebMCP.invokeTool", params: { toolId: "b" } });
    s.emit("WebMCP.toolResponded", { invocationId: "inv-1", status: "Completed", output: 1 });
    expect(await call).toEqual({ status: "completed", output: 1 });
  });

  test("reports the placeholder answer after navigation as navigated", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s);
    await r.start();
    s.emit("WebMCP.toolsAdded", { tools: [tool("open")] });
    const call = r.invoke(r.get("open")!, {}, 1000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    s.emit("Page.frameNavigated", { frame: { id: "main", url: "http://shop/p/1" } });
    s.emit("WebMCP.toolResponded", { invocationId: "inv-1", status: "Completed", output: [] });
    expect(await call).toEqual({ status: "navigated", url: "http://shop/p/1" });
  });

  test("resolves as navigated when no answer follows a navigation", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s, { navigationGraceMs: 50 });
    await r.start();
    s.emit("WebMCP.toolsAdded", { tools: [tool("open")] });
    const call = r.invoke(r.get("open")!, {}, 5000);
    await new Promise((resolve) => setTimeout(resolve, 0));
    s.emit("Page.frameNavigated", { frame: { id: "main", url: "http://shop/p/2" } });
    expect(await call).toEqual({ status: "navigated", url: "http://shop/p/2" });
  });

  test("handles a response that arrives before the command reply", async () => {
    const s = new FakeSession();
    const original = s.send.bind(s);
    s.send = async (method, params) => {
      const res = (await original(method, params)) as { invocationId: string };
      if (method === "WebMCP.invokeTool") s.emit("WebMCP.toolResponded", { invocationId: res.invocationId, status: "Completed", output: "early" });
      return res;
    };
    const r = new ToolRegistry(s);
    await r.start();
    s.emit("WebMCP.toolsAdded", { tools: [tool("t")] });
    expect(await r.invoke(r.get("t")!, {}, 1000)).toEqual({ status: "completed", output: "early" });
  });

  test("waitForTool resolves on registration and times out otherwise", async () => {
    const s = new FakeSession();
    const r = new ToolRegistry(s);
    await r.start();
    const waiting = r.waitForTool("late", 1000);
    setTimeout(() => s.emit("WebMCP.toolsAdded", { tools: [tool("late")] }), 20);
    expect((await waiting)?.name).toBe("late");
    expect(await r.waitForTool("never", 30)).toBeUndefined();
  });
});

test.describe("declarations", () => {
  test("schemaToTs covers the common JSON Schema shapes", () => {
    expect(schemaToTs({ type: "string", enum: ["a", "b"] })).toBe('"a" | "b"');
    expect(schemaToTs({ type: ["string", "null"] })).toBe("string | null");
    expect(schemaToTs({ type: "array", items: { type: "integer" } })).toBe("number[]");
    expect(schemaToTs({ type: "array", items: { anyOf: [{ type: "string" }, { type: "number" }] } })).toBe("Array<string | number>");
    expect(schemaToTs({ type: "object", properties: {} })).toBe("{}");
    expect(schemaToTs({ type: "object" })).toBe("Record<string, unknown>");
    expect(schemaToTs({ type: "object", additionalProperties: { type: "number" } })).toBe("Record<string, number>");
    expect(schemaToTs({ type: "object", properties: { "a-b": { type: "string", description: "x */ y" } }, required: ["a-b"] })).toBe(
      '{\n  /** x *\\/ y */\n  "a-b": string;\n}',
    );
  });
});

test.describe("sandbox", () => {
  const noHost = async () => {
    throw new Error("no host");
  };

  test("accepts a function body or an async arrow function", async () => {
    expect(wrapUserCode("return 1", () => true)).toContain("return 1");
    expect(await runInSandbox("return 1 + 1", noHost)).toMatchObject({ ok: true, value: 2 });
    expect(await runInSandbox("async () => 'arrow'", noHost)).toMatchObject({ ok: true, value: "arrow" });
    expect(await runInSandbox("async function main() { return 3 }", noHost)).toMatchObject({ ok: true, value: 3 });
  });

  test("reports syntax errors and non-serializable results", async () => {
    expect(await runInSandbox("return {", noHost)).toMatchObject({ ok: false, error: { name: "SyntaxError" } });
    expect(await runInSandbox("const a = {}; a.a = a; return a;", noHost)).toMatchObject({ ok: false, error: { name: "TypeError" } });
  });

  test("enforces the memory limit, however the script allocates", async () => {
    // Each script keeps far more than 2 MB in pieces far smaller than 2 MB: QuickJS's own limit alone
    // lets these through, so this checks the WebAssembly memory cap.
    const scripts = [
      "const a = []; for (let i = 0; i < 2000; i++) a.push(new Float64Array(1e4)); return a.length;",
      "const a = []; for (let i = 0; i < 2000; i++) a.push(new Array(1e4).fill(1)); return a.length;",
      "const a = []; for (let i = 0; i < 2000; i++) a.push('x'.repeat(8e4) + i); return a.length;",
      "const a = []; for (;;) a.push(new Array(1e4).fill(1));",
    ];
    for (const code of scripts) {
      const started = Date.now();
      const r = await runInSandbox(code, noHost, "", { memoryLimitBytes: 2 * 1024 * 1024 });
      expect(r, code).toMatchObject({ ok: false, error: { message: "out of memory" } });
      // Stopped by the limit, not by running into the CPU-slice limit.
      expect(Date.now() - started, code).toBeLessThan(3000);
    }
    // A script that runs out of memory leaves nothing behind for the next one.
    expect(await runInSandbox("return [1, 2, 3].map((x) => x * 2);", noHost, "", { memoryLimitBytes: 2 * 1024 * 1024 })).toMatchObject({
      ok: true,
      value: [2, 4, 6],
    });
  });

  test("rejects an invalid memory limit and caps a huge one at what the QuickJS build allows", async () => {
    for (const memoryLimitBytes of [-1, Number.NaN]) {
      expect(await runInSandbox("return 1", noHost, "", { memoryLimitBytes })).toMatchObject({
        ok: false,
        error: { name: "RangeError", message: expect.stringContaining("memoryLimitBytes must be a number of bytes") },
      });
    }
    for (const memoryLimitBytes of [8 * 2 ** 30, Number.POSITIVE_INFINITY]) {
      expect(await runInSandbox("return 1", noHost, "", { memoryLimitBytes })).toMatchObject({ ok: true, value: 1 });
    }
  });

  test("a script can allocate up to its memory limit", async () => {
    const r = await runInSandbox("const a = []; for (let i = 0; i < 100; i++) a.push(new Float64Array(1e4)); return a.length;", noHost, "", {
      memoryLimitBytes: 16 * 1024 * 1024,
    });
    expect(r).toMatchObject({ ok: true, value: 100 });
  });

  test("unwrapResult parses MCP-style text content and structuredContent", () => {
    expect(unwrapResult({ content: [{ type: "text", text: '{"a":1}' }] })).toEqual({ a: 1 });
    expect(unwrapResult({ content: [{ type: "text", text: "plain" }] })).toBe("plain");
    expect(unwrapResult({ structuredContent: { b: 2 }, content: [] })).toEqual({ b: 2 });
    expect(unwrapResult('{"c":3}')).toEqual({ c: 3 });
    expect(unwrapResult([1, 2])).toEqual([1, 2]);
  });
});

test.describe("QuickJSExecutor (Cloudflare codemode executor contract)", () => {
  test("exposes a function record as codemode.*", async () => {
    const ex = new QuickJSExecutor();
    const r = await ex.execute("async () => { console.warn('w'); return await codemode.add({ a: 2, b: 40 }); }", {
      add: async (args: any) => args.a + args.b,
    });
    expect(r).toEqual({ result: 42, logs: ["[warn] w"] });
  });

  test("exposes providers as namespaces, with multiple arguments and preludes", async () => {
    const ex = new QuickJSExecutor();
    const r = await ex.execute("async () => [await math.mul(6, 7), await math.square(3)]", [
      { name: "math", fns: { mul: async (a, b) => (a as number) * (b as number) }, prelude: "math.square = async (x) => math.mul(x, x);" },
    ]);
    expect(r).toEqual({ result: [42, 9], logs: [] });
  });

  test("returns errors as messages and never throws", async () => {
    const ex = new QuickJSExecutor({ cpuSliceMs: 100 });
    expect(await ex.execute("async () => codemode.nope()", {})).toMatchObject({ result: undefined, error: 'Tool "nope" not found' });
    expect(await ex.execute("async () => { while (true) {} }", {})).toMatchObject({ error: expect.stringContaining("without yielding") });
    expect(await ex.execute("async () =>", {})).toMatchObject({ error: expect.any(String) });
    expect(await ex.execute("async () => 1", [{ name: "not valid", fns: {} }])).toMatchObject({ error: expect.stringContaining("not a valid identifier") });
  });

  test("runs on the QuickJS module it is given", async () => {
    let loads = 0;
    const quickjs = () => {
      loads++;
      return newQuickJSWASMModule(RELEASE_SYNC);
    };
    const executor = new QuickJSExecutor({ quickjs });
    expect(await executor.execute("return 6 * 7", {})).toEqual({ result: 42, logs: [] });
    expect(loads).toBe(1);
    const failing = new QuickJSExecutor({ quickjs: Promise.reject(new Error("no wasm here")) });
    expect(await failing.execute("return 1", {})).toEqual({ result: undefined, error: "QuickJS could not be loaded: no wasm here", logs: [] });
  });

  test("wrapUserCode only calls code as a function when the check says it is one expression", () => {
    const helper = "async function helper() { return 1; }\nreturn await helper();";
    expect(wrapUserCode(helper, () => false)).toBe(`(async () => {\n${helper}\n})()`);
    expect(wrapUserCode("async () => 1", () => true)).toBe("(async () => {\nreturn await (async () => 1)();\n})()");
    // Code that does not even look like a function is never handed to the check.
    expect(
      wrapUserCode("return 1", () => {
        throw new Error("not asked");
      }),
    ).toBe("(async () => {\nreturn 1\n})()");
  });

  test("a body that starts with an async helper is still a body", async () => {
    const r = await new QuickJSExecutor().execute("async function helper() { return 1; }\nreturn await helper();", {});
    expect(r).toMatchObject({ result: 1 });
    expect(await new QuickJSExecutor().execute("async () => 1; return 2;", {})).toMatchObject({ result: 2 });
  });

  test("strips a Markdown code fence", async () => {
    expect(await new QuickJSExecutor().execute("```js\nreturn 5;\n```", {})).toMatchObject({ result: 5 });
  });
});

test.describe("declarations, more shapes", () => {
  test("schemaToTs: const, allOf, booleans, unknown types and docs", () => {
    expect(schemaToTs({ const: "x" })).toBe('"x"');
    expect(schemaToTs({ allOf: [{ type: "object", properties: { a: { type: "boolean" } } }, { type: "object" }] })).toBe(
      "{\n  a?: boolean;\n} & Record<string, unknown>",
    );
    expect(schemaToTs({ type: "null" })).toBe("null");
    expect(schemaToTs({ type: "date" })).toBe("unknown");
    expect(schemaToTs(undefined)).toBe("unknown");
    expect(schemaToTs({})).toBe("unknown");
    expect(schemaToTs({ type: "object", properties: {}, additionalProperties: false })).toBe("{}");
    expect(schemaToTs({ type: "object", properties: { n: { type: "integer", description: "Count", default: 1, minimum: 0, format: "int32" } } })).toBe(
      "{\n  /**\n   * Count\n   * @default 1\n   * @minimum 0\n   * @format int32\n   */\n  n?: number;\n}",
    );
    expect(schemaToTs({ type: "object", properties: { a: { type: "string" } }, additionalProperties: { type: "number" } })).toBe(
      "{\n  a?: string;\n  [key: string]: number;\n}",
    );
  });

  test("declarations(): hints, odd names, duplicates and missing schemas", () => {
    const text = declarations(
      [
        { name: "pay-now", description: "Pay.", frameId: "f", annotations: { consequential: true, untrustedContent: true } },
        { name: "pay-now", description: "Duplicate in another frame.", frameId: "g" },
        { name: "quiet", description: "", frameId: "f", outputSchema: { type: "boolean" } },
      ],
      { url: "http://x/", toolWaitMs: 100 },
    );
    expect(text).toContain('"pay-now"(args?: {}): Promise<unknown>;');
    expect(text).toContain("(consequential: may need approval)");
    expect(text).toContain("(returns untrusted content)");
    expect(text).not.toContain("Duplicate in another frame.");
    expect(text).toContain("  quiet(args?: {}): Promise<boolean>;");
    expect(declarations([], { url: "", toolWaitMs: 1 })).toContain("declare const tools: {\n  /** Tools the next page");
  });
});

test.describe("sandbox, more limits", () => {
  const noHost = async () => null;

  test("caps console output", async () => {
    const r = await runInSandbox(`console.log("x".repeat(5000)); for (let i = 0; i < 600; i++) console.log(i);`, noHost);
    expect(r.logs[0].text).toMatch(/^x{4000}… \(1000 more characters\)$/);
    expect(r.logs).toHaveLength(501);
    expect(r.logs.at(-1)).toEqual({ level: "warn", text: "[further console output dropped]" });
  });

  test("console formats errors and values", async () => {
    const r = await runInSandbox(`const c = {}; c.c = c; console.info(new TypeError("t"), undefined, c); console.debug(1);`, noHost);
    expect(r.logs).toEqual([
      { level: "info", text: "TypeError: t undefined [object Object]" },
      { level: "debug", text: "1" },
    ]);
  });

  test("host errors keep their name and properties; non-Error throws become messages", async () => {
    const host = async (op: string) => {
      if (op === "a") throw Object.assign(new RangeError("too big"), { limit: 3 });
      throw "plain";
    };
    const r = await runInSandbox(
      `const out = [];
       try { await __rpc("a"); } catch (e) { out.push([e.name, e.message, e.limit]); }
       try { await __rpc("b"); } catch (e) { out.push([e.name, e.message]); }
       return out;`,
      host,
    );
    expect(r).toMatchObject({
      ok: true,
      value: [
        ["RangeError", "too big", 3],
        ["Error", "plain"],
      ],
    });
  });

  test("a host result that cannot be serialized becomes an error in the script", async () => {
    const r = await runInSandbox(`try { await __rpc("x"); } catch (e) { return e.message; }`, async () => 10n as unknown);
    expect(r).toMatchObject({ ok: true, value: expect.stringContaining("could not be serialized") });
  });

  test("a broken provider prelude is reported", async () => {
    const r = await new QuickJSExecutor().execute("async () => 1", [{ name: "p", fns: {}, prelude: "this is not js" }]);
    expect(r.error).toContain("Sandbox prelude failed");
  });

  test("wall-clock deadline interrupts computation too", async () => {
    const r = await runInSandbox(`await __rpc("wait"); for (;;) {}`, () => new Promise((resolve) => setTimeout(resolve, 50)), "", {
      timeoutMs: 100,
      cpuSliceMs: 10_000,
    });
    expect(r).toMatchObject({ ok: false, error: { name: "TimeoutError", message: "Script did not finish within 100 ms" } });
  });
});

test("compact declarations hold only the page URL and the tools", () => {
  const tools = [{ name: "add_to_cart", description: "Add it.", frameId: "f", inputSchema: { type: "object", properties: { quantity: { type: "integer" } } } }];
  const full = declarations(tools, { url: "http://shop/product", toolWaitMs: 5000 });
  const compact = declarations(tools, { url: "http://shop/product", toolWaitMs: 5000, compact: true });
  expect(compact).toBe(
    "// Page: http://shop/product\ndeclare const tools: {\n  /** Add it. */\n  add_to_cart(args?: {\n    quantity?: number;\n  }): Promise<unknown>;\n  [name: string]: (args?: Record<string, unknown>) => Promise<unknown>;\n};\n",
  );
  expect(full).toContain("declare const browser");
  expect(compact.length).toBeLessThan(full.length / 3);
});

test("pageKey keeps origin, path and hash route, not the query", () => {
  expect(pageKey("https://shop.test/product?id=2")).toBe("https://shop.test/product");
  expect(pageKey("https://shop.test/app/#/search?q=Tokyo")).toBe("https://shop.test/app/#/search");
  expect(pageKey("https://shop.test/doc#section")).toBe("https://shop.test/doc");
  expect(pageKey("not a url")).toBe("not a url");
});

test("declarations list known pages after the API", () => {
  const text = declarations([], {
    url: "http://shop/",
    toolWaitMs: 1,
    knownPages: [
      {
        page: "http://shop/product",
        url: "http://shop/product?id=2",
        tools: [{ name: "add_to_cart", description: "Add it.", annotations: { consequential: true } }],
        via: [{ tool: "open_product", from: "http://shop/" }],
      },
    ],
  });
  expect(text).toContain(
    '  /**\n   * Seen at http://shop/product?id=2\n   * Reached by tools.open_product() on http://shop/\n   */\n  "http://shop/product": {\n    /**\n     * Add it.\n     * (consequential: may need approval)\n     */\n    add_to_cart(args?: {}): Promise<unknown>;\n  };',
  );
  expect(declarations([], { url: "http://shop/", toolWaitMs: 1, knownPages: [] })).not.toContain("KnownPages");
});
