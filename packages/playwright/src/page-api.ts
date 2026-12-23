/**
 * The one place that talks to the page's WebMCP API (`window.toolManager` / `document.modelContext`).
 *
 * `installPageApi` runs inside a frame and defines `window.__webmcpPage`, a
 * small facade over the browser's API: list tools, find one by name, execute
 * it, decode its result, cancel a call. Everything else in this package that
 * runs in the page goes through the facade, so a change to the API's shape
 * is a change to this file.
 *
 * `inPage()` is how Node-side code uses it: it installs the facade in the
 * frame if needed and runs a function against it, in one evaluation. The
 * recorder's init script installs it too, before the page's own scripts run.
 *
 * Like every function Playwright evaluates, `installPageApi` and the functions
 * passed to `inPage()` are serialised, so they must be self contained: no
 * imports, no closures over module scope.
 *
 * `collectFrame()` in `@swissspidy/webmcp-lint` reads the API on its own,
 * since it has to work without Playwright (Puppeteer, WebDriver, jsdom).
 */
import type { Frame, Page } from "@playwright/test";
import type { WebMCP as WebMCPTypes } from "webmcp-types";

/** A tool as the page's `getTools()` lists it. Opaque to callers beyond these fields; pass it back to `execute()`. */
export type PageTool = WebMCPTypes.Tool;

export interface PageExecuteOptions {
  signal?: AbortSignal;
  /**
   * Cancel handle: `abort(token)` from another evaluation aborts this call,
   * and an `abort(token)` that arrives before the call starts cancels it
   * up front.
   */
  abortToken?: string;
}

export interface PageErrorDetails {
  error: string;
  errorName?: string;
  errorCause?: unknown;
  canceled: boolean;
}

export type PageExecuteOutcome =
  { ok: true; result: unknown } | { ok: false; error: string; errorName?: string; errorCause?: unknown; canceled?: boolean; unserializableResult?: boolean };

export interface PageApi {
  /** Whether this frame has a WebMCP API at all. */
  available(): boolean;
  /** Whether the API fires `toolactivated` and `toolcancel` (Chromium added them after the rest). */
  supportsToolEvents(): boolean;
  /** Whether the API supports `waitForToolsUntil()` (Chrome 160+). */
  supportsWaitForToolsUntil(): boolean;
  /** The tools `getTools()` lists in this frame; with `fromOrigins`, also those cross-origin frames expose to it. */
  listTools(options?: { fromOrigins?: string[] }): Promise<PageTool[]>;
  /** The listed tool with this name, if any. */
  findTool(name: string): Promise<PageTool | undefined>;
  /**
   * Execute a tool by name and settle with the decoded result or the error.
   * Never rejects. Calls made through here are marked so the recorder leaves
   * them to the fixture, which records them itself.
   */
  execute(name: string, args: Record<string, unknown>, options?: PageExecuteOptions): Promise<PageExecuteOutcome>;
  /** Cancel the call started with this `abortToken`, or the one about to start with it. */
  abort(token: string): void;
  /** The value an `executeTool()` result encodes: Chromium resolves with JSON for objects, String(value) for primitives, "undefined" for no result. */
  decodeResult(raw: unknown): unknown;
  /** A JSON-safe copy of a value (undefined becomes null; what JSON cannot hold becomes its string form). */
  toJson(value: unknown): unknown;
  /** Extract a JSON-safe description of a rejection, preserving `name` and `ToolExecutionError.cause`. */
  describeError(err: unknown): PageErrorDetails;
}

declare global {
  interface Window {
    __webmcpPage?: PageApi;
  }
}

/** Defines `window.__webmcpPage` in the current frame. Idempotent. Evaluated in the page: keep it self contained. */
export function installPageApi(): void {
  if (window.__webmcpPage) return;
  const modelContext = () => (document as unknown as { modelContext?: WebMCPTypes.ModelContext }).modelContext;
  const toolManager = () =>
    (
      window as unknown as {
        toolManager?: {
          ontoolactivated?: unknown;
          ontoolcancel?: unknown;
          waitForToolsUntil?: (promise: Promise<unknown>) => void;
        };
      }
    ).toolManager;
  const aborts: Record<string, AbortController | "aborted"> = Object.create(null);

  function safeString(value: unknown): string {
    try {
      return String(value);
    } catch {
      try {
        return Object.prototype.toString.call(value);
      } catch {
        return "[Unserializable]";
      }
    }
  }

  function toJson(value: unknown): unknown {
    try {
      return JSON.parse(JSON.stringify(value === undefined ? null : value));
    } catch {
      return safeString(value);
    }
  }

  function serializeCause(value: unknown, depth = 0, seen = new Set<object>()): unknown {
    if (value === undefined) return undefined;
    if (value && typeof value === "object") {
      if (seen.has(value)) return "[Circular]";
      let tag = "";
      try {
        tag = Object.prototype.toString.call(value);
      } catch {}
      let isErrorLike = tag === "[object Error]" || tag === "[object DOMException]" || tag === "[object ToolExecutionError]";
      if (!isErrorLike) {
        try {
          const isError = (Error as { isError?: (v: unknown) => boolean }).isError;
          isErrorLike =
            value instanceof Error ||
            (typeof DOMException === "function" && value instanceof DOMException) ||
            (typeof isError === "function" && isError(value));
        } catch {}
      }
      if (isErrorLike) {
        let name = "Error";
        try {
          const rawName = (value as { name?: unknown }).name;
          if (typeof rawName === "string" && rawName) name = rawName;
        } catch {}
        let message: string | undefined;
        try {
          const rawMessage = (value as { message?: unknown }).message;
          if (typeof rawMessage === "string") message = rawMessage;
        } catch {}
        const out: Record<string, unknown> = {
          name,
          message: message !== undefined ? message : safeString(value),
        };
        if (depth < 5) {
          let hasCause = false;
          let cause: unknown;
          let unreadable = false;
          try {
            if ("cause" in value) {
              cause = (value as { cause?: unknown }).cause;
              hasCause = cause !== undefined;
            }
          } catch {
            hasCause = true;
            unreadable = true;
          }
          if (hasCause) {
            if (unreadable) {
              out.cause = "[Unreadable cause]";
            } else {
              seen.add(value);
              try {
                out.cause = serializeCause(cause, depth + 1, seen);
              } finally {
                seen.delete(value);
              }
            }
          }
        }
        return out;
      }
    }
    return toJson(value);
  }

  function describeError(err: unknown): PageErrorDetails {
    const e = err && typeof err === "object" ? (err as { name?: unknown; message?: unknown; cause?: unknown }) : undefined;
    let errorName: string | undefined;
    try {
      if (typeof e?.name === "string" && e.name) errorName = e.name;
    } catch {}
    let errorMessage: string | undefined;
    try {
      if (typeof e?.message === "string" && e.message) errorMessage = e.message;
    } catch {}
    const error = errorMessage ?? safeString(err);
    // Only a top-level AbortError is a platform cancel; a userland AbortError wrapped in ToolExecutionError is a tool failure.
    const canceled = errorName === "AbortError";
    let hasCause = false;
    let rawCause: unknown;
    let unreadableCause = false;
    if (e) {
      try {
        if ("cause" in e) {
          rawCause = e.cause;
          hasCause = rawCause !== undefined;
        }
      } catch {
        hasCause = true;
        unreadableCause = true;
      }
    }
    return {
      error,
      ...(errorName ? { errorName } : {}),
      ...(hasCause ? { errorCause: unreadableCause ? "[Unreadable cause]" : serializeCause(rawCause) } : {}),
      canceled,
    };
  }

  function decodeResult(raw: unknown): unknown {
    if (typeof raw !== "string") return toJson(raw);
    if (raw === "undefined") return undefined;
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }

  async function listTools(options?: { fromOrigins?: string[] }): Promise<PageTool[]> {
    const mc = modelContext();
    if (!mc || typeof mc.getTools !== "function") return [];
    const listed = options?.fromOrigins?.length ? await mc.getTools({ fromOrigins: options.fromOrigins } as never) : await mc.getTools();
    return listed ?? [];
  }

  const abortTombstones: Array<{ token: string; at: number }> = [];

  async function findTool(name: string): Promise<PageTool | undefined> {
    const matches = (await listTools()).filter((t) => t.name === name);
    if (matches.length <= 1) return matches[0];
    return matches.find((t) => (t as { source?: unknown }).source === window) ?? matches.find((t) => (t as { source?: unknown }).source !== null) ?? matches[0];
  }

  async function execute(name: string, args: Record<string, unknown>, options: PageExecuteOptions = {}): Promise<PageExecuteOutcome> {
    const mc = modelContext();
    if (!mc || typeof mc.getTools !== "function") return { ok: false, error: "No WebMCP API in this frame" };
    const { abortToken } = options;
    let controller: AbortController | undefined;
    let directToolExecute = false;
    try {
      const tool = await findTool(name);
      if (!tool) return { ok: false, error: `No WebMCP tool named "${name}" is registered` };
      let signal = options.signal;
      if (abortToken !== undefined) {
        if (aborts[abortToken] === "aborted") return { ok: false, error: "signal is aborted without reason", canceled: true };
        controller = new AbortController();
        aborts[abortToken] = controller;
        signal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
      }
      const toolExecute = (
        tool as unknown as {
          execute?: ((input?: Record<string, unknown>, opts?: { signal?: AbortSignal }) => Promise<unknown>) & {
            __webmcpProtoWrapped?: boolean;
            __webmcpWrapped?: boolean;
          };
        }
      ).execute;
      if (typeof toolExecute === "function") {
        directToolExecute = true;
        const callOpts = signal ? { signal } : {};
        (window as unknown as { __webmcpMarkFixtureOptions?: (opts: object) => void }).__webmcpMarkFixtureOptions?.(callOpts);
        const handledByOptions = Boolean(
          toolExecute.__webmcpProtoWrapped ||
          toolExecute.__webmcpWrapped ||
          (tool as unknown as { __webmcpRecorderInstalled?: boolean }).__webmcpRecorderInstalled,
        );
        if (handledByOptions) {
          const raw: unknown = await toolExecute.call(tool, args, callOpts);
          return { ok: true, result: raw === undefined ? undefined : toJson(raw) };
        }
        const release = (window as unknown as { __webmcpSuppressOnce?: (toolName: string) => () => void }).__webmcpSuppressOnce?.(name);
        try {
          const raw: unknown = await toolExecute.call(tool, args, callOpts);
          return { ok: true, result: raw === undefined ? undefined : toJson(raw) };
        } finally {
          release?.();
        }
      }
      if (typeof mc.executeTool === "function") {
        const raw: unknown = await mc.executeTool(tool, args, { __playwrightWebmcp: true, ...(signal ? { signal } : {}) } as never);
        return { ok: true, result: decodeResult(raw) };
      }
      return { ok: false, error: "No WebMCP execute() API in this frame" };
    } catch (err) {
      const details = describeError(err);
      const hasToolExecutionError = typeof (window as unknown as { ToolExecutionError?: unknown }).ToolExecutionError === "function";
      const unserializableResult = directToolExecute && hasToolExecutionError && details.errorName === "OperationError";
      return { ok: false, ...details, ...(unserializableResult ? { unserializableResult: true } : {}) };
    } finally {
      if (abortToken !== undefined) delete aborts[abortToken];
    }
  }

  function abort(token: string): void {
    const controller = aborts[token];
    if (controller instanceof AbortController) controller.abort();
    else if (controller === undefined) {
      const now = Date.now();
      aborts[token] = "aborted";
      abortTombstones.push({ token, at: now });
      while (abortTombstones.length > 200 && now - abortTombstones[0].at > 60_000) {
        const oldest = abortTombstones.shift()!;
        if (aborts[oldest.token] === "aborted") delete aborts[oldest.token];
      }
    }
  }

  const api: PageApi = {
    available: () => Boolean(toolManager() || modelContext()),
    supportsToolEvents: () => {
      const tm = toolManager();
      if (tm && "ontoolactivated" in tm && "ontoolcancel" in tm) return true;
      const mc = modelContext();
      return Boolean(mc && "ontoolactivated" in mc && "ontoolcancel" in mc);
    },
    supportsWaitForToolsUntil: () => {
      const tm = toolManager();
      if (tm && typeof tm.waitForToolsUntil === "function") return true;
      const mc = modelContext() as { waitForToolsUntil?: unknown } | undefined;
      return Boolean(mc && typeof mc.waitForToolsUntil === "function");
    },
    listTools,
    findTool,
    execute,
    abort,
    decodeResult,
    toJson,
    describeError,
  };
  Object.defineProperty(window, "__webmcpPage", { value: api, configurable: true });
}

/** `installPageApi` as a script, for `addInitScript()` and for other in-page scripts to build on. */
export const PAGE_API_SOURCE = `(${installPageApi.toString()})();`;

/**
 * Run `fn` in the frame with the page API as its first argument. `fn` is
 * serialised like any function Playwright evaluates, and `arg` must be JSON.
 */
export function inPage<R, A = undefined>(target: Page | Frame, fn: (api: PageApi, arg: A) => R | Promise<R>, arg?: A): Promise<R> {
  // One string evaluation installs the facade if needed and runs fn; Playwright awaits the promise.
  // The argument goes through JSON.parse, not in as an object literal, so an own "__proto__" key survives.
  const argSource = arg === undefined ? "undefined" : `JSON.parse(${JSON.stringify(JSON.stringify(arg))})`;
  return target.evaluate(`${PAGE_API_SOURCE}\n(${fn.toString()})(window.__webmcpPage, ${argSource})`) as Promise<R>;
}
