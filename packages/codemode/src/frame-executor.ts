/**
 * An executor that runs scripts in a dedicated worker inside a sandboxed frame: in a Chrome
 * extension, a manifest sandbox page that calls `serveSandboxFrame()`. Scripts run on V8 at full
 * speed, instead of the QuickJS interpreter, with these differences:
 *
 * - Isolation comes from the browser: the frame's null origin (no cookies, storage or extension
 *   APIs), its CSP (no network with `connect-src 'none'`), and a fresh worker per script.
 * - The wall-clock timeout terminates the worker, which also stops busy loops. There is no memory
 *   limit and no separate CPU-slice limit.
 * - It needs a document to put the frame in (an extension page, the side panel or an offscreen
 *   document), so it does not run in a service worker.
 *
 * Errors keep their names (`ToolUnavailableError` and so on) and console output keeps its levels,
 * as with `QuickJSExecutor`.
 */
import { IDENT, lookupProviderFn, serializeHostError } from "./common.js";
import { executeDetailed, type DetailedExecutor, type ExecuteResult, type ResolvedProvider, type ToolFn } from "./executor.js";
import type { SandboxResult } from "./sandbox.js";
import { FRAME_PROTOCOL } from "./sandbox-frame.js";

export interface SandboxedFrameExecutorOptions {
  /** URL of the sandbox page, e.g. `chrome.runtime.getURL("sandbox.html")`. A hidden iframe is created for it on first use. */
  src?: string;
  /** An iframe that already shows the sandbox page, instead of `src`. */
  frame?: HTMLIFrameElement;
  /** Wall-clock budget per script, including time spent waiting on tools. Default 60000. */
  timeoutMs?: number;
  /** How long to wait for the sandbox page to answer the first time. Default 10000. */
  readyTimeoutMs?: number;
}

export class SandboxedFrameExecutor implements DetailedExecutor {
  private ready?: Promise<Window>;
  private ownedFrame?: HTMLIFrameElement;
  private cancelConnect?: () => void;

  constructor(private readonly options: SandboxedFrameExecutorOptions) {
    if (!options.src && !options.frame) throw new TypeError("SandboxedFrameExecutor needs the sandbox page's `src` or a `frame` showing it");
  }

  execute(code: string, providersOrFns: ResolvedProvider[] | Record<string, ToolFn>): Promise<ExecuteResult> {
    return executeDetailed(this, code, providersOrFns);
  }

  /** Remove any hidden iframe created by this executor and reset its connection state. */
  dispose(): void {
    const cancel = this.cancelConnect;
    this.cancelConnect = undefined;
    this.ready = undefined;
    cancel?.();
    this.ownedFrame?.remove();
    this.ownedFrame = undefined;
  }

  async run(code: string, providers: ResolvedProvider[]): Promise<SandboxResult> {
    for (const p of providers) if (!IDENT.test(p.name)) throw new TypeError(`Provider name "${p.name}" is not a valid identifier`);
    const frame = await this.frameWindow();
    const byName = new Map(providers.map((p) => [p.name, p]));
    const timeoutMs = this.options.timeoutMs ?? 60_000;
    const channel = new MessageChannel();
    const port = channel.port1;

    return new Promise<SandboxResult>((resolve) => {
      let settled = false;
      const settle = (r: SandboxResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        port.close();
        resolve(r);
      };
      // The frame enforces the timeout; this one only catches a frame that stopped answering.
      const timer = setTimeout(
        () => settle({ ok: false, error: { name: "TimeoutError", message: `Script did not finish within ${timeoutMs} ms` }, logs: [] }),
        timeoutMs + 1000,
      );
      port.onmessage = async ({ data }) => {
        if (!data || typeof data !== "object") return;
        if (data.type === "done") {
          const logs = Array.isArray(data.logs) ? data.logs : [];
          settle(data.ok ? { ok: true, value: data.value ?? null, logs } : { ok: false, error: data.error, logs });
          return;
        }
        if (data.type !== "call") return;
        let reply: Record<string, unknown>;
        try {
          const fn = lookupProviderFn(byName.get(data.provider)?.fns, data.name);
          if (typeof fn !== "function") throw new Error(`Tool "${data.name}" not found`);
          const args = JSON.parse(data.argsJson);
          const value = await fn(...(Array.isArray(args) ? args : []));
          const valueJson = JSON.stringify(value === undefined ? null : value);
          // A function or symbol stringifies to undefined; the script gets a rejection instead of a hang.
          if (typeof valueJson !== "string") throw new TypeError(`${data.provider}.${data.name}() returned a value that is not JSON-serializable`);
          reply = { ok: true, valueJson };
        } catch (err) {
          reply = { ok: false, error: serializeHostError(err) };
        }
        if (!settled) {
          try {
            port.postMessage({ type: "result", id: data.id, ...reply });
          } catch (err) {
            port.postMessage({ type: "result", id: data.id, ok: false, error: { name: "Error", message: String((err as Error)?.message ?? err) } });
          }
        }
      };
      port.start();
      frame.postMessage(
        {
          protocol: FRAME_PROTOCOL,
          type: "run",
          code,
          providers: providers.map((p) => ({ name: p.name, ...(p.prelude ? { prelude: p.prelude } : {}) })),
          timeoutMs,
        },
        // The sandbox page has a null origin, so it cannot be named; the message goes to this frame's window only.
        "*",
        [channel.port2],
      );
    });
  }

  /** The sandbox page's window, once it has answered. Reconnects if the previous window closed. */
  private async frameWindow(): Promise<Window> {
    if (this.ready) {
      const win = await this.ready;
      if (!win.closed) return win;
      this.ready = undefined;
      this.ownedFrame?.remove();
      this.ownedFrame = undefined;
    }
    this.ready = this.connect().catch((err) => {
      this.ready = undefined;
      throw err;
    });
    return this.ready;
  }

  private connect(): Promise<Window> {
    let frame = this.options.frame;
    let created = false;
    if (!frame) {
      const doc = (globalThis as any).document as Document | undefined;
      if (!doc?.body)
        throw new TypeError("SandboxedFrameExecutor needs a document for its frame: use it in an extension page, the side panel or an offscreen document");
      frame = doc.createElement("iframe");
      frame.src = this.options.src!;
      frame.hidden = true;
      doc.body.append(frame);
      created = true;
    }
    const target = frame;
    const readyTimeoutMs = this.options.readyTimeoutMs ?? 10_000;
    return new Promise<Window>((resolve, reject) => {
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (this.cancelConnect === abort) this.cancelConnect = undefined;
        clearInterval(ping);
        clearTimeout(timer);
        removeEventListener("message", onMessage);
        // A frame this attempt created and that never answered (or was disposed) is of no use to a retry.
        if (err && created) target.remove();
        if (err) reject(err);
        else {
          if (created) this.ownedFrame = target;
          resolve(target.contentWindow!);
        }
      };
      const abort = () => done(new Error("SandboxedFrameExecutor has been disposed"));
      this.cancelConnect = abort;
      const onMessage = (event: MessageEvent) => {
        if (target.contentWindow && event.source === target.contentWindow && event.data?.protocol === FRAME_PROTOCOL && event.data.type === "ready") done();
      };
      addEventListener("message", onMessage);
      // The page may have announced itself before this listener existed; ask until it answers.
      const ping = setInterval(() => target.contentWindow?.postMessage({ protocol: FRAME_PROTOCOL, type: "ping" }, "*"), 50);
      const timer = setTimeout(() => done(new Error(`The sandbox page did not answer within ${readyTimeoutMs} ms`)), readyTimeoutMs);
    });
  }
}
