/**
 * Checks the hand-written Markdown against the code, so prose that restates
 * the code fails CI instead of drifting from it.
 *
 *   node scripts/check-docs.mjs
 *
 * 1. Rule tables. Any table row whose first cell is a rule id (`id` or
 *    `webmcp/id`) is compared with the rule's own definition:
 *    - a Severity column with the severity the rule runs at (`off` when it is
 *      off by default), a Scope column with its scope, a Recommended column
 *      with its level in the ESLint plugin's recommended config;
 *    - every "`option` (number)" in the row with the option's default;
 *    - each table lists every rule of its registry (engine, smoke, timeline),
 *      and a README's ESLint tables together list every plugin rule.
 * 2. Links. Every relative link and #anchor, and every `examples/…`,
 *    `packages/…`, `scripts/…` or `docs/…` path in backticks, resolves.
 *
 * Reads the built packages, so run `pnpm run build` first.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(ROOT);

async function load(rel) {
  try {
    return await import(new URL(`../${rel}`, import.meta.url).href);
  } catch (error) {
    console.error(`Could not import ${rel}. Run \`pnpm run build\` first.\n  ${error.message}`);
    process.exit(1);
  }
}

const core = await load("packages/core/dist/index.js");
const eslintMod = await load("packages/eslint-plugin/dist/index.js");
const plugin = eslintMod.default ?? eslintMod;

/** id -> { registry, severity, scope?, defaults? } */
const rules = new Map();
for (const r of core.builtinRules) {
  rules.set(r.id, { registry: "engine", severity: r.enabled ? r.severity : "off", scope: r.scope ?? "page", defaults: r.defaults ?? {} });
}
for (const [id, r] of Object.entries(core.SMOKE_RULES)) rules.set(id, { registry: "smoke", severity: r.severity });
for (const [id, r] of Object.entries(core.TIMELINE_RULES)) rules.set(id, { registry: "timeline", severity: r.severity });
const registryIds = (name) => [...rules].filter(([, r]) => r.registry === name).map(([id]) => id);

const recommended = Object.fromEntries(
  Object.entries(plugin.configs?.recommended?.rules ?? {}).map(([k, v]) => [k.replace(/^webmcp\//, ""), Array.isArray(v) ? v[0] : v]),
);
const ESLINT_LEVEL = { 0: "off", 1: "warn", 2: "error", off: "off", warn: "warn", error: "error" };
const pluginIds = Object.keys(plugin.rules ?? {});

const errors = [];
const fail = (file, line, message) => errors.push(`${file}:${line}: ${message}`);

const files = execFileSync("git", ["ls-files", "*.md"], { encoding: "utf8" })
  .split("\n")
  .filter((f) => f && existsSync(f))
  // Generated (and checked by docs:rules:check), or historical records.
  .filter(
    (f) =>
      !f.startsWith("docs/rules/") && !f.endsWith("CHANGELOG.md") && !f.includes("/results/") && (!f.startsWith(".changeset/") || f === ".changeset/README.md"),
  );

const cells = (line) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim());

function checkTables(file, lines) {
  const eslintSeen = new Set();
  let eslintTables = 0;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith("|") || !lines[i + 1]?.match(/^\|\s*:?-+/)) continue;
    const header = cells(lines[i]).map((h) => h.toLowerCase());
    const col = (name) => header.indexOf(name);
    const rows = [];
    let j = i + 2;
    for (; j < lines.length && lines[j].startsWith("|"); j++) rows.push([j + 1, cells(lines[j])]);
    i = j;
    const known = (m) => rules.has(m[2]) || (m[1] && pluginIds.includes(m[2]));
    const parsed = rows.map(([n, c]) => [n, c, c[0].match(/^`(webmcp\/)?([a-z0-9-]+)`$/)]);
    // A rule table, by its header: every id it lists has to exist, so a row
    // left behind by a removed rule fails instead of being skipped.
    if (header[0] === "rule" && ["severity", "scope", "recommended"].some((name) => col(name) >= 0)) {
      for (const [n, , m] of parsed) if (m && !known(m)) fail(file, n, `\`${m[1] ?? ""}${m[2]}\` is not a rule the code defines.`);
    }
    const ruleRows = parsed.filter(([, , m]) => m && known(m));
    if (ruleRows.length === 0) continue;

    const listed = new Set();
    for (const [n, c, m] of ruleRows) {
      const id = m[2];
      listed.add(id);
      const rule = rules.get(id);
      if (col("severity") >= 0 && rule && c[col("severity")] !== rule.severity) {
        fail(file, n, `\`${id}\` severity is "${c[col("severity")]}" here but "${rule.severity}" in the code.`);
      }
      if (col("scope") >= 0 && rule && c[col("scope")] !== rule.scope) {
        fail(file, n, `\`${id}\` scope is "${c[col("scope")]}" here but "${rule.scope}" in the code.`);
      }
      if (col("recommended") >= 0) {
        eslintSeen.add(id);
        const level = ESLINT_LEVEL[recommended[id] ?? "off"];
        if (c[col("recommended")] !== level) fail(file, n, `\`webmcp/${id}\` is "${c[col("recommended")]}" here but "${level}" in configs.recommended.`);
      }
      for (const [, name, value] of c.join(" ").matchAll(/`(\w+)` \(([\d.,]+)\)/g)) {
        const actual = rule?.defaults?.[name];
        if (typeof actual === "number" && Number(value.replace(/,/g, "")) !== actual) {
          fail(file, n, `\`${id}\` says \`${name}\` defaults to ${value}; the code says ${actual}.`);
        }
      }
    }
    if (col("recommended") >= 0) {
      eslintTables++;
      continue;
    }
    const registry = rules.get(ruleRows[0][2][2])?.registry;
    if (!registry) continue;
    const missing = registryIds(registry).filter((id) => !listed.has(id));
    if (missing.length) fail(file, ruleRows[0][0], `this ${registry} rule table leaves out: ${missing.join(", ")}.`);
  }
  if (eslintTables) {
    const missing = pluginIds.filter((id) => !eslintSeen.has(id));
    if (missing.length) fail(file, 1, `the ESLint rule tables leave out: ${missing.map((id) => `webmcp/${id}`).join(", ")}.`);
  }
}

// GitHub's heading slugs: lowercase, drop punctuation, spaces to hyphens.
const slug = (heading) =>
  heading
    .replace(/<[^>]+>/g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\- _]/gu, "")
    .replace(/ /g, "-");
const anchorCache = new Map();
function anchors(file) {
  if (!anchorCache.has(file)) {
    const seen = new Map();
    const set = new Set();
    let fenced = false;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.startsWith("```")) fenced = !fenced;
      const m = !fenced && line.match(/^#{1,6} (.*)$/);
      if (!m) continue;
      const base = slug(m[1]);
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      set.add(count ? `${base}-${count}` : base);
    }
    anchorCache.set(file, set);
  }
  return anchorCache.get(file);
}

function checkLinks(file, lines) {
  let fenced = false;
  lines.forEach((line, i) => {
    if (line.startsWith("```")) fenced = !fenced;
    if (fenced) return;
    for (const [, url] of line.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^[a-z]+:/i.test(url)) continue;
      const [target, hash] = url.split("#");
      const resolved = target ? path.join(path.dirname(file), decodeURIComponent(target)) : file;
      if (!existsSync(resolved)) fail(file, i + 1, `link to ${url}: ${resolved} does not exist.`);
      else if (hash && resolved.endsWith(".md") && !anchors(resolved).has(hash)) fail(file, i + 1, `link to ${url}: no heading #${hash} in ${resolved}.`);
    }
    for (const [, p] of line.matchAll(/`((?:examples|packages|scripts|docs)\/[\w./-]*\w)`/g)) {
      if (!existsSync(p)) fail(file, i + 1, `\`${p}\` does not exist.`);
    }
  });
}

for (const file of files) {
  const lines = readFileSync(file, "utf8").split("\n");
  checkTables(file, lines);
  checkLinks(file, lines);
}

if (errors.length) {
  console.error(`${errors.length} place(s) where the docs disagree with the code:\n`);
  for (const e of errors) console.error(`  ${e}`);
  process.exit(1);
}
console.log(`Docs agree with the code (${files.length} files).`);
