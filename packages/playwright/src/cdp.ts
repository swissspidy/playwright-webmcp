/**
 * Collector for the CDP `WebMCP` domain. It sees every tool
 * registration and invocation the browser mediates, including calls made by
 * Chrome's own agent or by other CDP clients, which page scripts cannot see.
 *
 * The session is abstracted to the two methods Playwright's CDPSession has,
 * so the collector can be unit tested with a scripted session.
 */
import type { RecordedCall } from "@swissspidy/webmcp-lint";
import { decodeCdpOutput } from "./protocol.js";

/** Default time to wait for a tool invocation to respond once started. */
export const DEFAULT_CALL_TIMEOUT_MS = 30_000;

const debug = process.env.WEBMCP_DEBUG ? (...args: unknown[]) => console.error(`[webmcp cdp ${new Date().toISOString().slice(11, 23)}]`, ...args) : () => {};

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
  /** The invoke() call that started this invocation, when it was ours. */
  ticket?: Ticket;
}

/**
 * One invoke() call. Created before WebMCP.invokeTool is sent because the
 * browser can deliver toolInvoked and toolResponded in the same chunk as the
 * command's response, in which case the events are dispatched before the
 * response's promise continuation runs.
 */
interface Ticket {
  name: string;
  via: "fixture" | "agent";
  invocationId?: string;
  /** True once the command response has named the invocation id this ticket belongs to. */
  confirmed: boolean;
  outcome?: Outcome;
  /** A completed call recorded while the claim was still provisional. */
  held?: RecordedCall;
  resolve?: (outcome: Outcome) => void;
  reject?: (err: Error) => void;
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
  /** invoke() calls whose invocation id is not known yet, per tool name, oldest first. */
  private readonly waiting = new Map<string, Ticket[]>();
  /** All invoke() calls for a tool whose WebMCP.invokeTool command response has not settled yet. */
  private readonly unconfirmed = new Map<string, Set<Ticket>>();
  /** invoke() calls by invocation id. */
  private readonly tickets = new Map<string, Ticket>();
  /**
   * Completed calls provisionally held by one unconfirmed invoke() and released while another
   * concurrent invoke() for the same tool was still awaiting its command response.
   */
  private readonly held = new Map<string, { call: RecordedCall; outcome: Outcome }>();
  /** Outcomes of recent invocations, so an invoke() that learns its id late can still find its response. */
  private readonly recent = new Map<string, Outcome>();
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
    const confirmedIds = [...this.tickets.entries()].filter(([, t]) => t.confirmed && !t.outcome).map(([id]) => id);
    const unconfirmed = [...this.unconfirmed.values()].flatMap((set) => [...set]);
    const active = new Set<Ticket>([...this.tickets.values(), ...unconfirmed]);
    this.tickets.clear();
    this.pending.clear();
    this.waiting.clear();
    this.unconfirmed.clear();
    for (const ticket of unconfirmed) this.release(ticket);
    for (const [id, entry] of this.held) {
      this.held.delete(id);
      this.options.onCall?.({ ...entry.call, via: "agent" }, { ours: false });
    }
    for (const ticket of active) ticket.reject?.(err);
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
   * A ticket is queued under the tool's name before the command is sent, so
   * the toolInvoked event can claim it whether it arrives before or after the
   * command's response. A claim made before the response is provisional: the
   * response's invocation id confirms it, or hands the claimed invocation
   * back as someone else's.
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
    const ticket: Ticket = { name, via, confirmed: false };
    const queue = this.waiting.get(name) ?? [];
    queue.push(ticket);
    this.waiting.set(name, queue);
    const inFlightUnconfirmed = this.unconfirmed.get(name) ?? new Set();
    inFlightUnconfirmed.add(ticket);
    this.unconfirmed.set(name, inFlightUnconfirmed);
    const sent = this.session.send("WebMCP.invokeTool", { frameId: tool.frameId, toolName: name, input });
    let invocationId: string;
    debug("invoke ->", name, tool.frameId, JSON.stringify(input));
    try {
      ({ invocationId } = await new Promise<{ invocationId: string }>((resolve, reject) => {
        let done = false;
        const finish = (fn: () => void) => {
          if (done) return;
          done = true;
          clearTimeout(sendTimer);
          ticket.reject = undefined;
          fn();
        };
        const sendTimer = setTimeout(() => {
          finish(() => reject(new Error(`Tool "${name}" did not respond within ${timeoutMs} ms`)));
        }, timeoutMs);
        ticket.reject = (err) => finish(() => reject(err));
        sent.then(
          (res) => finish(() => resolve(res)),
          (err) => finish(() => reject(err)),
        );
      }));
      debug("invoke <-", name, invocationId, ticket.outcome ? "already responded" : ticket.invocationId ? "claimed" : "awaiting events");
    } catch (err) {
      debug("invoke failed", name, String((err as Error)?.message));
      void sent.then(
        (res) => {
          if (res?.invocationId) void this.cancelInvocation(res.invocationId);
        },
        () => {},
      );
      this.dropUnconfirmed(ticket);
      this.unqueue(ticket);
      this.release(ticket);
      this.flushHeldFor(name);
      throw err;
    }
    this.dropUnconfirmed(ticket);
    this.unqueue(ticket);
    if (!this.enabled) {
      this.release(ticket);
      this.flushHeldFor(name);
      void this.cancelInvocation(invocationId);
      throw new Error("CDP collector disabled");
    }
    if (ticket.invocationId !== undefined && ticket.invocationId !== invocationId) {
      // The events that claimed this ticket belonged to another invocation of the same tool
      // (another concurrent invoke(), another client's, or the browser's own agent) that landed first.
      debug("invoke rebinding", name, "claimed", ticket.invocationId, "actual", invocationId);
      this.release(ticket);
    }
    // If another unconfirmed concurrent invoke() provisionally claimed OUR invocationId, take it over cleanly.
    const other = this.tickets.get(invocationId);
    if (other && other !== ticket && !other.confirmed) {
      ticket.invocationId = invocationId;
      if (other.held) ticket.held = { ...other.held, via: ticket.via };
      if (other.outcome) ticket.outcome = other.outcome;
      other.invocationId = undefined;
      other.held = undefined;
      other.outcome = undefined;
      const inFlight = this.pending.get(invocationId);
      if (inFlight) inFlight.ticket = ticket;
      this.tickets.set(invocationId, ticket);
    }
    // If another ticket already released a completed call for our invocationId into `held`, claim it now.
    const parked = this.held.get(invocationId);
    if (parked && ticket.invocationId === undefined) {
      this.held.delete(invocationId);
      ticket.invocationId = invocationId;
      ticket.held = { ...parked.call, via: ticket.via };
      ticket.outcome = parked.outcome;
    }
    this.flushHeldFor(name);
    ticket.confirmed = true;
    // Cancel through the browser, as an agent would; the tool's own signal aborts and toolcancel fires.
    // Once the invocation settles or times out (which cancels it), detach the listener.
    let detach = () => {};
    if (signal) {
      const cancel = () => void this.cancelInvocation(invocationId);
      if (signal.aborted) cancel();
      else {
        signal.addEventListener("abort", cancel, { once: true });
        detach = () => signal.removeEventListener("abort", cancel);
      }
    }
    const settled = (outcome: Outcome) => {
      detach();
      return outcome;
    };
    if (ticket.held) {
      this.options.onCall?.(ticket.held, { ours: true });
      ticket.held = undefined;
    }
    if (ticket.outcome) return settled(ticket.outcome);
    if (ticket.invocationId === undefined) {
      this.unqueue(ticket);
      // The response for our id may already have gone by while the ticket was bound elsewhere.
      const done = this.recent.get(invocationId);
      if (done) return settled(done);
      const inFlight = this.pending.get(invocationId);
      if (inFlight) inFlight.ticket = ticket;
      // Otherwise the events have not arrived yet; bind the ticket to the id so they find it.
      ticket.invocationId = invocationId;
      this.tickets.set(invocationId, ticket);
    }
    return new Promise((resolve, reject) => {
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
      ticket.resolve = (outcome) => {
        clearTimeout(timer);
        resolve(settled(outcome));
      };
      ticket.reject = (err) => {
        clearTimeout(timer);
        detach();
        reject(err);
      };
      if (ticket.outcome) ticket.resolve(ticket.outcome);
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
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
  }

  private dropUnconfirmed(ticket: Ticket): void {
    const set = this.unconfirmed.get(ticket.name);
    if (!set) return;
    set.delete(ticket);
    if (!set.size) this.unconfirmed.delete(ticket.name);
  }

  /** Emit any parked completed calls for a tool once no unconfirmed invoke() can still claim them. */
  private flushHeldFor(name: string): void {
    if ((this.unconfirmed.get(name)?.size ?? 0) > 0) return;
    for (const [id, entry] of [...this.held]) {
      if (entry.call.name !== name) continue;
      this.held.delete(id);
      this.options.onCall?.({ ...entry.call, via: "agent" }, { ours: false });
    }
  }

  /** Undo a provisional claim: the invocation the ticket took was not ours after all. */
  private release(ticket: Ticket): void {
    const id = ticket.invocationId;
    if (id === undefined) return;
    const claimed = this.pending.get(id);
    if (claimed?.ticket === ticket) claimed.ticket = undefined;
    if (this.tickets.get(id) === ticket) this.tickets.delete(id);
    if (ticket.held) {
      if ((this.unconfirmed.get(ticket.name)?.size ?? 0) > 0 && ticket.outcome) {
        // Another concurrent invoke() for this tool may own this invocationId; hold until it confirms.
        this.held.set(id, { call: ticket.held, outcome: ticket.outcome });
      } else {
        this.options.onCall?.({ ...ticket.held, via: "agent" }, { ours: false });
      }
    }
    ticket.invocationId = undefined;
    ticket.outcome = undefined;
    ticket.held = undefined;
  }

  private remember(invocationId: string, outcome: Outcome): void {
    this.recent.set(invocationId, outcome);
    while (this.recent.size > 100) this.recent.delete(this.recent.keys().next().value!);
  }

  private unqueue(ticket: Ticket): void {
    const queue = this.waiting.get(ticket.name);
    if (!queue) return;
    const at = queue.indexOf(ticket);
    if (at >= 0) queue.splice(at, 1);
    if (!queue.length) this.waiting.delete(ticket.name);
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
    let ticket = this.tickets.get(params.invocationId);
    if (!ticket) {
      // Events beat the command response: the oldest invoke() waiting on this tool is the one.
      const claimed = this.waiting.get(params.toolName)?.shift();
      if (claimed) {
        if (!this.waiting.get(params.toolName)?.length) this.waiting.delete(params.toolName);
        claimed.invocationId = params.invocationId;
        this.tickets.set(params.invocationId, claimed);
        ticket = claimed;
      }
    }
    this.pending.set(params.invocationId, {
      name: params.toolName,
      frameId: params.frameId,
      input: parseInput(params.input),
      startedAt: Date.now(),
      ticket,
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
    const ticket = entry.ticket;
    // Keep provisional ticket mapped until confirmation only if it hasn't confirmed yet?
    // Delete the ticket mapping once settled unless another concurrent ticket may still steal it via `held`.
    if (this.tickets.get(params.invocationId) === ticket) this.tickets.delete(params.invocationId);
    const ok = params.status === "Completed";
    const canceled = params.status === "Canceled";
    const error = ok ? undefined : params.errorText || params.exception?.description || params.status;
    const output = decodeCdpOutput(params.output);
    const outcome: Outcome = { ok, result: output, error, ...(canceled ? { canceled } : {}) };
    this.remember(params.invocationId, outcome);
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
    // A provisional claim is reported once the command response confirms whose invocation it was.
    if (ticket && !ticket.confirmed) {
      ticket.held = call;
      ticket.outcome = outcome;
      // Keep the ticket discoverable by invocationId while unconfirmed so a concurrent owner can steal it.
      this.tickets.set(params.invocationId, ticket);
    } else if (!ticket && (this.unconfirmed.get(entry.name)?.size ?? 0) > 0) {
      // Another concurrent invoke() for this tool is still waiting for its command reply (e.g. after
      // a provisional ticket takeover); hold until that command confirms or all unconfirmed finish.
      this.held.set(params.invocationId, { call, outcome });
    } else {
      this.options.onCall?.(call, { ours: Boolean(ticket) });
      if (ticket) {
        ticket.outcome = outcome;
        ticket.resolve?.(outcome);
      }
    }
  }
}
