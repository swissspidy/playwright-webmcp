/**
 * The page half of `SandboxedFrameExecutor`. A Chrome extension lists a page as a manifest sandbox
 * page (null origin, no `chrome.*` APIs, a CSP of its own that may allow eval) and calls
 * `serveSandboxFrame()` from its script:
 *
 * ```ts
 * // sandbox.js, loaded by sandbox.html
 * import { serveSandboxFrame } from "@swissspidy/webmcp-codemode/sandbox-frame";
 * serveSandboxFrame();
 * ```
 *
 * Each script runs in a fresh dedicated worker created from a `blob:` URL, which the page's CSP
 * also governs: with `connect-src 'none'` it has no network. The worker is terminated when the
 * script ends or runs out of time, which also stops a busy loop. Tool calls go to the extension
 * page that embeds the frame, over a MessageChannel, as JSON.
 *
 * This module imports nothing but `common.ts`, so the sandbox page does not bundle QuickJS.
 */
import { MAX_LOG_ENTRIES, MAX_LOG_TEXT, wrapUserCode } from "./common.js";
import type { LogEntry } from "./sandbox.js";

export const FRAME_PROTOCOL = "webmcp-codemode/frame-1";

export interface ServeSandboxFrameOptions {
  /** Accept runs only from this window. Default: the embedding page (`window.parent`). */
  host?: Window;
}

/** Start answering runs from the embedding extension page. Returns a cleanup function that detaches the listener and revokes the worker URL. */
export function serveSandboxFrame(options: ServeSandboxFrameOptions = {}): () => void {
  const host = options.host ?? window.parent;
  const workerUrl = URL.createObjectURL(new Blob([`(${workerMain.toString()})();`], { type: "text/javascript" }));
  const onMessage = (event: MessageEvent) => {
    const data = event.data;
    if (event.source !== host || data?.protocol !== FRAME_PROTOCOL) return;
    // The handshake: the host keeps asking until the page is listening.
    if (data.type === "ping") host.postMessage({ protocol: FRAME_PROTOCOL, type: "ready" }, "*");
    else if (data.type === "run" && event.ports[0]) runScript(data, event.ports[0], workerUrl);
  };
  addEventListener("message", onMessage);
  host.postMessage({ protocol: FRAME_PROTOCOL, type: "ready" }, "*");
  return () => {
    removeEventListener("message", onMessage);
    URL.revokeObjectURL(workerUrl);
  };
}

interface RunRequest {
  code: string;
  providers: Array<{ name: string; prelude?: string }>;
  timeoutMs: number;
}

function runScript(request: RunRequest, port: MessagePort, workerUrl: string) {
  const logs: LogEntry[] = [];
  let finished = false;
  const worker = new Worker(workerUrl);
  const finish = (outcome: { ok: true; value: unknown } | { ok: false; error: { name: string; message: string; stack?: string } }) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    worker.terminate();
    port.postMessage({ type: "done", ...outcome, logs });
    port.close();
  };
  const timeoutMs = Math.max(0, Number(request.timeoutMs) || 0);
  const timer = setTimeout(() => finish({ ok: false, error: { name: "TimeoutError", message: `Script did not finish within ${timeoutMs} ms` } }), timeoutMs);

  // Messages from the worker are the script's: only their shape is trusted, never their claims.
  worker.onmessage = ({ data }) => {
    if (finished || !data || typeof data !== "object") return;
    switch (data.type) {
      case "log": {
        if (logs.length >= MAX_LOG_ENTRIES) return;
        const level = ["log", "info", "warn", "error", "debug"].includes(data.level) ? data.level : "log";
        let text = String(data.text);
        if (text.length > MAX_LOG_TEXT) text = text.slice(0, MAX_LOG_TEXT) + `… (${text.length - MAX_LOG_TEXT} more characters)`;
        logs.push({ level, text });
        if (logs.length === MAX_LOG_ENTRIES) logs.push({ level: "warn", text: "[further console output dropped]" });
        return;
      }
      case "call":
        port.postMessage({ type: "call", id: String(data.id), provider: String(data.provider), name: String(data.name), argsJson: String(data.argsJson) });
        return;
      case "done": {
        if (data.ok) {
          try {
            finish({ ok: true, value: JSON.parse(String(data.json)) });
          } catch {
            finish({ ok: false, error: { name: "TypeError", message: "Script result is not JSON-serializable" } });
          }
        } else {
          const e = data.error ?? {};
          finish({ ok: false, error: { name: String(e.name ?? "Error"), message: String(e.message ?? ""), ...(e.stack ? { stack: String(e.stack) } : {}) } });
        }
        return;
      }
    }
  };
  worker.onerror = (event) => {
    event.preventDefault();
    finish({ ok: false, error: { name: "Error", message: event.message || "The script's worker failed" } });
  };
  port.onmessage = ({ data }) => {
    if (!finished && data?.type === "result") worker.postMessage(data);
  };
  port.start();

  const isExpression = (source: string) => {
    try {
      // Compiles without running.
      new Function(`return (${source}\n);`);
      return true;
    } catch {
      return false;
    }
  };
  let wrapped: string;
  try {
    wrapped = wrapUserCode(String(request.code), isExpression);
  } catch (err) {
    finish({ ok: false, error: { name: "Error", message: String(err) } });
    return;
  }
  worker.postMessage({ type: "run", code: wrapped, providers: request.providers ?? [] });
}

/**
 * The worker's main function. Serialized with toString() into a blob, so it must be self-contained.
 * It runs the script with the providers as global namespaces and a captured console, and sends tool
 * calls and the outcome to the page.
 */
function workerMain() {
  const send = self.postMessage.bind(self);
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const then = Promise.prototype.then;
  const resolvePromise = Promise.resolve.bind(Promise);
  const assign = Object.assign;
  const Str = String;
  const Err = Error;
  const TypeErr = TypeError;
  const waiting = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>();
  let nextCall = 0;
  const reserved = new Set(["then", "toJSON", "constructor", "valueOf", "toString"]);

  const safeStr = (v: unknown, fallback: string) => {
    try {
      return typeof v === "string" ? v : Str(v);
    } catch {
      return fallback;
    }
  };
  const safeError = (err: any) => {
    let name = "Error";
    let message = "";
    let stack: string | undefined;
    try {
      if (err && typeof err === "object" && err.name) name = safeStr(err.name, "Error");
    } catch {}
    try {
      message = err && typeof err === "object" && err.message !== undefined ? safeStr(err.message, "[unprintable]") : safeStr(err, "[unprintable]");
    } catch {
      message = "[unprintable]";
    }
    try {
      if (err && typeof err === "object" && err.stack !== undefined) stack = safeStr(err.stack, "");
    } catch {}
    return stack ? { name, message, stack } : { name, message };
  };

  const fmt = (v: unknown) => {
    if (typeof v === "string") return v;
    if (v instanceof Err) return `${v.name}: ${v.message}`;
    try {
      return stringify(v, null, 2) ?? safeStr(v, "[unprintable]");
    } catch {
      return safeStr(v, "[unprintable]");
    }
  };
  const mk =
    (level: string) =>
    (...args: unknown[]) =>
      send({ type: "log", level, text: args.map(fmt).join(" ") });
  const console = { log: mk("log"), info: mk("info"), warn: mk("warn"), error: mk("error"), debug: mk("debug") };

  const call = (provider: string, name: string, args: unknown[]) =>
    new Promise((resolve, reject) => {
      const id = Str(++nextCall);
      let argsJson: string;
      try {
        argsJson = stringify(args);
      } catch (err: any) {
        reject(new TypeErr(`Arguments to ${provider}.${name}() are not JSON-serializable: ${safeStr(err?.message ?? err, "unknown")}`));
        return;
      }
      waiting.set(id, { resolve, reject });
      send({ type: "call", id, provider, name, argsJson });
    });
  const namespace = (provider: string) =>
    new Proxy(Object.create(null), {
      get(target, name) {
        if (typeof name !== "string" || reserved.has(name)) return undefined;
        if (Object.prototype.hasOwnProperty.call(target, name)) return target[name];
        return (...args: unknown[]) => call(provider, name, args);
      },
      set(target, name, value) {
        target[name] = value;
        return true;
      },
      has: () => true,
    });

  // Use addEventListener so guest code assigning `self.onmessage = null` cannot break tool replies.
  self.addEventListener("message", (event: MessageEvent) => {
    const data = event.data;
    if (data?.type === "result") {
      const w = waiting.get(data.id);
      if (!w) return;
      waiting.delete(data.id);
      if (data.ok) w.resolve(parse(data.valueJson));
      else {
        const e: any = new Err(data.error?.message ?? "");
        e.name = data.error?.name ?? "Error";
        if (data.error?.data) assign(e, data.error.data);
        w.reject(e);
      }
      return;
    }
    if (data?.type !== "run") return;
    const g = self as any;
    g.console = console;
    for (const p of data.providers) g[p.name] = namespace(p.name);
    const done = (outcome: object) => send({ type: "done", ...outcome });
    try {
      // Indirect eval: global scope, so preludes and the script see the namespaces and nothing of this function.
      for (const p of data.providers) if (p.prelude) (0, eval)(`{\n${p.prelude}\n}`);
      then.call(
        resolvePromise((0, eval)(data.code)),
        (value: unknown) => {
          let json: string;
          try {
            json = stringify(value === undefined ? null : value);
            if (typeof json !== "string") {
              done({ ok: false, error: { name: "TypeError", message: "Script result is not JSON-serializable" } });
              return;
            }
          } catch (err: any) {
            done({ ok: false, error: { name: "TypeError", message: `Script result is not JSON-serializable: ${safeStr(err?.message ?? err, "unknown")}` } });
            return;
          }
          done({ ok: true, json });
        },
        (err: any) => done({ ok: false, error: safeError(err) }),
      );
    } catch (err: any) {
      done({ ok: false, error: safeError(err) });
    }
  });
}
