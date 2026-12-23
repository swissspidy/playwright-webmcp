import { PAGE_API_SOURCE } from "./page-api.js";

/**
 * In-page recorder. Wraps registerTool / executeTool on `document.modelContext`
 * so tool executions triggered from inside the page are reported to
 * Playwright through the `__webmcpReport` binding. Calls made through the
 * fixture's `call()` are recorded on the Node side instead and are skipped
 * here.
 *
 * Intercepting the API is shape-specific by nature, so this stays separate
 * from the page API; it builds on it for everything else and installs it
 * first, so the fixture's later evaluations find it ready.
 */
/**
 * Tracks pending `waitForToolsUntil()` promises on `window.toolManager` and
 * `document.modelContext` without installing call recording, so `settle()`
 * respects them even when `record: false`.
 */
export const WAIT_TRACKER_SOURCE = String.raw`
(() => {
  const marker = "__webmcpWaitTrackerInstalled";
  let pendingWaits = 0;
  if (typeof window.__webmcpPendingToolWaits !== "function") {
    window.__webmcpPendingToolWaits = () => pendingWaits;
  }
  function installWaitTracker(target) {
    if (!target || target[marker]) return;
    Object.defineProperty(target, marker, { value: true });
    const orig = typeof target.waitForToolsUntil === "function" ? target.waitForToolsUntil.bind(target) : null;
    if (!orig) return;
    const done = () => {
      pendingWaits = Math.max(0, pendingWaits - 1);
    };
    target.waitForToolsUntil = (promise) => {
      const result = orig(promise);
      pendingWaits++;
      Promise.resolve(promise).then(done, done);
      return result;
    };
  }
  const tryInstallWait = () => {
    installWaitTracker(window.toolManager);
    installWaitTracker(document.modelContext);
  };
  tryInstallWait();
  document.addEventListener("DOMContentLoaded", tryInstallWait, { once: true });
})();`;

export const RECORDER_SOURCE =
  PAGE_API_SOURCE +
  WAIT_TRACKER_SOURCE +
  String.raw`
(() => {
  const marker = "__webmcpRecorderInstalled";
  const pageApi = window.__webmcpPage;
  const pendingDirect = Object.create(null);
  const pendingProto = Object.create(null);
  const fixtureTag = Symbol("webmcp.fixture");
  const fixtureTokens = new WeakSet();
  function consumeFixtureOption(options) {
    if (!options || typeof options !== "object") return false;
    let token;
    try {
      token = options[fixtureTag];
    } catch {
      return false;
    }
    if (!token || !fixtureTokens.delete(token)) return false;
    try {
      delete options[fixtureTag];
    } catch {}
    return true;
  }
  function pushToken(map, name) {
    const token = { consumed: false };
    (map[name] = map[name] || []).push(token);
    return () => {
      if (token.consumed) return;
      token.consumed = true;
      const list = map[name];
      if (list) {
        const idx = list.indexOf(token);
        if (idx >= 0) list.splice(idx, 1);
        if (list.length === 0) delete map[name];
      }
    };
  }
  function consumeToken(map, name) {
    const list = map[name];
    if (!list || list.length === 0) return false;
    list.shift().consumed = true;
    if (list.length === 0) delete map[name];
    return true;
  }
  Object.defineProperty(window, "__webmcpMarkFixtureOptions", {
    value(opts) {
      if (!opts || typeof opts !== "object") return;
      const token = {};
      fixtureTokens.add(token);
      try {
        Object.defineProperty(opts, fixtureTag, { value: token, enumerable: true, configurable: true });
      } catch {}
    },
    configurable: true,
  });
  Object.defineProperty(window, "__webmcpSuppressOnce", {
    value(name) {
      if (!name) return () => {};
      return pushToken(pendingDirect, name);
    },
    configurable: true,
  });
  function report(entry) {
    try {
      const fn = window.__webmcpReport;
      if (typeof fn === "function") fn(JSON.stringify(entry));
    } catch {}
  }
  const safe = pageApi.toJson;
  // executeTool() resolves with the result serialized to a string; record the value it encodes.
  const fromExecuteTool = pageApi.decodeResult;
  function errorFields(err, canceledOverride) {
    try {
      const d = pageApi.describeError(err);
      const canceled = canceledOverride !== undefined ? canceledOverride : d.canceled;
      return {
        error: d.error,
        ...(d.errorName ? { errorName: d.errorName } : {}),
        ...(d.errorCause !== undefined ? { errorCause: d.errorCause } : {}),
        ...(canceled ? { canceled: true } : {}),
      };
    } catch {
      return { error: "[Unserializable error]" };
    }
  }
  // Mocks installed from the test take over inside the execute wrapper, so no
  // re-registration is needed (the API rejects duplicate names).
  const mocks = (window.__webmcpMocks = window.__webmcpMocks || Object.create(null));
  const wrappedNames = (window.__webmcpWrappedTools = window.__webmcpWrappedTools || new Set());
  async function runMock(name, args) {
    const reply = JSON.parse(await window.__webmcpMock(JSON.stringify({ name, args: args === undefined ? {} : args })));
    if (reply && reply.ok === false) {
      const err = new Error(reply.error, reply.errorCause !== undefined ? { cause: reply.errorCause } : undefined);
      if (reply.errorName) err.name = reply.errorName;
      throw err;
    }
    if (reply && reply.ok === true) return reply.undefined ? undefined : reply.value;
    if (reply && reply.__error) throw new Error(reply.__error);
    return reply === null ? undefined : reply;
  }
  function wrapExecute(name, execute) {
    const wrapped = async function (args, options) {
      const startedAt = Date.now();
      const impl = mocks[name] ? runMock.bind(null, name) : execute;
      if (consumeFixtureOption(options) || consumeToken(pendingDirect, name) || consumeToken(pendingProto, name)) {
        return impl.call(this, args, options);
      }
      try {
        const result = await impl.call(this, args, options);
        report({
          kind: "call",
          name,
          args: safe(args),
          ...(result === undefined ? {} : { result: safe(result) }),
          startedAt,
          durationMs: Date.now() - startedAt,
          via: "api",
        });
        return result;
      } catch (err) {
        // Inside the callback, a userland AbortError is a normal failure unless the call's AbortSignal actually aborted.
        const aborted = Boolean(options && options.signal && options.signal.aborted);
        report({ kind: "call", name, args: safe(args), ...errorFields(err, aborted), startedAt, durationMs: Date.now() - startedAt, via: "api" });
        throw err;
      }
    };
    wrapped.__webmcpWrapped = true;
    return wrapped;
  }
  function nowMs() {
    return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
  }
  const timeOrigin = typeof performance !== "undefined" && typeof performance.timeOrigin === "number" ? performance.timeOrigin : 0;
  const isTop = (() => {
    try { return window === window.top; } catch { return false; }
  })();
  // Registrations are numbered per document, so a rejection can take back exactly the report it follows.
  const documentId = Math.random().toString(36).slice(2);
  report({ kind: "document", documentId, isTop, timeOrigin, frameUrl: location.href });
  let registrations = 0;
  function reportRegistration(type, name, id) {
    report({ kind: "registration", type, name, id, at: nowMs(), documentId, isTop, timeOrigin, frameUrl: location.href });
  }
  function wrapTool(tool) {
    if (tool && typeof tool.execute === "function" && !tool.execute.__webmcpWrapped) {
      return Object.assign({}, tool, { execute: wrapExecute(tool.name, tool.execute) });
    }
    return tool;
  }
  function isWrapped(tool) {
    return Boolean(tool && typeof tool.execute === "function");
  }
  let eventsInstalled = false;
  function install(target) {
    if (!target || target[marker]) return;
    Object.defineProperty(target, marker, { value: true });
    const origRegister = typeof target.registerTool === "function" ? target.registerTool.bind(target) : null;
    const origExecuteTool = typeof target.executeTool === "function" ? target.executeTool.bind(target) : null;
    if (origRegister) target.registerTool = async (tool, options) => {
      const name = tool && tool.name;
      // The timeline hears about a registration when the page makes it, not when registerTool()
      // settles. The browser accepts it at once, but in a child frame under load the promise can take
      // seconds to resolve: reporting then would date the tool seconds late, flagging it as registered
      // after load, or leave it out of a timeline read in between. A rejection, such as a duplicate
      // name, takes the report back.
      const id = documentId + ":" + ++registrations;
      reportRegistration("registered", name, id);
      let rejected = false;
      if (options && options.signal) options.signal.addEventListener("abort", () => {
        if (!rejected) reportRegistration("unregistered", name, id);
      }, { once: true });
      let r;
      try {
        r = await origRegister(wrapTool(tool), options);
      } catch (err) {
        rejected = true;
        reportRegistration("rejected", name, id);
        throw err;
      }
      // Only a registration the browser accepted is mockable, and only its own abort signal removes it:
      // a rejected duplicate must neither mark the original nor unmark it later.
      if (isWrapped(tool) && !(options && options.signal && options.signal.aborted)) {
        wrappedNames.add(name);
        if (options && options.signal) options.signal.addEventListener("abort", () => wrappedNames.delete(name), { once: true });
      }
      return r;
    };
    // The browser fires these for every call it mediates, whoever made it. When both window.toolManager
    // and document.modelContext exist (Chrome 161+), both fire the same events, so listen on one target only.
    if (!eventsInstalled && typeof target.addEventListener === "function" && ("ontoolactivated" in target || "ontoolcancel" in target)) {
      eventsInstalled = true;
      for (const [event, type] of [["toolactivated", "activated"], ["toolcancel", "canceled"]]) {
        target.addEventListener(event, (e) => report({ kind: "event", type, name: e && e.toolName, at: nowMs(), documentId, isTop, timeOrigin, frameUrl: location.href }));
      }
    }
    if (origExecuteTool) {
      target.executeTool = async (tool, args, options) => {
        const fromFixture = Boolean(options && options.__playwrightWebmcp);
        const name = typeof tool === "string" ? tool : tool && tool.name;
        let sameFrame = true;
        try {
          if (tool && typeof tool === "object" && "source" in tool && tool.source !== window) sameFrame = false;
        } catch {}
        let parsedArgs = args;
        if (!fromFixture && typeof args === "string") { try { parsedArgs = JSON.parse(args); } catch { parsedArgs = { raw: args }; } }
        const startedAt = Date.now();
        const releaseProto = name && sameFrame ? pushToken(pendingProto, name) : null;
        try {
          const result = await origExecuteTool(tool, args, options);
          if (!fromFixture) report({ kind: "call", name, args: safe(parsedArgs), result: fromExecuteTool(result), startedAt, durationMs: Date.now() - startedAt, via: "api" });
          return result;
        } catch (err) {
          if (!fromFixture) report({ kind: "call", name, args: safe(parsedArgs), ...errorFields(err), startedAt, durationMs: Date.now() - startedAt, via: "api" });
          throw err;
        } finally {
          if (releaseProto) releaseProto();
        }
      };
    }
  }
  function installToolProto() {
    if (!pageApi.available()) return;
    const ToolCtor = window.Tool;
    const proto = typeof ToolCtor === "function" ? ToolCtor.prototype : null;
    if (!proto || proto[marker] || typeof proto.execute !== "function") return;
    // Verify the WebIDL Tool.prototype brand so an unrelated page-defined 'function Tool() {}' is never wrapped.
    let tag;
    try {
      tag = proto[Symbol.toStringTag];
    } catch {}
    if (tag !== "Tool") return;
    const origExecute = proto.execute;
    const wrapped = async function (args, options) {
      const markedFixture = consumeFixtureOption(options);
      const legacyFlag = Boolean(options && options.__playwrightWebmcp);
      const fromFixture = markedFixture || legacyFlag;
      let callOptions = options;
      if (legacyFlag) {
        const { __playwrightWebmcp: _ignored, ...rest } = options;
        callOptions = rest;
      }
      let name;
      try {
        name = this && typeof this.name === "string" ? this.name : undefined;
      } catch {}
      if (!name) return origExecute.call(this, args, callOptions);
      let sameFrame = true;
      try {
        if (this && "source" in this && this.source !== window) sameFrame = false;
      } catch {}
      const startedAt = Date.now();
      const releaseProto = sameFrame ? pushToken(pendingProto, name) : null;
      try {
        const result = await origExecute.call(this, args, callOptions);
        // Tool#execute() resolves to a parsed JSON value (not a JSON string), so keep strings verbatim.
        if (!fromFixture) {
          report({
            kind: "call",
            name,
            args: safe(args === undefined ? {} : args),
            ...(result === undefined ? {} : { result: safe(result) }),
            startedAt,
            durationMs: Date.now() - startedAt,
            via: "api",
          });
        }
        return result;
      } catch (err) {
        if (!fromFixture) {
          report({ kind: "call", name, args: safe(args === undefined ? {} : args), ...errorFields(err), startedAt, durationMs: Date.now() - startedAt, via: "api" });
        }
        throw err;
      } finally {
        if (releaseProto) releaseProto();
      }
    };
    wrapped.__webmcpProtoWrapped = true;
    try {
      proto.execute = wrapped;
      if (proto.execute === wrapped) Object.defineProperty(proto, marker, { value: true });
    } catch {}
  }
  window.__webmcpInstallMock = async function (name) {
    if (!pageApi.available()) throw new Error("No WebMCP API to mock on");
    if (!(await pageApi.findTool(name))) throw new Error("No tool named " + name + " to mock");
    if (!wrappedNames.has(name)) throw new Error("Tool " + name + " cannot be mocked: it was not registered through registerTool() in this frame");
    mocks[name] = true;
  };
  window.__webmcpRestoreMock = async function (name) {
    const had = Boolean(mocks[name]);
    delete mocks[name];
    return had;
  };
  const tryInstall = () => {
    install(window.toolManager);
    install(document.modelContext);
    installToolProto();
  };
  tryInstall();
  document.addEventListener("DOMContentLoaded", tryInstall, { once: true });
})();`;
