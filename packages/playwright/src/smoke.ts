import type { Dialog, Page, Request } from "@playwright/test";
import {
  SAFE_METHODS,
  generateArguments,
  isReadOnlyTool,
  judgeRuns,
  type GenerateOptions,
  type SmokeBudgets,
  type SmokeDialog,
  type SmokeReport,
  type SmokeRequest,
  type SmokeRun,
  type ToolSnapshot,
} from "@swissspidy/webmcp-lint";

export interface SmokeOptions extends GenerateOptions, SmokeBudgets {
  /** Tools to exercise, by name or predicate. */
  tools?: string[] | ((tool: ToolSnapshot) => boolean);
  /** Exercise every tool, including ones that may have side effects. */
  all?: boolean;
  /** Which argument kinds to run. Default: all four. */
  kinds?: Array<SmokeRun["kind"]>;
  /**
   * How long to wait for each tool invocation to respond once started, when
   * called through `webmcp.smoke()` or `audit()`. Default 30000 ms.
   */
  callTimeoutMs?: number;
  /**
   * Requests the page sends on its own, such as analytics beacons, that
   * `result-writes` should not blame on the tool being called. A string is a
   * URL glob: `**` matches anything, `*` anything but `/`. A predicate also
   * gets the request body, so it can tell a GraphQL query from a mutation.
   */
  ignoreRequests?: Array<string | RegExp> | ((request: SmokeRequest) => boolean);
  /**
   * Origins besides the page's own that count as the site's backend, such as
   * `https://api.shop.example`. A write to one of these is `result-writes`
   * (error); a write to any other origin is `result-writes-cross-origin` (warning).
   */
  firstPartyOrigins?: string[];
}

function globToRegExp(glob: string): RegExp {
  const source = glob
    .split("**")
    .map((part) =>
      part
        .split("*")
        .map((literal) => literal.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*"),
    )
    .join(".*");
  return new RegExp(`^${source}$`);
}

function originOf(url: string): string | undefined {
  try {
    const { origin } = new URL(url);
    return origin === "null" ? undefined : origin;
  } catch {
    return undefined;
  }
}

/** The predicate `ignoreRequests` describes, or undefined when it ignores nothing. */
export function requestFilter(ignore: SmokeOptions["ignoreRequests"]): ((request: SmokeRequest) => boolean) | undefined {
  if (typeof ignore === "function") return ignore;
  if (!ignore?.length) return undefined;
  // Strip global/sticky flags so lastIndex never mutates across consecutive request checks.
  const patterns = ignore.map((p) => (typeof p === "string" ? globToRegExp(p) : new RegExp(p.source, p.flags.replace(/[gy]/g, ""))));
  return (request) => patterns.some((p) => p.test(request.url));
}

/**
 * Decide which tools a smoke run may execute. Without an explicit list or
 * `all: true`, only tools annotated as read-only are considered safe.
 * Document-only tools (`hasNaturalLanguageProperties: false`) are skipped
 * unless explicitly selected via `tools`.
 */
export function selectSmokeTools(tools: ToolSnapshot[], options: SmokeOptions): { selected: ToolSnapshot[]; skipped: ToolSnapshot[] } {
  const isAgentTool = (t: ToolSnapshot) => t.hasNaturalLanguageProperties !== false;
  let selected: ToolSnapshot[];
  if (typeof options.tools === "function") selected = tools.filter(options.tools);
  else if (Array.isArray(options.tools)) selected = tools.filter((t) => (options.tools as string[]).includes(t.name));
  else if (options.all) selected = tools.filter(isAgentTool);
  else selected = tools.filter((t) => isAgentTool(t) && isReadOnlyTool(t));
  const chosen = new Set(selected);
  return { selected, skipped: tools.filter((t) => !chosen.has(t)) };
}

export type ToolCaller = (name: string, args: Record<string, unknown>) => Promise<unknown>;

/** What a smoke run watches around each call. */
export interface SmokeWatch {
  /** The current page URL; a call that changes it is reported as `result-navigates`. */
  url?: () => string;
  /**
   * Start recording the requests the page sends; the returned function stops
   * and resolves to what was seen. A read-only tool that sent anything but
   * GET, HEAD or OPTIONS is reported as `result-writes`.
   */
  requests?: () => () => Promise<SmokeRequest[]>;
  /**
   * Start recording and dismissing browser dialogs (`alert`, `confirm`,
   * `prompt`, `beforeunload`) the page opens; the returned function stops and
   * resolves to what was seen. Reported as `result-opens-dialog`.
   */
  dialogs?: () => () => Promise<SmokeDialog[]>;
}

/** How long no new request must arrive after a call before its requests are counted. */
const SETTLE_QUIET_MS = 100;
/** The most a call's request watch waits for that quiet period, or a page-turn flush waits on the renderer. */
const SETTLE_MAX_MS = 1000;

/**
 * Watch a Playwright page for smoke: its URL, browser dialogs it opens, and the
 * requests sent from its browser context during each call (so a popup or
 * service worker the tool reaches counts too).
 */
export function watchPage(page: Page): SmokeWatch {
  // Counts post-call page-turn flushes (completed or timed out) so dialogs()
  // skips repeating the round trip when requests() has already run it for the same call.
  let flushCount = 0;
  const flushPageTurn = async () => {
    // Bound the round trip so a blocked renderer cannot stall smoke or leave
    // listeners attached after a call returns or times out.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SETTLE_MAX_MS);
    });
    try {
      await Promise.race([page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 0))).catch(() => {}), deadline]);
    } finally {
      clearTimeout(timer);
      flushCount++;
    }
  };
  return {
    url: () => page.url(),
    requests: () => {
      const seen: SmokeRequest[] = [];
      const onRequest = (request: Request) => {
        const body = SAFE_METHODS.has(request.method().toUpperCase()) ? null : request.postData();
        seen.push({ method: request.method(), url: request.url(), ...(body !== null ? { body } : {}) });
      };
      const context = page.context();
      context.on("request", onRequest);
      return async () => {
        // A request the tool fired without awaiting can still be on its way to this process when the
        // call resolves: the page has sent it, but the browser's event for it has not reached Playwright,
        // which takes longer when the request is routed or the machine is busy. A round trip to the page
        // is not enough on its own, so keep listening until no request has arrived for a quiet period.
        try {
          await flushPageTurn();
          const deadline = Date.now() + SETTLE_MAX_MS;
          for (let count = -1; seen.length !== count && Date.now() < deadline;) {
            count = seen.length;
            await new Promise((resolve) => setTimeout(resolve, SETTLE_QUIET_MS));
          }
        } finally {
          context.off("request", onRequest);
        }
        return seen;
      };
    },
    dialogs: () => {
      const seen: SmokeDialog[] = [];
      const flushAtStart = flushCount;
      const onDialog = (dialog: Dialog) => {
        seen.push({ type: dialog.type(), message: dialog.message() });
        void dialog.dismiss().catch(() => {});
      };
      page.on("dialog", onDialog);
      return async () => {
        // Flush microtasks and a queued timer turn so dialogs opened via .then() or
        // setTimeout(..., 0) right after returning are still caught and dismissed.
        try {
          if (flushCount === flushAtStart) await flushPageTurn();
        } finally {
          page.off("dialog", onDialog);
        }
        return seen;
      };
    },
  };
}

export function safeString(value: unknown): string {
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

function toJsonSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value === undefined ? null : value));
  } catch {
    return safeString(value);
  }
}

export function serializeErrorCause(value: unknown, depth = 0, seen = new Set<object>()): unknown {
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
          value instanceof Error || (typeof DOMException === "function" && value instanceof DOMException) || (typeof isError === "function" && isError(value));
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
              out.cause = serializeErrorCause(cause, depth + 1, seen);
            } finally {
              seen.delete(value);
            }
          }
        }
      }
      return out;
    }
  }
  return toJsonSafe(value);
}

function extractSmokeError(err: unknown): { error: string; errorName?: string; errorCause?: unknown; unserializableResult?: boolean } {
  const e = err && typeof err === "object" ? (err as { name?: unknown; message?: unknown; cause?: unknown; unserializableResult?: unknown }) : undefined;
  let errorName: string | undefined;
  try {
    if (typeof e?.name === "string" && e.name && e.name !== "Error") errorName = e.name;
  } catch {}
  let errorMessage: string | undefined;
  try {
    if (typeof e?.message === "string" && e.message) errorMessage = e.message;
  } catch {}
  const error = errorMessage ?? safeString(err);
  let unserializableResult = false;
  try {
    unserializableResult = e?.unserializableResult === true;
  } catch {}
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
    ...(hasCause ? { errorCause: unreadableCause ? "[Unreadable cause]" : serializeErrorCause(rawCause) } : {}),
    ...(unserializableResult ? { unserializableResult: true } : {}),
  };
}

export type SmokeRunReport = SmokeReport & {
  skipped: string[];
  noInputs?: string[];
  excludedByTools?: string[];
  documentOnly?: string[];
};

/**
 * Runs generated inputs against the selected tools. Pass a `SmokeWatch` (for
 * a Playwright page, `watchPage(page)`) to have calls that change the page
 * URL reported as `result-navigates`, where a same-document route change
 * counts, read-only calls that send a writing request as `result-writes`, and
 * calls that open a browser dialog as `result-opens-dialog`. A bare function
 * is taken as `{ url }`.
 */
export async function runSmoke(
  tools: ToolSnapshot[],
  call: ToolCaller,
  options: SmokeOptions = {},
  watch: SmokeWatch | (() => string) = {},
): Promise<SmokeRunReport> {
  const { url: currentUrl, requests, dialogs } = typeof watch === "function" ? { url: watch, requests: undefined, dialogs: undefined } : watch;
  const ignored = requestFilter(options.ignoreRequests);
  const firstParty = new Set(
    (options.firstPartyOrigins ?? []).map((o) => {
      const origin = originOf(o);
      if (origin === undefined) throw new Error(`firstPartyOrigins expects origins such as https://api.example.com, got ${JSON.stringify(o)}`);
      return origin;
    }),
  );
  const { selected, skipped } = selectSmokeTools(tools, options);
  const skippedNames = skipped.map((t) => t.name);
  const documentOnlyNames = options.tools === undefined ? skipped.filter((t) => t.hasNaturalLanguageProperties === false).map((t) => t.name) : [];
  const excludedByTools = options.tools !== undefined && skippedNames.length ? [...skippedNames] : [];
  const noInputNames: string[] = [];
  const kinds = new Set(options.kinds ?? ["valid-minimal", "valid-full", "boundary", "invalid"]);
  const runs: SmokeRun[] = [];
  for (const tool of selected) {
    const watchRequests = isReadOnlyTool(tool) ? requests : undefined;
    let ranForTool = 0;
    for (const generated of generateArguments(tool.inputSchema, options)) {
      if (!kinds.has(generated.kind)) continue;
      ranForTool++;
      const startedAt = Date.now();
      const before = currentUrl?.();
      const stopDialogs = dialogs?.();
      const stopRequests = watchRequests?.();
      const observed = async () => {
        // Keep the dialog listener attached until request settling finishes its
        // page.evaluate(), so a dialog fired during settle cannot freeze the page.
        // Stop both before reading the URL so listeners come off even if it throws.
        let seen: SmokeRequest[] | undefined;
        let seenDialogs: SmokeDialog[] | undefined;
        try {
          seen = await stopRequests?.();
        } finally {
          seenDialogs = await stopDialogs?.();
        }
        const after = currentUrl?.();
        // Without a page URL there is nothing to compare against, and every write counts as the site's own.
        const pageOrigin = before === undefined ? undefined : originOf(before);
        const writes = seen
          ?.filter((r) => !SAFE_METHODS.has(r.method.toUpperCase()) && !ignored?.(r))
          .map(({ method, url }) => {
            const origin = originOf(url);
            const crossOrigin = pageOrigin !== undefined && origin !== pageOrigin && !(origin !== undefined && firstParty.has(origin));
            return { method, url, ...(crossOrigin ? { crossOrigin } : {}) };
          });
        return {
          ...(after !== undefined && after !== before ? { navigatedTo: after } : {}),
          ...(writes?.length ? { writes } : {}),
          ...(seenDialogs?.length ? { dialogs: seenDialogs } : {}),
        };
      };
      let ok = true;
      let result: unknown;
      let errorFields: { error: string; errorName?: string; errorCause?: unknown; unserializableResult?: boolean } | undefined;
      let durationMs = 0;
      let extra: Awaited<ReturnType<typeof observed>>;
      try {
        try {
          result = await call(tool.name, generated.args);
        } catch (err) {
          ok = false;
          errorFields = extractSmokeError(err);
        }
        durationMs = Date.now() - startedAt;
      } finally {
        extra = await observed();
      }
      runs.push({
        tool: tool.name,
        kind: generated.kind,
        label: generated.label,
        args: generated.args,
        annotations: tool.annotations ?? null,
        ...(tool.outputSchema != null ? { outputSchema: tool.outputSchema } : {}),
        ok,
        ...(ok ? { result } : errorFields!),
        durationMs,
        ...extra,
      });
    }
    if (ranForTool === 0) {
      skippedNames.push(tool.name);
      noInputNames.push(tool.name);
    }
  }
  return {
    ...judgeRuns(runs, options),
    skipped: skippedNames,
    ...(noInputNames.length ? { noInputs: noInputNames } : {}),
    ...(excludedByTools.length ? { excludedByTools } : {}),
    ...(documentOnlyNames.length ? { documentOnly: documentOnlyNames } : {}),
  };
}
