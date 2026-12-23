/**
 * Pieces shared by the sandboxes (QuickJS, and the sandboxed frame), kept free of dependencies so
 * that the sandbox page of an extension can bundle them without QuickJS.
 */

const MAX_LOG_ENTRIES = 500;
const MAX_LOG_TEXT = 4000;
export const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * Wrap user code: either an async function expression, or a function body that may `return`.
 * `isExpression` decides whether code that starts like a function is one whole expression (the
 * sandbox compiles it to find out); a body that merely starts with an async helper is not.
 */
export function wrapUserCode(code: string, isExpression: (source: string) => boolean): string {
  // Models often wrap code in a Markdown fence (LF or CRLF).
  const fenced = /^\s*```[\w-]*\r?\n([\s\S]*?)\r?\n```\s*$/.exec(code);
  if (fenced) code = fenced[1];
  const trimmed = code.trim().replace(/;+\s*$/, "");
  const looksLikeFunction = /^async\s*(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(trimmed) || /^async\s+function\b/.test(trimmed);
  const sep = /\/\/[^\n]*$/.test(trimmed) ? "\n" : "";
  const body = looksLikeFunction && isExpression(trimmed) ? `return await (${trimmed}${sep})();` : code;
  return `(async () => {\n${body}\n})()`;
}

/**
 * An error thrown by a host function, sanitized to JSON-safe/clone-safe data so it crosses
 * both QuickJS JSON bridges and MessagePort structured-clone bridges without throwing.
 */
export function serializeHostError(err: unknown): { name: string; message: string; data?: Record<string, unknown> } {
  if (err instanceof Error) {
    const raw: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(err)) {
      if (k !== "name" && k !== "message" && k !== "stack") raw[k] = v;
    }
    let data: Record<string, unknown> | undefined;
    if (Object.keys(raw).length) {
      try {
        const parsed = JSON.parse(JSON.stringify(raw));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length) data = parsed;
      } catch {
        // Drop non-JSON-serializable own properties rather than failing the reply bridge.
      }
    }
    return { name: err.name || "Error", message: err.message, ...(data ? { data } : {}) };
  }
  return { name: "Error", message: String(err) };
}

export interface LogEntry {
  level: "log" | "info" | "warn" | "error" | "debug";
  text: string;
}

/** Append one console entry to a bounded log array, truncating oversized lines and noting overflow. */
export function appendLog(logs: LogEntry[], read: () => LogEntry): void {
  if (logs.length >= MAX_LOG_ENTRIES) return;
  const { level, text: rawText } = read();
  const text = rawText.length > MAX_LOG_TEXT ? rawText.slice(0, MAX_LOG_TEXT) + `… (${rawText.length - MAX_LOG_TEXT} more characters)` : rawText;
  logs.push({ level, text });
  if (logs.length === MAX_LOG_ENTRIES) logs.push({ level: "warn", text: "[further console output dropped]" });
}

export function validateProviderNames(providers: ReadonlyArray<{ name: string }>): void {
  for (const p of providers) if (!IDENT.test(p.name)) throw new TypeError(`Provider name "${p.name}" is not a valid identifier`);
}

/** Look up and invoke a provider function without leaking inherited `Object.prototype` methods. */
export function invokeProvider(
  byName: ReadonlyMap<string, { fns: Record<string, (...args: any[]) => unknown> }>,
  provider: string,
  name: string,
  args: unknown,
): unknown {
  const fns = byName.get(provider)?.fns;
  const fn =
    fns && typeof name === "string" && (Object.getPrototypeOf(fns) === null || Object.hasOwn(fns, name) || !(name in Object.prototype)) ? fns[name] : undefined;
  if (typeof fn !== "function") throw new Error(`Tool "${name}" not found`);
  return fn(...(Array.isArray(args) ? args : []));
}
