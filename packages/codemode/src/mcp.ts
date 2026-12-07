/**
 * A minimal MCP server (newline-delimited JSON-RPC over stdio) with two tools:
 * `webmcp_api` returns the current sandbox declarations, `webmcp_execute`
 * runs a script. Hand-rolled to keep the package free of SDK dependencies.
 */
import { formatResult, RESULT_LIMIT, type CodeMode } from "./codemode.js";
import { toolDefinitions as definitionsOf } from "./declarations.js";

const SERVER_INFO = { name: "webmcp-codemode", version: "0.0.0" };
// 2025-03-26 is left out: it requires JSON-RPC batch support, which this server does not have.
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2024-11-05"];

/**
 * The two tools, as MCP tool definitions (`name`, `description`, `inputSchema`, `annotations`).
 * Reuse them to offer code mode through another tool-calling API.
 */
export const TOOL_DEFINITIONS = [
  {
    name: "webmcp_api",
    description:
      "TypeScript declarations for the tools the current page exposes through WebMCP, plus browser helpers. Read this before writing a script for webmcp_execute.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true },
  },
  {
    name: "webmcp_execute",
    description: [
      "Run JavaScript in a sandbox that can call the current page's WebMCP tools. Use it to chain several tool calls in one step instead of calling tools one at a time.",
      "Write an async function body (use await, return the value you want back) or `async () => { ... }`.",
      "Available globals: `tools.<name>(args)` calls a page tool, `browser.goto/back/reload/url/tools/waitForTool/sleep`, `console.log`. There is no DOM, network or file access.",
      "Tool calls survive navigation: after a tool or browser.goto() loads another page, calling a tool that page registers waits for it to appear. When you know the next page's tools, because it is listed under KnownPages, keep going in the same script and call them directly, without browser.tools(), waitForTool or sleep first. When you do not, end the script after the navigation: the response lists the new page's tools.",
      `Do the work in the script: filter, aggregate and compute there, and return only what you need. Results longer than ${RESULT_LIMIT.toLocaleString("en-US")} characters are cut off, so do not return raw tool output to read it yourself.`,
      "The response lists every tool call, console output, and, when the page's tools changed, the updated `tools` declaration.",
    ].join("\n"),
    inputSchema: {
      type: "object",
      properties: { code: { type: "string", description: "JavaScript to run" } },
      required: ["code"],
      additionalProperties: false,
    },
  },
] as const;

/**
 * The two tools with the page's current API appended to `webmcp_execute`'s description, so a model
 * can write its first script without calling `webmcp_api` first. Pass `codeMode.declarations()`.
 */
export function toolDefinitions(declarations: string) {
  const [api, execute] = TOOL_DEFINITIONS;
  return [
    api,
    { ...execute, description: `${execute.description}\n\nThe current page's API (webmcp_api returns it again after navigation):\n\n${declarations}` },
  ] as const;
}

/** The parts of a Node readable stream the server reads from (`process.stdin` by default). */
export interface McpInput {
  on(event: "data", listener: (chunk: string | Uint8Array) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
}

/** The part of a Node writable stream the server writes to (`process.stdout` by default). */
export interface McpOutput {
  write(chunk: string): unknown;
}

export interface McpServerOptions {
  input?: McpInput;
  output?: McpOutput;
  /** Reported in serverInfo. */
  version?: string;
}

/** Serve `codeMode` over stdio (or the given streams). Resolves when the input ends. */
export function createMcpServer(codeMode: CodeMode, options: McpServerOptions = {}): Promise<void> {
  // Resolved here rather than imported, so the package loads where there is no `process` (in a browser).
  const input = options.input ?? (globalThis as any).process.stdin;
  const output = options.output ?? (globalThis as any).process.stdout;
  const useWriteCallback = !options.output;
  let outputClosed = false;
  const outEvents = output as {
    on?: (e: string, l: () => void) => void;
    off?: (e: string, l: () => void) => void;
    destroyed?: boolean;
    writableEnded?: boolean;
  };
  const pendingWrites = new Set<Promise<void>>();
  const pendingWriteResolvers = new Set<() => void>();
  const onOutputClosed = () => {
    outputClosed = true;
    for (const done of [...pendingWriteResolvers]) done();
  };
  outEvents.on?.("error", onOutputClosed);
  outEvents.on?.("close", onOutputClosed);
  const send = (msg: unknown) => {
    if (outputClosed || outEvents.destroyed || outEvents.writableEnded) {
      outputClosed = true;
      return;
    }
    const line = JSON.stringify(msg) + "\n";
    let done: (() => void) | undefined;
    try {
      if (useWriteCallback) {
        const wp: Promise<void> = new Promise<void>((res) => {
          const finish = () => {
            pendingWriteResolvers.delete(finish);
            res();
          };
          done = finish;
          pendingWriteResolvers.add(finish);
        }).finally(() => pendingWrites.delete(wp));
        pendingWrites.add(wp);
        (output.write as (chunk: string, cb: (err?: Error | null) => void) => unknown)(line, (err) => {
          if (err) outputClosed = true;
          done?.();
        });
      } else {
        output.write(line);
      }
    } catch {
      outputClosed = true;
      done?.();
    }
  };
  const inflight = new Set<Promise<unknown>>();
  // The API the client last listed. The description of webmcp_execute embeds it, so when a tool is
  // added, removed or redefined the client is told to list the tools again.
  const toolNames = () => JSON.stringify([...definitionsOf(codeMode.registry.list())].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  let listed: string | undefined;
  const offChange = codeMode.registry.onChange(() => {
    if (listed !== undefined && listed !== toolNames()) {
      listed = undefined;
      send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
    }
  });

  const handle = async (msg: any): Promise<unknown> => {
    switch (msg.method) {
      case "initialize": {
        const requested = msg.params?.protocolVersion;
        return {
          protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: true } },
          serverInfo: { ...SERVER_INFO, ...(options.version ? { version: options.version } : {}) },
          instructions:
            "webmcp_execute runs a script against the page's WebMCP tools; its description holds the page's current API, and webmcp_api returns it again.",
        };
      }
      case "ping":
        return {};
      case "tools/list":
        await codeMode.registry.settle();
        listed = toolNames();
        return { tools: toolDefinitions(codeMode.declarations()) };
      case "tools/call": {
        const name = msg.params?.name;
        const args = msg.params?.arguments ?? {};
        if (name === "webmcp_api") {
          await codeMode.registry.settle();
          return { content: [{ type: "text", text: codeMode.declarations() }] };
        }
        if (name === "webmcp_execute") {
          if (typeof args.code !== "string") return { content: [{ type: "text", text: "`code` must be a string" }], isError: true };
          const result = await codeMode.execute(args.code);
          return {
            content: [{ type: "text", text: formatResult(result, { declarations: codeMode.declarations({ compact: true }) }) }],
            isError: !result.ok,
          };
        }
        throw Object.assign(new Error(`Unknown tool: ${name}`), { code: -32602 });
      }
      default:
        throw Object.assign(new Error(`Method not found: ${msg.method}`), { code: -32601 });
    }
  };

  const onLine = (line: string) => {
    if (!line.trim()) return;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
      const id = msg && typeof msg === "object" && !Array.isArray(msg) && (typeof msg.id === "string" || typeof msg.id === "number") ? msg.id : null;
      send({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } });
      return;
    }
    // Notifications (no id) need no answer.
    if (msg.id === undefined || msg.id === null) return;
    const p: Promise<unknown> = handle(msg)
      .then(
        (result) => send({ jsonrpc: "2.0", id: msg.id, result }),
        (err) => send({ jsonrpc: "2.0", id: msg.id, error: { code: err?.code ?? -32603, message: String(err?.message ?? err) } }),
      )
      .finally(() => inflight.delete(p));
    inflight.add(p);
  };

  // Newline-delimited messages, split by hand instead of with node:readline so that this module
  // (and the package entry point) imports no Node built-ins.
  const decoder = new TextDecoder();
  let buffered = "";
  const flushLines = () => {
    for (let i = buffered.indexOf("\n"); i >= 0; i = buffered.indexOf("\n")) {
      const line = buffered.slice(0, i);
      buffered = buffered.slice(i + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  };
  input.on("data", (chunk: string | Uint8Array) => {
    buffered += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
    flushLines();
  });

  return new Promise((resolve) => {
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      buffered += decoder.decode();
      flushLines();
      if (buffered) onLine(buffered.endsWith("\r") ? buffered.slice(0, -1) : buffered);
      buffered = "";
      offChange();
      void (async () => {
        while (inflight.size) await Promise.allSettled([...inflight]);
        if (pendingWrites.size) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([Promise.allSettled([...pendingWrites]), new Promise<void>((r) => (timer = setTimeout(r, 500)))]);
          clearTimeout(timer);
        }
        if (!useWriteCallback && outEvents.off) await new Promise((r) => setTimeout(r, 0));
        outEvents.off?.("close", onOutputClosed);
        if (pendingWrites.size) {
          void Promise.allSettled([...pendingWrites]).finally(() => outEvents.off?.("error", onOutputClosed));
        } else {
          outEvents.off?.("error", onOutputClosed);
        }
        resolve();
      })();
    };
    input.on("end", close);
    input.on("close", close);
  });
}
