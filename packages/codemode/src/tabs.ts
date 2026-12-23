/**
 * A `ToolSource` for Chrome extensions that needs no `debugger` permission: it reaches a tab's
 * tools through `document.modelContext` in a content script, and follows the tab's navigations
 * with `chrome.webNavigation`.
 *
 * The extension needs the `scripting` and `webNavigation` permissions and host permissions for
 * the pages it drives. It does not need a content script in its manifest: the agent is injected
 * into every document the tab loads.
 */
import { WebMcpUnsupportedError, ToolTimeoutError, type InvokeOutcome, type ToolInfo } from "./registry.js";
import type { ToolSource } from "./source.js";
import { sameUrl, settleSource, toolSignature, waitForToolFrom } from "./source-utils.js";
import { tabAgent } from "./tab-agent.js";

export interface ChromeTabSourceOptions {
  /** Defaults to the global `chrome`. */
  chrome?: any;
  /** How long to wait for an answer after the tool's document went away, before reporting the call as navigated. Default 2000. */
  navigationGraceMs?: number;
  /** After a navigation, how long settle() waits for a page without tools to register its first one. Default 2000. */
  firstToolWaitMs?: number;
}

interface Pending {
  generation: number;
  tool: ToolInfo;
  resolve: (outcome: InvokeOutcome) => void;
  graceTimer?: ReturnType<typeof setTimeout>;
}

/** A main-frame event a load wait may be waiting for. */
type LoadEvent =
  | { kind: "started"; url: string }
  | { kind: "completed"; url: string; documentId?: string }
  | { kind: "same-document"; url: string }
  | { kind: "error"; url: string; error: string };

interface AgentTool {
  id: string;
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
  outputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

type WebNavigationDetails = {
  tabId: number;
  frameId: number;
  url: string;
  documentId?: string;
  documentLifecycle?: string;
  error?: string;
};

/**
 * Drive a tab's tools from a Chrome extension without `chrome.debugger`.
 *
 * ```ts
 * const source = chromeTabSource(tab.id);
 * const codeMode = await CodeMode.create(source, { quickjs });
 * // Later: source.dispose();
 * ```
 */
export function chromeTabSource(tabId: number, options: ChromeTabSourceOptions = {}): ChromeTabSource {
  return new ChromeTabSource(tabId, options);
}

export class ChromeTabSource implements ToolSource {
  private readonly chrome: any;
  /** Port name shared with the injected agent; unique per source, so several sources can coexist. */
  private readonly channel = `webmcp-codemode:${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
  private tools: ToolInfo[] = [];
  /** Cached tool signatures by `${frameId}::${name}` to avoid O(N^2) scans in onTools(). */
  private toolIndex = new Map<string, { info: ToolInfo; sig: string }>();
  /** The newest snapshot id the agent listed for each tool name. */
  private latest = new Map<string, AgentTool>();
  /** The newest snapshot id the agent had handed out when it sent its last listing. */
  private listedUpTo = 0;
  private readonly pending = new Map<string, Pending>();
  private readonly listeners = new Set<() => void>();
  private readonly loadListeners = new Set<(event: LoadEvent) => void>();
  private readonly cleanup: Array<() => void> = [];
  /** In-flight injections keyed by documentId (or "" for current main frame) to prevent duplicate port churn. */
  private readonly injecting = new Map<string, Promise<boolean>>();
  private port: any;
  private currentUrl = "";
  private documentId: string | undefined;
  /** Incremented on every cross-document navigation of the main frame. */
  private generation = 0;
  private loading = false;
  private supported: boolean | undefined;
  private helloWaiters = new Set<() => void>();
  private lastChange = Date.now();
  private mainNavigatedAt = Date.now();
  private nextCall = 0;
  private started = false;
  private disposed = false;

  constructor(
    readonly tabId: number,
    private readonly options: ChromeTabSourceOptions = {},
  ) {
    this.chrome = options.chrome ?? (globalThis as any).chrome;
    if (!this.chrome?.scripting || !this.chrome?.webNavigation)
      throw new TypeError('chrome.scripting and chrome.webNavigation are not available. Add the "scripting" and "webNavigation" permissions.');
  }

  async start(): Promise<void> {
    // A disposed source (closed tab, failed start, dispose()) stays disposed.
    if (this.disposed) throw new Error(`The source for tab ${this.tabId} has been disposed`);
    if (this.started) return;
    this.started = true;
    const c = this.chrome;
    const listen = (event: any, handler: (...args: any[]) => void) => {
      event.addListener(handler);
      this.cleanup.push(() => event.removeListener(handler));
    };
    const main = (d: WebNavigationDetails) => d.tabId === this.tabId && d.frameId === 0 && d.documentLifecycle !== "prerender";

    listen(c.runtime.onConnect, (port: any) => this.onConnect(port));
    listen(c.webNavigation.onBeforeNavigate, (d: WebNavigationDetails) => {
      if (!main(d)) return;
      this.loading = true;
      this.changed();
      this.loadEvent({ kind: "started", url: d.url });
    });
    listen(c.webNavigation.onCommitted, (d: WebNavigationDetails) => {
      if (main(d)) this.onCommitted(d);
    });
    // The agent may not be injectable right at commit; try again once the document has parsed.
    listen(c.webNavigation.onDOMContentLoaded, (d: WebNavigationDetails) => {
      if (main(d) && !this.port) void this.inject(d.documentId);
    });
    listen(c.webNavigation.onCompleted, (d: WebNavigationDetails) => {
      if (!main(d)) return;
      if (!this.port) void this.inject(d.documentId);
      this.loading = false;
      this.changed();
      this.loadEvent({ kind: "completed", url: d.url, documentId: d.documentId });
    });
    listen(c.webNavigation.onErrorOccurred, (d: WebNavigationDetails) => {
      if (!main(d)) return;
      this.loading = false;
      this.changed();
      this.loadEvent({ kind: "error", url: d.url, error: d.error ?? "navigation failed" });
    });
    const sameDocument = (d: WebNavigationDetails) => {
      if (!main(d)) return;
      this.currentUrl = d.url;
      this.changed();
      this.loadEvent({ kind: "same-document", url: d.url });
    };
    listen(c.webNavigation.onHistoryStateUpdated, sameDocument);
    listen(c.webNavigation.onReferenceFragmentUpdated, sameDocument);
    listen(c.tabs.onRemoved, (removedTabId: number) => {
      if (removedTabId === this.tabId) this.dispose();
    });

    try {
      await this.connectToTab();
    } catch (err) {
      // A failed start is final: nothing keeps listening for a tab this source never reached.
      this.dispose();
      throw err;
    }
  }

  private async connectToTab(): Promise<void> {
    const tab = await this.chrome.tabs.get(this.tabId);
    this.currentUrl = tab.url ?? tab.pendingUrl ?? "";
    this.loading = tab.status === "loading";
    let cancelHello = () => {};
    const hello = new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.helloWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, 2000);
      cancelHello = done;
      this.helloWaiters.add(done);
    });
    // Pages the extension may not script (chrome://, the Web Store) have no tools; that is not fatal.
    if (await this.inject()) await hello;
    else cancelHello();
    if (this.supported === false) throw new WebMcpUnsupportedError();
  }

  /** Stop listening, disconnect from the page, and fail calls or navigations still waiting. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const off of this.cleanup.splice(0)) off();
    try {
      this.port?.disconnect();
    } catch {
      // already closed
    }
    this.port = undefined;
    for (const w of [...this.helloWaiters]) w();
    this.helloWaiters.clear();
    this.loadEvent({ kind: "error", url: this.currentUrl, error: `Tab ${this.tabId} is gone` });
    this.loadListeners.clear();
    for (const [id, p] of this.pending) {
      this.forget(id);
      p.resolve({ status: "error", error: `Tab ${this.tabId} is gone` });
    }
    this.changed();
  }

  url(): string {
    return this.currentUrl;
  }

  list(): ToolInfo[] {
    return [...this.tools];
  }

  get(name: string): ToolInfo | undefined {
    return this.tools.find((t) => t.name === name);
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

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

  settle(quietMs = 150, timeoutMs = 5000): Promise<void> {
    return settleSource(
      {
        onChange: (l) => this.onChange(l),
        lastChangeAt: () => this.lastChange,
        isLoading: () => this.loading,
        hasTools: () => this.tools.length > 0,
        mainNavigatedAt: () => this.mainNavigatedAt,
        isDisposed: () => this.disposed,
      },
      quietMs,
      timeoutMs,
      this.options.firstToolWaitMs ?? 2000,
    );
  }

  async invoke(tool: ToolInfo, input: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<InvokeOutcome> {
    if (signal?.aborted) return { status: "canceled" };
    const port = this.port;
    // The tool belongs to a document that is gone, or the page is not connected: nothing ran.
    if (this.disposed) return { status: "error", error: `Tab ${this.tabId} is gone` };
    if (!port || !tool.toolId || tool.frameId !== this.documentKey()) return { status: "error", error: "The tool's page is gone", stale: true };
    const id = String(++this.nextCall);
    const generation = this.generation;
    const result = new Promise<InvokeOutcome>((resolve) => this.pending.set(id, { generation, tool, resolve }));
    try {
      port.postMessage({ type: "invoke", id, toolId: tool.toolId, input });
    } catch {
      this.forget(id);
      return { status: "error", error: "The tool's page is gone", stale: true };
    }
    const sendCancel = () => {
      const activePort = this.generation === generation ? this.port : undefined;
      try {
        activePort?.postMessage({ type: "cancel", id });
      } catch {
        // the page is gone already
      }
    };
    const onAbort = () => {
      const entry = this.pending.get(id);
      if (!entry) return;
      this.forget(id);
      sendCancel();
      entry.resolve({ status: "canceled" });
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const entry = this.pending.get(id);
        this.forget(id);
        // The document already went away and the call was only waiting for that to be confirmed.
        if (entry?.graceTimer) {
          entry.resolve({ status: "navigated", url: this.currentUrl });
          return;
        }
        sendCancel();
        reject(new ToolTimeoutError(`Tool "${tool.name}" did not respond within ${timeoutMs} ms`));
      }, timeoutMs);
    });
    try {
      return await Promise.race([result, timeout]);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async navigate(url: string, timeoutMs = 30_000): Promise<void> {
    if (this.disposed) throw new Error(`Navigation to ${url} failed: Tab ${this.tabId} is gone`);
    const loaded = this.waitForLoad(timeoutMs, (e, committed) => {
      if (e.kind === "same-document") return sameUrl(e.url, url);
      return committed;
    });
    try {
      await this.chrome.tabs.update(this.tabId, { url });
    } catch (err) {
      loaded.cancel();
      throw err;
    }
    const error = await loaded.promise;
    if (error) throw new Error(`Navigation to ${url} failed: ${error}`);
    await this.settle();
  }

  async back(timeoutMs = 30_000): Promise<boolean> {
    if (this.disposed) throw new Error(`Going back failed: Tab ${this.tabId} is gone`);
    const loaded = this.waitForLoad(timeoutMs, (e, committed) => e.kind === "same-document" || committed);
    try {
      await this.chrome.tabs.goBack(this.tabId);
    } catch {
      // No previous entry.
      loaded.cancel();
      return false;
    }
    const error = await loaded.promise;
    if (error) throw new Error(`Going back failed: ${error}`);
    await this.settle();
    return true;
  }

  async reload(timeoutMs = 30_000): Promise<void> {
    if (this.disposed) throw new Error(`Reload failed: Tab ${this.tabId} is gone`);
    const loaded = this.waitForLoad(timeoutMs, (e, committed) => committed);
    try {
      await this.chrome.tabs.reload(this.tabId);
    } catch (err) {
      loaded.cancel();
      throw err;
    }
    const error = await loaded.promise;
    if (error) throw new Error(`Reload failed: ${error}`);
    await this.settle();
  }

  /**
   * Waits for the main-frame event that ends the navigation the caller is about to start, and
   * resolves with its error text if it failed. Rejects after `timeoutMs`.
   *
   * The first navigation that starts after the wait began is the caller's. Its failure ends the
   * wait, including an abort (another navigation interrupted it); the abort of a load that was
   * already running (the one the caller's navigation interrupted) does not. `accept` decides which
   * completions end it: it sees each completion or same-document change, and whether a document has
   * been committed since the wait began and the event is that document's completion. A completion
   * that still belongs to the previous document (Chrome can deliver it after the new navigation
   * started) is not.
   */
  private waitForLoad(
    timeoutMs: number,
    accept: (event: LoadEvent, committed: boolean) => boolean,
  ): { promise: Promise<string | undefined>; cancel: () => void } {
    const startGeneration = this.generation;
    let startedUrl: string | undefined;
    let cancel = () => {};
    const promise = new Promise<string | undefined>((resolve, reject) => {
      const done = (event: LoadEvent) => {
        if (event.kind === "started") {
          startedUrl ??= event.url;
          return;
        }
        if (event.kind === "error") {
          const own = !aborted(event) || (startedUrl !== undefined && sameUrl(event.url, startedUrl));
          if (!own) return;
          clearTimeout(timer);
          this.loadListeners.delete(done);
          resolve(event.error);
          return;
        }
        const committed =
          event.kind === "completed" && this.generation > startGeneration && (!event.documentId || !this.documentId || event.documentId === this.documentId);
        if (!accept(event, committed)) return;
        clearTimeout(timer);
        this.loadListeners.delete(done);
        resolve(undefined);
      };
      const timer = setTimeout(() => {
        this.loadListeners.delete(done);
        reject(new Error(`Page did not finish loading within ${timeoutMs} ms`));
      }, timeoutMs);
      cancel = () => {
        clearTimeout(timer);
        this.loadListeners.delete(done);
        resolve(undefined);
      };
      this.loadListeners.add(done);
    });
    promise.catch(() => {});
    return { promise, cancel };
  }

  private loadEvent(event: LoadEvent) {
    for (const l of [...this.loadListeners]) l(event);
  }

  /** The `frameId` of the tools of the current document: tools of an earlier one never match it. */
  private documentKey(): string {
    return this.documentId ?? `generation-${this.generation}`;
  }

  /** Inject the agent into the main frame's document (the current one if no id is given). Deduplicates concurrent calls for the same document. */
  private inject(documentId?: string): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    const key = documentId ?? "";
    const inflight = this.injecting.get(key);
    if (inflight) return inflight;
    const promise: Promise<boolean> = (async () => {
      try {
        await this.chrome.scripting.executeScript({
          target: documentId ? { tabId: this.tabId, documentIds: [documentId] } : { tabId: this.tabId, frameIds: [0] },
          func: tabAgent,
          args: [this.channel],
          injectImmediately: true,
        });
        return true;
      } catch {
        return false;
      }
    })().finally(() => {
      if (this.injecting.get(key) === promise) this.injecting.delete(key);
    });
    this.injecting.set(key, promise);
    return promise;
  }

  private onCommitted(d: WebNavigationDetails) {
    this.generation++;
    this.documentId = d.documentId;
    this.currentUrl = d.url;
    this.mainNavigatedAt = Date.now();
    this.tools = [];
    this.toolIndex.clear();
    this.latest = new Map();
    this.listedUpTo = 0;
    // The old document's port closes on its own; it is no longer the one calls go to.
    this.port = undefined;
    // Calls on the old document are cut short by the navigation.
    for (const [id, p] of this.pending) {
      if (p.generation >= this.generation) continue;
      this.forget(id);
      p.resolve({ status: "navigated", url: d.url });
    }
    this.changed();
    void this.inject(d.documentId);
  }

  private onConnect(port: any) {
    if (port.name !== this.channel) return;
    const sender = port.sender ?? {};
    // Only the tab's current main-frame document.
    if (
      this.disposed ||
      sender.tab?.id !== this.tabId ||
      (sender.frameId ?? 0) !== 0 ||
      (this.documentId && sender.documentId && sender.documentId !== this.documentId)
    ) {
      port.disconnect();
      return;
    }
    if (!this.documentId && sender.documentId) this.documentId = sender.documentId;
    const previous = this.port;
    this.port = port;
    if (previous && previous !== port) {
      try {
        previous.disconnect();
      } catch {
        // already closed
      }
    }
    // If a same-document reconnect arrived after a transient disconnect, cancel any unload grace timers for this generation.
    for (const p of this.pending.values()) {
      if (p.generation === this.generation && p.graceTimer) {
        clearTimeout(p.graceTimer);
        p.graceTimer = undefined;
      }
    }
    const generation = this.generation;
    port.onMessage.addListener((message: any) => this.onMessage(port, message));
    port.onDisconnect.addListener(() => {
      if (this.port !== port) return;
      this.port = undefined;
      // The document is unloading. A navigation's commit will report its calls as navigated; if none
      // comes (the document was discarded), report them after a grace period.
      for (const [id, p] of this.pending) {
        if (p.generation !== generation || p.graceTimer) continue;
        p.graceTimer = setTimeout(() => {
          this.pending.delete(id);
          p.resolve({ status: "navigated", url: this.currentUrl });
        }, this.options.navigationGraceMs ?? 2000);
      }
    });
  }

  private onMessage(port: any, message: any) {
    if (port !== this.port || !message || typeof message !== "object") return;
    switch (message.type) {
      case "hello":
        this.supported = Boolean(message.supported);
        for (const w of [...this.helloWaiters]) w();
        break;
      case "tools":
        this.onTools(port, message.tools ?? [], Number(message.upTo) || 0);
        break;
      case "result": {
        const p = this.pending.get(String(message.id));
        if (!p) return;
        this.forget(String(message.id));
        const navigated = p.generation !== this.generation;
        if (message.ok) {
          const parsed = message.parsed ? { parsed: true } : {};
          p.resolve(
            navigated
              ? { status: "navigated", url: this.currentUrl, output: message.output, ...parsed }
              : { status: "completed", output: message.output, ...parsed },
          );
        } else if (message.canceled) {
          p.resolve(navigated ? { status: "navigated", url: this.currentUrl } : { status: "canceled" });
        } else {
          if (message.stale && !navigated) this.replaceStale(p.tool);
          p.resolve({
            status: "error",
            error: String(message.error ?? "Tool failed"),
            ...(message.stale ? { stale: true } : {}),
            ...(typeof message.errorName === "string" && message.errorName ? { errorName: message.errorName } : {}),
          });
        }
        break;
      }
    }
  }

  /** Replace the tool list. A tool whose definition is unchanged keeps its object, and so its snapshot. */
  private onTools(port: any, incoming: AgentTool[], upTo: number) {
    this.listedUpTo = Math.max(this.listedUpTo, upTo);
    const frameId = this.documentKey();
    const next: ToolInfo[] = [];
    const nextIndex = new Map<string, { info: ToolInfo; sig: string }>();
    for (const t of incoming) {
      const info: ToolInfo = {
        toolId: t.id,
        name: t.name,
        description: t.description ?? "",
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
        ...(t.outputSchema ? { outputSchema: t.outputSchema } : {}),
        ...(t.annotations && Object.keys(t.annotations).length ? { annotations: t.annotations } : {}),
        frameId,
      };
      const k = `${frameId}::${t.name}`;
      const sig = toolSignature(info);
      const prev = this.toolIndex.get(k);
      // A snapshot of an unchanged registration still runs; one of a replaced registration is
      // refused as stale, and the retry picks up the new object below.
      const kept = prev && prev.sig === sig ? prev.info : info;
      next.push(kept);
      nextIndex.set(k, { info: kept, sig });
    }
    // By name, as getTools() lists them, whatever order the registrations came in.
    next.sort((x, y) => (x.name < y.name ? -1 : x.name > y.name ? 1 : 0));
    this.tools = next;
    this.toolIndex = nextIndex;
    this.latest = new Map(incoming.map((t) => [t.name, t]));
    try {
      port.postMessage({
        type: "keep",
        ids: [...new Set([...next.map((t) => t.toolId), ...incoming.map((t) => t.id)])],
        upTo: this.listedUpTo,
      });
    } catch {
      // closing
    }
    this.changed();
  }

  /**
   * A call was refused because the tool's registration was replaced by one with the same
   * definition (so the old object was kept). Switch to the newest snapshot, so the retry reaches the
   * current registration, which code mode then approves on its own.
   */
  private replaceStale(tool: ToolInfo) {
    const newest = this.latest.get(tool.name);
    const i = this.tools.indexOf(tool);
    if (!newest || i < 0 || newest.id === tool.toolId) return;
    const updated = { ...tool, toolId: newest.id };
    this.tools[i] = updated;
    const k = `${updated.frameId}::${updated.name}`;
    const existing = this.toolIndex.get(k);
    if (existing) existing.info = updated;
    this.changed();
  }

  private forget(id: string) {
    const p = this.pending.get(id);
    if (p?.graceTimer) clearTimeout(p.graceTimer);
    this.pending.delete(id);
  }

  private changed() {
    this.lastChange = Date.now();
    for (const l of [...this.listeners]) l();
  }
}

/** The previous navigation was interrupted (by this one): not this navigation's failure. */
function aborted(event: { error: string }): boolean {
  return /ERR_ABORTED/.test(event.error);
}
