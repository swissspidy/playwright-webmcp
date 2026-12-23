import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test as base, type Browser, type CDPSession, type Frame, type Page, type TestInfo } from "@playwright/test";
import {
  ATTACHMENTS,
  computeCoverage,
  computeScore,
  diffContracts,
  formatChanges,
  judgeTimeline,
  lint,
  renderToolDocs,
  serializeContract,
  toContract,
  toPlaywrightTest,
  type CodegenOptions,
  type ContractChange,
  type CoverageReport,
  type LintOptions,
  type LintResult,
  type PageSnapshot,
  type RecordedCall,
  type Score,
  type SmokeReport,
  type TimelineBudgets,
  type TimelineReport,
  type ToolContract,
  type ToolEvent,
  type ToolSnapshot,
} from "@swissspidy/webmcp-lint";
import { CdpCollector, DEFAULT_CALL_TIMEOUT_MS } from "./cdp.js";
import { ObservationStore } from "./observations.js";
import { inPage } from "./page-api.js";
import { PromptApiHarness } from "./prompt-api.js";
import { canonicalJson, decodeCdpOutput } from "./protocol.js";
import { RECORDER_SOURCE, WAIT_TRACKER_SOURCE } from "./recorder.js";
import { runSmoke, safeString, serializeErrorCause, watchPage, type SmokeOptions, type SmokeRunReport } from "./smoke.js";
import { collectInFrame, collectSnapshot } from "./snapshot.js";

export interface WebMCPOptions {
  /** Record tool executions triggered from inside the page. */
  record: boolean;
  /** Default lint options for `webmcp.lint()` and `toPassLint()`. */
  lint: LintOptions;
  /**
   * "auto": attach to the CDP WebMCP domain when the browser has it, so calls
   * made by Chrome's own agent are recorded too. "never": page-side hooks only.
   */
  cdp: "auto" | "never";
}

export const DEFAULT_OPTIONS: WebMCPOptions = { record: true, lint: {}, cdp: "auto" };

export { ATTACHMENTS };

export type MockImplementation = ((args: Record<string, unknown>) => unknown | Promise<unknown>) | { result: unknown } | { error: string };

export interface ReachableTool {
  name: string;
  origin: string;
  remote: boolean;
}

export interface ContractMatchResult {
  pass: boolean;
  /** "matched" | "written" (new or updated on disk) | "changed" */
  outcome: "matched" | "written" | "changed";
  path: string;
  changes: ContractChange[];
  contract: ToolContract;
}

const instances = new WeakMap<Page, WebMCP>();

/** Thrown by call() when no frame currently lists the tool; call() retries on it until its timeout. */
export class ToolNotFoundError extends Error {}

/** Thrown by call() when the call was canceled: through its `signal`, `cancelAfter`, `cancel()`, or by the browser. */
export class ToolCanceledError extends Error {
  override name = "ToolCanceledError";
}

export interface CallOptions {
  /** How long to wait for the tool to be registered. Default 5000 ms. */
  timeoutMs?: number;
  /** How long to wait for the tool invocation to respond once started. Default 30000 ms. */
  callTimeoutMs?: number;
  via?: "fixture" | "agent";
  /** Aborting it cancels the call, as an agent would: the tool's own signal aborts and `toolcancel` fires. */
  signal?: AbortSignal;
  /** Cancel the call this many milliseconds after it starts, or once the page fires `toolactivated` for it. */
  cancelAfter?: number | "activated";
}

type ToolEventName = "toolactivated" | "toolcancel";
const EVENT_TYPES: Record<ToolEventName, ToolEvent["type"]> = { toolactivated: "activated", toolcancel: "canceled" };

export class WebMCP {
  private installed = false;
  private cdpSession: CDPSession | undefined;
  private readonly observations = new ObservationStore();
  private readonly mocks = new Map<string, { impl: (args: Record<string, unknown>) => unknown | Promise<unknown>; frame: Frame }>();
  private lastSnapshot: PageSnapshot | undefined;
  /** Abort controllers of fixture calls in flight, by tool name, so cancel() can reach them. */
  private readonly inFlight = new Map<string, Set<AbortController>>();
  /** CDP collector; `enabled` is true only when the browser implements the WebMCP domain. */
  cdp: CdpCollector | undefined;

  constructor(
    readonly page: Page,
    private readonly testInfo: TestInfo | undefined,
    readonly options: WebMCPOptions = DEFAULT_OPTIONS,
  ) {
    if (!instances.has(page)) instances.set(page, this);
  }

  /** Returns the fixture instance bound to a page, if one exists. */
  static for(page: Page): WebMCP | undefined {
    return instances.get(page);
  }

  /** Install the recorder. Must run before navigation; the fixture does this for you. */
  async install(): Promise<void> {
    if (this.installed) return;
    this.installed = true;
    instances.set(this.page, this);
    if (this.options.record) {
      await this.page.exposeBinding("__webmcpReport", (source, json: string) => {
        this.observations.handlePageReport(source.frame, json);
      });
      await this.page.exposeBinding("__webmcpMock", async (source, json: string) => {
        let name: unknown;
        let args: Record<string, unknown> | undefined;
        try {
          const parsed = JSON.parse(json) as { name?: unknown; args?: Record<string, unknown> };
          name = parsed?.name;
          args = parsed?.args;
        } catch {
          return JSON.stringify({ ok: false, error: "Invalid mock payload" });
        }
        if (typeof name !== "string") return JSON.stringify({ ok: false, error: "Invalid mock payload" });
        const entry = this.mocks.get(name);
        if (!entry || entry.frame !== source.frame) return JSON.stringify({ ok: false, error: `No mock installed for ${name}` });
        try {
          const result = await entry.impl(args ?? {});
          return JSON.stringify(result === undefined ? { ok: true, undefined: true } : { ok: true, value: result });
        } catch (err) {
          const e = err && typeof err === "object" ? (err as { name?: unknown; message?: unknown; cause?: unknown }) : undefined;
          let errorName: string | undefined;
          try {
            if (typeof e?.name === "string" && e.name && e.name !== "Error") errorName = e.name;
          } catch {}
          let errorMessage: string | undefined;
          try {
            if (typeof e?.message === "string") errorMessage = e.message;
          } catch {}
          const error = errorMessage !== undefined ? errorMessage : safeString(err);
          const payload: Record<string, unknown> = { ok: false, error };
          if (errorName) payload.errorName = errorName;
          if (e) {
            let hasCause = false;
            let rawCause: unknown;
            let unreadableCause = false;
            try {
              if ("cause" in e) {
                rawCause = e.cause;
                hasCause = rawCause !== undefined;
              }
            } catch {
              hasCause = true;
              unreadableCause = true;
            }
            if (hasCause) {
              payload.errorCause = unreadableCause ? "[Unreadable cause]" : serializeErrorCause(rawCause);
            }
          }
          return JSON.stringify(payload);
        }
      });
      await this.page.addInitScript(RECORDER_SOURCE);
    } else {
      await this.page.addInitScript(WAIT_TRACKER_SOURCE);
    }
    if (this.options.cdp === "auto") await this.attachCdp();
  }

  /** Try to attach the CDP WebMCP collector. Returns whether the domain is available. */
  async attachCdp(): Promise<boolean> {
    if (this.cdp?.enabled) return true;
    try {
      this.cdpSession = await this.page.context().newCDPSession(this.page);
    } catch {
      return false;
    }
    const collector = new CdpCollector(this.cdpSession, { onCall: (call, meta) => this.observations.recordObserved(call, meta.ours) });
    const ok = await collector.enable();
    if (!ok) {
      await this.cdpSession.detach().catch(() => {});
      this.cdpSession = undefined;
      return false;
    }
    this.cdp = collector;
    return true;
  }

  /** Collect tools and frame facts from every frame of the page. */
  async snapshot(): Promise<PageSnapshot> {
    const snapshot = await collectSnapshot(this.page, this.cdp);
    this.lastSnapshot = snapshot;
    return snapshot;
  }

  /**
   * Execute generated inputs against tools and judge the results. Without
   * `tools` or `all`, only tools annotated read-only are exercised.
   */
  async smoke(options: SmokeOptions = {}): Promise<SmokeRunReport> {
    const tools = await this.tools();
    const callOptions = options.callTimeoutMs !== undefined ? { callTimeoutMs: options.callTimeoutMs } : undefined;
    const report = await runSmoke(tools, (name, args) => this.call(name, args, callOptions), options, watchPage(this.page));
    await this.attach(ATTACHMENTS.smoke, { url: this.page.url(), ...report });
    return report;
  }

  /**
   * Tools an agent running in the given frame can actually reach through the
   * API: its own, same-origin frames', and cross-origin frames' tools that
   * are both allowed by the embedding <iframe> and exposed to this origin.
   */
  async reachableTools(options: { from?: number } = {}): Promise<ReachableTool[]> {
    const frame = this.page.frames()[options.from ?? 0];
    if (!frame) throw new Error(`No frame at index ${options.from}`);
    return inPage(frame, async (api) => {
      if (!api.available()) return [];
      const origins = new Set<string>();
      for (const el of Array.from(document.querySelectorAll("iframe"))) {
        try {
          const origin = new URL((el as HTMLIFrameElement).src, location.href).origin;
          if (origin !== location.origin) origins.add(origin);
        } catch {}
      }
      const listed = await api.listTools({ fromOrigins: [...origins] });
      return listed.map((t) => ({
        name: String(t.name),
        origin: String(t.origin ?? location.origin),
        remote: Boolean(t.origin && t.origin !== location.origin),
      }));
    });
  }

  /** Replace a tool's implementation from the test. The mock runs in Node. */
  async mock(name: string, implementation: MockImplementation): Promise<void> {
    await this.installMock(name, implementation);
  }

  private async installMock(name: string, implementation: MockImplementation, knownOwner?: Frame): Promise<void> {
    if (!this.options.record) throw new Error("mock() needs the recorder; set webmcpOptions.record to true");
    const impl =
      typeof implementation === "function"
        ? implementation
        : "error" in implementation
          ? () => {
              throw new Error(implementation.error);
            }
          : () => implementation.result;
    const prev = this.mocks.get(name);
    let entry: { impl: (args: Record<string, unknown>) => unknown | Promise<unknown>; frame: Frame } | undefined;
    try {
      const owner = knownOwner ?? (await this.ownerFrame(name));
      entry = { impl, frame: owner };
      this.mocks.set(name, entry);
      try {
        await owner.evaluate((toolName) => (window as unknown as Record<string, any>).__webmcpInstallMock(toolName), name);
      } catch (err) {
        if (!knownOwner) throw err;
        // Cached owner frame may have navigated or detached while an earlier mock installed; re-resolve once.
        const freshOwner = await this.ownerFrame(name);
        if (freshOwner === owner) throw err;
        entry = { impl, frame: freshOwner };
        this.mocks.set(name, entry);
        await freshOwner.evaluate((toolName) => (window as unknown as Record<string, any>).__webmcpInstallMock(toolName), name);
      }
    } catch (err) {
      if (entry && this.mocks.get(name) === entry) {
        if (prev === undefined) this.mocks.delete(name);
        else this.mocks.set(name, prev);
      }
      throw err;
    }
  }

  /** Restore a mocked tool's original implementation when the page still has it. */
  async unmock(name: string): Promise<boolean> {
    this.mocks.delete(name);
    const owner = await this.ownerFrame(name);
    return owner.evaluate((toolName) => (window as unknown as Record<string, any>).__webmcpRestoreMock(toolName), name);
  }

  async unmockAll(): Promise<void> {
    const names = [...this.mocks.keys()];
    if (!names.length) return;
    for (const name of names) this.mocks.delete(name);
    const owners = await this.ownerFrames();
    await Promise.all(
      names.map((name) => {
        const owner = owners.get(name);
        return owner
          ? owner.evaluate((toolName) => (window as unknown as Record<string, any>).__webmcpRestoreMock(toolName), name).catch(() => {})
          : Promise.resolve();
      }),
    );
  }

  /**
   * Mock every tool that appears in a recording so that calls with the same
   * arguments return the recorded result (or throw the recorded error).
   * Unmatched arguments fall back to the first recording for that tool.
   */
  async replay(recording: RecordedCall[], options: { strict?: boolean } = {}): Promise<void> {
    const byName = new Map<string, Array<{ key: string; call: RecordedCall }>>();
    for (const c of recording) {
      const list = byName.get(c.name) ?? [];
      list.push({ key: canonicalJson(c.args ?? {}), call: c });
      byName.set(c.name, list);
    }
    const owners = await this.ownerFrames();
    for (const [name, entries] of byName) {
      await this.installMock(
        name,
        (args) => {
          const key = canonicalJson(args ?? {});
          const hit = entries.find((e) => e.key === key)?.call ?? (options.strict ? undefined : entries[0].call);
          if (!hit) throw new Error(`No recording of ${name} for arguments ${key}`);
          if (hit.error !== undefined) {
            const err = new Error(hit.error, hit.errorCause !== undefined ? { cause: hit.errorCause } : undefined);
            if (hit.errorName) err.name = hit.errorName;
            throw err;
          }
          return hit.result;
        },
        owners.get(name),
      );
    }
  }

  /** Registration timeline for the current navigation, with late-registration and churn findings. */
  async timeline(budgets: TimelineBudgets = {}): Promise<TimelineReport> {
    // Registrations report as the page makes them, and a rejection takes one back once the browser
    // answers; wait for the tool list to stop changing, then let this evaluate's round trip flush the
    // reports that travel on the same channel.
    await this.settle();
    const marks = await this.page.evaluate(() => {
      const nav = performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
      return {
        domContentLoaded: nav?.domContentLoadedEventEnd || undefined,
        load: nav?.loadEventEnd || undefined,
      };
    });
    const report: TimelineReport = { ...judgeTimeline(this.observations.timeline(), marks, budgets), toolEvents: this.events() };
    await this.attach(ATTACHMENTS.timeline, { url: this.page.url(), ...report });
    return report;
  }

  /** Which exposed tools and parameters the recorded calls exercised. */
  async coverage(): Promise<CoverageReport> {
    return computeCoverage(await this.tools(), this.calls());
  }

  /** Agent-readiness score from lint, optional smoke, and coverage. */
  async score(options: { smoke?: SmokeReport | boolean } = {}): Promise<Score> {
    const lintResult = await this.lint();
    const smoke = options.smoke === true ? await this.smoke() : options.smoke || undefined;
    return computeScore({ lint: lintResult, smoke, coverage: await this.coverage() });
  }

  /** Playwright test source that reproduces the recorded calls. */
  codegen(options: Partial<CodegenOptions> & { name: string }): string {
    let url = "/";
    try {
      const u = new URL(this.page.url());
      url = u.pathname + u.search;
    } catch {}
    return toPlaywrightTest({ url, calls: this.calls(), ...options });
  }

  /** Markdown reference of the page's tools, with examples from recorded calls. */
  async docs(options: { title?: string } = {}): Promise<string> {
    return renderToolDocs(await this.contract(), { calls: this.calls(), url: this.page.url(), title: options.title });
  }

  private async ownerFrames(): Promise<Map<string, Frame>> {
    const frames = this.page.frames();
    const results = await Promise.all(frames.map((f) => collectInFrame(f)));
    const owners = new Map<string, Frame>();
    for (let i = 0; i < frames.length; i++) {
      for (const t of results[i]?.tools ?? []) if (!owners.has(t.name)) owners.set(t.name, frames[i]);
    }
    return owners;
  }

  private async ownerFrame(name: string): Promise<Frame> {
    const owner = (await this.ownerFrames()).get(name);
    if (!owner) throw new Error(`No WebMCP tool named "${name}" found on ${this.page.url()}`);
    return owner;
  }

  /** The page's current tool contract: names, descriptions, schemas, annotations, sorted and key-stable. */
  async contract(): Promise<ToolContract> {
    return toContract(await this.snapshot());
  }

  /** Whether matchToolContract(name) would write the stored contract rather than compare against it. */
  updatesSnapshots(name = "webmcp-contract.json"): boolean {
    if (!this.testInfo) return false;
    const mode = this.testInfo.config.updateSnapshots;
    if (mode === "all" || mode === "changed") return true;
    return mode !== "none" && !existsSync(this.testInfo.snapshotPath(name));
  }

  /** @internal Read the stored contract once before polling so disk I/O is not repeated on every poll. */
  readStoredContract(name = "webmcp-contract.json"): ToolContract | undefined {
    if (!this.testInfo) return undefined;
    const path = this.testInfo.snapshotPath(name);
    if (!existsSync(path)) return undefined;
    return JSON.parse(readFileSync(path, "utf8")) as ToolContract;
  }

  /** @internal Attach a contract diff report once a polling assertion has settled on a mismatch. */
  async attachContractMismatch(result: ContractMatchResult): Promise<void> {
    await this.attach(ATTACHMENTS.contract, { path: result.path, changes: formatChanges(result.changes), contract: result.contract });
  }

  /**
   * Compare the page's tool contract with the one stored next to the test
   * (via testInfo.snapshotPath). Honours Playwright's --update-snapshots.
   */
  async matchToolContract(name = "webmcp-contract.json", options: { attach?: boolean; stored?: ToolContract } = {}): Promise<ContractMatchResult> {
    if (!this.testInfo) throw new Error("matchToolContract() needs the test fixture");
    const contract = await this.contract();
    const path = this.testInfo.snapshotPath(name);
    const mode = this.testInfo.config.updateSnapshots;
    const stored = options.stored ?? (existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as ToolContract) : undefined);
    if (!stored) {
      if (mode === "none")
        return {
          pass: false,
          outcome: "changed",
          path,
          changes: contract.tools.map((t) => ({ kind: "tool-added", tool: t.name, detail: "no stored contract" })),
          contract,
        };
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, serializeContract(contract));
      return { pass: true, outcome: "written", path, changes: [], contract };
    }
    const changes = diffContracts(stored, contract);
    if (!changes.length) return { pass: true, outcome: "matched", path, changes, contract };
    if (mode === "all" || mode === "changed") {
      writeFileSync(path, serializeContract(contract));
      return { pass: true, outcome: "written", path, changes, contract };
    }
    const result: ContractMatchResult = { pass: false, outcome: "changed", path, changes, contract };
    if (options.attach !== false) await this.attachContractMismatch(result);
    return result;
  }

  async tools(): Promise<ToolSnapshot[]> {
    return (await this.snapshot()).tools;
  }

  async tool(name: string): Promise<ToolSnapshot | undefined> {
    return (await this.tools()).find((t) => t.name === name);
  }

  /** Run the lint rules against the current page and attach the result to the test. */
  async lint(options: LintOptions = {}): Promise<LintResult> {
    const snapshot = await this.snapshot();
    const merged: LintOptions = {
      ...this.options.lint,
      ...options,
      rules: { ...(this.options.lint.rules ?? {}), ...(options.rules ?? {}) },
      extraRules: [...(this.options.lint.extraRules ?? []), ...(options.extraRules ?? [])],
    };
    const result = lint(snapshot, merged);
    await this.attach(ATTACHMENTS.lint, { url: snapshot.url, ...result });
    return result;
  }

  /**
   * Execute a tool through the page's modelContext and record the call.
   * Waits up to `timeoutMs` (default 5000) for the tool to be registered, since
   * pages register tools after load and native getTools() can lag behind, and up
   * to `callTimeoutMs` (default 30000) for the invocation to respond.
   * A canceled call rejects with ToolCanceledError.
   */
  async call<T = unknown>(name: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<T> {
    if (options.cancelAfter === "activated") await this.requireToolEvents('cancelAfter: "activated"');
    const deadline = Date.now() + (options.timeoutMs ?? 5000);
    const controller = new AbortController();
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
    const calls = this.inFlight.get(name) ?? new Set();
    calls.add(controller);
    this.inFlight.set(name, calls);
    let stop = () => {};
    if (typeof options.cancelAfter === "number") {
      const timer = setTimeout(() => controller.abort(), options.cancelAfter);
      stop = () => clearTimeout(timer);
    } else if (options.cancelAfter === "activated") {
      stop = this.observations.addEventListener((event) => {
        if (event.type === "activated" && event.name === name) controller.abort();
      });
    }
    try {
      for (;;) {
        try {
          return await this.callOnce<T>(name, args, options.via ?? "fixture", signal, options.callTimeoutMs);
        } catch (err) {
          if (!(err instanceof ToolNotFoundError) || Date.now() >= deadline) throw err;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    } finally {
      stop();
      calls.delete(controller);
      if (!calls.size) this.inFlight.delete(name);
    }
  }

  /**
   * Cancel the pending calls of a tool: the ones made through `call()`, or,
   * when there are none and the CDP domain is available, any call the browser
   * mediates, such as an agent's. Waits up to `timeoutMs` (default 5000) for a
   * call to start; resolves to the number canceled and throws when there was none.
   */
  async cancel(name: string, options: { timeoutMs?: number } = {}): Promise<number> {
    const timeoutMs = options.timeoutMs ?? 5000;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // A fixture call that went through the browser is canceled there by its signal, so the browser is asked only when the fixture has none.
      const own = [...(this.inFlight.get(name) ?? [])].filter((c) => !c.signal.aborted);
      for (const controller of own) controller.abort();
      if (own.length) return own.length;
      const others = this.cdp?.enabled ? await this.cdp.cancelPending(name, Math.min(100, Math.max(0, deadline - Date.now()))) : 0;
      if (others) return others;
      if (Date.now() >= deadline)
        throw new Error(
          `No pending call of "${name}" to cancel within ${timeoutMs} ms${this.cdp?.enabled ? "" : " (without the CDP WebMCP domain only calls made through webmcp.call() can be canceled)"}`,
        );
      if (!this.cdp?.enabled) await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  /**
   * Whether the page's modelContext fires `toolactivated` and `toolcancel`.
   * Chromium added them after the rest of the API; a call can still be
   * canceled without them.
   */
  async supportsToolEvents(): Promise<boolean> {
    return inPage(this.page, (api) => api.supportsToolEvents()).catch(() => false);
  }

  /** Whether this browser implements `waitForToolsUntil()` on `window.toolManager` or `document.modelContext` (Chrome 160+). */
  async supportsWaitForToolsUntil(): Promise<boolean> {
    return inPage(this.page, (api) => api.supportsWaitForToolsUntil()).catch(() => false);
  }

  private async requireToolEvents(what: string): Promise<void> {
    if (!this.options.record) throw new Error(`${what} needs the recorder (webmcpOptions.record)`);
    if (!(await this.supportsToolEvents()))
      throw new Error(`${what} needs a browser that fires toolactivated and toolcancel; this one does not (check webmcp.supportsToolEvents())`);
  }

  /** `toolactivated` and `toolcancel` events since the last navigation, in the order they arrived. */
  events(): ToolEvent[] {
    return this.observations.events();
  }

  /**
   * Wait for the next `toolactivated` or `toolcancel` event, optionally for
   * one tool. Start waiting before the action that fires it, as with
   * Playwright's own waitForEvent.
   */
  waitForEvent(event: ToolEventName, options: { tool?: string; timeoutMs?: number } = {}): Promise<ToolEvent> {
    const timeoutMs = options.timeoutMs ?? 5000;
    let unsubscribe = () => {};
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      unsubscribe();
      clearTimeout(timer);
    };
    // Listen before the support check settles, so an event fired meanwhile is not missed.
    const next = new Promise<ToolEvent>((resolve, reject) => {
      unsubscribe = this.observations.addEventListener((e) => {
        if (e.type !== EVENT_TYPES[event] || (options.tool !== undefined && e.name !== options.tool)) return;
        stop();
        resolve(e);
      });
      timer = setTimeout(() => {
        stop();
        reject(new Error(`No ${event} event${options.tool ? ` for "${options.tool}"` : ""} within ${timeoutMs} ms`));
      }, timeoutMs);
    });
    return Promise.all([this.requireToolEvents("waitForEvent()"), next]).then(
      ([, e]) => e,
      (err) => {
        stop();
        throw err;
      },
    );
  }

  private async callOnce<T>(
    name: string,
    args: Record<string, unknown>,
    via: "fixture" | "agent",
    signal?: AbortSignal,
    callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ): Promise<T> {
    if (process.env.WEBMCP_DEBUG)
      console.error(
        `[webmcp call ${new Date().toISOString().slice(11, 23)}] ${name} via=${via} cdp=${Boolean(this.cdp?.enabled && this.cdp.find(name))} url=${this.page.url()}`,
      );
    if (signal?.aborted) throw new ToolCanceledError(`Tool "${name}" was canceled before it started`);
    if (this.cdp?.enabled && this.cdp.find(name)) {
      const outcome = await this.cdp.invoke(name, args, undefined, callTimeoutMs, via, signal);
      if (outcome.canceled) throw new ToolCanceledError(`Tool "${name}" was canceled: ${outcome.error}`);
      if (!outcome.ok) throw new Error(`Tool "${name}" failed: ${outcome.error}`);
      return decodeCdpOutput(outcome.result) as T;
    }
    const frames = this.page.frames();
    const results = await Promise.all(frames.map((f) => collectInFrame(f)));
    const owner = frames.find((_f, i) => results[i]?.tools.some((t) => t.name === name));
    if (!owner) {
      const problems = results
        .map((r, i) => (r === null ? `${frames[i].url()}: evaluate failed` : r.frame.error ? `${r.frame.url}: ${r.frame.error}` : null))
        .filter(Boolean);
      const known = results.flatMap((r) => r?.tools.map((t) => t.name) ?? []);
      throw new ToolNotFoundError(
        `No WebMCP tool named "${name}" found on ${this.page.url()} (known: ${known.join(", ") || "none"}${
          this.cdp?.enabled
            ? `; cdp knows: ${
                this.cdp
                  .list()
                  .map((t) => t.name)
                  .join(", ") || "none"
              }`
            : ""
        }${problems.length ? `; ${problems.join("; ")}` : ""})`,
      );
    }
    const startedAt = Date.now();
    // The page holds the call's AbortController under this token; aborting the signal here aborts it there.
    const token = `${startedAt}-${Math.random().toString(36).slice(2)}`;
    // An abort can reach the page before the call has started; the page API then cancels it up front.
    const abort = () => void inPage(owner, (api, t) => api.abort(t), token).catch(() => {});
    // Finding the owner frame takes time; a cancel during it must not slip past the listener.
    if (signal?.aborted) throw new ToolCanceledError(`Tool "${name}" was canceled before it started`);
    signal?.addEventListener("abort", abort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let outcome;
    try {
      const execution = inPage(owner, (api, [toolName, toolArgs, abortToken]) => api.execute(toolName, toolArgs, { abortToken }), [name, args, token] as const);
      outcome = await new Promise<Awaited<typeof execution>>((resolve, reject) => {
        timer = setTimeout(() => {
          abort();
          reject(new Error(`Tool "${name}" did not respond within ${callTimeoutMs} ms`));
        }, callTimeoutMs);
        // Attach both handlers directly so a late rejection after timeout is absorbed.
        execution.then(resolve, reject);
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
    }
    const entry: RecordedCall = {
      name,
      args,
      startedAt,
      durationMs: Date.now() - startedAt,
      via,
      ...(outcome.ok
        ? { result: outcome.result }
        : {
            error: outcome.error,
            ...(outcome.errorName ? { errorName: outcome.errorName } : {}),
            ...(outcome.errorCause !== undefined ? { errorCause: outcome.errorCause } : {}),
            ...(outcome.canceled ? { canceled: true } : {}),
          }),
    };
    this.observations.recordObserved(entry, true);
    if (!outcome.ok && outcome.canceled) throw new ToolCanceledError(`Tool "${name}" was canceled: ${outcome.error}`);
    if (!outcome.ok) {
      const err = new Error(
        `Tool "${name}" failed: ${outcome.error}`,
        outcome.errorCause !== undefined ? { cause: outcome.errorCause } : undefined,
      ) as Error & {
        unserializableResult?: boolean;
      };
      if (outcome.errorName) err.name = outcome.errorName;
      if (outcome.unserializableResult) err.unserializableResult = true;
      throw err;
    }
    return outcome.result as T;
  }

  /** All recorded calls so far, in execution order. */
  calls(): RecordedCall[] {
    return this.observations.calls();
  }

  clearCalls(): void {
    this.observations.clearCalls();
  }

  /**
   * Wait for calls reported by page scripts to reach the recorder, then for
   * the set of registered tools to stop changing. Binding calls are delivered
   * in order with other protocol traffic, so one round trip flushes what the
   * page has reported; registration is asynchronous (natively in particular),
   * so the tool list is polled until it is unchanged for `quietMs`.
   */
  async settle(options: { quietMs?: number; timeoutMs?: number } = {}): Promise<void> {
    await this.page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0))).catch(() => {});
    const quietMs = options.quietMs ?? 150;
    const deadline = Date.now() + (options.timeoutMs ?? 2000);
    const pendingWaits = async () => {
      const counts = await Promise.all(
        this.page.frames().map((f) =>
          f
            .evaluate(() => {
              const fn = (window as unknown as { __webmcpPendingToolWaits?: () => number }).__webmcpPendingToolWaits;
              return typeof fn === "function" ? fn() : 0;
            })
            .catch(() => 0),
        ),
      );
      return counts.reduce((sum, n) => sum + n, 0);
    };
    const key = async () => {
      const frames = this.page.frames();
      const results = await Promise.all(frames.map((f) => collectInFrame(f, this.cdp?.enabled ? 1000 : 3000)));
      // The browser's registry counts too: a registration it has reported that a frame's getTools() has not caught up with is still a change.
      const registry = this.cdp?.enabled
        ? this.cdp
            .list()
            .map((t) => `${t.frameId}::${t.name}`)
            .sort()
        : [];
      return JSON.stringify([results.map((r) => r?.tools.map((t) => t.name).sort() ?? null), registry]);
    };
    let previous = await key();
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, quietMs));
      const [next, waiting] = await Promise.all([key(), pendingWaits()]);
      if (waiting === 0 && next === previous) return;
      previous = next;
    }
  }

  /** Attach the current snapshot and calls to the test result (done automatically at teardown). */
  async flush(): Promise<void> {
    if (this.cdp) await this.cdp.disable();
    if (this.cdpSession) await this.cdpSession.detach().catch(() => {});
    if (!this.testInfo) return;
    if (this.observations.hasCalls()) await this.attach(ATTACHMENTS.calls, this.calls());
    if (this.lastSnapshot) await this.attach(ATTACHMENTS.toolSnapshots, this.lastSnapshot.tools);
    const timelineEvents = this.observations.timeline();
    const toolEvents = this.events();
    if (timelineEvents.length || toolEvents.length) await this.attach(ATTACHMENTS.timeline, { url: this.page.url(), events: timelineEvents, toolEvents });
  }

  /** @internal */
  record(call: RecordedCall): void {
    this.observations.recordObserved(call);
  }

  /** @internal */
  async attach(name: string, body: unknown): Promise<void> {
    if (!this.testInfo) return;
    await this.testInfo.attach(name, { body: JSON.stringify(body, null, 2), contentType: "application/json" });
  }
}

export interface WebMCPFixtures {
  webmcp: WebMCP;
  /** Chrome's on-device model (the Prompt API) driving the page's tools; created only when a test asks for it. */
  promptApi: PromptApiHarness;
}

export interface WebMCPFixtureOptions {
  webmcpOptions: Partial<WebMCPOptions>;
}

/**
 * Set WEBMCP_CDP to a DevTools endpoint (e.g. http://localhost:9222) to run
 * tests in a Chrome you launched yourself, with the WebMCP and Prompt API
 * flags enabled in that profile. Playwright's own launch uses a fresh profile
 * where chrome://flags settings do not apply; pass `--enable-features=WebMCP`
 * through `launchOptions.args` there instead.
 */
const baseWithCdp = process.env.WEBMCP_CDP
  ? base.extend<{}, { browser: Browser }>({
      browser: [
        async ({ playwright }, use) => {
          const connected: Browser = await playwright.chromium.connectOverCDP(process.env.WEBMCP_CDP!);
          await use(connected);
          await connected.close();
        },
        { scope: "worker" },
      ],
    })
  : base;

export const test = baseWithCdp.extend<WebMCPFixtures & WebMCPFixtureOptions>({
  webmcpOptions: [{}, { option: true }],
  webmcp: async ({ page, webmcpOptions }, use, testInfo) => {
    const instance = new WebMCP(page, testInfo, { ...DEFAULT_OPTIONS, ...webmcpOptions, lint: { ...DEFAULT_OPTIONS.lint, ...(webmcpOptions.lint ?? {}) } });
    await instance.install();
    await use(instance);
    await instance.flush();
  },
  promptApi: async ({ webmcp }, use) => {
    await use(new PromptApiHarness(webmcp));
  },
});
