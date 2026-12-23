/**
 * Collector for the CDP `WebMCP` domain. It sees every tool
 * registration and invocation the browser mediates, including calls made by
 * Chrome's own agent or by other CDP clients, which page scripts cannot see.
 *
 * The session is abstracted to the two methods Playwright's CDPSession has,
 * so the collector can be unit tested with a scripted session.
 */
import type { RecordedCall } from "@swissspidy/webmcp-lint";
import { createDebug, decodeCdpOutput, sleep } from "./protocol.js";

/** Default time to wait for a tool invocation to respond once started. */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

const debug = createDebug("cdp");

export interface CdpLikeSession {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: string, handler: (params: any) => void): unknown;
  off?(event: string, handler: (params: any) => void): unknown;
}

export interface CdpAnnotations {
  readOnly?: boolean;
  untrustedContent?: boolean;
  consequential?: boolean;
  debugging?: boolean;
  autosubmit?: boolean;
}

export interface CdpTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: CdpAnnotations;
  frameId: string;
  /** Present for declarative tools. */
  backendNodeId?: number;
  location?: { url: string; line: number; column: number };
}

type Outcome = { ok: boolean; result?: unknown; error?: string; canceled?: boolean };

interface Pending {
  name: string;
  frameId: string;
  input: Record<string, unknown>;
  startedAt: number;
}

interface Ticket {
  via: "fixture" | "agent";
  resolve: (outcome: Outcome) => void;
  reject: (err: Error) => void;
}

export interface CdpCollectorOptions {
  /** Called for every completed invocation; `ours` is true for invocations made through invoke(). */
  onCall?: (call: RecordedCall, meta: { ours: boolean }) => void;
}

function parseInput(input: unknown): Record<string, unknown> {
  if (typeof input === "string") {
    try {
      return JSON.parse(input);
    } catch {
      return { raw: input };
    }
  }
  return (input as Record<string, unknown>) ?? {};
}

function keyOf(frameId: string, name: string): string {
  return `${frameId}::${name}`;
}

export class CdpCollector {
  private readonly tools = new Map<string, CdpTool>();
  private readonly pending = new Map<string, Pending>();
  /** Confirmed invoke() calls awaiting toolResponded, keyed by invocation id. */
  private readonly tickets = new Map<string, Ticket>();
  /** Count of invoke() calls per tool name still awaiting their WebMCP.invokeTool reply. */
  private readonly inFlightByTool = new Map<string, number>();
  /** Reject callbacks for invoke() calls still awaiting their WebMCP.invokeTool reply (used by disable()). */
  private readonly inFlightRejects = new Set<(err: Error) => void>();
  /**
   * Completed calls that finished while at least one invoke() for the same tool was still
   * awaiting its invocationId; claimed once that command replies or flushed as agent calls.
   */
  private readonly parked = new Map<string, { call: RecordedCall; outcome: Outcome }>();
  private readonly cleanup: Array<() => void> = [];
  private frameUrls = new Map<string, string>();
  enabled = false;

  constructor(
    private readonly session: CdpLikeSession,
    private readonly options: CdpCollectorOptions = {},
  ) {}

  /** Returns false when the browser does not implement the WebMCP domain. */
  async enable(): Promise<boolean> {
    if (this.enabled) return true;
    const listen = (event: string, handler: (params: any) => void) => {
      this.session.on(event, handler);
      if (typeof this.session.off === "function") this.cleanup.push(() => this.session.off!(event, handler));
    };
    listen("WebMCP.toolsAdded", (p) => {
      debug(
        "toolsAdded",
        p.tools?.map((t: any) => `${t.name}@${t.frameId}`),
      );
      this.onToolsAdded(p);
    });
    listen("WebMCP.toolsRemoved", (p) => {
      debug(
        "toolsRemoved",
        p.tools?.map((t: any) => `${t.name}@${t.frameId}`),
      );
      this.onToolsRemoved(p);
    });
    listen("WebMCP.toolInvoked", (p) => {
      debug("toolInvoked", p.toolName, p.invocationId, p.input);
      this.onToolInvoked(p);
    });
    listen("WebMCP.toolResponded", (p) => {
      debug("toolResponded", p.invocationId, p.status, p.errorText ?? "", JSON.stringify(p.output)?.slice(0, 80));
      this.onToolResponded(p);
    });
    try {
      await this.session.send("WebMCP.enable");
    } catch {
      for (const off of this.cleanup.splice(0)) off();
      return false;
    }
    this.enabled = true;
    await this.refreshFrames();
    return true;
  }

  async disable(): Promise<void> {
    if (!this.enabled) return;
    this.enabled = false;
    for (const off of this.cleanup.splice(0)) off();
    const err = new Error("CDP collector disabled");
    const confirmedIds = [...this.tickets.keys()];
    const activeTickets = [...this.tickets.values()];
    const pendingRejects = [...this.inFlightRejects];
    const parkedEntries = [...this.parked.values()];
    this.tickets.clear();
    this.pending.clear();
    this.inFlightByTool.clear();
    this.inFlightRejects.clear();
    this.parked.clear();
    for (const entry of parkedEntries) this.options.onCall?.({ ...entry.call, via: "agent" }, { ours: false });
    for (const ticket of activeTickets) ticket.reject(err);
    for (const rejectSend of pendingRejects) rejectSend(err);
    if (confirmedIds.length) {
      let cancelTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled(confirmedIds.map((id) => this.cancelInvocation(id))),
        new Promise<void>((r) => (cancelTimer = setTimeout(r, 1000))),
      ]);
      clearTimeout(cancelTimer);
    }
    try {
      await this.session.send("WebMCP.disable");
    } catch {
      /* ignore */
    }
  }

  /** Map CDP frame ids to URLs so tools can be matched to Playwright frames. */
  async refreshFrames(): Promise<void> {
    try {
      const { frameTree } = await this.session.send("Page.getFrameTree");
      const urls = new Map<string, string>();
      const visit = (node: any) => {
        if (node?.frame?.id) urls.set(node.frame.id, node.frame.url ?? "");
        for (const child of node?.childFrames ?? []) visit(child);
      };
      visit(frameTree);
      this.frameUrls = urls;
    } catch {
      /* Page domain unavailable; leave the map as is */
    }
  }

  frameUrl(frameId: string): string | undefined {
    return this.frameUrls.get(frameId);
  }

  /** Frame ids with this URL, in frame-tree order (parents before children, siblings in document order). */
  frameIdsFor(url: string): string[] {
    const out: string[] = [];
    for (const [id, u] of this.frameUrls) if (u === url) out.push(id);
    return out;
  }

  /** Native registrations currently known to the browser. */
  list(): CdpTool[] {
    return [...this.tools.values()];
  }

  find(name: string, frameId?: string): CdpTool | undefined {
    if (frameId) return this.tools.get(keyOf(frameId, name));
    return this.list().find((t) => t.name === name);
  }

  /**
   * Invoke a tool through the browser and wait for its response event.
   * While `WebMCP.invokeTool` is awaiting its `invocationId` reply, any
   * completions for the same tool are parked by `invocationId` so events
   * delivered ahead of the reply (or across concurrent invokes) resolve
   * cleanly without guessing ownership.
   */
  async invoke(
    name: string,
    input: Record<string, unknown>,
    frameId?: string,
    timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
    via: "fixture" | "agent" = "fixture",
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const tool = this.find(name, frameId);
    if (!tool) throw new Error(`CDP collector knows no tool named "${name}"`);
    signal?.throwIfAborted();
    const deadline = Date.now() + timeoutMs;
    this.inFlightByTool.set(name, (this.inFlightByTool.get(name) ?? 0) + 1);
    const sent = this.session.send("WebMCP.invokeTool", { frameId: tool.frameId, toolName: name, input });
    debug("invoke ->", name, tool.frameId, JSON.stringify(input));

    let invocationId: string;
    try {
      ({ invocationId } = await new Promise<{ invocationId: string }>((resolve, reject) => {
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(sendTimer);
          this.inFlightRejects.delete(onAbortSend);
          fn();
        };
        const onAbortSend = (err: Error) => finish(() => reject(err));
        this.inFlightRejects.add(onAbortSend);
        const sendTimer = setTimeout(() => {
          finish(() => reject(new Error(`Tool "${name}" did not respond within ${timeoutMs} ms`)));
        }, timeoutMs);
        sent.then(
          (res) => finish(() => resolve(res)),
          (err) => finish(() => reject(err)),
        );
      }));
    } catch (err) {
      debug("invoke failed", name, String((err as Error)?.message));
      void sent.then(
        (res) => {
          if (res?.invocationId) void this.cancelInvocation(res.invocationId);
        },
        () => {},
      );
      this.finishInFlight(name);
      throw err;
    }

    if (!this.enabled) {
      this.finishInFlight(name);
      void this.cancelInvocation(invocationId);
      throw new Error("CDP collector disabled");
    }

    const done = this.parked.get(invocationId);
    if (done) this.parked.delete(invocationId);
    this.finishInFlight(name);
    debug("invoke <-", name, invocationId, done ? "already responded" : "awaiting events");

    if (done) {
      this.options.onCall?.({ ...done.call, via }, { ours: true });
      return done.outcome;
    }

    return new Promise((resolve, reject) => {
      let detach = () => {};
      const ticket: Ticket = {
        via,
        resolve: (outcome) => {
          clearTimeout(timer);
          detach();
          resolve(outcome);
        },
        reject: (err) => {
          clearTimeout(timer);
          detach();
          reject(err);
        },
      };
      const timer = setTimeout(
        () => {
          if (this.tickets.get(invocationId) === ticket) this.tickets.delete(invocationId);
          this.pending.delete(invocationId);
          detach();
          void this.cancelInvocation(invocationId);
          reject(new Error(`Tool "${name}" did not respond within ${timeoutMs} ms`));
        },
        Math.max(0, deadline - Date.now()),
      );
      this.tickets.set(invocationId, ticket);
      // Cancel through the browser, as an agent would; the tool's own signal aborts and toolcancel fires.
      if (signal) {
        const cancel = () => void this.cancelInvocation(invocationId);
        if (signal.aborted) cancel();
        else {
          signal.addEventListener("abort", cancel, { once: true });
          detach = () => signal.removeEventListener("abort", cancel);
        }
      }
    });
  }

  /** Cancel one invocation through the browser. Resolves false when the browser no longer knows it. */
  async cancelInvocation(invocationId: string): Promise<boolean> {
    debug("cancel ->", invocationId);
    try {
      await this.session.send("WebMCP.cancelInvocation", { invocationId });
      return true;
    } catch (err) {
      debug("cancel failed", invocationId, String((err as Error)?.message));
      return false;
    }
  }

  /**
   * Cancel every pending invocation of a tool, whoever started it, waiting up
   * to `timeoutMs` for one to start. Resolves to the number canceled.
   */
  async cancelPending(name: string, timeoutMs = 5000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const ids = [...this.pending].filter(([, p]) => p.name === name).map(([id]) => id);
      if (ids.length) return (await Promise.all(ids.map((id) => this.cancelInvocation(id)))).filter(Boolean).length;
      if (Date.now() >= deadline) return 0;
      await sleep(25);
    }
  }

  private finishInFlight(name: string): void {
    const remaining = (this.inFlightByTool.get(name) ?? 0) - 1;
    if (remaining > 0) {
      this.inFlightByTool.set(name, remaining);
      return;
    }
    this.inFlightByTool.delete(name);
    for (const [id, entry] of [...this.parked]) {
      if (entry.call.name !== name) continue;
      this.parked.delete(id);
      this.options.onCall?.({ ...entry.call, via: "agent" }, { ours: false });
    }
  }

  private onToolsAdded(params: { tools: any[] }) {
    for (const t of params.tools ?? []) {
      const frame = t.stackTrace?.callFrames?.[0];
      this.tools.set(keyOf(t.frameId, t.name), {
        name: t.name,
        description: t.description ?? "",
        inputSchema: t.inputSchema,
        ...(t.outputSchema != null ? { outputSchema: t.outputSchema } : {}),
        annotations: t.annotations,
        frameId: t.frameId,
        backendNodeId: t.backendNodeId,
        location: frame ? { url: frame.url, line: (frame.lineNumber ?? 0) + 1, column: (frame.columnNumber ?? 0) + 1 } : undefined,
      });
    }
  }

  private onToolsRemoved(params: { tools: any[] }) {
    for (const t of params.tools ?? []) this.tools.delete(keyOf(t.frameId, t.name));
  }

  private onToolInvoked(params: { toolName: string; frameId: string; invocationId: string; input: unknown }) {
    this.pending.set(params.invocationId, {
      name: params.toolName,
      frameId: params.frameId,
      input: parseInput(params.input),
      startedAt: Date.now(),
    });
  }

  private onToolResponded(params: {
    invocationId: string;
    status: "Completed" | "Canceled" | "Error";
    output?: unknown;
    errorText?: string;
    exception?: { description?: string };
  }) {
    const entry = this.pending.get(params.invocationId);
    if (!entry) return;
    this.pending.delete(params.invocationId);
    const ticket = this.tickets.get(params.invocationId);
    if (ticket) this.tickets.delete(params.invocationId);
    const ok = params.status === "Completed";
    const canceled = params.status === "Canceled";
    const error = ok ? undefined : params.errorText || params.exception?.description || params.status;
    const output = decodeCdpOutput(params.output);
    const outcome: Outcome = { ok, result: output, error, ...(canceled ? { canceled } : {}) };
    const call: RecordedCall = {
      name: entry.name,
      args: entry.input,
      startedAt: entry.startedAt,
      durationMs: Date.now() - entry.startedAt,
      via: ticket ? ticket.via : "agent",
      source: "cdp" as const,
      ...(ok ? { result: output } : { error }),
      ...(canceled ? { canceled } : {}),
    };
    if (ticket) {
      this.options.onCall?.(call, { ours: true });
      ticket.resolve(outcome);
    } else if ((this.inFlightByTool.get(entry.name) ?? 0) > 0) {
      this.parked.set(params.invocationId, { call, outcome });
    } else {
      this.options.onCall?.(call, { ours: false });
    }
  }
}
