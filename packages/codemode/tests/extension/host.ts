/**
 * Script of the test extension's own page (host.html), standing in for a side panel: code mode in a
 * document, with either executor. sandbox-frame.spec.ts calls the functions on `self` through
 * page.evaluate().
 */
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC } from "quickjs-emscripten";
import { chromeTabSource, CodeMode, QuickJSExecutor, SandboxedFrameExecutor, type CodeModeOptions, type DetailedExecutor } from "../../src/index.js";

declare const chrome: any;

type Kind = "quickjs" | "frame";

const quickjs = newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmLocation: chrome.runtime.getURL("quickjs.wasm") }));

const executors = new Map<string, DetailedExecutor>();

/** One executor per kind and timeout, reused across runs, so a test can see state leaking between them. */
function executor(kind: Kind, timeoutMs = 10_000): DetailedExecutor {
  const key = `${kind}:${timeoutMs}`;
  if (!executors.has(key))
    executors.set(
      key,
      kind === "quickjs"
        ? new QuickJSExecutor({ quickjs, timeoutMs, cpuSliceMs: timeoutMs })
        : new SandboxedFrameExecutor({ src: chrome.runtime.getURL("sandbox.html"), timeoutMs }),
    );
  return executors.get(key)!;
}

const modes = new Map<string, CodeMode>();

Object.assign(self, {
  /** Code mode on a tab, through content scripts, with the given executor. */
  async attach(tabId: number, kind: Kind, options: CodeModeOptions = {}) {
    const codeMode = await CodeMode.create(chromeTabSource(tabId), { executor: executor(kind), ...options });
    modes.set(`${tabId}:${kind}`, codeMode);
    return codeMode.registry.list().map((t) => t.name);
  },
  execute: (tabId: number, kind: Kind, code: string) => modes.get(`${tabId}:${kind}`)!.execute(code),
  /** An executor on its own, with `add`, `fail` and `echo` host functions. */
  async run(kind: Kind, code: string, timeoutMs?: number) {
    const fns = {
      add: async (args: unknown) => {
        const { a, b } = args as { a: number; b: number };
        return a + b;
      },
      fail: async () => {
        throw Object.assign(new Error("nope"), { name: "ToolUnavailableError", available: ["add"] });
      },
      echo: async (...args: unknown[]) => args,
      slow: async (args: unknown) => new Promise((resolve) => setTimeout(() => resolve(args), 100)),
      fn: async () => () => 1,
    };
    return executor(kind, timeoutMs).run(code, [{ name: "codemode", fns }]);
  },
  /** A frame executor whose page never answers, run twice through CodeMode on a tab; reports what is left behind. */
  async unanswered(tabId: number) {
    const dead = new SandboxedFrameExecutor({ src: chrome.runtime.getURL("missing.html"), readyTimeoutMs: 300 });
    const codeMode = await CodeMode.create(chromeTabSource(tabId), { executor: dead });
    const results = [await codeMode.execute("return 1"), await codeMode.execute("return 1")];
    return { results: results.map((r) => ({ ok: r.ok, error: r.error })), frames: document.querySelectorAll("iframe").length };
  },
  /** Plain execute() of the Cloudflare executor contract. */
  executeContract(kind: Kind, code: string) {
    return executor(kind).execute(code, { add: async (args: unknown) => (args as { a: number }).a + 1 });
  },
});
