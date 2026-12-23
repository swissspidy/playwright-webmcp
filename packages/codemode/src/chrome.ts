/**
 * A CDP session over the `chrome.debugger` extension API, so code mode can run inside a Chrome
 * extension (a side panel, an extension page or the service worker) and drive one of the
 * browser's tabs. The extension needs the `"debugger"` permission. While the session is attached,
 * Chrome shows a bar saying that the extension is debugging the browser; dismissing it detaches.
 */
import type { CdpLikeSession } from "./registry.js";

/** The parts of `chrome.debugger` this uses. */
export interface ChromeDebuggerApi {
  attach(target: { tabId: number }, requiredVersion: string): Promise<void>;
  detach(target: { tabId: number }): Promise<void>;
  sendCommand(target: { tabId: number }, method: string, commandParams?: Record<string, unknown>): Promise<unknown>;
  onEvent: ChromeEvent<(source: { tabId?: number; sessionId?: string }, method: string, params?: unknown) => void>;
  onDetach: ChromeEvent<(source: { tabId?: number }, reason: string) => void>;
}

interface ChromeEvent<T> {
  addListener(listener: T): void;
  removeListener(listener: T): void;
}

export interface ChromeDebuggerSessionOptions {
  /** Defaults to the global `chrome.debugger`. */
  debugger?: ChromeDebuggerApi;
  /**
   * Use a debugger that is already attached to the tab (by this extension) instead of attaching.
   * `detach()` then leaves it attached. By default the session attaches, and fails if anything else
   * is already debugging the tab.
   */
  attached?: boolean;
}

export interface ChromeDebuggerSession extends CdpLikeSession {
  readonly tabId: number;
  /** Whether the debugger is still attached. It goes away when the tab closes or the user cancels the bar. */
  readonly attached: boolean;
  /** Stop listening and detach the debugger (unless it was attached already). */
  detach(): Promise<void>;
  /** Called once when the debugger detaches for any reason, with Chrome's reason (e.g. `canceled_by_user`). */
  onDetach(listener: (reason: string) => void): () => void;
}

export class DebuggerDetachedError extends Error {
  override name = "DebuggerDetachedError";
}

/**
 * Attach to a tab with `chrome.debugger` and return a session that `CodeMode.create()` accepts.
 *
 * ```ts
 * const session = await chromeDebuggerSession(tab.id);
 * const codeMode = await CodeMode.create(session);
 * ```
 *
 * The debugger stays attached across navigations, including to other sites, so scripts keep
 * working when a tool or `browser.goto()` loads another page.
 */
export async function chromeDebuggerSession(tabId: number, options: ChromeDebuggerSessionOptions = {}): Promise<ChromeDebuggerSession> {
  const api = options.debugger ?? (globalThis as any).chrome?.debugger;
  if (!api) throw new TypeError('chrome.debugger is not available. Run this in a Chrome extension with the "debugger" permission.');
  const target = { tabId };
  if (!options.attached) await api.attach(target, "1.3");

  const handlers = new Map<string, Set<(params: any) => void>>();
  const detachListeners = new Set<(reason: string) => void>();
  let detachedReason: string | undefined;

  const onEvent = (source: { tabId?: number; sessionId?: string }, method: string, params?: unknown) => {
    // Events from child sessions (auto-attached targets) carry a sessionId; only the tab's own count.
    if (source.tabId !== tabId || source.sessionId) return;
    for (const h of handlers.get(method) ?? []) h(params ?? {});
  };
  const stop = (reason: string) => {
    if (detachedReason !== undefined) return;
    detachedReason = reason;
    api.onEvent.removeListener(onEvent);
    api.onDetach.removeListener(onDetach);
    // A failing listener must not keep the others, or the debugger's own detach, from running.
    for (const l of [...detachListeners]) {
      try {
        l(reason);
      } catch (err) {
        console.error(err);
      }
    }
    detachListeners.clear();
  };
  const onDetach = (source: { tabId?: number }, reason: string) => {
    if (source.tabId === tabId) stop(reason);
  };
  api.onEvent.addListener(onEvent);
  api.onDetach.addListener(onDetach);

  return {
    tabId,
    get attached() {
      return detachedReason === undefined;
    },
    async send(method, params) {
      if (detachedReason !== undefined) throw new DebuggerDetachedError(`The debugger detached from tab ${tabId} (${detachedReason})`);
      return api.sendCommand(target, method, params);
    },
    on(event, handler) {
      let set = handlers.get(event);
      if (!set) handlers.set(event, (set = new Set()));
      set.add(handler);
    },
    off(event, handler) {
      handlers.get(event)?.delete(handler);
    },
    async detach() {
      if (detachedReason !== undefined) return;
      stop("detached");
      if (!options.attached) await api.detach(target).catch(() => {});
    },
    onDetach(listener) {
      if (detachedReason !== undefined) {
        listener(detachedReason);
        return () => {};
      }
      detachListeners.add(listener);
      return () => detachListeners.delete(listener);
    },
  };
}
