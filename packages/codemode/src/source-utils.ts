/**
 * Shared helpers for `ToolSource` implementations (`ToolRegistry` and `ChromeTabSource`),
 * keeping URL comparison, tool signature comparison, `waitForTool`, and `settle` in one place.
 */
import type { ToolInfo } from "./registry.js";

/** Whether two URLs name the same page/history entry, after URL normalization. */
export function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return a === b;
  }
}

/** Comparable signature of a tool's declaration-relevant fields. */
export function toolSignature(t: Pick<ToolInfo, "description" | "inputSchema" | "outputSchema" | "annotations">): string {
  return JSON.stringify([t.description, t.inputSchema ?? null, t.outputSchema ?? null, t.annotations ?? null]);
}

export interface WaitForToolTarget {
  get(name: string): ToolInfo | undefined;
  onChange(listener: () => void): () => void;
  isDisposed?(): boolean;
}

/** Resolves with the named tool once registered, or undefined on timeout, abort, or disposal. */
export function waitForToolFrom(source: WaitForToolTarget, name: string, timeoutMs: number, signal?: AbortSignal): Promise<ToolInfo | undefined> {
  if (signal?.aborted || source.isDisposed?.()) return Promise.resolve(undefined);
  const found = source.get(name);
  if (found || timeoutMs <= 0) return Promise.resolve(found);
  return new Promise((resolve) => {
    const done = (tool: ToolInfo | undefined) => {
      clearTimeout(timer);
      off();
      signal?.removeEventListener("abort", abort);
      resolve(tool);
    };
    const abort = () => done(undefined);
    const timer = setTimeout(() => done(undefined), timeoutMs);
    const off = source.onChange(() => {
      if (source.isDisposed?.()) {
        done(undefined);
        return;
      }
      const tool = source.get(name);
      if (tool) done(tool);
    });
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export interface SettleTarget {
  onChange(listener: () => void): () => void;
  lastChangeAt(): number;
  isLoading(): boolean;
  hasTools(): boolean;
  mainNavigatedAt(): number;
  isDisposed?(): boolean;
}

/**
 * Resolves once no frame is loading and neither the tool list nor any frame has changed for
 * `quietMs`, or after `timeoutMs` (or disposal). Sleeps directly until the next deadline instead
 * of busy-polling while a frame is loading; `onChange` wakes it immediately when loading finishes.
 */
export async function settleSource(source: SettleTarget, quietMs: number, timeoutMs: number, firstToolWaitMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (source.isDisposed?.()) return;
    const now = Date.now();
    const quietFor = now - source.lastChangeAt();
    const loading = source.isLoading();
    const waitingForTools = !source.hasTools() ? source.mainNavigatedAt() + firstToolWaitMs - now : 0;
    if ((quietFor >= quietMs && !loading && waitingForTools <= 0) || now >= deadline) return;
    const remaining = deadline - now;
    // When a frame is loading, wait until either onChange wakes us or the overall deadline hits.
    const waitMs = loading ? remaining : Math.min(Math.max(1, quietMs - quietFor, waitingForTools), remaining);
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        off();
        resolve();
      };
      const timer = setTimeout(done, Math.max(1, waitMs));
      const off = source.onChange(done);
    });
  }
}
