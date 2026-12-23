# @swissspidy/webmcp-codemode

> Experimental. The API may change between 0.x releases.

Code mode for [WebMCP](https://github.com/webmachinelearning/webmcp). Instead of calling a page's tools one at a time, the model writes one script that calls them, and the script runs in a QuickJS sandbox in Node or in a Chrome extension. The sandbox drives Chromium through Playwright, Puppeteer, `chrome.debugger` or any CDP session.

What it adds over calling tools one at a time:

- **Scripts survive navigations.** The sandbox lives in Node, not in the page. A tool that loads another page does not end the script. Calling a tool the next page registers waits for it to show up, including tools registered late, while an app hydrates.
- **It follows the tool list as pages change.** Every result says how the page's tools changed and returns the new page's tool declarations. The model writes its next script against the page it is actually on.
- **The sandbox is real.** Each script gets a fresh QuickJS context with no DOM, network, timers or host objects. It has memory and stack limits, a wall-clock timeout, a CPU-slice limit for busy loops, and a cap on tool calls. Values cross the boundary as JSON only.
- **Independent calls run concurrently.** Host functions return guest promises (not the asyncify build), so `Promise.all` works.

```js
// One webmcp_execute call: search, open the product page, wait for its tools, add to cart, read the cart.
const [grinder] = await tools.search_products({ query: "grinder" });
await tools.open_product({ id: grinder.id }); // navigates → { navigated: true, url }
const product = await tools.get_product(); // registered 300 ms after the new page loads
await tools.add_to_cart({ quantity: 2 });
await browser.goto("/cart");
return { product, cart: await tools.get_cart() };
```

## As an MCP server

```sh
npx -y -p playwright -p @swissspidy/webmcp-codemode webmcp-codemode --url https://shop.example --allow-origin https://shop.example
npx -y -p playwright -p @swissspidy/webmcp-codemode webmcp-codemode --cdp http://localhost:9222 --deny-consequential   # attach to a running Chrome
```

`playwright` is an optional peer dependency (so browser extension bundles don't pull it in), which is why standalone `npx` needs `-p playwright` unless `playwright` is already installed in your project.

This launches Chromium with `--enable-features=WebMCP` and serves two tools on stdio:

| Tool             | What it does                                                                                                                                                                                                                                                                              |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `webmcp_api`     | TypeScript declarations for the current page's tools, plus the `browser` helpers. The description of `webmcp_execute` already holds them as of the last `tools/list`, and the server sends `notifications/tools/list_changed` when the page's tools change, so a model rarely needs this. |
| `webmcp_execute` | Runs a script. Returns the script's result, console output, every tool call with its outcome and duration, and any navigation and tool-list change. When the tools changed, it also returns the updated `tools` declaration.                                                              |

Flags: `--headed`, `--executable-path`, `--allow-origin` (repeatable; limits the URLs `browser.goto()` may request), `--read-only` (only allow tools annotated `readOnly` and not `consequential`), `--deny-consequential` (block tools annotated `consequential`), `--tool-wait <ms>`, `--timeout <ms>`.

### Adding it to an MCP client

Claude Code:

```sh
claude mcp add webmcp-codemode -- npx -y -p playwright -p @swissspidy/webmcp-codemode webmcp-codemode --url https://shop.example --allow-origin https://shop.example
```

Clients configured with JSON (Claude Desktop, a project's `.mcp.json`, and most others):

```json
{
  "mcpServers": {
    "webmcp-codemode": {
      "command": "npx",
      "args": [
        "-y",
        "-p",
        "playwright",
        "-p",
        "@swissspidy/webmcp-codemode",
        "webmcp-codemode",
        "--url",
        "https://shop.example",
        "--allow-origin",
        "https://shop.example"
      ]
    }
  }
}
```

To drive a Chrome you can watch and log in to, start it with `--remote-debugging-port=9222 --enable-features=WebMCP --user-data-dir=<a dedicated directory>` and pass `--cdp http://localhost:9222` instead of `--url`. Chrome 136 and later only allows remote debugging with a profile directory other than the default one; log in to sites in that dedicated profile. Because the CLI runs without an interactive approval prompt, pass `--read-only` or `--deny-consequential` (and `--allow-origin`) when attaching to a logged-in profile.

### What the model gets back

A `webmcp_execute` call with this script, on a shop where `open_product` loads the product page and the product page registers its tools after hydrating:

```js
const [lamp] = await tools.search_products({ query: "lamp" });
await tools.open_product({ id: lamp.id });
const product = await tools.get_product();
console.log("on", await browser.url());
return product;
```

returns (the updated API is shortened here):

```text
Result:
{
  "id": 3,
  "name": "Desk lamp",
  "category": "office",
  "price": 59
}

Console:
on http://localhost:4175/product?id=3

Tool calls (3):
- search_products({"query":"lamp"}) → completed [2 ms]
- open_product({"id":3}) → navigated [17 ms]
- get_product({}) → completed [302 ms]

Page navigated: http://localhost:4175/ → http://localhost:4175/product?id=3

Tools changed: +get_product, +add_to_cart, +back_to_search, -cart_size, -fail, -go_to_cart, -open_product, -search_products

Updated API:
// Page: http://localhost:4175/product?id=3
declare const tools: {
  /**
   * Details of the product on this page.
   * (read-only)
   */
  get_product(args?: {}): Promise<unknown>;
  /**
   * Add the product on this page to the cart.
   * (consequential: may need approval)
   */
  add_to_cart(args?: {
    /**
     * @default 1
     * @minimum 1
     */
    quantity?: number;
  }): Promise<unknown>;
  …
};
```

## As a library

With Playwright:

```ts
import { chromium } from "playwright";
import { CodeMode, formatResult, toolDefinitions } from "@swissspidy/webmcp-codemode";

const browser = await chromium.launch({ args: ["--enable-features=WebMCP"] });
const page = await browser.newPage();
await page.goto("https://shop.example/");

const codeMode = await CodeMode.create(page, {
  onToolCall: ({ tool }) => (tool.annotations?.consequential ? "needs approval" : true),
  canNavigate: (url) => url.origin === "https://shop.example",
});
// The tools to offer the model, with the page's API in webmcp_execute's description.
const tools = toolDefinitions(codeMode.declarations());
const result = await codeMode.execute(modelWrittenCode);
// What the model reads after the script: after a navigation, only the new page's tools.
const reply = formatResult(result, { declarations: codeMode.declarations({ compact: true }) });
```

With Puppeteer, pass its page the same way:

```ts
import puppeteer from "puppeteer";

const browser = await puppeteer.launch({ args: ["--enable-features=WebMCP"] });
const page = await browser.newPage();
await page.goto("https://shop.example/");
const codeMode = await CodeMode.create(page);
```

With a Chrome that is already running (started with `--remote-debugging-port=9222 --enable-features=WebMCP --user-data-dir=<a dedicated directory>`):

```ts
const browser = await chromium.connectOverCDP("http://localhost:9222");
const page = browser.contexts()[0].pages()[0];
const codeMode = await CodeMode.create(page);
```

Any object with CDP's `send(method, params)` and `on(event, handler)` works too, such as a Playwright or Puppeteer `CDPSession`.

`CodeMode.create()` options:

| Option             | Default | Meaning                                                                                                                                                                                                                            |
| ------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `toolWaitMs`       | 5000    | How long a call waits for its tool to be registered.                                                                                                                                                                               |
| `toolTimeoutMs`    | 30000   | How long one tool call may run before it is canceled through the browser.                                                                                                                                                          |
| `timeoutMs`        | 60000   | Wall-clock budget per script, including time spent waiting on tools.                                                                                                                                                               |
| `cpuSliceMs`       | 5000    | Longest stretch of computation without awaiting.                                                                                                                                                                                   |
| `memoryLimitBytes` | 64 MiB  | Memory a script may use. A hard limit: each script runs in its own QuickJS instance, whose WebAssembly memory cannot grow past it.                                                                                                 |
| `maxCalls`         | 100     | Tool calls per script.                                                                                                                                                                                                             |
| `onToolCall`       | allow   | Return `true` to allow a call, or `false`/a reason string to deny it. Gets the tool's annotations. Best-effort without registration ids (see Limits).                                                                              |
| `canNavigate`      | any web | Narrows the URLs `browser.goto()` may request (redirects and tool-triggered navigations are not checked). Only http(s) URLs are ever allowed.                                                                                      |
| `firstToolWaitMs`  | 2000    | After a navigation, how long to wait for a page without tools to register its first one before reporting its tools, so pages that hydrate show up in `browser.tools()` and in results.                                             |
| `unwrapResults`    | true    | Unwrap `structuredContent`, or JSON in `{ content: [{ type: "text" }] }`.                                                                                                                                                          |
| `knownPages`       | none    | Pages seen in an earlier session, as `codeMode.knownPages()` returned them.                                                                                                                                                        |
| `maxKnownPages`    | 20      | How many other known pages `declarations()` lists, most recently seen first.                                                                                                                                                       |
| `wasmLocation`     | bundled | Where to load QuickJS's `emscripten-module.wasm` from, for bundles that do not keep it next to quickjs-emscripten. See [In a Chrome extension](#in-a-chrome-extension).                                                            |
| `quickjs`          | none    | Run scripts on your own QuickJS build: a `QuickJSWASMModule`, a promise of one, or a function returning one. The memory limit is then best-effort: QuickJS's own limit does not add up small allocations in its WebAssembly build. |

Code mode remembers every page it sees: its tools, including ones that appear only after another has been used, and the calls that led there. `declarations()` lists the other pages under `KnownPages`, so a script can navigate and call the next page's tools in one go instead of ending to look at them first. Persist `codeMode.knownPages()` and pass it back as `knownPages` to carry that into later sessions.

### In a Chrome extension

The package has no Node dependencies outside the CLI, so it bundles for the browser. Scripts run in the extension (a side panel, an extension page or the service worker) and keep working when the tab navigates, including to another site. There are two ways to reach a tab's tools:

|                       | `chromeTabSource(tabId)`                                     | `chromeDebuggerSession(tabId)`                 |
| --------------------- | ------------------------------------------------------------ | ---------------------------------------------- |
| Reaches tools through | `document.modelContext` in a content script it injects       | the CDP `WebMCP` domain over `chrome.debugger` |
| Permissions           | `scripting`, `webNavigation`, host permissions for the pages | `debugger`                                     |
| Debugging bar         | none                                                         | shown while attached                           |
| Tool order            | by name (as `getTools()` returns them)                       | registration order                             |

Both need the same QuickJS setup:

```ts
import { chromeDebuggerSession, chromeTabSource, CodeMode } from "@swissspidy/webmcp-codemode";

// Load QuickJS's wasm from the extension's own files (copied there by the build).
const wasmLocation = chrome.runtime.getURL("quickjs.wasm");

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
const source = chromeTabSource(tab.id!);
const codeMode = await CodeMode.create(source, { wasmLocation });
const result = await codeMode.execute(modelWrittenCode);
// Later: source.dispose();
```

With the debugger instead:

```ts
const session = await chromeDebuggerSession(tab.id!);
const codeMode = await CodeMode.create(session, { wasmLocation });
// Later: await session.detach();
```

The manifest needs `'wasm-unsafe-eval'`, plus the permissions of the transport you use:

```json
{
  "permissions": ["scripting", "webNavigation"],
  "host_permissions": ["<all_urls>"],
  "content_security_policy": {
    "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; object-src 'self'"
  }
}
```

- **`'wasm-unsafe-eval'`**: QuickJS is WebAssembly, which the default extension policy does not allow.
- **`wasmLocation`**: by default, quickjs-emscripten loads `emscripten-module.wasm` from next to its JavaScript. Bundlers that do not copy that file (esbuild, for example) need `wasmLocation`: copy `@jitl/quickjs-wasmfile-release-sync/wasm` into the extension and point `wasmLocation` at it, as above. Vite copies the file itself.

`chromeTabSource` needs no content script in the manifest. It injects a small agent ([`src/tab-agent.ts`](src/tab-agent.ts)) into every document the tab loads, in the extension's isolated world, so it works alongside the extension's own content scripts. It follows navigations with `chrome.webNavigation`, and a call whose document unloads before answering resolves as navigated, as with CDP. Each listing names the exact tool registrations: a call to a tool re-registered in the meantime is refused by `tool.execute()` (or `executeTool()` on older builds) before it runs, and is retried against the new registration, which `onToolCall` is asked about again. Only the main frame's own agent-facing tools are listed (document-only `ToolManagerTool` registrations without `naturalLanguageProperties` are skipped). Closing the tab, or calling `source.dispose()`, fails calls still waiting for an answer.

`chromeDebuggerSession` makes Chrome show a bar saying that the extension is debugging the browser. If the user dismisses the bar, or the tab closes, the debugger detaches; calls then fail with `DebuggerDetachedError`, and `session.onDetach(listener)` reports it. A tab that DevTools or another extension is already debugging cannot be attached.

Other environments can implement the `ToolSource` interface ([`src/source.ts`](src/source.ts)) and pass it to `CodeMode.create()`.

[`tests/extension.spec.ts`](tests/extension.spec.ts) builds both kinds of extension with esbuild and runs code mode from their service workers.

### With your own agent

`toolDefinitions(codeMode.declarations())` returns the two MCP tools (`name`, `description`, `inputSchema`) with the page's API in the description of `webmcp_execute`, as the server lists them; `TOOL_DEFINITIONS` holds them without it. Any tool-calling API can offer code mode this way, without the MCP server in between. [`examples/codemode-agent`](../../examples/codemode-agent) wires them to the Anthropic SDK's tool runner in one file:

```sh
node examples/codemode-agent/agent.ts https://shop.example "Put two of the cheapest grinders in the cart"
```

### Examples in this repository

- [`examples/react-shop/tests/codemode.spec.js`](../../examples/react-shop/tests/codemode.spec.js): code mode against a React app built with `use-webmcp-tool`. One script searches and fills the cart, and an approval hook blocks the consequential `add_to_cart`.
- [`examples/codemode-agent`](../../examples/codemode-agent): an agent that does a task on any WebMCP site, asking before consequential calls.
- [`tests/codemode.spec.ts`](tests/codemode.spec.ts) and [`tests/site`](tests/site): a multi-page shop with tools that navigate, register late and re-register, and scripts that cross all of it.

## Inside the sandbox

- `tools.<name>(args)` calls a tool by name, resolved when it is called. `codemode.<name>(args)` is an alias, so scripts written for Cloudflare's codemode work unchanged. It throws `ToolUnavailableError` (with `.available`), `ToolError`, `ToolDeniedError` or `ToolCanceledError`. A call that is cut short because its page navigated away resolves to `{ navigated: true, url }`.
- `browser.goto(url)`, `back()`, `reload()`, `url()`, `tools()`, `waitForTool(name)` and `sleep(ms)` are the browser helpers.
- `console.log` and the other console methods are captured. `return` hands a value back. The code is either an async function body or an `async () => {}` expression.

## Executors

Scripts run on executors with the same contract as [`@cloudflare/codemode`](https://www.npmjs.com/package/@cloudflare/codemode): `execute(code, providers)` returns `{ result, error?, logs? }`.

- **`QuickJSExecutor` is the default.** It also works anywhere a Cloudflare codemode executor is expected, including in Node, where Cloudflare has no executor. Unlike their browser iframe executor, its timeout also stops `while (true) {}`, and it has a memory limit.
- **`SandboxedFrameExecutor`** runs scripts on V8 in a worker inside a sandboxed frame, for browser extensions. See [Running scripts on V8 in an extension](#running-scripts-on-v8-in-an-extension).
- **`CodeMode` accepts other executors** through the `executor` option, for example Cloudflare's `DynamicWorkerExecutor`. In that case:
  - Errors cross as plain messages, so names such as `ToolUnavailableError` don't reach the script, unless the executor also has a `run(code, providers)` method that returns `{ ok, value | error, logs }` (`DetailedExecutor`). Both built-in executors have one.
  - The sandbox limits are up to that executor.

```ts
import { QuickJSExecutor } from "@swissspidy/webmcp-codemode";

const executor = new QuickJSExecutor({ timeoutMs: 10_000, memoryLimitBytes: 32 * 1024 * 1024 });
await executor.execute("async () => codemode.add({ a: 2, b: 40 })", {
  add: async (args) => {
    const { a, b } = args as { a: number; b: number };
    return a + b;
  },
});
// → { result: 42, logs: [] }
```

### Running scripts on V8 in an extension

`QuickJSExecutor` interprets scripts. `SandboxedFrameExecutor` runs them on V8 instead, in a fresh dedicated worker per script, inside a [manifest sandbox page](https://developer.chrome.com/docs/extensions/reference/manifest/sandbox). That page has a null origin and no extension APIs, and its CSP may allow eval, which extension pages may not.

```ts
// In the side panel, an extension page or an offscreen document (it needs a document for the frame).
import { CodeMode, chromeTabSource, SandboxedFrameExecutor } from "@swissspidy/webmcp-codemode";

const executor = new SandboxedFrameExecutor({
  src: chrome.runtime.getURL("sandbox.html"),
  timeoutMs: 60_000,
});
const codeMode = await CodeMode.create(chromeTabSource(tabId), { executor });
```

```ts
// sandbox.js, loaded by sandbox.html. This entry point does not bundle QuickJS.
import { serveSandboxFrame } from "@swissspidy/webmcp-codemode/sandbox-frame";

serveSandboxFrame();
```

```json
{
  "sandbox": { "pages": ["sandbox.html"] },
  "content_security_policy": {
    "sandbox": "sandbox allow-scripts; default-src 'none'; script-src 'self' 'unsafe-eval'; worker-src blob:; connect-src 'none'"
  }
}
```

The sandbox CSP does the isolating: `connect-src 'none'` blocks `fetch`, XHR and WebSockets, and `script-src 'self'` blocks `importScripts` of anything else. The worker inherits that policy. The null origin leaves no cookies or storage, and the page has no `chrome.*` APIs. [`tests/sandbox-frame.spec.ts`](tests/sandbox-frame.spec.ts) checks each of these.

How the two compare:

|                          | `QuickJSExecutor`                                     | `SandboxedFrameExecutor`                                              |
| ------------------------ | ----------------------------------------------------- | --------------------------------------------------------------------- |
| Engine                   | QuickJS interpreter (WebAssembly)                     | V8, with its JIT                                                      |
| Runs in                  | Node, any extension context (service worker included) | an extension document: side panel, extension page, offscreen document |
| Extension CSP            | `'wasm-unsafe-eval'` for extension pages              | a sandbox page with `'unsafe-eval'` and `worker-src blob:`            |
| Timeout stops busy loops | yes                                                   | yes (the worker is terminated)                                        |
| Memory limit             | yes                                                   | no                                                                    |
| Separate CPU-slice limit | yes                                                   | no                                                                    |
| Network                  | none (no such globals)                                | blocked by the sandbox page's CSP                                     |

Medians of 5 runs with one executor of each kind, in Chrome 158 on a Linux container (`tests/sandbox-frame.spec.ts` prints them):

| Script                    | QuickJS | Sandboxed frame |
| ------------------------- | ------- | --------------- |
| A trivial script          | 3 ms    | 7 ms            |
| Sum of primes below 300k  | 540 ms  | 34 ms           |
| Sort and group 50k rows   | 83 ms   | 26 ms           |
| 200 sequential host calls | 13 ms   | 23 ms           |

The frame costs about 4 ms more per script (a new worker, and the messages through the frame) and about 0.05 ms more per tool call; its iframe loads once, on the first script. Reuse one executor. QuickJS also starts a fresh instance per script, so that its memory limit holds; with `wasmLocation`, the wasm is compiled once. It pays off for scripts that compute a lot. QuickJS remains the default: it runs anywhere, including the extension's service worker, and it limits memory.

## How navigation is handled

`ToolRegistry` keeps the live tool list from the CDP `WebMCP` domain. Two behaviours of the domain, as observed in Chrome 156 to 159, shape it:

- On a cross-document navigation the frame id stays the same and the browser sends **no** `toolsRemoved` for the old document's tools. The registry drops a frame's tools (and its child frames) itself on `Page.frameNavigated`.
- A call that is still pending when its document unloads is answered `Completed` with `output: []`. The registry reports it as `navigated` instead, and falls back to a grace timer if no answer comes at all.

From Chrome 159, the browser reports registration ids (`toolId`) and `outputSchema`. Both landed in Chromium between revisions 1732152 and 1733639, after the M158 branch point. Calls then target the exact registration. If the tool was re-registered in the meantime, the browser refuses the call before running it, and the call is retried against the current registration. `settle()` waits for loading frames and a quiet tool list before reporting the "after" state. A short grace period also catches tools that navigate just after they answer.

## Benchmark

[`examples/codemode-bench`](../../examples/codemode-bench) runs the same tasks against the test shop in two arms:

- **Classic:** one tool per page tool, rebuilt after every navigation.
- **Code mode:** the MCP tools above.

The table shows medians of 3 runs per cell. All 24 runs succeeded. The model was Claude Opus 5.5 at `medium` effort, and costs are at list prices without prompt caching ([full results](../../examples/codemode-bench/results/2026-11-21T22-37-16-925Z.md)).

| Task                                          | Classic                    | Code mode                 |
| --------------------------------------------- | -------------------------- | ------------------------- |
| One page, one 67 KB result to filter and sum  | 2 turns, 31.7k in, $0.137  | 2 turns, 4.4k in, $0.024  |
| Add every product of a category, page by page | 11 turns, 12.8k in, $0.062 | 4 turns, 11.3k in, $0.054 |
| Find a product, add two, read the cart        | 7 turns, 7.0k in, $0.034   | 5 turns, 13.6k in, $0.063 |
| One search, then arithmetic                   | 2 turns, 2.1k in, $0.011   | 3 turns, 6.8k in, $0.031  |

Code mode pays off when a script can reduce a large tool result before the model sees it, or chain many calls across pages. For one or two small calls, the API in the tool description costs more than it saves. When the model reaches a page it has not seen, it usually lists the page's tools before acting. It does that instead of guessing names, which costs one round trip per new page.

### Bigger tasks, and Anthropic's programmatic tool calling

`--big` runs seven bigger tasks on the deployed [webmcp-tools](https://github.com/GoogleChromeLabs/webmcp-tools) demos. They need many dependent calls or large tool results, for example 240 seeded spreadsheet rows read in pages, or a 64×64 canvas to transform. A third arm, `ptc`, gives the same page tools to Anthropic's [programmatic tool calling](https://platform.claude.com/docs/en/agents-and-tools/tool-use/programmatic-tool-calling): Claude writes Python in the API's code execution container, and each tool call from that code comes back to the client to run on the page.

The table shows medians of 3 runs per cell, with the same model and settings as above (results: [classic and code mode](../../examples/codemode-bench/results/2026-11-22T21-50-00-281Z.md), [ptc](../../examples/codemode-bench/results/2026-11-22T22-28-14-646Z.md)). The ptc column leaves out code execution container time. Note that these recorded runs priced cached input tokens at the full uncached list price (now fixed in `bench.ts`), so prompt caching narrows multi-turn input cost differences while the latency and navigation wins remain.

| Task                                              | Classic           | Code mode               | ptc                  |
| ------------------------------------------------- | ----------------- | ----------------------- | -------------------- |
| Best region in Q2, over 240 rows read in pages    | $0.331, 26.9 s    | **$0.173, 9.0 s**       | $0.191, 17.6 s       |
| A sorted summary sheet from the same rows         | $0.680, 34.1 s    | **$0.228, 13.7 s**      | $0.385, 44.7 s       |
| Label all 240 rows by revenue                     | $0.179, 13.3 s    | **$0.167**, 14.6 s      | $0.245, 43.2 s       |
| Count one colour on a 64×64 canvas                | $0.145, 16.6 s    | **$0.131, 6.6 s**       | $0.156, 9.1 s        |
| Mirror the left half of the canvas onto the right | $0.296, 29.1 s    | **$0.141, 8.4 s**       | $0.214, 20.9 s       |
| A total over about 8 KB of search results         | **$0.021, 5.0 s** | $0.071, 7.3 s           | $0.081, 8.9 s        |
| Add every matching product to the cart            | **$0.060**, 9.8 s | $0.090, **7.5 s** (3/3) | $0.220, 22.7 s (0/3) |
| **Total for 21 runs**                             | $5.09, 21/21 pass | **$2.96, 21/21 pass**   | $4.56, 18/21 pass    |

Three things explain the results:

- **Latency and round trips:** each call from the ptc container is a separate API request that resends the conversation (19 requests for the sorted summary, 22 for labelling rows). Code mode runs the whole loop locally in QuickJS, cutting wall-clock time by 2–3× on multi-step tasks (e.g. 9.0 s vs. 26.9 s classic / 17.6 s ptc on Q2 analysis; 8.4 s vs. 29.1 s / 20.9 s on canvas mirroring).
- **Navigation (3/3 vs. 0/3):** the ptc container knows only the tools listed in the request. On `shop-cart`, the add-to-cart tool appears only after a search/navigation, so ptc failed 0/3 while code mode waited for the new page's tools and passed 3/3 (and in 7.5 s vs. 9.8 s classic).
- **Cached token pricing:** prompt caching reduces the per-turn input token cost of repeated prefixes, but does not eliminate the extra round-trip latency or the navigation limitation.

## Limits of the prototype

- Approvals are exact only with registration ids (Chrome 159+). An approval covers one registration of a tool. With ids, the browser refuses a call to a registration that has been replaced, and the replacement goes through `onToolCall` again. Without ids (Chrome 158 and earlier), calls are routed by tool name: a replacement registered before the call is sent is approved again, but one registered in the few milliseconds before the browser runs the call runs under the earlier approval.
- Chromium only: it uses the CDP WebMCP domain, or `document.modelContext` in an extension. Cross-origin iframes in separate processes (OOPIFs) are not followed. Only the page the session belongs to is driven: no tabs or popups.
- If a tool with the same name exists on both the old and the new page, a call made right after a navigation starts can still reach the old document. `toolId` narrows this but does not remove it.
- Return types appear in the declarations only from Chrome 159, which reports `outputSchema`. Before that, they show `unknown`.
- Each script runs in a fresh context: variables do not carry over between `execute` calls.

## Related work

- [Playwright MCP](https://github.com/microsoft/playwright-mcp) exposes each page tool as its own MCP tool (`webmcp_<name>`) and re-collects the list after every snapshot.
- [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp) has `list_webmcp_tools` and `execute_webmcp_tool`, behind an experimental flag.
- [`@mcp-b/codemode`](https://github.com/WebMCP-org/npm-packages/tree/main/packages/codemode) is code mode inside the page, sandboxed in an iframe or a worker. It does not survive navigations.
