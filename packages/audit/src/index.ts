/**
 * Crawl a site with Playwright and audit every page's WebMCP surface.
 */
import { chromium, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { DEFAULT_OPTIONS, WebMCP, runSmoke, watchPage, type SmokeOptions, type SmokeRunReport } from "@swissspidy/playwright-webmcp";
import {
  formatChanges,
  formatFindings,
  formatSmokeRuns,
  lint,
  toContract,
  diffContracts,
  type ContractChange,
  type Finding,
  type LintOptions,
  type LintResult,
  type PageSnapshot,
  type ToolContract,
} from "@swissspidy/webmcp-lint";

export interface AuditOptions {
  /** Start URL. Only same-origin pages are followed. */
  url: string;
  /** Maximum pages to visit. Default 10. */
  maxPages?: number;
  /** Follow links to other pages. Default true. */
  crawl?: boolean;
  /** Run smoke on each page. Default false. Read-only tools only unless smokeOptions widens it. */
  smoke?: boolean;
  smokeOptions?: SmokeOptions;
  lint?: LintOptions;
  /** Milliseconds to wait after load for tools to register. Default 500. */
  settleMs?: number;
  /** Reuse an existing browser instead of launching one. */
  browser?: Browser;
  /** Chrome executable path, for environments with a preinstalled browser. */
  executablePath?: string;
  /** Extra Chromium args, added to `--enable-features=WebMCP`, which turns the API on in Chromium builds that carry it. */
  args?: string[];
  /**
   * HTTP headers sent with every request to the audited origin, e.g. an
   * Authorization header for a staging site. Requests to other origins
   * (third-party frames, CDNs) do not carry them. Each page document is then
   * requested twice: once to follow its redirects, so the headers are not sent
   * along one that leaves the origin, and once by the browser.
   */
  headers?: Record<string, string>;
  /** A previous report to compare tool contracts against, page by page. */
  baseline?: Pick<AuditReport, "pages">;
  /** Called after each page. */
  onPage?: (result: PageAudit) => void;
}

export interface PageAudit {
  url: string;
  status: "ok" | "error";
  error?: string;
  snapshot?: PageSnapshot;
  contract?: ToolContract;
  lint?: LintResult;
  smoke?: SmokeRunReport;
  api?: "native" | "none";
  cdp?: boolean;
}

export interface AuditReport {
  startUrl: string;
  finishedAt: string;
  pages: PageAudit[];
  /** Tools that appear with different schemas or descriptions on different pages. */
  drift: Array<{ tool: string; pages: string[]; changes: string[] }>;
  /** Union of tools across pages. */
  tools: string[];
  findings: Finding[];
  /** Present when a baseline was supplied: per-page contract changes and pages the baseline had but this run did not reach. */
  baseline?: BaselineComparison;
}

export interface BaselineComparison {
  pages: Array<{ url: string; changes: ContractChange[] }>;
  missing: string[];
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

function normalize(url: string): string {
  const u = new URL(url);
  u.hash = "";
  return u.toString();
}

async function discoverLinks(page: Page, base: string): Promise<string[]> {
  const hrefs = await page.evaluate(() => Array.from(document.querySelectorAll("a[href]")).map((a) => (a as HTMLAnchorElement).href));
  return hrefs.filter((h) => /^https?:/.test(h) && sameOrigin(h, base)).map(normalize);
}

export async function auditPage(page: Page, url: string, options: AuditOptions): Promise<PageAudit> {
  return (await auditPageAndLinks(page, url, options, false)).result;
}

/** Audits the page and, for the crawl, reads its links before smoke calls anything: a tool may navigate. */
async function auditPageAndLinks(page: Page, url: string, options: AuditOptions, crawl: boolean): Promise<{ result: PageAudit; links: string[] }> {
  let links: string[] = [];
  // The audit reads snapshots and makes its own calls; nothing here needs the in-page recorder.
  const webmcp = new WebMCP(page, undefined, { ...DEFAULT_OPTIONS, record: false });
  try {
    await webmcp.install();
    const response = await page.goto(url, { waitUntil: "load" });
    if (response && response.status() >= 400) {
      throw new Error(`HTTP ${response.status()}${response.statusText() ? ` ${response.statusText()}` : ""}`);
    }
    const settleMs = options.settleMs ?? 500;
    await page.waitForTimeout(settleMs);
    // Then require the tool list to hold still for as long again: on native Chrome an iframe's
    // tools can land a few hundred milliseconds after the top page's, and two audits of the
    // same page must see the same contract.
    await webmcp.settle({ quietMs: Math.max(150, Math.min(settleMs, 1000)), timeoutMs: 5000 });
    const snapshot = await webmcp.snapshot();
    const lintResult = lint(snapshot, options.lint ?? {});
    if (crawl) links = await discoverLinks(page, options.url).catch(() => []);
    let smoke: PageAudit["smoke"];
    if (options.smoke) {
      const smokeOptions = options.smokeOptions ?? {};
      const callOptions = smokeOptions.callTimeoutMs !== undefined ? { callTimeoutMs: smokeOptions.callTimeoutMs } : undefined;
      smoke = await runSmoke(snapshot.tools, (name, args) => webmcp.call(name, args, callOptions), smokeOptions, watchPage(page));
    }
    const result: PageAudit = {
      url,
      status: "ok",
      snapshot,
      contract: toContract(snapshot),
      lint: lintResult,
      smoke,
      api: snapshot.frames[0]?.api,
      cdp: Boolean(webmcp.cdp?.enabled),
    };
    return { result, links };
  } catch (err) {
    return { result: { url, status: "error", error: String((err as Error)?.message ?? err) }, links: [] };
  } finally {
    await webmcp.flush().catch(() => {});
  }
}

export function detectDrift(pages: PageAudit[]): AuditReport["drift"] {
  const seen = new Map<string, Array<{ url: string; tool: string; contract: ToolContract }>>();
  for (const p of pages) {
    if (!p.contract) continue;
    for (const t of p.contract.tools) {
      const key = `${t.origin}\0${t.name}`;
      const single: ToolContract = { version: 1, tools: [t] };
      let list = seen.get(key);
      if (!list) {
        list = [];
        seen.set(key, list);
      }
      list.push({ url: p.url, tool: t.name, contract: single });
    }
  }
  const out: AuditReport["drift"] = [];
  for (const entries of seen.values()) {
    if (entries.length < 2) continue;
    const first = entries[0];
    const changes = new Set<string>();
    const pagesWithDrift = new Set<string>([first.url]);
    for (const e of entries.slice(1)) {
      const diff = diffContracts(first.contract, e.contract).filter((c) => c.kind !== "tool-added" && c.kind !== "tool-removed");
      if (diff.length) {
        pagesWithDrift.add(e.url);
        for (const c of diff) changes.add(c.detail);
      }
    }
    if (changes.size && pagesWithDrift.size >= 2) out.push({ tool: first.tool, pages: [...pagesWithDrift], changes: [...changes] });
  }
  return out;
}

/** Compare each page's tool contract with the same page in a previous report. */
export function compareWithBaseline(pages: PageAudit[], baseline: Pick<AuditReport, "pages">): BaselineComparison {
  const key = (url: string) => {
    try {
      return normalize(url);
    } catch {
      return url;
    }
  };
  const previous = new Map(baseline.pages.filter((p) => p.contract).map((p) => [key(p.url), p]));
  const out: BaselineComparison = { pages: [], missing: [] };
  const seen = new Set<string>();
  for (const page of pages) {
    const before = previous.get(key(page.url));
    seen.add(key(page.url));
    if (!before?.contract || !page.contract) continue;
    const changes = diffContracts(before.contract, page.contract);
    if (changes.length) out.pages.push({ url: page.url, changes });
  }
  for (const [url, page] of previous) if (!seen.has(url) && page.status === "ok") out.missing.push(page.url);
  return out;
}

/** WebMCP is behind a feature flag in Chromium; the audit turns it on in the browser it launches. */
export const WEBMCP_ARGS = ["--enable-features=WebMCP"];

/**
 * Combine `WEBMCP_ARGS` with caller-supplied Chromium flags, merging any
 * `--enable-features` values into a single flag because Chromium lets a later
 * `--enable-features` override earlier ones.
 */
export function mergeChromiumArgs(extra: string[] = []): string[] {
  const features = new Set<string>(["WebMCP"]);
  const rest: string[] = [];
  for (let i = 0; i < extra.length; i++) {
    const arg = extra[i];
    let list: string | undefined;
    if (arg.startsWith("--enable-features=")) {
      list = arg.slice("--enable-features=".length);
    } else if (arg === "--enable-features") {
      if (i + 1 < extra.length && !extra[i + 1].startsWith("-")) {
        list = extra[++i];
      } else {
        continue;
      }
    }
    if (list !== undefined) {
      for (const f of list.split(",")) {
        const trimmed = f.trim();
        if (trimmed) features.add(trimmed);
      }
    } else {
      rest.push(arg);
    }
  }
  return [`--enable-features=${[...features].join(",")}`, ...rest];
}

const MAX_REDIRECT_HOPS = 10;

/**
 * Send extra headers with every request to one origin and to no other. Not
 * `extraHTTPHeaders`, which goes to every origin the page touches, and not a
 * plain `route.continue({ headers })` either: Chromium carries the override
 * into the request's redirects, which may leave the origin (and does not
 * re-enter `context.route` for redirect hops). So the redirect chain is
 * followed here first, with the headers, up to the first hop that leaves the
 * origin; the browser is then sent to that hop directly and goes without them.
 * A document that stays on the origin is loaded by the browser itself, which
 * requests it a second time: a document fulfilled from the response fetched
 * here loses the tools of its cross-origin frames (the audit suite fails on
 * Chromium 156 without this). Anything else is served from the response
 * fetched here.
 */
async function sendHeadersToOrigin(context: BrowserContext, origin: string, headers: Record<string, string>): Promise<void> {
  const isRedirect = (status: number) => status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
  // Playwright's request.headers() uses lowercase keys; normalize overrides to avoid duplicate headers.
  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) normalizedHeaders[k.toLowerCase()] = v;

  await context.route(
    (url) => url.origin === origin,
    async (route) => {
      const request = route.request();
      const withHeaders = { ...request.headers(), ...normalizedHeaders };
      let response: Awaited<ReturnType<typeof route.fetch>> | undefined;
      try {
        let url = request.url();
        let method = request.method();
        let hopHeaders = withHeaders;
        let clearedBody = false;
        response = await route.fetch({ headers: hopHeaders, maxRedirects: 0 });
        for (let hop = 0; ; hop++) {
          const location = response.headers().location;
          if (!isRedirect(response.status()) || !location) break;
          const next = new URL(location, url);
          if (next.origin !== origin || hop >= MAX_REDIRECT_HOPS) {
            const redirectHeaders: Record<string, string> = { ...response.headers(), location: next.href };
            delete redirectHeaders["content-length"];
            delete redirectHeaders["content-encoding"];
            delete redirectHeaders["transfer-encoding"];
            // If an earlier hop converted POST to GET, force 303 on handoff so Chromium follows
            // with a bodyless GET instead of re-uploading the original body on 307/308.
            const handoffStatus = clearedBody && (response.status() === 307 || response.status() === 308) ? 303 : response.status();
            await route.fulfill({ status: handoffStatus, headers: redirectHeaders });
            return;
          }
          const status = response.status();
          const prev = response;
          response = undefined;
          await prev.dispose().catch(() => {});
          url = next.href;
          // RFC 9110: 303 (and 301/302 for POST) switches to GET without body.
          if (status === 303 || ((status === 301 || status === 302) && method === "POST")) {
            method = "GET";
            clearedBody = true;
            const getHeaders = { ...hopHeaders };
            delete getHeaders["content-length"];
            delete getHeaders["content-type"];
            hopHeaders = getHeaders;
          }
          // route.fetch() falls back to the original request's postDataBuffer when postData is undefined,
          // so once a redirect drops the body, use context.request.fetch() to send a bodyless request.
          response = clearedBody
            ? await context.request.fetch(url, { method, headers: hopHeaders, maxRedirects: 0 })
            : await route.fetch({ url, method, headers: hopHeaders, maxRedirects: 0 });
        }
        if (request.resourceType() === "document" && (request.method() === "GET" || request.method() === "HEAD")) {
          await route.continue({ headers: withHeaders });
          return;
        }
        await route.fulfill({ response });
      } catch {
        await route.abort().catch(() => {});
      } finally {
        await response?.dispose().catch(() => {});
      }
    },
  );
}

export async function audit(options: AuditOptions): Promise<AuditReport> {
  const maxPages = options.maxPages ?? 10;
  // Validate the URL before launching Chromium so malformed URLs fail fast.
  const startUrl = normalize(options.url);
  const startOrigin = new URL(startUrl).origin;
  const ownBrowser = !options.browser;
  const browser = options.browser ?? (await chromium.launch({ executablePath: options.executablePath, args: mergeChromiumArgs(options.args) }));
  const pages: PageAudit[] = [];
  let context: BrowserContext | undefined;
  let auditError: unknown;
  let hasAuditError = false;
  let contextCloseError: unknown;
  let hasContextCloseError = false;
  try {
    context = await browser.newContext();
    if (options.headers && Object.keys(options.headers).length) await sendHeadersToOrigin(context, startOrigin, options.headers);
    const queue = [startUrl];
    /** Every URL that has been queued, visited or not. */
    const known = new Set(queue);
    while (queue.length && pages.length < maxPages) {
      const url = queue.shift()!;
      const page = await context.newPage();
      let result: PageAudit;
      let links: string[];
      try {
        ({ result, links } = await auditPageAndLinks(page, url, options, options.crawl !== false));
      } finally {
        await page.close().catch(() => {});
      }
      for (const link of links) {
        if (known.has(link)) continue;
        known.add(link);
        queue.push(link);
      }
      pages.push(result);
      options.onPage?.(result);
    }
  } catch (err) {
    auditError = err;
    hasAuditError = true;
  } finally {
    try {
      await context?.close();
    } catch (err) {
      contextCloseError = err;
      hasContextCloseError = true;
    } finally {
      if (ownBrowser) await browser.close().catch(() => {});
    }
  }
  if (hasAuditError) throw auditError;
  if (!ownBrowser && hasContextCloseError) throw contextCloseError;
  const drift = detectDrift(pages);
  const tools = [...new Set(pages.flatMap((p) => p.contract?.tools.map((t) => t.name) ?? []))].sort();
  const baseline = options.baseline ? compareWithBaseline(pages, options.baseline) : undefined;
  const findings: Finding[] = [
    ...pages.flatMap((p) => [...(p.lint?.findings ?? []), ...(p.smoke?.findings ?? [])].map((f) => ({ ...f, message: `${p.url}: ${f.message}` }))),
    ...drift.map((d) => ({
      ruleId: "cross-page-drift",
      severity: "warning" as const,
      tool: d.tool,
      message: `Tool "${d.tool}" differs across ${d.pages.length} pages: ${d.changes.join("; ")}.`,
    })),
    ...(baseline?.pages ?? []).map((p) => ({
      ruleId: "contract-changed",
      severity: "warning" as const,
      message: `${p.url}: tools changed since the baseline: ${p.changes.map((c) => `${c.kind} ${c.tool}`).join(", ")}.`,
      help: formatChanges(p.changes),
    })),
    ...(baseline?.missing ?? []).map((url) => ({
      ruleId: "baseline-page-missing",
      severity: "warning" as const,
      message: `${url} was in the baseline but was not reached in this run.`,
    })),
  ];
  return { startUrl: options.url, finishedAt: new Date().toISOString(), pages, drift, tools, findings, ...(baseline ? { baseline } : {}) };
}

export function renderMarkdown(report: AuditReport): string {
  const lines: string[] = [];
  lines.push(
    `# WebMCP audit of ${report.startUrl}`,
    "",
    `${report.pages.length} page(s) audited, ${report.findings.length} finding(s). ${report.tools.length} distinct tool(s): ${report.tools.map((t) => `\`${t}\``).join(", ") || "none"}.`,
    "",
  );
  if (report.baseline) {
    lines.push("## Changes since baseline", "");
    if (!report.baseline.pages.length && !report.baseline.missing.length) lines.push("No tool changed on any page the baseline covered.", "");
    for (const p of report.baseline.pages) lines.push(`### ${p.url}`, "", "```", formatChanges(p.changes), "```", "");
    for (const url of report.baseline.missing) lines.push(`- ${url} was in the baseline but was not reached in this run.`);
    if (report.baseline.missing.length) lines.push("");
  }
  if (report.drift.length) {
    lines.push("## Cross-page drift", "");
    for (const d of report.drift) lines.push(`- \`${d.tool}\` on ${d.pages.join(", ")}: ${d.changes.join("; ")}`);
    lines.push("");
  }
  for (const p of report.pages) {
    lines.push(`## ${p.url}`, "");
    if (p.status === "error") {
      lines.push(`Failed: ${p.error}`, "");
      continue;
    }
    lines.push(`API: ${p.api}${p.cdp ? " (CDP collector attached)" : ""}. Tools: ${p.contract?.tools.map((t) => `\`${t.name}\``).join(", ") || "none"}.`, "");
    if (p.lint?.findings.length) lines.push("Lint:", "", "```", formatFindings(p.lint), "```", "");
    if (p.smoke) {
      const exercised = new Set(p.smoke.runs.map((r) => r.tool)).size;
      lines.push(
        `Smoke: ${p.smoke.runs.length} generated input(s) against ${exercised} tool(s), ${p.smoke.findings.length} finding(s)${p.smoke.skipped.length ? `; not called: ${p.smoke.skipped.map((t) => `\`${t}\``).join(", ")}` : ""}.`,
        "",
      );
      if (!p.smoke.runs.length && p.smoke.skipped.length) {
        const noInputs = new Set(p.smoke.noInputs ?? []);
        const excludedByTools = new Set(p.smoke.excludedByTools ?? []);
        const documentOnly = new Set(p.smoke.documentOnly ?? []);
        for (const t of p.contract?.tools ?? []) {
          if (t.hasNaturalLanguageProperties === false && !noInputs.has(t.name) && !excludedByTools.has(t.name)) documentOnly.add(t.name);
        }
        const readOnlyTools = new Set(
          (p.contract?.tools ?? []).filter((t) => t.annotations?.readOnlyHint === true || t.annotations?.readOnly === true).map((t) => t.name),
        );
        const selectionSkipped = p.smoke.skipped.filter((name) => !noInputs.has(name));
        const nonDocSkipped = selectionSkipped.filter((name) => !documentOnly.has(name));
        const hasDocumentOnlySkipped = selectionSkipped.some((name) => documentOnly.has(name));
        const onlyDocumentOnly = selectionSkipped.length > 0 && nonDocSkipped.length === 0;
        const hasExcludedByFilter = excludedByTools.size > 0 || nonDocSkipped.some((name) => readOnlyTools.has(name));
        if (noInputs.size && !selectionSkipped.length) {
          lines.push("No generated inputs matched the selected smoke kinds for the selected tool(s) on this page.", "");
        } else if (!noInputs.size) {
          lines.push(
            onlyDocumentOnly
              ? "Every tool on this page is document-only (registered without `naturalLanguageProperties`), so smoke skipped them. Pass `smokeOptions.tools` to invoke document-only tools explicitly."
              : hasExcludedByFilter
                ? "No tool matched the configured smoke selection (`smokeOptions.tools`), so none was called."
                : hasDocumentOnlySkipped
                  ? "No agent-facing tool on this page is annotated read-only (`readOnlyHint`), so none was called. Annotate safe agent-facing tools or pass `--all-tools` (`smokeOptions: { all: true }`) to call all agent-facing tools; document-only tools (registered without `naturalLanguageProperties`) remain excluded unless explicitly selected via `smokeOptions.tools`."
                  : "No tool on this page is annotated read-only (`readOnlyHint`), so none was called. Annotate the tools that are safe to call, or pass `--all-tools` (`smokeOptions: { all: true }`) to call every tool.",
            "",
          );
        } else {
          lines.push(
            onlyDocumentOnly
              ? `No generated inputs matched the selected smoke kinds for ${[...noInputs].map((t) => `\`${t}\``).join(", ")}; other tool(s) on this page are document-only (registered without \`naturalLanguageProperties\`).`
              : hasExcludedByFilter
                ? `No generated inputs matched the selected smoke kinds for ${[...noInputs].map((t) => `\`${t}\``).join(", ")}; other tool(s) were excluded by \`smokeOptions.tools\`.`
                : hasDocumentOnlySkipped
                  ? `No generated inputs matched the selected smoke kinds for ${[...noInputs].map((t) => `\`${t}\``).join(", ")}. Other agent-facing tool(s) are not annotated read-only (\`readOnlyHint\`)—annotate safe tools or pass \`--all-tools\` (\`smokeOptions: { all: true }\`) to call all agent-facing tools—and document-only tool(s) remain excluded unless explicitly selected via \`smokeOptions.tools\`.`
                  : `No generated inputs matched the selected smoke kinds for ${[...noInputs].map((t) => `\`${t}\``).join(", ")}. Other tool(s) on this page are not annotated read-only (\`readOnlyHint\`); annotate safe tools or pass \`--all-tools\` (\`smokeOptions: { all: true }\`) to call them.`,
            "",
          );
        }
      }
      if (p.smoke.findings.length) lines.push("```", formatFindings({ findings: p.smoke.findings, counts: p.smoke.counts, rulesRun: [] }), "```", "");
      if (p.smoke.runs.length) lines.push(formatSmokeRuns(p.smoke.runs), "");
    }
  }
  return lines.join("\n");
}

export { formatChanges };
