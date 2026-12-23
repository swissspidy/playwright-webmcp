/**
 * Pure, self-contained error and JSON-safe serialization helpers shared between
 * Node (`fixture.ts`, `smoke.ts`) and in-page scripts (`page-api.ts`, which
 * serializes the functions via `.toString()`). Keep these functions free of
 * module-scoped references so their compiled bodies run standalone in a page.
 */

export interface ErrorDetails {
  error: string;
  errorName?: string;
  errorCause?: unknown;
  canceled: boolean;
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

export function toJsonSafe(value: unknown): unknown {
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
      let message: string | undefined;
      try {
        const rawName = (value as { name?: unknown }).name;
        if (typeof rawName === "string" && rawName) name = rawName;
      } catch {}
      try {
        const rawMessage = (value as { message?: unknown }).message;
        if (typeof rawMessage === "string") message = rawMessage;
      } catch {}
      const out: Record<string, unknown> = { name, message: message ?? safeString(value) };
      if (depth < 5) {
        try {
          if ("cause" in value) {
            const cause = (value as { cause?: unknown }).cause;
            if (cause !== undefined) {
              seen.add(value);
              try {
                out.cause = serializeErrorCause(cause, depth + 1, seen);
              } finally {
                seen.delete(value);
              }
            }
          }
        } catch {
          out.cause = "[Unreadable cause]";
        }
      }
      return out;
    }
  }
  return toJsonSafe(value);
}

export function describeError(err: unknown, preserveEmptyMessage = false, omitDefaultErrorName = false): ErrorDetails {
  const e = err && typeof err === "object" ? (err as { name?: unknown; message?: unknown; cause?: unknown }) : undefined;
  let errorName: string | undefined;
  try {
    if (typeof e?.name === "string" && e.name) errorName = e.name;
  } catch {}
  let errorMessage: string | undefined;
  try {
    if (typeof e?.message === "string" && (preserveEmptyMessage || e.message)) errorMessage = e.message;
  } catch {}
  const error = errorMessage ?? safeString(err);
  // Only a top-level AbortError is a platform cancel; a userland AbortError wrapped in ToolExecutionError is a tool failure.
  const canceled = errorName === "AbortError";
  if (omitDefaultErrorName && errorName === "Error") errorName = undefined;
  let errorCause: unknown;
  let hasCause = false;
  if (e) {
    try {
      if ("cause" in e) {
        const rawCause = e.cause;
        if (rawCause !== undefined) {
          hasCause = true;
          errorCause = serializeErrorCause(rawCause);
        }
      }
    } catch {
      hasCause = true;
      errorCause = "[Unreadable cause]";
    }
  }
  return {
    error,
    ...(errorName ? { errorName } : {}),
    ...(hasCause ? { errorCause } : {}),
    canceled,
  };
}

export function reconstructError(
  message: string,
  options: { name?: string; cause?: unknown; unserializableResult?: boolean } = {},
): Error & { unserializableResult?: boolean } {
  const err = new Error(message, options.cause !== undefined ? { cause: options.cause } : undefined) as Error & { unserializableResult?: boolean };
  if (options.name) err.name = options.name;
  if (options.unserializableResult) err.unserializableResult = true;
  return err;
}
