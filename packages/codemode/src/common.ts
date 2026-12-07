/**
 * Pieces shared by the sandboxes (QuickJS, and the sandboxed frame), kept free of dependencies so
 * that the sandbox page of an extension can bundle them without QuickJS.
 */

export const MAX_LOG_ENTRIES = 500;
export const MAX_LOG_TEXT = 4000;
export const IDENT = /^[A-Za-z_$][\w$]*$/;

/**
 * Look up a callable provider function without leaking inherited `Object.prototype` methods
 * (such as `constructor`, `toString`, or `__defineGetter__`) from plain objects.
 */
export function lookupProviderFn<T>(fns: Record<string, T> | undefined, name: string): T | undefined {
  if (!fns || typeof name !== "string") return undefined;
  if (Object.getPrototypeOf(fns) !== null && !Object.hasOwn(fns, name) && name in Object.prototype) return undefined;
  return fns[name];
}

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
