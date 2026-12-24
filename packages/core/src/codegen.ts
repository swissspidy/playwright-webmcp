/**
 * Turn recorded calls into Playwright test source using the fixture API.
 */
import type { RecordedCall } from "./types.js";
import { toExpectedCalls, type ArgumentsMode } from "./evals.js";

export interface CodegenOptions {
  name: string;
  /** Path passed to page.goto(). Default "/". */
  url?: string;
  calls: RecordedCall[];
  /** How arguments are asserted in toMatchCalls. Default "exact". */
  argumentsMode?: ArgumentsMode;
  /** Import specifier for the fixture. Default "@swissspidy/playwright-webmcp". */
  importFrom?: string;
}

function literal(value: unknown): string {
  return (
    JSON.stringify(value, null, 2)
      .replace(/\n/g, "\n  ")
      // Unquote keys that are identifiers. Not after a backslash: that quote is inside a string, not the start of a key.
      .replace(/(?<!\\)"([A-Za-z_$][A-Za-z0-9_$]*)":/g, "$1:")
  );
}

export function toPlaywrightTest(options: CodegenOptions): string {
  const { name, url = "/", calls, argumentsMode = "exact", importFrom = "@swissspidy/playwright-webmcp" } = options;
  const lines: string[] = [];
  lines.push(`import { test, expect } from ${JSON.stringify(importFrom)};`, "");
  lines.push(`test(${JSON.stringify(name)}, async ({ page, webmcp }) => {`);
  lines.push(`  await page.goto(${JSON.stringify(url)});`);
  for (const c of calls) {
    const comment = c.via === "agent" ? " // originally made by the agent" : "";
    lines.push(`  await webmcp.call(${JSON.stringify(c.name)}, ${literal(c.args)});${comment}`);
  }
  const expected = toExpectedCalls(calls, { argumentsMode });
  lines.push(`  expect(webmcp).toMatchCalls(${literal(expected)});`);
  lines.push("});", "");
  return lines.join("\n");
}
