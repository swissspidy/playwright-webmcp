/**
 * Tool contracts: a stable, diffable description of what a page exposes to
 * agents, suitable for storing as a snapshot in the repository.
 */
import { schemaProperties, schemaRequired } from "./rules/helpers.js";
import type { JsonSchema, PageSnapshot, ToolSnapshot, ToolSource } from "./types.js";

export interface ContractTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: JsonSchema | null;
  annotations?: Record<string, unknown>;
  source: ToolSource;
  origin: string;
}

export interface ToolContract {
  version: 1;
  tools: ContractTool[];
}

export interface ContractChange {
  kind: "tool-added" | "tool-removed" | "title-changed" | "description-changed" | "schema-changed" | "annotations-changed" | "source-changed";
  tool: string;
  detail: string;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value as object)
        .sort()
        .map((k) => [k, sortKeys((value as Record<string, unknown>)[k])]),
    );
  }
  return value;
}

/**
 * Annotations as declared, not as filled in: every hint defaults to `false`,
 * and browsers differ in which defaults `getTools()` materialises (a build
 * that predates `consequentialHint` or `debugging` leaves them out), so a
 * `false` carries no information and would make the same page's contract
 * differ from one browser to the next. Only the hints the API knows are
 * treated that way; a key the snapshot carries from elsewhere keeps its
 * `false`, since nothing filled it in. The CDP domain reports `autosubmit` as
 * an annotation on declarative tools while the page-side collector only knows
 * it from the form attribute; fold it in so both collectors agree.
 */
const DEFAULT_FALSE_HINTS = new Set([
  "readOnlyHint",
  "consequentialHint",
  "untrustedContentHint",
  "debugging",
  // The CDP domain's spellings, for snapshots built from its registry.
  "readOnly",
  "consequential",
  "untrustedContent",
  "autosubmit",
]);

function contractAnnotations(tool: ToolSnapshot): Record<string, unknown> | undefined {
  const annotations: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(tool.annotations ?? {})) {
    if (value === false && DEFAULT_FALSE_HINTS.has(key)) continue;
    annotations[key] = value;
  }
  if (tool.declarative?.autosubmit && annotations.autosubmit === undefined) annotations.autosubmit = true;
  return Object.keys(annotations).length ? (sortKeys(annotations) as Record<string, unknown>) : undefined;
}

export function toContract(snapshot: PageSnapshot): ToolContract {
  const tools = snapshot.tools
    .map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description ?? "",
      inputSchema: (sortKeys(t.inputSchema ?? null) as JsonSchema | null) ?? null,
      annotations: contractAnnotations(t),
      source: t.source,
      origin: t.origin,
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.origin.localeCompare(b.origin) || a.source.localeCompare(b.source));
  return { version: 1, tools };
}

export function serializeContract(contract: ToolContract): string {
  return JSON.stringify(contract, null, 2) + "\n";
}

function schemaChanges(tool: string, before: JsonSchema | null, after: JsonSchema | null): ContractChange[] {
  const out: ContractChange[] = [];
  if (JSON.stringify(sortKeys(before ?? null)) === JSON.stringify(sortKeys(after ?? null))) return out;
  const b = schemaProperties(before);
  const a = schemaProperties(after);
  for (const k of Object.keys(a)) if (!Object.hasOwn(b, k)) out.push({ kind: "schema-changed", tool, detail: `parameter "${k}" added` });
  for (const k of Object.keys(b)) if (!Object.hasOwn(a, k)) out.push({ kind: "schema-changed", tool, detail: `parameter "${k}" removed` });
  for (const k of Object.keys(a)) {
    if (!Object.hasOwn(b, k)) continue;
    // A property is whatever the author wrote; null or a string has no keys to compare.
    if (JSON.stringify(a[k]?.type) !== JSON.stringify(b[k]?.type))
      out.push({ kind: "schema-changed", tool, detail: `parameter "${k}" type ${JSON.stringify(b[k]?.type)} -> ${JSON.stringify(a[k]?.type)}` });
    if (JSON.stringify(sortKeys(a[k]?.enum)) !== JSON.stringify(sortKeys(b[k]?.enum)))
      out.push({ kind: "schema-changed", tool, detail: `parameter "${k}" enum changed` });
    if (a[k]?.description !== b[k]?.description) out.push({ kind: "schema-changed", tool, detail: `parameter "${k}" description changed` });
  }
  const rb = new Set(schemaRequired(before));
  const ra = new Set(schemaRequired(after));
  for (const k of ra) if (!rb.has(k)) out.push({ kind: "schema-changed", tool, detail: `parameter "${k}" is now required` });
  for (const k of rb) if (!ra.has(k)) out.push({ kind: "schema-changed", tool, detail: `parameter "${k}" is no longer required` });
  if (!out.length) out.push({ kind: "schema-changed", tool, detail: "inputSchema changed" });
  return out;
}

function groupByKey(tools: ContractTool[]): Map<string, ContractTool[]> {
  const map = new Map<string, ContractTool[]>();
  for (const t of tools) {
    const k = `${t.origin} ${t.name}`;
    let list = map.get(k);
    if (!list) {
      list = [];
      map.set(k, list);
    }
    list.push(t);
  }
  return map;
}

export function diffContracts(before: ToolContract, after: ToolContract): ContractChange[] {
  const b = groupByKey(before.tools);
  const a = groupByKey(after.tools);
  const out: ContractChange[] = [];
  for (const [k, afterList] of a) {
    const beforeList = b.get(k) ?? [];
    for (let i = beforeList.length; i < afterList.length; i++) {
      const t = afterList[i];
      out.push({ kind: "tool-added", tool: t.name, detail: `new ${t.source} tool at ${t.origin}` });
    }
  }
  for (const [k, beforeList] of b) {
    const afterList = a.get(k) ?? [];
    for (let i = afterList.length; i < beforeList.length; i++) {
      const t = beforeList[i];
      out.push({ kind: "tool-removed", tool: t.name, detail: `${t.source} tool at ${t.origin} is gone` });
    }
  }
  for (const [k, afterList] of a) {
    const beforeList = b.get(k);
    if (!beforeList) continue;
    const paired = Math.min(beforeList.length, afterList.length);
    for (let i = 0; i < paired; i++) {
      const prev = beforeList[i];
      const t = afterList[i];
      if ((prev.title ?? "") !== (t.title ?? "")) out.push({ kind: "title-changed", tool: t.name, detail: `"${prev.title ?? ""}" -> "${t.title ?? ""}"` });
      if (prev.description !== t.description) out.push({ kind: "description-changed", tool: t.name, detail: `"${prev.description}" -> "${t.description}"` });
      out.push(...schemaChanges(t.name, prev.inputSchema, t.inputSchema));
      if (JSON.stringify(sortKeys(prev.annotations ?? null)) !== JSON.stringify(sortKeys(t.annotations ?? null)))
        out.push({ kind: "annotations-changed", tool: t.name, detail: "annotations changed" });
      if (prev.source !== t.source) out.push({ kind: "source-changed", tool: t.name, detail: `${prev.source} -> ${t.source}` });
    }
  }
  return out;
}

export function formatChanges(changes: ContractChange[]): string {
  return changes.map((c) => `${c.kind.padEnd(20)} ${c.tool}: ${c.detail}`).join("\n");
}
