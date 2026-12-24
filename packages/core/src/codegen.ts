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

const IDENT = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function propertyKey(key: string): string {
  // `__proto__` in an object literal sets the prototype even when quoted; a computed key creates an own data property.
  if (key === "__proto__") return '["__proto__"]';
  return IDENT.test(key) ? key : JSON.stringify(key);
}

function formatJson(value: unknown, indent: string): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  const next = indent + "  ";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((item) => `${next}${formatJson(item, next)}`).join(",\n")}\n${indent}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  return `{\n${entries.map(([k, v]) => `${next}${propertyKey(k)}: ${formatJson(v, next)}`).join(",\n")}\n${indent}}`;
}

function literal(value: unknown): string {
  const normalized = JSON.parse(JSON.stringify(value ?? null) ?? "null") as unknown;
  return formatJson(normalized, "  ");
}

export function toPlaywrightTest(options: CodegenOptions): string {
  const { name, url = "/", calls, argumentsMode = "exact", importFrom = "@swissspidy/playwright-webmcp" } = options;
  const lines: string[] = [];
  lines.push(`import { test, expect } from ${JSON.stringify(importFrom)};`, "");
  lines.push(`test(${JSON.stringify(name)}, async ({ page, webmcp }) => {`);
  lines.push(`  await page.goto(${JSON.stringify(url)});`);
  for (const c of calls) {
    const comment = c.via === "agent" ? " // originally made by the agent" : "";
    const call = `webmcp.call(${JSON.stringify(c.name)}, ${literal(c.args)})`;
    const statement = c.error !== undefined || c.canceled ? `await expect(${call}).rejects.toThrow();` : `await ${call};`;
    lines.push(`  ${statement}${comment}`);
  }
  const expected = toExpectedCalls(calls, { argumentsMode });
  lines.push(`  expect(webmcp).toMatchCalls(${literal(expected)});`);
  lines.push("});", "");
  return lines.join("\n");
}
