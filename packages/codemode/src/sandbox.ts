/**
 * Runs untrusted script source in a fresh QuickJS context with no globals
 * beyond the language itself, a captured console, and whatever the host
 * exposes through one async bridge function.
 *
 * Uses the synchronous QuickJS build with host functions that return guest
 * promises, rather than the asyncify build: guest code gets real `await` and
 * `Promise.all` runs host calls concurrently. Everything crosses the boundary
 * as JSON strings, so no guest object ever reaches the host.
 */
import { MAX_LOG_ENTRIES, MAX_LOG_TEXT, serializeHostError, wrapUserCode } from "./common.js";
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC, type QuickJSContext, type QuickJSDeferredPromise, type QuickJSWASMModule } from "quickjs-emscripten";

export interface SandboxLimits {
  /** Wall-clock budget for the whole script, including time spent waiting on the host. */
  timeoutMs?: number;
  /** Budget for one uninterrupted stretch of guest computation (catches busy loops early). */
  cpuSliceMs?: number;
  memoryLimitBytes?: number;
  maxStackBytes?: number;
}

/**
 * A QuickJS build to run scripts in instead of the built-in one. It must be a sync variant, not
 * asyncify. A function is called for every script.
 *
 * Prefer `wasmLocation` where it is enough: the memory limit is only a hard limit for the built-in
 * build. QuickJS's own limit (`setMemoryLimit`) refuses a single allocation larger than the limit,
 * but in the WebAssembly build it does not add up many small ones, so a script could fill all the
 * WebAssembly memory of the module you pass, which every script run on it shares.
 */
export type QuickJSSource = QuickJSWASMModule | Promise<QuickJSWASMModule> | (() => Promise<QuickJSWASMModule>);

export interface SandboxOptions extends SandboxLimits {
  /**
   * Where to load the built-in QuickJS build's `emscripten-module.wasm` from, for bundles that do
   * not keep it next to quickjs-emscripten's JavaScript, e.g. `chrome.runtime.getURL("quickjs.wasm")`
   * in a Chrome extension. Copy `@jitl/quickjs-wasmfile-release-sync/wasm` there.
   */
  wasmLocation?: string;
  /** Run scripts on this QuickJS build instead of the built-in one. See `QuickJSSource`: the memory limit is then best-effort. */
  quickjs?: QuickJSSource;
}

const WASM_PAGE = 64 * 1024;
/** The WebAssembly memory the QuickJS build needs before any script runs (its declared minimum, 16 MiB). */
const BASE_PAGES = 256;
/** The most WebAssembly memory the QuickJS build declares it can use (2 GiB). */
const MAX_PAGES = 32768;

/**
 * A fresh instance of the built-in QuickJS build, whose WebAssembly memory cannot grow past the base
 * the build needs plus `memoryLimitBytes`. That makes the memory limit a hard one: an allocation
 * beyond it fails inside QuickJS as "out of memory", however the script allocates. Loading one per
 * script takes a few milliseconds, and keeps scripts from sharing any memory.
 */
function cappedQuickJS(memoryLimitBytes: number, wasmLocation?: string): Promise<QuickJSWASMModule> {
  // The build cannot use more than MAX_PAGES; a larger limit is that one.
  const maximum = Math.min(MAX_PAGES, BASE_PAGES + Math.ceil(memoryLimitBytes / WASM_PAGE));
  const wasmMemory = new WebAssembly.Memory({ initial: BASE_PAGES, maximum });
  const wasmModule = wasmLocation ? compiledWasm(wasmLocation) : undefined;
  return newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmMemory, ...(wasmModule ? { wasmModule } : wasmLocation ? { wasmLocation } : {}) }));
}

const compiled = new Map<string, Promise<WebAssembly.Module>>();

/** The wasm at `url`, fetched and compiled once, so each script only instantiates it. Undefined where fetch cannot load it. */
function compiledWasm(url: string): Promise<WebAssembly.Module> | undefined {
  if (typeof fetch !== "function" || !/^(https?|chrome-extension|moz-extension|blob):/.test(url)) return undefined;
  let module = compiled.get(url);
  if (!module) {
    module = (async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
      try {
        return await WebAssembly.compileStreaming(res.clone());
      } catch {
        // compileStreaming needs the application/wasm content type; fall back to compiling the bytes.
        return WebAssembly.compile(await res.arrayBuffer());
      }
    })();
    // A failed fetch is not cached, so the next script tries again.
    module.catch(() => {
      if (compiled.get(url) === module) compiled.delete(url);
    });
    compiled.set(url, module);
  }
  return module;
}

export interface LogEntry {
  level: "log" | "info" | "warn" | "error" | "debug";
  text: string;
}

export interface SandboxError {
  name: string;
  message: string;
  stack?: string;
}

export { wrapUserCode };

export type SandboxResult = { ok: true; value: unknown; logs: LogEntry[] } | { ok: false; error: SandboxError; logs: LogEntry[] };

/** Errors thrown by `host` reach the guest as Error objects with this name, message and extra own properties. */
export type HostHandler = (op: string, payload: any) => Promise<unknown>;

/** Guest-side prelude. `__host(op, json)` and `__log(level, text)` are injected before it runs. */
export function prelude(extra: string): string {
  return String.raw`
(() => {
  const host = __host, log = __log;
  const parse = JSON.parse, stringify = JSON.stringify, assign = Object.assign, Err = Error, Str = String;
  delete globalThis.__host; delete globalThis.__log;
  const rpc = async (op, payload) => {
    const r = parse(await host(op, stringify(payload === undefined ? null : payload)));
    if (r.ok) return r.value;
    const e = new Err(r.error.message);
    e.name = r.error.name || "Error";
    if (r.error.data) assign(e, r.error.data);
    throw e;
  };
  const fmt = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Err) return v.name + ": " + v.message;
    try { return stringify(v, null, 2) ?? Str(v); } catch { try { return Str(v); } catch { return "[unprintable]"; } }
  };
  const mk = (level) => (...args) => log(level, args.map(fmt).join(" "));
  globalThis.console = { log: mk("log"), info: mk("info"), warn: mk("warn"), error: mk("error"), debug: mk("debug") };
  Object.defineProperty(globalThis, "__rpc", { value: rpc, configurable: true });
})();
${extra}
`;
}

export async function runInSandbox(code: string, host: HostHandler, extraPrelude = "", limits: SandboxOptions = {}): Promise<SandboxResult> {
  const source = limits.quickjs;
  const memoryLimitBytes = limits.memoryLimitBytes ?? 64 * 1024 * 1024;
  if (typeof memoryLimitBytes !== "number" || Number.isNaN(memoryLimitBytes) || memoryLimitBytes < 0)
    return {
      ok: false,
      error: { name: "RangeError", message: `memoryLimitBytes must be a number of bytes, at least 0 (got ${String(memoryLimitBytes)})` },
      logs: [],
    };
  let QuickJS: QuickJSWASMModule;
  try {
    QuickJS = await (typeof source === "function" ? source() : (source ?? cappedQuickJS(memoryLimitBytes, limits.wasmLocation)));
  } catch (err) {
    // Reported like any other failure, so CodeMode.execute() resolves with it.
    const e = err instanceof Error ? err : new Error(String(err));
    return { ok: false, error: { name: e.name, message: `QuickJS could not be loaded: ${e.message}` }, logs: [] };
  }
  const runtime = QuickJS.newRuntime();
  // Still set: it refuses single allocations over the limit early, with a clean "out of memory".
  // QuickJS takes a 32-bit size here; a larger limit (or Infinity) would overflow it.
  runtime.setMemoryLimit(Math.min(memoryLimitBytes, 2 ** 31 - 1));
  runtime.setMaxStackSize(limits.maxStackBytes ?? 1024 * 1024);
  const timeoutMs = limits.timeoutMs ?? 60_000;
  const cpuSliceMs = limits.cpuSliceMs ?? 5_000;
  const deadline = Date.now() + timeoutMs;
  let sliceStart = Date.now();
  let interruptedBy: "deadline" | "cpu" | undefined;
  runtime.setInterruptHandler(() => {
    const now = Date.now();
    if (now > deadline) interruptedBy = "deadline";
    else if (now - sliceStart > cpuSliceMs) interruptedBy = "cpu";
    return interruptedBy !== undefined;
  });

  const ctx = runtime.newContext();
  const logs: LogEntry[] = [];
  const deferreds = new Set<QuickJSDeferredPromise>();
  let disposed = false;
  let finish!: (r: SandboxResult) => void;
  const finished = new Promise<SandboxResult>((resolve) => (finish = resolve));
  let settled = false;
  const settle = (r: SandboxResult) => {
    if (settled) return;
    settled = true;
    finish(r);
  };

  const pump = () => {
    if (disposed || settled) return;
    sliceStart = Date.now();
    const res = runtime.executePendingJobs();
    if (res.error) {
      const err = dumpError(ctx, res.error);
      res.error.dispose();
      settle({ ok: false, error: interruptError(interruptedBy, timeoutMs, cpuSliceMs) ?? err, logs });
    }
  };

  try {
    const log = ctx.newFunction("__log", (levelH, textH) => {
      if (logs.length >= MAX_LOG_ENTRIES) return;
      const level = ctx.getString(levelH) as LogEntry["level"];
      let text = ctx.getString(textH);
      if (text.length > MAX_LOG_TEXT) text = text.slice(0, MAX_LOG_TEXT) + `… (${text.length - MAX_LOG_TEXT} more characters)`;
      logs.push({ level, text });
      if (logs.length === MAX_LOG_ENTRIES) logs.push({ level: "warn", text: "[further console output dropped]" });
    });
    ctx.setProp(ctx.global, "__log", log);
    log.dispose();

    const hostFn = ctx.newFunction("__host", (opH, payloadH) => {
      const op = ctx.getString(opH);
      const payloadText = ctx.getString(payloadH);
      const deferred = ctx.newPromise();
      deferreds.add(deferred);
      Promise.resolve()
        .then(() => host(op, JSON.parse(payloadText)))
        .then(
          (value) => {
            const json = JSON.stringify(value === undefined ? null : value);
            // A function or symbol would vanish from the reply; reject the call instead, as the frame executor does.
            if (typeof json !== "string") throw new TypeError(`The host returned a value for "${op}" that is not JSON-serializable`);
            return `{"ok":true,"value":${json}}`;
          },
          (err) => JSON.stringify({ ok: false, error: serializeHostError(err) }),
        )
        .catch((err) =>
          JSON.stringify({ ok: false, error: { name: err?.name || "Error", message: `Host result could not be serialized: ${err?.message ?? err}` } }),
        )
        .then((json) => {
          if (disposed || settled) return;
          let s: ReturnType<QuickJSContext["newString"]> | undefined;
          try {
            s = ctx.newString(json);
            deferred.resolve(s);
            s.dispose();
            s = undefined;
            deferreds.delete(deferred);
            deferred.dispose();
            pump();
          } catch (err) {
            if (s) {
              try {
                s.dispose();
              } catch {}
            }
            deferreds.delete(deferred);
            try {
              deferred.dispose();
            } catch {}
            const msg = err instanceof Error ? err.message : String(err);
            const isOom = /out of memory|memory access out of bounds/i.test(msg);
            settle({
              ok: false,
              error: interruptError(interruptedBy, timeoutMs, cpuSliceMs) ?? {
                name: isOom ? "InternalError" : err instanceof Error ? err.name : "Error",
                message: isOom ? "out of memory" : msg,
              },
              logs,
            });
          }
        });
      return deferred.handle;
    });
    ctx.setProp(ctx.global, "__host", hostFn);
    hostFn.dispose();

    const done = ctx.newFunction("__done", (jsonH) => {
      // An interrupt inside an async function surfaces as a rejection; report it as the timeout it is.
      const interrupted = interruptError(interruptedBy, timeoutMs, cpuSliceMs);
      let r: any;
      try {
        r = JSON.parse(ctx.getString(jsonH));
      } catch {
        settle({ ok: false, error: interrupted ?? { name: "Error", message: "Sandbox returned invalid result payload" }, logs });
        return;
      }
      if (r && typeof r === "object" && r.ok === true && !interrupted) {
        settle({ ok: true, value: r.value, logs });
      } else {
        const e = r && typeof r === "object" && r.error && typeof r.error === "object" ? r.error : undefined;
        settle({
          ok: false,
          error: interrupted ?? {
            name: typeof e?.name === "string" && e.name ? e.name : "Error",
            message: typeof e?.message === "string" ? e.message : String(e?.message ?? "Script failed"),
            ...(typeof e?.stack === "string" ? { stack: e.stack } : {}),
          },
          logs,
        });
      }
    });
    ctx.setProp(ctx.global, "__done", done);
    done.dispose();

    sliceStart = Date.now();
    const pre = ctx.evalCode(prelude(extraPrelude), "prelude.js");
    if (pre.error) {
      const err = dumpError(ctx, pre.error);
      pre.error.dispose();
      throw new Error(`Sandbox prelude failed: ${err.message}`);
    }
    pre.value.dispose();

    const compilesAsExpression = (source: string) => {
      const compiled = ctx.evalCode(`(${source}\n);`, "check.js", { compileOnly: true });
      if (compiled.error) {
        compiled.error.dispose();
        return false;
      }
      compiled.value.dispose();
      return true;
    };
    const program = `
(() => {
  const done = __done; delete globalThis.__done;
  const stringify = JSON.stringify, then = Promise.prototype.then, Str = String;
  const safeStr = (v, fallback) => { try { return typeof v === "string" ? v : Str(v); } catch { return fallback; } };
  const safe = (v) => {
    try {
      const json = stringify(v === undefined ? null : v);
      if (typeof json !== "string") return stringify({ ok: false, error: { name: "TypeError", message: "Script result is not JSON-serializable" } });
      return '{"ok":true,"value":' + json + '}';
    } catch (e) {
      return stringify({ ok: false, error: { name: "TypeError", message: "Script result is not JSON-serializable: " + safeStr(e && e.message, "unknown") } });
    }
  };
  const safeErr = (e) => {
    let name = "Error", message = "", stack;
    try { if (e && typeof e === "object" && e.name) name = safeStr(e.name, "Error"); } catch {}
    try { message = e && typeof e === "object" && e.message !== undefined ? safeStr(e.message, "[unprintable]") : safeStr(e, "[unprintable]"); } catch { message = "[unprintable]"; }
    try { if (e && typeof e === "object" && e.stack !== undefined) stack = safeStr(e.stack, undefined); } catch {}
    return stringify({ ok: false, error: stack !== undefined ? { name, message, stack } : { name, message } });
  };
  then.call(
    ${wrapUserCode(code, compilesAsExpression)},
    (v) => done(safe(v)),
    (e) => done(safeErr(e)),
  );
})();`;
    sliceStart = Date.now();
    const evaluated = ctx.evalCode(program, "script.js");
    if (evaluated.error) {
      const err = dumpError(ctx, evaluated.error);
      evaluated.error.dispose();
      settle({ ok: false, error: interruptError(interruptedBy, timeoutMs, cpuSliceMs) ?? err, logs });
    } else {
      evaluated.value.dispose();
      pump();
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<SandboxResult>((resolve) => {
      timer = setTimeout(
        () => resolve({ ok: false, error: { name: "TimeoutError", message: `Script did not finish within ${timeoutMs} ms` }, logs }),
        Math.max(0, deadline - Date.now()),
      );
    });
    const result = await Promise.race([finished, timedOut]);
    clearTimeout(timer);
    settled = true;
    return result;
  } finally {
    disposed = true;
    for (const d of deferreds) {
      try {
        d.dispose();
      } catch {
        /* already gone */
      }
    }
    try {
      ctx.dispose();
    } catch {
      // A script that was cut off mid-flight can leave objects QuickJS considers leaked.
    }
    try {
      runtime.dispose();
    } catch {
      // Dispose the runtime independently so shared QuickJSSource instances do not leak it.
    }
  }
}

function interruptError(by: "deadline" | "cpu" | undefined, timeoutMs: number, cpuSliceMs: number): SandboxError | undefined {
  if (by === "deadline") return { name: "TimeoutError", message: `Script did not finish within ${timeoutMs} ms` };
  if (by === "cpu") return { name: "TimeoutError", message: `Script computed for more than ${cpuSliceMs} ms without yielding` };
  return undefined;
}

function dumpError(ctx: QuickJSContext, handle: Parameters<QuickJSContext["dump"]>[0]): SandboxError {
  const v = ctx.dump(handle);
  if (v && typeof v === "object") return { name: v.name ?? "Error", message: String(v.message ?? v), stack: v.stack };
  return { name: "Error", message: String(v) };
}
