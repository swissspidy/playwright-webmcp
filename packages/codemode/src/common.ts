/**
 * Pieces shared by the sandboxes (QuickJS, and the sandboxed frame), kept free of dependencies so
 * that the sandbox page of an extension can bundle them without QuickJS.
 */

export const MAX_LOG_ENTRIES = 500;
export const MAX_LOG_TEXT = 4000;

/**
 * Wrap user code: either an async function expression, or a function body that may `return`.
 * `isExpression` decides whether code that starts like a function is one whole expression (the
 * sandbox compiles it to find out); a body that merely starts with an async helper is not.
 */
export function wrapUserCode(code: string, isExpression: (source: string) => boolean): string {
  // Models often wrap code in a Markdown fence.
  const fenced = /^\s*```[\w-]*\n([\s\S]*?)\n```\s*$/.exec(code);
  if (fenced) code = fenced[1];
  const trimmed = code.trim().replace(/;+\s*$/, "");
  const looksLikeFunction = /^async\s*(\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.test(trimmed) || /^async\s+function\b/.test(trimmed);
  const body = looksLikeFunction && isExpression(trimmed) ? `return await (${trimmed})();` : code;
  return `(async () => {\n${body}\n})()`;
}

/** An error thrown by a host function, as it crosses into a sandbox. */
export function serializeHostError(err: unknown): { name: string; message: string; data?: Record<string, unknown> } {
  if (err instanceof Error) {
    const data: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(err)) if (k !== "name" && k !== "message" && k !== "stack") data[k] = v;
    return { name: err.name, message: err.message, ...(Object.keys(data).length ? { data } : {}) };
  }
  return { name: "Error", message: String(err) };
}
