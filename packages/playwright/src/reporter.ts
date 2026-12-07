/**
 * Playwright reporter that aggregates what the `webmcp` fixture attached to
 * each test and writes suite-wide reports:
 *
 *   tools.json     every tool the suite saw, in the schema format `webmcp-evals local -t` reads
 *   coverage.json  which tools and parameters the recorded calls exercised
 *   TOOLS.md       a Markdown reference of the tools with example calls
 *
 *   // playwright.config.ts
 *   reporter: [["list"], ["@swissspidy/playwright-webmcp/reporter", { outputDir: ".webmcp-report" }]]
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { FullConfig, Reporter, TestCase, TestResult } from "@playwright/test/reporter";
import { ATTACHMENTS, computeCoverage, renderToolDocs, toContract, toToolsSchema, type RecordedCall, type ToolSnapshot } from "@swissspidy/webmcp-lint";

export interface WebMCPReporterOptions {
  /** Directory to write into, relative to the Playwright config. Default `.webmcp-report`. */
  outputDir?: string;
  /** Heading of TOOLS.md. Default "WebMCP tools seen by the test suite". */
  title?: string;
}

function readAttachmentText(attachment: TestResult["attachments"][number]): string | undefined {
  if (attachment.body) return attachment.body.toString("utf8");
  if (attachment.path) {
    try {
      return readFileSync(attachment.path, "utf8");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export default class WebMCPReporter implements Reporter {
  private readonly outputDir: string;
  private readonly title: string;
  private readonly byTest = new Map<string, { calls: RecordedCall[]; snapshots: ToolSnapshot[] }>();
  private anonymousSeq = 0;
  private rootDir = process.cwd();

  constructor(options: WebMCPReporterOptions = {}) {
    this.outputDir = options.outputDir ?? ".webmcp-report";
    this.title = options.title ?? "WebMCP tools seen by the test suite";
  }

  onBegin(config: FullConfig) {
    this.rootDir = config.configFile ? dirname(config.configFile) : config.rootDir;
  }

  onTestEnd(test: TestCase, result: TestResult) {
    const calls: RecordedCall[] = [];
    const snapshots: ToolSnapshot[] = [];
    for (const a of result.attachments) {
      if (a.name !== ATTACHMENTS.calls && a.name !== ATTACHMENTS.toolSnapshots) continue;
      const text = readAttachmentText(a);
      if (!text) continue;
      if (a.name === ATTACHMENTS.calls) {
        calls.push(...(JSON.parse(text) as RecordedCall[]));
      } else {
        snapshots.push(...(JSON.parse(text) as ToolSnapshot[]));
      }
    }
    const key = test?.id ? test.id : `anon-${++this.anonymousSeq}`;
    // Keep only the latest attempt for a retried test so calls are not double-counted.
    this.byTest.set(key, { calls, snapshots });
  }

  onEnd() {
    const snapshots = new Map<string, ToolSnapshot>();
    const calls: RecordedCall[] = [];
    for (const entry of this.byTest.values()) {
      calls.push(...entry.calls);
      for (const t of entry.snapshots) if (!snapshots.has(t.name)) snapshots.set(t.name, t);
    }
    if (!snapshots.size) return;
    const dir = resolve(this.rootDir, this.outputDir);
    mkdirSync(dir, { recursive: true });
    const tools = [...snapshots.values()];
    const snapshot = { url: "", capturedAt: "", frames: [], tools };
    writeFileSync(join(dir, "tools.json"), JSON.stringify(toToolsSchema(snapshot), null, 2) + "\n");
    writeFileSync(join(dir, "coverage.json"), JSON.stringify(computeCoverage(tools, calls), null, 2) + "\n");
    writeFileSync(join(dir, "TOOLS.md"), renderToolDocs(toContract(snapshot), { calls, title: this.title }));
  }

  printsToStdio() {
    return false;
  }
}
