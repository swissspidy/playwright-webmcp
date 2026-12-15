#!/usr/bin/env node
/**
 * webmcp-codemode: an MCP server that drives Chromium through Playwright and
 * offers the page's WebMCP tools in code mode.
 *
 *   webmcp-codemode --url https://example.com          launch Chromium and open a page
 *   webmcp-codemode --cdp http://localhost:9222        attach to a running Chrome
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { CodeMode } from "./codemode.js";
import { cliToolCallGuard } from "./cli-guard.js";
import { createMcpServer } from "./mcp.js";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    cdp: { type: "string" },
    headed: { type: "boolean", default: false },
    "executable-path": { type: "string" },
    "allow-origin": { type: "string", multiple: true },
    "read-only": { type: "boolean", default: false },
    "deny-consequential": { type: "boolean", default: false },
    "tool-wait": { type: "string" },
    timeout: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

if (values.help) {
  process.stderr.write(`Usage: webmcp-codemode [--url URL] [--cdp ENDPOINT] [--headed] [--executable-path PATH]
                       [--allow-origin ORIGIN ...] [--read-only] [--deny-consequential]
                       [--tool-wait MS] [--timeout MS]

Starts an MCP server on stdio with two tools, webmcp_api and webmcp_execute, that let a model run
JavaScript against the WebMCP tools of the page. Launches Chromium with --enable-features=WebMCP
unless --cdp attaches to a running browser.

Safety flags (recommended when attaching to a logged-in profile with --cdp):
  --allow-origin ORIGIN   Limit browser.goto() to the given origins (repeatable).
  --read-only             Only allow tools annotated readOnly (and not consequential).
  --deny-consequential    Block tools annotated consequential.
`);
  process.exit(0);
}

const log = (...args: unknown[]) => process.stderr.write(`[webmcp-codemode] ${args.join(" ")}\n`);

const parseMs = (flag: string, raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    log(`--${flag} expects a non-negative number of milliseconds, got ${JSON.stringify(raw)}`);
    process.exit(2);
  }
  return n;
};

let origins: string[] | undefined;
try {
  origins = values["allow-origin"]?.map((o) => new URL(o).origin);
} catch (err) {
  log(`Invalid --allow-origin: ${(err as Error).message}`);
  process.exit(2);
}
const toolWaitMs = parseMs("tool-wait", values["tool-wait"]);
const timeoutMs = parseMs("timeout", values.timeout);
const onToolCall = cliToolCallGuard({
  readOnly: values["read-only"],
  denyConsequential: values["deny-consequential"],
});

let playwright: typeof import("playwright");
try {
  playwright = await import("playwright");
} catch {
  log(
    "This command needs the `playwright` package: npm install playwright (or run with `npx -y -p playwright -p @swissspidy/webmcp-codemode webmcp-codemode ...`)",
  );
  process.exit(1);
}

const browser = values.cdp
  ? await playwright.chromium.connectOverCDP(values.cdp)
  : await playwright.chromium.launch({
      headless: !values.headed,
      executablePath: values["executable-path"],
      args: ["--enable-features=WebMCP"],
    });
let codeMode: CodeMode | undefined;
try {
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages()[0] ?? (await context.newPage());
  if (values.url) await page.goto(values.url);

  codeMode = await CodeMode.create(page, {
    ...(toolWaitMs !== undefined ? { toolWaitMs } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(onToolCall ? { onToolCall } : {}),
    canNavigate: (u) => (u.protocol === "http:" || u.protocol === "https:") && (!origins || origins.includes(u.origin)),
  });
  log(`ready on ${page.url()} with ${codeMode.registry.list().length} tools`);

  // Reported to MCP clients as serverInfo.version. dist/cli.js sits one level below package.json.
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  await createMcpServer(codeMode, { version });
} finally {
  await codeMode?.dispose().catch(() => {});
  // For --cdp this only disconnects; the browser keeps running.
  await browser.close().catch(() => {});
}
