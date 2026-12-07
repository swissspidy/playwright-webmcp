import type { InvokeOutcome, ToolInfo } from "./registry.js";

/**
 * Where code mode gets a page's tools from, and how it calls them and navigates the page.
 *
 * `ToolRegistry` implements it over CDP (Playwright, Puppeteer, `chrome.debugger`), and
 * `ChromeTabSource` over content scripts in a Chrome extension. `CodeMode.create()` takes either,
 * or any other implementation.
 */
export interface ToolSource {
  /** Start listening. Called once by `CodeMode.create()` before anything else. */
  start?(): Promise<void>;
  /** The URL of the page (the main frame). */
  url(): string;
  /** The page's tools, main frame first. */
  list(): ToolInfo[];
  /** The tool with this name. Returns the same object for as long as the registration is unchanged. */
  get(name: string): ToolInfo | undefined;
  /** Called whenever the tool list, the URL or the loading state changes. Returns an unsubscribe function. */
  onChange(listener: () => void): () => void;
  /** Resolves with the tool once it is registered, or undefined after `timeoutMs` or on abort. */
  waitForTool(name: string, timeoutMs: number, signal?: AbortSignal): Promise<ToolInfo | undefined>;
  /** Resolves once the page has finished loading and its tool list has been quiet for a moment. */
  settle(quietMs?: number, timeoutMs?: number): Promise<void>;
  /**
   * Invoke a tool. Resolves with `navigated` when the tool's document goes away before it answers,
   * with `canceled` when aborted via `signal`, and with `{ status: "error", stale: true }` when the
   * call was refused before it ran (the registration was replaced), which code mode retries against
   * the current registration.
   */
  invoke(tool: ToolInfo, input: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<InvokeOutcome>;
  /** Navigate the page, and wait for it to load and settle. */
  navigate(url: string, timeoutMs?: number): Promise<void>;
  /** Go back in the history. Resolves false when there is no previous entry. */
  back(timeoutMs?: number): Promise<boolean>;
  reload(timeoutMs?: number): Promise<void>;
  /** Release listeners, timers, or connections owned by this source. */
  dispose?(): void | Promise<void>;
}

export function isToolSource(value: unknown): value is ToolSource {
  const v = value as Partial<ToolSource> | null;
  return !!v && typeof v.invoke === "function" && typeof v.list === "function" && typeof v.settle === "function" && typeof v.waitForTool === "function";
}
