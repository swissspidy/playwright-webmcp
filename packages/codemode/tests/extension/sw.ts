/**
 * Service worker of the test extension (see extension.spec.ts): code mode bundled for the browser,
 * driving a tab through chrome.debugger. The test calls the functions on `self` through
 * Playwright's serviceWorker.evaluate().
 */
import { newQuickJSWASMModule, newVariant, RELEASE_SYNC } from "quickjs-emscripten";
import { chromeDebuggerSession, CodeMode, type ChromeDebuggerSession, type CodeModeOptions } from "../../src/index.js";

declare const chrome: any;

// The wasm file is copied into the extension; a fetch from the extension's own origin needs no permission.
const quickjs = newQuickJSWASMModule(newVariant(RELEASE_SYNC, { wasmLocation: chrome.runtime.getURL("quickjs.wasm") }));

const sessions = new Map<number, { session: ChromeDebuggerSession; codeMode: CodeMode }>();
const approvals: Array<{ name: string; url: string }> = [];

async function attach(tabId: number, options: CodeModeOptions = {}) {
  const session = await chromeDebuggerSession(tabId);
  const codeMode = await CodeMode.create(session, {
    quickjs,
    onToolCall: ({ name, url }) => {
      approvals.push({ name, url });
      return true;
    },
    ...options,
  });
  sessions.set(tabId, { session, codeMode });
  session.onDetach(() => sessions.delete(tabId));
  return codeMode.registry.list().map((t) => t.name);
}

Object.assign(self, {
  attach,
  execute: (tabId: number, code: string) => sessions.get(tabId)!.codeMode.execute(code),
  declarations: (tabId: number) => sessions.get(tabId)!.codeMode.declarations(),
  detach: (tabId: number) => sessions.get(tabId)?.session.detach(),
  approvals: () => approvals,
});
