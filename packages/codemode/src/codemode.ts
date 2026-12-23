import { declarations, pageKey, toolDefinitions, type KnownPage } from "./declarations.js";
import { ToolRegistry, type CdpLikeSession, type InvokeOutcome, type ToolInfo } from "./registry.js";
import { QuickJSExecutor, type DetailedExecutor, type Executor, type ResolvedProvider, type ToolFn } from "./executor.js";
import type { LogEntry, SandboxError, SandboxOptions, SandboxResult } from "./sandbox.js";
import { sessionFor, type PageLike } from "./session.js";
import { isToolSource, type ToolSource } from "./source.js";

export interface ToolCallRequest {
  name: string;
  args: Record<string, unknown>;
  tool: ToolInfo;
  url: string;
  /**
   * Aborted when the script that made the call ends (finished, failed or timed out). Pass it to a
   * prompt or request so an unanswered approval does not outlive its script.
   */
  signal: AbortSignal;
}

export interface CodeModeOptions extends SandboxOptions {
  /** How long a call waits for its tool to be registered, e.g. right after a navigation. */
  toolWaitMs?: number;
  /** How long one tool call may run. */
  toolTimeoutMs?: number;
  /** Maximum tool calls per script. */
  maxCalls?: number;
  /**
   * Approve or deny each tool call. Return true to allow, false or a string (the reason) to deny.
   * By default every call is allowed.
   *
   * The approval is for one registration (`request.tool`). With registration ids (Chrome 159+) the
   * browser refuses a call to a registration that has been replaced, and the replacement is asked
   * about again. Without them (Chrome 158 and earlier) calls are routed by name: a replacement seen
   * before the call is sent is asked about again, but one registered in the moment between that
   * check and the browser running the call runs under this approval. Treat approval as best-effort
   * there.
   */
  onToolCall?: (request: ToolCallRequest) => boolean | string | Promise<boolean | string>;
  /**
   * Approve the URL a `browser.goto()` call requests. Only http(s) URLs are ever allowed; this narrows
   * that further. Where a redirect lands, and navigations that page tools trigger, are not checked.
   */
  canNavigate?: (url: URL) => boolean;
  /** Unwrap `{ content: [{ type: "text", text }] }` results and parse JSON text. Default true. */
  unwrapResults?: boolean;
  /** Passed to the registry: how long to wait for a response once a tool's document navigated away. */
  navigationGraceMs?: number;
  /**
   * Passed to the registry: after a navigation, how long to wait for a page that has no tools yet to
   * register its first one before reporting its tool list (in `browser.tools()`, the result, and the
   * API). Default 2000.
   */
  firstToolWaitMs?: number;
  /**
   * Run scripts with another `@cloudflare/codemode`-compatible executor instead of the built-in
   * QuickJS one, such as `SandboxedFrameExecutor`. The sandbox limits above are up to that executor.
   * Executors without a `run()` method (see `DetailedExecutor`) report errors as plain messages, so
   * error names (for example ToolUnavailableError) and extra properties do not reach the script.
   */
  executor?: Executor;
  /**
   * Pages seen in an earlier session, as `knownPages()` returned them. Code mode remembers every page
   * it sees and lists the others in `declarations()`, so a script can call a page's tools right after
   * navigating there instead of ending to look at them first. Persist `knownPages()` to carry that
   * across sessions.
   */
  knownPages?: KnownPage[];
  /** How many other pages `declarations()` lists, most recently seen first. Default 20; 0 lists none. */
  maxKnownPages?: number;
}

export interface CallRecord {
  name: string;
  args: Record<string, unknown>;
  url: string;
  startedAt: number;
  durationMs: number;
  /** `pending`: the script ended (finished, failed or timed out) before the call settled. */
  outcome: "pending" | "completed" | "navigated" | "error" | "canceled" | "denied" | "unavailable";
  /**
   * Whether the call was sent to the page. A call can end without that: denied, unavailable, or still
   * waiting for its tool (outcome `pending`) when the script ended.
   */
  invoked?: boolean;
  /**
   * The order in which calls were sent to the page, counted per CodeMode instance. Concurrent calls
   * are recorded in the order the script made them, which can differ when one waits for its tool.
   */
  dispatch?: number;
  result?: unknown;
  error?: string;
}

export interface ExecuteResult {
  ok: boolean;
  /** The script's return value. */
  result?: unknown;
  error?: SandboxError;
  logs: LogEntry[];
  calls: CallRecord[];
  url: { before: string; after: string };
  /** `changed`: tools on both lists whose description, schemas or annotations differ. */
  tools: { before: string[]; after: string[]; added: string[]; removed: string[]; changed: string[] };
  durationMs: number;
}

function hostError(name: string, message: string, data?: Record<string, unknown>): Error {
  const e = new Error(message);
  e.name = name;
  if (data) Object.assign(e, data);
  return e;
}

/** Turn MCP-style results into plain values: structuredContent, or JSON in a single text item. */
export function unwrapResult(output: unknown, options?: { parsed?: boolean }): unknown {
  let value = output;
  if (typeof value === "string") {
    if (options?.parsed) return value;
    try {
      value = JSON.parse(value);
    } catch {
      return value;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const v = value as Record<string, unknown>;
    if (v.structuredContent !== undefined) return v.structuredContent;
    if (Array.isArray(v.content)) {
      const texts = v.content.filter((c: any) => c?.type === "text").map((c: any) => String(c.text));
      if (texts.length === v.content.length && texts.length) {
        const text = texts.join("\n");
        try {
          return JSON.parse(text);
        } catch {
          return text;
        }
      }
    }
  }
  return value;
}

export class CodeMode {
  private queue: Promise<unknown> = Promise.resolve();
  private dispatched = 0;
  /** Pages seen, by key, least recently seen first. */
  private readonly pages = new Map<string, KnownPage>();
  /** The last tool call that navigated: the page it ran on and, when known, the page it went to. */
  private lastNavigation?: { tool: string; from: string; to?: string };

  private constructor(
    /** Where the page's tools come from: a `ToolRegistry` over CDP, or the `ToolSource` passed to `create()`. */
    readonly registry: ToolSource,
    private readonly options: CodeModeOptions,
    private readonly ownedRegistry = false,
    private readonly ownedSession?: CdpLikeSession,
  ) {
    for (const p of options.knownPages ?? []) this.pages.set(p.page, structuredClone(p));
    this.remember();
  }

  /**
   * Attach to a Playwright page, a Puppeteer page, any CDP session with `send` and `on`, or a
   * `ToolSource` such as `chromeTabSource()`. The CDP-related options (`navigationGraceMs`,
   * `firstToolWaitMs`) only apply to CDP targets; a `ToolSource` takes its own.
   */
  static async create(target: PageLike | CdpLikeSession | ToolSource, options: CodeModeOptions = {}): Promise<CodeMode> {
    let registry: ToolSource;
    let ownedRegistry = false;
    let ownedSession: CdpLikeSession | undefined;
    if (isToolSource(target)) {
      registry = target;
    } else {
      const passedSession = typeof (target as CdpLikeSession).send === "function" && typeof (target as CdpLikeSession).on === "function";
      const session = await sessionFor(target);
      if (!passedSession) ownedSession = session;
      registry = new ToolRegistry(session, { navigationGraceMs: options.navigationGraceMs, firstToolWaitMs: options.firstToolWaitMs });
      ownedRegistry = true;
    }
    try {
      await registry.start?.();
      await registry.settle();
    } catch (err) {
      if (ownedRegistry) await registry.dispose?.();
      await ownedSession?.detach?.().catch(() => {});
      throw err;
    }
    return new CodeMode(registry, options, ownedRegistry, ownedSession);
  }

  /** Release resources owned by this CodeMode instance (registry listeners and any CDP session opened by `create()`). */
  async dispose(): Promise<void> {
    if (this.ownedRegistry) await this.registry.dispose?.();
    await this.ownedSession?.detach?.().catch(() => {});
  }

  get toolWaitMs() {
    return this.options.toolWaitMs ?? 5000;
  }

  /**
   * TypeScript declarations of the sandbox API for the tools registered right now. `compact` leaves
   * out everything that does not depend on the page (the notes, `codemode` and `browser`), for
   * updates to an API the model has already seen.
   */
  declarations(options: { compact?: boolean } = {}): string {
    const current = pageKey(this.registry.url());
    const max = this.options.maxKnownPages ?? 20;
    const others = [...this.pages.values()].filter((p) => p.page !== current);
    const knownPages = max > 0 ? others.slice(-max).reverse() : [];
    return declarations(this.registry.list(), { url: this.registry.url(), toolWaitMs: this.toolWaitMs, compact: options.compact, knownPages });
  }

  /** Every page seen so far (and those passed as `knownPages`), least recently seen first. */
  knownPages(): KnownPage[] {
    return structuredClone([...this.pages.values()]);
  }

  /** Records the current page (once it has settled) before browser.goto/back/reload leaves it. */
  private async rememberBeforeLeaving(signal: AbortSignal, operation: string): Promise<void> {
    await this.registry.settle();
    this.remember();
    // Explicit browser navigation supersedes any unconsumed tool-navigation route.
    this.lastNavigation = undefined;
    // The script may have ended while the page settled; a navigation must not outlive it.
    if (signal.aborted) throw hostError("NavigationCanceledError", `browser.${operation}() was not started: the script ended`);
  }

  /** Record the current page's tools, and the call that led here. */
  private remember(): void {
    const url = this.registry.url();
    const tools = this.registry.list();
    if (!url || !tools.length) return;
    const key = pageKey(url);
    const known = this.pages.get(key);
    const via = known?.via ?? [];
    const nav = this.lastNavigation;
    // Consumed by the page it led to (or, if that is not known, by the next other page), so that a
    // later, unrelated page does not inherit it. A navigation within one page key adds no route.
    if (nav && (nav.to ? nav.to === key : nav.from !== key)) {
      if (nav.from !== key && !via.some((v) => v.tool === nav.tool && v.from === nav.from)) via.push({ tool: nav.tool, from: nav.from });
      this.lastNavigation = undefined;
    }
    const pageToolsByName = new Map<string, KnownPage["tools"][number]>();
    for (const t of tools) {
      if (pageToolsByName.has(t.name)) continue;
      pageToolsByName.set(t.name, {
        name: t.name,
        description: t.description,
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
        ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
      });
    }
    // Merged with the tools seen there before: a page's tools can depend on its state (one appears
    // once another has been used), and the next visit may need any of them. Newer definitions win.
    const merged: KnownPage["tools"] = [];
    const included = new Set<string>();
    for (const prev of known?.tools ?? []) {
      const updated = pageToolsByName.get(prev.name) ?? prev;
      merged.push(updated);
      included.add(prev.name);
    }
    for (const [name, tool] of pageToolsByName) {
      if (!included.has(name)) merged.push(tool);
    }
    this.pages.delete(key);
    this.pages.set(key, { page: key, url, tools: merged, via });
    // Cap remembered pages (LRU eviction) so long browsing sessions do not grow unboundedly.
    const maxStored = Math.max((this.options.maxKnownPages ?? 20) + 10, 50);
    while (this.pages.size > maxStored) this.pages.delete(this.pages.keys().next().value!);
  }

  /** Run a script. Scripts run one at a time per page. */
  execute(code: string): Promise<ExecuteResult> {
    const run = this.queue.then(() => this.run(code));
    this.queue = run.catch(() => {});
    return run;
  }

  private async run(code: string): Promise<ExecuteResult> {
    const started = Date.now();
    const registry = this.registry;
    await registry.settle();
    this.remember();
    const urlBefore = registry.url();
    const toolsBefore = names(registry.list());
    const defsBefore = toolDefinitions(registry.list());
    const calls: CallRecord[] = [];
    const controller = new AbortController();
    const maxCalls = this.options.maxCalls ?? 100;
    let callCount = 0;

    const host = async (op: string, payload: any): Promise<unknown> => {
      switch (op) {
        case "call":
          if (++callCount > maxCalls) throw hostError("CallLimitError", `A script may make at most ${maxCalls} tool calls`);
          return this.call(String(payload?.name), payload?.args === undefined ? {} : payload.args, calls, controller.signal);
        case "url":
          return registry.url();
        case "tools":
          // Right after a navigation the next page may not have registered its tools yet.
          await registry.settle();
          this.remember();
          return registry.list().map((t) => ({
            name: t.name,
            description: t.description,
            ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
            ...(t.annotations ? { annotations: t.annotations } : {}),
          }));
        case "goto": {
          let url: URL;
          try {
            url = new URL(String(payload?.url), registry.url() || undefined);
          } catch {
            throw hostError("TypeError", `Invalid URL: ${payload?.url}`);
          }
          const web = url.protocol === "http:" || url.protocol === "https:";
          if (!web || (this.options.canNavigate && !this.options.canNavigate(url)))
            throw hostError("NavigationDeniedError", `Navigation to ${url.href} is not allowed`);
          await this.rememberBeforeLeaving(controller.signal, "goto");
          await registry.navigate(url.href);
          return null;
        }
        case "back":
          await this.rememberBeforeLeaving(controller.signal, "back");
          return registry.back();
        case "reload":
          await this.rememberBeforeLeaving(controller.signal, "reload");
          await registry.reload();
          return null;
        case "waitForTool":
          return Boolean(await registry.waitForTool(String(payload?.name), Number(payload?.timeoutMs ?? this.toolWaitMs), controller.signal));
        case "sleep": {
          const ms = Math.min(Math.max(0, Number(payload?.ms) || 0), 30_000);
          if (!controller.signal.aborted && ms > 0) {
            await new Promise<void>((resolve) => {
              const onAbort = () => {
                clearTimeout(timer);
                resolve();
              };
              const timer = setTimeout(() => {
                controller.signal.removeEventListener("abort", onAbort);
                resolve();
              }, ms);
              controller.signal.addEventListener("abort", onAbort, { once: true });
            });
          }
          return null;
        }
        default:
          throw hostError("TypeError", `Unknown operation ${op}`);
      }
    };

    let sandbox: SandboxResult;
    // Taken the moment the script ends, before anything that could let a pending call settle: a call
    // still pending then is reported as pending, whatever happens to it afterwards.
    let snapshot: CallRecord[] = [];
    try {
      const providers = this.providers(host);
      const executor = this.options.executor ?? new QuickJSExecutor(this.options);
      try {
        if (typeof (executor as Partial<DetailedExecutor>).run === "function") {
          sandbox = await (executor as DetailedExecutor).run(code, providers);
        } else {
          const r = await executor.execute(code, providers);
          const logs = (r.logs ?? []).map(parseLog);
          sandbox = r.error === undefined ? { ok: true, value: r.result ?? null, logs } : { ok: false, error: { name: "Error", message: r.error }, logs };
        }
      } catch (err) {
        // The executor itself failed (e.g. its sandbox page never answered): a failed run, not a throw.
        sandbox = {
          ok: false,
          error: { name: err instanceof Error ? err.name : "Error", message: err instanceof Error ? err.message : String(err) },
          logs: [],
        };
      }
    } finally {
      const endedAt = Date.now();
      snapshot = calls.map((call) => ({ ...call, ...(call.outcome === "pending" ? { durationMs: endedAt - call.startedAt } : {}) }));
      // Stop waits and in-flight tool calls the script started but no longer needs.
      controller.abort();
    }
    // A tool that actually ran may schedule a navigation just after answering; give it a moment to start.
    const lastCallEnd = Math.max(0, ...snapshot.filter((c) => c.invoked).map((c) => c.startedAt + c.durationMs));
    const grace = lastCallEnd ? lastCallEnd + 250 - Date.now() : 0;
    if (grace > 0) await new Promise((resolve) => setTimeout(resolve, grace));
    await registry.settle();
    this.remember();
    const toolsAfter = names(registry.list());
    const defsAfter = toolDefinitions(registry.list());
    return {
      ok: sandbox.ok,
      ...(sandbox.ok ? { result: sandbox.value } : { error: sandbox.error }),
      logs: sandbox.logs,
      calls: snapshot,
      url: { before: urlBefore, after: registry.url() },
      tools: {
        before: toolsBefore,
        after: toolsAfter,
        added: toolsAfter.filter((n) => !toolsBefore.includes(n)),
        removed: toolsBefore.filter((n) => !toolsAfter.includes(n)),
        changed: toolsAfter.filter((n) => defsBefore.has(n) && defsBefore.get(n) !== defsAfter.get(n)),
      },
      durationMs: Date.now() - started,
    };
  }

  /**
   * The sandbox namespaces: `tools` (and its alias `codemode`, the name Cloudflare's codemode
   * uses) dispatches any name to the page, so tools registered later are callable too;
   * `browser` holds the navigation helpers.
   */
  private providers(host: (op: string, payload?: unknown) => Promise<unknown>): ResolvedProvider[] {
    const tools = new Proxy(Object.create(null) as Record<string, ToolFn>, {
      get: (_, name) => (typeof name === "string" ? (args?: unknown) => host("call", { name, args: args === undefined ? {} : args }) : undefined),
    });
    const browser: Record<string, ToolFn> = Object.assign(Object.create(null), {
      url: () => host("url"),
      tools: () => host("tools"),
      goto: (url: unknown) => host("goto", { url: String(url) }),
      back: () => host("back"),
      reload: () => host("reload"),
      waitForTool: (name: unknown, options: unknown) =>
        host("waitForTool", { name: String(name), timeoutMs: (options as { timeoutMs?: number } | undefined)?.timeoutMs }),
      sleep: (ms: unknown) => host("sleep", { ms: Number(ms) }),
    });
    return [
      { name: "tools", fns: tools },
      { name: "codemode", fns: tools },
      { name: "browser", fns: browser },
    ];
  }

  private async call(name: string, args: Record<string, unknown>, calls: CallRecord[], signal: AbortSignal): Promise<unknown> {
    const registry = this.registry;
    const record: CallRecord = { name, args, url: registry.url(), startedAt: Date.now(), durationMs: 0, outcome: "pending" };
    calls.push(record);
    const finish = (patch: Partial<CallRecord>) => Object.assign(record, patch, { durationMs: Date.now() - record.startedAt });

    if (!args || typeof args !== "object" || Array.isArray(args)) {
      finish({ outcome: "error", error: "Tool arguments must be an object" });
      throw hostError("TypeError", `tools.${name}() takes one object argument`);
    }
    // The registration the policy approved. A retry can land on a replacement registration with other
    // annotations or in another document, so a different registration is approved again.
    let approved: ToolInfo | undefined;
    let reregisterAttempts = 0;
    let staleAttempts = 0;
    for (;;) {
      const tool = await registry.waitForTool(name, this.toolWaitMs, signal);
      if (!tool) {
        const available = names(registry.list());
        finish({ outcome: "unavailable", error: "not registered" });
        throw hostError(
          "ToolUnavailableError",
          `Tool "${name}" is not registered on ${registry.url()} (waited ${this.toolWaitMs} ms). Available: ${available.join(", ") || "none"}`,
          { tool: name, url: registry.url(), available },
        );
      }
      // The page this tool is on, possibly reached by an earlier call in this script.
      this.remember();
      if (this.options.onToolCall && !sameRegistration(approved, tool)) {
        let verdict: boolean | string;
        try {
          verdict = await this.options.onToolCall({ name, args, tool, url: registry.url(), signal });
        } catch (err) {
          // The approval itself failed: record that, and let the error reach the script.
          finish({ outcome: "error", error: `approval failed: ${err instanceof Error ? err.message : String(err)}` });
          throw err;
        }
        if (verdict !== true) {
          const reason = typeof verdict === "string" ? verdict : "denied by policy";
          finish({ outcome: "denied", error: reason });
          throw hostError("ToolDeniedError", `Call to "${name}" was denied: ${reason}`, { tool: name });
        }
        approved = tool;
      }
      // The script may have ended (timeout, error) while the policy or a retry was pending; an
      // invocation started now would change the page behind the caller's back.
      if (signal.aborted) {
        finish({ outcome: "canceled", error: "the script ended before the call started" });
        throw hostError("ToolCanceledError", `Call to "${name}" was not started: the script ended`, { tool: name });
      }
      // The tool may have been re-registered while the policy was deciding. Without registration ids
      // the browser routes the call by name, so it would reach the replacement under this approval;
      // start over with the current registration instead, which is approved on its own.
      const current = registry.get(name);
      if (!current || !sameRegistration(tool, current)) {
        if (++reregisterAttempts > 5) {
          finish({ outcome: "error", error: "kept being re-registered" });
          throw hostError("ToolError", `Tool "${name}" kept being re-registered; the call was not started`, { tool: name });
        }
        continue;
      }
      // The page the tool runs on, which a wait for the tool can have changed since the call started.
      const from = pageKey(registry.url());
      record.invoked = true;
      record.dispatch = ++this.dispatched;
      const outcome: InvokeOutcome = await registry.invoke(tool, args, this.options.toolTimeoutMs ?? 30_000, signal).catch((err) => ({
        status: "error" as const,
        error: String(err?.message ?? err),
      }));
      // The registration went away between lookup and invocation (re-registered, or the page moved
      // on). The browser refused before running anything, so trying the current registration is safe.
      if (outcome.status === "error" && "stale" in outcome && outcome.stale) {
        // Refused before it ran: the page never received this call.
        record.invoked = undefined;
        record.dispatch = undefined;
        if (++staleAttempts <= 2) continue;
      }
      switch (outcome.status) {
        case "completed": {
          const result = this.options.unwrapResults === false ? outcome.output : unwrapResult(outcome.output, { parsed: outcome.parsed });
          finish({ outcome: "completed", result });
          return result;
        }
        case "navigated": {
          this.lastNavigation = { tool: name, from, ...(outcome.url ? { to: pageKey(outcome.url) } : {}) };
          const result =
            outcome.output === undefined
              ? { navigated: true, url: outcome.url }
              : this.options.unwrapResults === false
                ? outcome.output
                : unwrapResult(outcome.output, { parsed: outcome.parsed });
          finish({ outcome: "navigated", result });
          return result;
        }
        case "canceled":
          finish({ outcome: "canceled" });
          throw hostError("ToolCanceledError", `Call to "${name}" was canceled`, { tool: name });
        case "error":
          finish({ outcome: "error", error: outcome.error });
          throw hostError("ToolError", `Tool "${name}" failed: ${outcome.error}`, { tool: name });
      }
    }
  }
}

function sameRegistration(a: ToolInfo | undefined, b: ToolInfo): boolean {
  if (!a) return false;
  if (a === b) return true;
  // A different object is the same registration only if the browser says so with a registration id.
  // Without ids, a replacement (possibly with other annotations) cannot be told apart, so it is approved again.
  return Boolean(a.toolId) && a.toolId === b.toolId && a.frameId === b.frameId && a.name === b.name;
}

function parseLog(line: string): LogEntry {
  const m = /^\[(warn|error|info|debug)\] ([\s\S]*)$/.exec(line);
  return m ? { level: m[1] as LogEntry["level"], text: m[2] } : { level: "log", text: line };
}

function names(tools: ToolInfo[]): string[] {
  return [...new Set(tools.map((t) => t.name))];
}

/** formatResult cuts a script's result off after this many characters. */
export const RESULT_LIMIT = 20_000;

/** A compact, model-facing rendering of an execution result. */
export function formatResult(r: ExecuteResult, options: { declarations?: string } = {}): string {
  const out: string[] = [];
  if (r.ok) out.push(`Result:\n${stringify(r.result)}`);
  else out.push(`Error: ${r.error?.name}: ${r.error?.message}`);
  if (r.logs.length) out.push(`Console:\n${r.logs.map((l) => (l.level === "log" ? l.text : `[${l.level}] ${l.text}`)).join("\n")}`);
  if (r.calls.length) {
    out.push(
      `Tool calls (${r.calls.length}):\n` +
        r.calls
          .map((c) => `- ${c.name}(${truncate(JSON.stringify(c.args), 120)}) → ${c.outcome}${c.error ? `: ${c.error}` : ""} [${c.durationMs} ms]`)
          .join("\n"),
    );
  }
  if (r.url.before !== r.url.after) out.push(`Page navigated: ${r.url.before} → ${r.url.after}`);
  else out.push(`Page: ${r.url.after}`);
  if (r.tools.added.length || r.tools.removed.length || r.tools.changed.length) {
    const diff = [...r.tools.added.map((n) => `+${n}`), ...r.tools.removed.map((n) => `-${n}`), ...r.tools.changed.map((n) => `~${n}`)].join(", ");
    out.push(`Tools changed: ${diff}`);
    if (options.declarations) out.push(`Updated API:\n${options.declarations}`);
  }
  return out.join("\n\n");
}

function stringify(v: unknown): string {
  if (v === undefined || v === null) return "null";
  return truncate(typeof v === "string" ? v : JSON.stringify(v, null, 2), RESULT_LIMIT);
}

function truncate(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n)}… (${s.length - n} more characters)` : s;
}
