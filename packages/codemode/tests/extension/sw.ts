/**
 * Service worker of the test extension (see extension.spec.ts): code mode bundled for the browser,
 * driving a tab through chrome.debugger or through content scripts. The test calls the functions on `self` through
 * Playwright's serviceWorker.evaluate().
 */
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC } from "quickjs-emscripten";
import { chromeDebuggerSession, chromeTabSource, CodeMode, type CodeModeOptions } from "../../src/index.js";

declare const chrome: any;

// The wasm file is copied into the extension; a fetch from the extension's own origin needs no permission.
const quickjs = newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmLocation: chrome.runtime.getURL("quickjs.wasm") }));

const sessions = new Map<number, { detach: () => unknown; codeMode: CodeMode }>();
const approvals: Array<{ name: string; url: string }> = [];

/** `debugger`: CDP through chrome.debugger. `content`: content scripts, without the debugger permission. */
async function attach(tabId: number, transport: "debugger" | "content", options: CodeModeOptions = {}) {
  let target, detach: () => unknown;
  let detached = false;
  if (transport === "debugger") {
    const session = await chromeDebuggerSession(tabId);
    session.onDetach(() => {
      detached = true;
      sessions.delete(tabId);
    });
    target = session;
    detach = () => session.detach();
  } else {
    const source = chromeTabSource(tabId);
    target = source;
    detach = () => {
      sessions.delete(tabId);
      source.dispose();
    };
  }
  const codeMode = await CodeMode.create(target, {
    quickjs,
    onToolCall: ({ name, url }) => {
      approvals.push({ name, url });
      return true;
    },
    ...options,
  });
  if (detached) throw new Error("The debugger detached while attaching to the tab");
  sessions.set(tabId, { detach, codeMode });
  return codeMode.registry.list().map((t) => t.name);
}

Object.assign(self, {
  attach,
  execute: (tabId: number, code: string) => sessions.get(tabId)!.codeMode.execute(code),
  declarations: (tabId: number) => sessions.get(tabId)!.codeMode.declarations(),
  detach: (tabId: number) => sessions.get(tabId)?.detach(),
  approvals: () => approvals,
});
