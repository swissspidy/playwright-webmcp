/**
 * A live view of the WebMCP tools in one page, fed by the CDP `WebMCP` and
 * `Page` domains, plus tool invocation that understands navigation.
 *
 * Two behaviours of Chromium's WebMCP domain shape this class (checked
 * against Chromium 156):
 *
 * - A cross-document navigation keeps the frame id but does not send
 *   `WebMCP.toolsRemoved` for the old document's tools. The new document's
 *   tools arrive as `toolsAdded` after `Page.frameNavigated`. The registry
 *   therefore drops a frame's tools itself when the frame navigates.
 * - An invocation still pending when its document unloads is answered with
 *   `status: "Completed"` and `output: []`. The registry reports such a call
 *   as `navigated` instead of passing the placeholder on as a result.
 */

import type { ToolSource } from "./source.js";
import { sameUrl, settleSource, waitForToolFrom } from "./source-utils.js";

export interface CdpLikeSession {
  send(method: string, params?: Record<string, unknown>): Promise<any>;
  on(event: string, handler: (params: any) => void): unknown;
  off?(event: string, handler: (params: any) => void): unknown;
  detach?(): Promise<unknown>;
}

export interface ToolAnnotations {
  readOnly?: boolean;
  untrustedContent?: boolean;
  consequential?: boolean;
  debugging?: boolean;
  [key: string]: unknown;
}

export interface ToolInfo {
  /** Opaque id of this registration; a re-registration under the same name gets a new one. */
  toolId?: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: ToolAnnotations;
  frameId: string;
}

export type InvokeOutcome =
  /** `parsed` is set when `output` is already a decoded JS value (e.g. from `Tool#execute()`), not a JSON-encoded string. */
  | { status: "completed"; output: unknown; parsed?: boolean }
  /** `stale` is set when the browser refused the invocation itself, e.g. because the registration is gone. */
  | { status: "error"; error: string; stale?: boolean; errorName?: string }
  | { status: "canceled" }
  /** The tool's document navigated away while the call was pending; `output` is set when the tool answered first. */
  | { status: "navigated"; url: string; output?: unknown; parsed?: boolean };

export class WebMcpUnsupportedError extends Error {
  override name = "WebMcpUnsupportedError";
  constructor() {
    super("This browser does not implement the CDP WebMCP domain. Launch Chromium with --enable-features=WebMCP.");
  }
}

export class ToolTimeoutError extends Error {
  override name = "ToolTimeoutError";
}

export interface RegistryOptions {
  /** How long to wait for a response after the tool's frame navigated away, before reporting the call as navigated. */
  navigationGraceMs?: number;
  /**
   * How long settle() waits, after the main frame navigates, for the new page to register its first
   * tool. Pages that hydrate register their tools some time after the load event. Default 2000 ms.
   */
  firstToolWaitMs?: number;
}

interface Frame {
  url: string;
  parentId?: string;
  /** Monotonically assigned per document lifecycle. */
  generation: number;
}

interface Pending {
  frameId: string;
  generation: number;
  trackedAtStart: boolean;
  resolve: (outcome: InvokeOutcome) => void;
  graceTimer?: ReturnType<typeof setTimeout>;
}

type Responded = { status: string; output?: unknown; errorText?: string; exception?: { description?: string } };

export class ToolRegistry implements ToolSource {
  private readonly tools = new Map<string, ToolInfo>();
  private readonly frames = new Map<string, Frame>();
  private readonly pending = new Map<string, Pending>();
  /** Responses that arrived before WebMCP.invokeTool returned their invocation id. */
  private readonly early = new Map<string, Responded>();
  private readonly listeners = new Set<() => void>();
  private readonly loadListeners = new Set<() => void>();
  private readonly loadRejectors = new Set<(err: Error) => void>();
  /** Told when the main frame moves to a history entry without a load event: same document, or restored from the back/forward cache. */
  private readonly historyListeners = new Set<(url: string) => void>();
  private readonly loading = new Set<string>();
  private readonly cdpCleanup: Array<() => void> = [];
  private readonly disposeController = new AbortController();
  private lastChange = Date.now();
  /** When the main frame last loaded a new document (or when the registry started). */
  private mainNavigatedAt = Date.now();
  private nextGeneration = 0;
  private startPromise?: Promise<void>;
  private cdpListenersAttached = false;
  private acceptingEvents = false;
  private disposed = false;
  mainFrameId = "";

  constructor(
    readonly session: CdpLikeSession,
    private readonly options: RegistryOptions = {},
  ) {}

  private detachCdp(): void {
    this.acceptingEvents = false;
    if (this.cdpCleanup.length) {
      for (const off of this.cdpCleanup.splice(0)) off();
      this.cdpListenersAttached = false;
    }
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error("ToolRegistry has been disposed");
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart().catch((err) => {
      this.startPromise = undefined;
      this.detachCdp();
      this.frames.clear();
      this.tools.clear();
      this.loading.clear();
      this.mainFrameId = "";
      throw err;
    });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    const s = this.session;
    this.acceptingEvents = true;
    if (!this.cdpListenersAttached) {
      this.cdpListenersAttached = true;
      const listen = (event: string, handler: (params: any) => void) => {
        const guarded = (params: any) => {
          if (!this.acceptingEvents || this.disposed) return;
          handler(params);
        };
        s.on(event, guarded);
        if (typeof s.off === "function") this.cdpCleanup.push(() => s.off!(event, guarded));
      };
      listen("WebMCP.toolsAdded", (p) => {
        for (const t of p.tools ?? []) {
          this.tools.set(key(t.frameId, t.name), {
            ...(t.toolId ? { toolId: t.toolId } : {}),
            name: t.name,
            description: t.description ?? "",
            inputSchema: t.inputSchema,
            outputSchema: t.outputSchema,
            annotations: t.annotations,
            frameId: t.frameId,
          });
        }
        this.changed();
      });
      listen("WebMCP.toolsRemoved", (p) => {
        for (const t of p.tools ?? []) {
          const k = key(t.frameId, t.name);
          // A removal for an older registration must not drop the newer one with the same name.
          if (t.toolId && this.tools.get(k)?.toolId && this.tools.get(k)?.toolId !== t.toolId) continue;
          this.tools.delete(k);
        }
        this.changed();
      });
      listen("WebMCP.toolResponded", (p) => this.onResponded(p));
      listen("Page.frameAttached", (p) => {
        if (!this.frames.has(p.frameId)) {
          this.frames.set(p.frameId, { url: "about:blank", parentId: p.parentFrameId, generation: ++this.nextGeneration });
        }
      });
      listen("Page.frameNavigated", (p) => {
        this.onFrameNavigated(p.frame);
        // A page restored from the back/forward cache fires no load event.
        if (!p.frame.parentId && p.type === "BackForwardCacheRestore") for (const l of [...this.historyListeners]) l(p.frame.url + (p.frame.urlFragment ?? ""));
      });
      listen("Page.frameDetached", (p) => this.dropFrame(p.frameId));
      // History API and fragment navigations: same document, same tools, new URL.
      listen("Page.navigatedWithinDocument", (p) => {
        const frame = this.frames.get(p.frameId);
        if (!frame) return;
        frame.url = p.url;
        this.changed();
        if (p.frameId === this.mainFrameId) for (const l of [...this.historyListeners]) l(p.url);
      });
      // A frame that is loading is about to replace its tools; settle() waits for it.
      listen("Page.frameStartedLoading", (p) => {
        this.loading.add(p.frameId);
        this.changed();
      });
      listen("Page.frameStoppedLoading", (p) => {
        this.loading.delete(p.frameId);
        this.changed();
      });
      listen("Page.loadEventFired", () => {
        for (const l of [...this.loadListeners]) l();
      });
    }
    await s.send("Page.enable");
    if (this.disposed) throw new Error("ToolRegistry has been disposed");
    const { frameTree } = await s.send("Page.getFrameTree");
    if (this.disposed) throw new Error("ToolRegistry has been disposed");
    const visit = (node: any, parentId?: string) => {
      // Preserve a newer frameNavigated event that arrived between Page.enable and Page.getFrameTree.
      if (!this.frames.has(node.frame.id)) {
        this.frames.set(node.frame.id, {
          url: (node.frame.url ?? "") + (node.frame.urlFragment ?? ""),
          parentId,
          generation: ++this.nextGeneration,
        });
      }
      for (const child of node.childFrames ?? []) visit(child, node.frame.id);
    };
    visit(frameTree);
    if (!this.mainFrameId) this.mainFrameId = frameTree.frame.id;
    try {
      await s.send("WebMCP.enable");
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      const code = (err as { code?: number })?.code;
      if (code === -32601 || /wasn't found|not found|not implemented|unknown domain/i.test(msg)) {
        throw new WebMcpUnsupportedError();
      }
      throw err;
    }
    if (this.disposed) throw new Error("ToolRegistry has been disposed");
  }

  /** Detach CDP listeners (when supported) and cancel pending waits/invocations. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disposeController.abort();
    this.detachCdp();
    for (const [id, p] of [...this.pending]) {
      this.forget(id);
      void this.session.send("WebMCP.cancelInvocation", { invocationId: id }).catch(() => {});
      p.resolve({ status: "canceled" });
    }
    const disposedErr = new Error("ToolRegistry has been disposed");
    for (const reject of [...this.loadRejectors]) reject(disposedErr);
    this.loadRejectors.clear();
    this.loadListeners.clear();
    this.historyListeners.clear();
    this.changed();
    this.listeners.clear();
  }

  /** The main frame's URL. */
  url(): string {
    return this.frames.get(this.mainFrameId)?.url ?? "";
  }

  /** Tools in every frame, main frame first. */
  list(): ToolInfo[] {
    const all = [...this.tools.values()];
    return [...all.filter((t) => t.frameId === this.mainFrameId), ...all.filter((t) => t.frameId !== this.mainFrameId)];
  }

  /** The tool with this name, preferring the main frame's. */
  get(name: string): ToolInfo | undefined {
    return this.tools.get(key(this.mainFrameId, name)) ?? this.list().find((t) => t.name === name);
  }

  /** Called whenever the tool list or a frame changes. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Resolves with the tool once it is registered, or undefined after `timeoutMs`. */
  waitForTool(name: string, timeoutMs: number, signal?: AbortSignal): Promise<ToolInfo | undefined> {
    return waitForToolFrom(
      {
        get: (n) => this.get(n),
        onChange: (l) => this.onChange(l),
        isDisposed: () => this.disposed,
      },
      name,
      timeoutMs,
      signal,
    );
  }

  /**
   * Resolves once no frame is loading and neither the tool list nor any frame has changed for
   * `quietMs`, or after `timeoutMs`. While the main frame has no tools, it also waits until
   * `firstToolWaitMs` after the main frame's last navigation, for a page that registers its tools late.
   */
  settle(quietMs = 150, timeoutMs = 5000): Promise<void> {
    return settleSource(
      {
        onChange: (l) => this.onChange(l),
        lastChangeAt: () => this.lastChange,
        isLoading: () => this.loading.size > 0,
        hasTools: () => this.hasMainFrameTools(),
        mainNavigatedAt: () => this.mainNavigatedAt,
        isDisposed: () => this.disposed,
      },
      quietMs,
      timeoutMs,
      this.options.firstToolWaitMs ?? 2000,
    );
  }

  private hasMainFrameTools(): boolean {
    for (const t of this.tools.values()) if (t.frameId === this.mainFrameId) return true;
    return false;
  }

  /** Invoke a tool and wait for its outcome. */
  async invoke(tool: ToolInfo, input: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<InvokeOutcome> {
    if (signal?.aborted || this.disposed) return { status: "canceled" };
    const effectiveSignal = signal ? AbortSignal.any([signal, this.disposeController.signal]) : this.disposeController.signal;
    const frame = this.frames.get(tool.frameId);
    const trackedAtStart = frame !== undefined;
    const generation = frame?.generation ?? 0;
    // One deadline covers both the command and the response.
    const deadline = Date.now() + timeoutMs;
    const timeoutError = () => new ToolTimeoutError(`Tool "${tool.name}" did not respond within ${timeoutMs} ms`);
    let invocationId: string;
    let sendTimer: ReturnType<typeof setTimeout> | undefined;
    let onSendAbort: (() => void) | undefined;
    try {
      // Prefer the registration id: it fails cleanly if the tool was re-registered in the meantime,
      // instead of reaching a different registration that happens to share the name.
      const target = tool.toolId ? { toolId: tool.toolId } : { toolName: tool.name };
      const sent: Promise<{ invocationId: string }> = this.session.send("WebMCP.invokeTool", { frameId: tool.frameId, ...target, input });
      const aborted = new Promise<"aborted">((resolve) => {
        onSendAbort = () => resolve("aborted");
        effectiveSignal.addEventListener("abort", onSendAbort, { once: true });
      });
      const reply = await Promise.race([sent, new Promise<"timeout">((resolve) => (sendTimer = setTimeout(() => resolve("timeout"), timeoutMs))), aborted]);
      if (reply === "timeout" || reply === "aborted") {
        // The command may still go through; cancel the invocation once its id is known.
        sent.then(
          ({ invocationId: late }) => void this.session.send("WebMCP.cancelInvocation", { invocationId: late }).catch(() => {}),
          () => {},
        );
        if (reply === "aborted") return { status: "canceled" };
        throw timeoutError();
      }
      invocationId = reply.invocationId;
    } catch (err) {
      if (err instanceof ToolTimeoutError) throw err;
      return { status: "error", error: String((err as Error)?.message ?? err), stale: true };
    } finally {
      clearTimeout(sendTimer);
      if (onSendAbort) effectiveSignal.removeEventListener("abort", onSendAbort);
    }
    const early = this.early.get(invocationId);
    if (early) {
      this.early.delete(invocationId);
      return this.outcome(early, tool.frameId, generation, trackedAtStart);
    }
    if (effectiveSignal.aborted) {
      void this.session.send("WebMCP.cancelInvocation", { invocationId }).catch(() => {});
      return { status: "canceled" };
    }
    const result = new Promise<InvokeOutcome>((resolve) => {
      this.pending.set(invocationId, { frameId: tool.frameId, generation, trackedAtStart, resolve });
      // The frame may have navigated or gone away between the command and now.
      const now = this.frames.get(tool.frameId);
      if ((trackedAtStart && !now) || (now && now.generation !== generation)) this.startGrace(invocationId);
    });
    const onAbort = () => {
      const entry = this.pending.get(invocationId);
      if (!entry) return;
      this.forget(invocationId);
      void this.session.send("WebMCP.cancelInvocation", { invocationId }).catch(() => {});
      entry.resolve({ status: "canceled" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          const entry = this.pending.get(invocationId);
          this.forget(invocationId);
          // The frame already navigated away and we were only waiting for a late answer.
          if (entry?.graceTimer) {
            entry.resolve({ status: "navigated", url: this.frames.get(entry.frameId)?.url ?? "" });
            return;
          }
          void this.session.send("WebMCP.cancelInvocation", { invocationId }).catch(() => {});
          reject(timeoutError());
        },
        Math.max(0, deadline - Date.now()),
      );
    });
    try {
      return await Promise.race([result, timeout]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** Navigate the main frame and wait for the load event and the tool list to settle. */
  async navigate(url: string, timeoutMs = 30_000): Promise<void> {
    const { loaded, res } = await this.withLoadWait(timeoutMs, () => this.session.send("Page.navigate", { url }));
    if (res?.errorText) {
      loaded.cancel();
      throw new Error(`Navigation to ${url} failed: ${res.errorText}`);
    }
    // Same-document navigations (only the fragment changed) fire no load event.
    if (!res?.loaderId) loaded.cancel();
    else await loaded.promise;
    await this.settle();
  }

  /** Go back in the session history. Resolves false when there is no previous entry. */
  async back(timeoutMs = 30_000): Promise<boolean> {
    if (this.disposed) throw new Error("ToolRegistry has been disposed");
    const { currentIndex, entries } = await this.session.send("Page.getNavigationHistory");
    if (this.disposed) throw new Error("ToolRegistry has been disposed");
    const entry = entries?.[currentIndex - 1];
    if (!entry) return false;
    // The entry may be in the same document or in the back/forward cache, which fire no load event.
    const { loaded } = await this.withLoadWait(timeoutMs, () => this.session.send("Page.navigateToHistoryEntry", { entryId: entry.id }), entry.url);
    await loaded.promise;
    await this.settle();
    return true;
  }

  async reload(timeoutMs = 30_000): Promise<void> {
    const { loaded } = await this.withLoadWait(timeoutMs, () => this.session.send("Page.reload"));
    await loaded.promise;
    await this.settle();
  }

  /** Start waiting for the load event, then send the command; stop waiting if the command fails. */
  private async withLoadWait<T>(timeoutMs: number, command: () => Promise<T>, historyUrl?: string) {
    if (this.disposed) throw new Error("ToolRegistry has been disposed");
    const loaded = this.waitForLoad(timeoutMs, historyUrl);
    // Observed right away, so a load timeout nobody awaits (the command failed) is no unhandled rejection.
    loaded.promise.catch(() => {});
    try {
      return { loaded, res: await command() };
    } catch (err) {
      loaded.cancel();
      throw err;
    }
  }

  /**
   * `historyUrl`: the URL of the history entry being navigated to. Such a navigation can also end
   * without a load event (same document, back/forward cache); only one that reaches this URL counts.
   */
  private waitForLoad(timeoutMs: number, historyUrl?: string): { promise: Promise<void>; cancel: () => void } {
    if (this.disposed) return { promise: Promise.reject(new Error("ToolRegistry has been disposed")), cancel: () => {} };
    let cancel = () => {};
    const promise = new Promise<void>((resolve, reject) => {
      const stop = () => {
        clearTimeout(timer);
        this.loadListeners.delete(done);
        this.loadRejectors.delete(fail);
        this.historyListeners.delete(onHistory);
      };
      const done = () => {
        stop();
        resolve();
      };
      const fail = (err: Error) => {
        stop();
        reject(err);
      };
      const timer = setTimeout(() => fail(new Error(`Page did not finish loading within ${timeoutMs} ms`)), timeoutMs);
      // Another same-document navigation (the page's own pushState, say) is not this one.
      const onHistory = (url: string) => {
        if (historyUrl !== undefined && sameUrl(url, historyUrl)) done();
      };
      cancel = done;
      this.loadListeners.add(done);
      this.loadRejectors.add(fail);
      if (historyUrl !== undefined) this.historyListeners.add(onHistory);
    });
    return { promise, cancel };
  }

  private outcome(p: Responded, frameId: string, generation: number, trackedAtStart: boolean): InvokeOutcome {
    const frame = this.frames.get(frameId);
    const navigated = (trackedAtStart && !frame) || (frame !== undefined && frame.generation !== generation);
    if (p.status === "Completed") {
      if (!navigated) return { status: "completed", output: p.output };
      const placeholder = Array.isArray(p.output) && p.output.length === 0;
      return { status: "navigated", url: frame?.url ?? "", ...(placeholder ? {} : { output: p.output }) };
    }
    if (p.status === "Canceled") return navigated ? { status: "navigated", url: frame?.url ?? "" } : { status: "canceled" };
    return { status: "error", error: p.errorText || p.exception?.description || p.status };
  }

  private onResponded(p: Responded & { invocationId: string }) {
    const entry = this.pending.get(p.invocationId);
    if (!entry) {
      // Either a response that beat its command reply, or a stale duplicate; keep a few.
      this.early.set(p.invocationId, p);
      while (this.early.size > 50) this.early.delete(this.early.keys().next().value!);
      return;
    }
    this.forget(p.invocationId);
    entry.resolve(this.outcome(p, entry.frameId, entry.generation, entry.trackedAtStart));
  }

  private forget(invocationId: string) {
    const entry = this.pending.get(invocationId);
    if (entry?.graceTimer) clearTimeout(entry.graceTimer);
    this.pending.delete(invocationId);
  }

  private startGrace(invocationId: string) {
    const entry = this.pending.get(invocationId);
    if (!entry || entry.graceTimer) return;
    entry.graceTimer = setTimeout(() => {
      this.pending.delete(invocationId);
      entry.resolve({ status: "navigated", url: this.frames.get(entry.frameId)?.url ?? "" });
    }, this.options.navigationGraceMs ?? 2000);
  }

  private onFrameNavigated(frame: { id: string; url: string; parentId?: string; urlFragment?: string }) {
    this.frames.set(frame.id, {
      url: frame.url + (frame.urlFragment ?? ""),
      parentId: frame.parentId,
      generation: ++this.nextGeneration,
    });
    if (!frame.parentId) {
      this.mainFrameId = frame.id;
      this.mainNavigatedAt = Date.now();
    }
    // The old document is gone; so are its tools and its child frames.
    for (const [k, t] of this.tools) if (t.frameId === frame.id) this.tools.delete(k);
    for (const [id, f] of this.frames) if (f.parentId === frame.id) this.dropFrame(id);
    for (const [id, p] of this.pending) if (p.frameId === frame.id) this.startGrace(id);
    this.changed();
  }

  private dropFrame(frameId: string) {
    const hadFrame = this.frames.delete(frameId);
    const wasLoading = this.loading.delete(frameId);
    let touched = hadFrame || wasLoading;
    for (const [k, t] of this.tools) {
      if (t.frameId === frameId) {
        this.tools.delete(k);
        touched = true;
      }
    }
    for (const [id, f] of this.frames) if (f.parentId === frameId) this.dropFrame(id);
    for (const [id, p] of this.pending) {
      if (p.frameId === frameId) {
        this.startGrace(id);
        touched = true;
      }
    }
    if (touched) this.changed();
  }

  private changed() {
    this.lastChange = Date.now();
    for (const l of [...this.listeners]) l();
  }
}

function key(frameId: string, name: string) {
  return `${frameId}::${name}`;
}
