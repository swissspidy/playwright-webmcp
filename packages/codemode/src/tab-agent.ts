/**
 * The half of `ChromeTabSource` that runs in the page: injected into each document of the tab with
 * `chrome.scripting.executeScript({ func: tabAgent })`, in the extension's isolated world.
 *
 * `executeScript` serializes the function's source, so it must be self-contained: no imports, no
 * references to anything outside its body, no helpers a bundler might add.
 *
 * It lists the document's tools through `document.modelContext` (and again on every `toolchange`),
 * and runs tools on request, over a `chrome.runtime` port named after the channel. Each listing
 * gives every tool snapshot an id, and a call names the snapshot to run: `tool.execute()` (or
 * `executeTool()` on older builds) refuses a snapshot whose registration was replaced, which is
 * reported as stale so the call can be retried against the current registration.
 *
 * Messages to the extension: `hello` (with `supported`), `tools`, `result`. Messages from it:
 * `list`, `keep` (the snapshot ids of a listing and before it that are still in use), `invoke`,
 * `cancel`.
 */
export function tabAgent(channel: string): void {
  const g = globalThis as any;
  const key = `__webmcpCodemode:${channel}`;
  // Injected again into the same document (the page came back from the back/forward cache, or the
  // extension lost its port): reconnect instead of listening twice.
  if (g[key]) {
    g[key].connect();
    return;
  }
  const chromeApi = (globalThis as any).chrome;
  const mc = (document as any).modelContext;
  const snapshots = new Map<string, any>();
  const running = new Map<string, AbortController>();
  let port: any;
  let nextId = 0;
  let listing = 0;

  const post = (message: unknown) => {
    try {
      port?.postMessage(message);
    } catch {
      // The port closed (the extension side went away); a reconnect sends a fresh listing.
    }
  };
  // Tools registered by this document only: getTools() also returns other frames' tools.
  const ownTool = (tool: any) => {
    const source = tool.source !== undefined ? tool.source : tool.window;
    return source === undefined || source === window;
  };
  const schema = (value: unknown) => {
    if (typeof value !== "string") return value ?? undefined;
    try {
      return JSON.parse(value);
    } catch {
      return undefined;
    }
  };
  const list = async () => {
    // Nobody to send it to, and nobody to say which snapshots are still needed; a reconnect lists afresh.
    if (!port) return;
    const n = ++listing;
    let tools: any[];
    try {
      tools = await mc.getTools();
    } catch {
      return;
    }
    // A newer listing has started; it reports the newer state.
    if (n !== listing || !port) return;
    const hasToolManager = Boolean((window as any).toolManager);
    const out: unknown[] = [];
    for (const tool of tools) {
      if (!ownTool(tool)) continue;
      // A ToolManagerTool registered without naturalLanguageProperties is document-to-document only.
      if (hasToolManager && tool.description === "" && !tool.title && tool.inputSchema == null && tool.outputSchema == null && tool.annotations == null) {
        continue;
      }
      const id = String(++nextId);
      snapshots.set(id, tool);
      const annotations = tool.annotations ?? undefined;
      out.push({
        id,
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: schema(tool.inputSchema),
        outputSchema: schema(tool.outputSchema),
        annotations: annotations && {
          ...(annotations.readOnlyHint !== undefined ? { readOnly: annotations.readOnlyHint } : {}),
          ...(annotations.untrustedContentHint !== undefined ? { untrustedContent: annotations.untrustedContentHint } : {}),
          ...(annotations.consequentialHint !== undefined ? { consequential: annotations.consequentialHint } : {}),
          ...(annotations.debugging !== undefined ? { debugging: annotations.debugging } : {}),
        },
      });
    }
    post({ type: "tools", url: location.href, tools: out, upTo: nextId });
  };
  const run = async (message: { id: string; toolId: string; input: unknown }) => {
    const tool = snapshots.get(message.toolId);
    if (!tool) {
      post({ type: "result", id: message.id, ok: false, stale: true, error: "The tool is no longer registered" });
      return;
    }
    const controller = new AbortController();
    running.set(message.id, controller);
    const direct = typeof tool.execute === "function";
    try {
      const output = direct
        ? await tool.execute(message.input ?? {}, { signal: controller.signal })
        : await mc.executeTool(tool, message.input ?? {}, { signal: controller.signal });
      post({ type: "result", id: message.id, ok: true, output, ...(direct ? { parsed: true } : {}) });
    } catch (err: any) {
      let name: unknown;
      try {
        name = err?.name;
      } catch {}
      let text: string;
      try {
        const msg = err && typeof err === "object" && "message" in err ? String(err.message) : "";
        text = msg || String(err) || (typeof name === "string" && name ? name : "Unknown error");
      } catch {
        text = "[Unserializable error]";
      }
      // When ToolExecutionError is implemented, userland rejections from Tool#execute() are wrapped in it
      // and cannot spoof a platform NotFoundError; older builds fall back to matching the message.
      const stale = name === "NotFoundError" && ((direct && typeof g.ToolExecutionError === "function") || /not found or is not accessible/.test(text));
      post({
        type: "result",
        id: message.id,
        ok: false,
        error: text,
        ...(typeof name === "string" && name ? { errorName: name } : {}),
        // Refused before it ran: the snapshot's registration is gone.
        stale,
        canceled: name === "AbortError" && controller.signal.aborted,
      });
    } finally {
      running.delete(message.id);
    }
  };
  const onMessage = (message: any) => {
    switch (message?.type) {
      case "list":
        void list();
        break;
      case "keep": {
        // Answers one listing: ids listed after it (in flight to the extension) are not its to drop.
        const keep = new Set<string>(message.ids);
        const upTo = Number(message.upTo);
        for (const id of [...snapshots.keys()]) if (Number(id) <= upTo && !keep.has(id)) snapshots.delete(id);
        break;
      }
      case "invoke":
        void run(message);
        break;
      case "cancel":
        running.get(message.id)?.abort();
        break;
    }
  };
  const connect = () => {
    try {
      port?.disconnect();
    } catch {
      // already closed
    }
    port = chromeApi.runtime.connect({ name: channel });
    const current = port;
    current.onMessage.addListener(onMessage);
    current.onDisconnect.addListener(() => {
      if (port === current) port = undefined;
    });
    post({ type: "hello", supported: !!mc, url: location.href });
    if (mc) void list();
  };
  g[key] = { connect };
  if (mc) mc.addEventListener("toolchange", () => void list());
  // Ports close when the page enters the back/forward cache; reconnect when it is restored.
  addEventListener("pageshow", (event: PageTransitionEvent) => {
    if (event.persisted) connect();
  });
  connect();
}
