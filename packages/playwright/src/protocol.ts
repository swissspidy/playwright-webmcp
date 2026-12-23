import type { CdpAnnotations } from "./cdp.js";

/**
 * Recursive key-sorted JSON serialization for order-independent comparison of
 * tool arguments across CDP (`base::Value::Dict` alphabetical keys) and JS
 * objects (insertion order). Handles cycles safely without throwing.
 */
export function canonicalJson(value: unknown, seen = new Set<object>()): string {
  if (value !== null && typeof value === "object" && typeof (value as { toJSON?: unknown }).toJSON === "function") {
    value = (value as { toJSON: () => unknown }).toJSON();
  }
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    return encoded === undefined ? "null" : encoded;
  }
  if (seen.has(value)) return '"[Circular]"';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        const item = value[i];
        items.push(item === undefined ? "null" : canonicalJson(item, seen));
      }
      return "[" + items.join(",") + "]";
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return "{" + entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, seen)}`).join(",") + "}";
  } finally {
    seen.delete(value);
  }
}

/**
 * Normalize CDP annotation names (which omit the `"Hint"` suffix) to the page
 * API's spelling (`readOnlyHint`, `consequentialHint`, `untrustedContentHint`),
 * preserving omitted hints as undefined.
 */
export function normalizeCdpAnnotations(annotations: CdpAnnotations | undefined, declarative: boolean): Record<string, unknown> | undefined {
  if (!annotations) return undefined;
  const out: Record<string, unknown> = {};
  if (declarative) {
    if (annotations.autosubmit !== undefined) out.autosubmit = Boolean(annotations.autosubmit);
  } else {
    if (annotations.readOnly !== undefined) out.readOnlyHint = Boolean(annotations.readOnly);
    if (annotations.consequential !== undefined) out.consequentialHint = Boolean(annotations.consequential);
    if (annotations.untrustedContent !== undefined) out.untrustedContentHint = Boolean(annotations.untrustedContent);
    if (annotations.debugging !== undefined) out.debugging = Boolean(annotations.debugging);
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Decode CDP `toolResponded.output`: Chrome sends the literal string
 * `"undefined"` when a tool returns no value.
 */
export function decodeCdpOutput(output: unknown): unknown {
  return output === "undefined" ? undefined : output;
}

export function safeOrigin(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return "null";
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createDebug(scope: string): (...args: unknown[]) => void {
  return process.env.WEBMCP_DEBUG ? (...args: unknown[]) => console.error(`[webmcp ${scope} ${new Date().toISOString().slice(11, 23)}]`, ...args) : () => {};
}
