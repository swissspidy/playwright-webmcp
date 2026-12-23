import type { Finding, JsonSchema, Rule, RuleContext, Severity, ToolSnapshot } from "../types.js";

export function defineRule(rule: Omit<Rule, "enabled"> & { enabled?: boolean }): Rule {
  return { enabled: true, ...rule };
}

export function finding(rule: Pick<Rule, "id" | "severity">, message: string, extra: Partial<Finding> = {}): Finding {
  return { ruleId: rule.id, severity: rule.severity, message, ...extra };
}

export function countBySeverity(findings: ReadonlyArray<Pick<Finding, "severity">>): Record<Severity, number> {
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return counts;
}

export function forEachTool(ctx: RuleContext, fn: (tool: ToolSnapshot) => Finding[]): Finding[] {
  return ctx.snapshot.tools.flatMap(fn);
}

/** True unless the tool was registered without `naturalLanguageProperties` (document-to-document only). */
export function isAgentTool(tool: ToolSnapshot): boolean {
  return tool.hasNaturalLanguageProperties !== false;
}

export function opt<T>(ctx: RuleContext, key: string, fallback: T): T {
  const v = ctx.options[key];
  return (v === undefined ? fallback : v) as T;
}

/**
 * The schema's `properties`, or nothing when it is not an object. The values are whatever the author
 * wrote: a property can be `null` or a string, so read its keys with `?.`.
 */
export function schemaProperties(schema: JsonSchema | null | undefined): Record<string, JsonSchema> {
  const props = schema?.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) return {};
  return props as Record<string, JsonSchema>;
}

/** The schema's string `required` entries, or empty when absent or malformed. */
export function schemaRequired(schema: JsonSchema | null | undefined): string[] {
  if (!Array.isArray(schema?.required)) return [];
  return schema.required.filter((r): r is string => typeof r === "string");
}

/** Each property schema under `properties` and `items`, at any depth, with its JSON Pointer path. */
export function* propertySchemas(
  schema: JsonSchema | null | undefined,
  base = "",
  seen = new Set<object>(),
): Generator<[string, string, JsonSchema | undefined]> {
  if (!schema || typeof schema !== "object" || seen.has(schema)) return;
  seen.add(schema);
  for (const [name, prop] of Object.entries(schemaProperties(schema))) {
    const path = `${base}/properties/${name}`;
    const objProp = prop && typeof prop === "object" && !Array.isArray(prop) ? prop : undefined;
    yield [name, path, objProp];
    if (objProp) yield* propertySchemas(objProp, path, seen);
  }
  const items = schema.items;
  if (items && typeof items === "object" && !Array.isArray(items)) {
    yield* propertySchemas(items as JsonSchema, `${base}/items`, seen);
  }
  seen.delete(schema);
}

const SUBSCHEMA_MAP_KEYS = ["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"] as const;
const SUBSCHEMA_ARRAY_KEYS = ["allOf", "anyOf", "oneOf", "prefixItems"] as const;
const SUBSCHEMA_SINGLE_KEYS = [
  "items",
  "additionalItems",
  "additionalProperties",
  "unevaluatedProperties",
  "unevaluatedItems",
  "not",
  "if",
  "then",
  "else",
  "contains",
  "propertyNames",
] as const;

/**
 * Semantic JSON Schema walk: yields `(path, subschema)` only for schema nodes,
 * never yielding `properties` dictionaries themselves or literal values under
 * `default`, `examples`, `enum`, or `const`.
 */
export function* walkSubschemas(schema: unknown, path = "", seen = new Set<object>()): Generator<[string, Record<string, unknown>]> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema) || seen.has(schema)) return;
  seen.add(schema);
  const s = schema as Record<string, unknown>;
  yield [path, s];
  for (const key of SUBSCHEMA_MAP_KEYS) {
    const map = s[key];
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
        yield* walkSubschemas(v, `${path}/${key}/${k}`, seen);
      }
    }
  }
  for (const key of SUBSCHEMA_ARRAY_KEYS) {
    const arr = s[key];
    if (Array.isArray(arr)) {
      for (let i = 0; i < arr.length; i++) yield* walkSubschemas(arr[i], `${path}/${key}/${i}`, seen);
    }
  }
  for (const key of SUBSCHEMA_SINGLE_KEYS) {
    const child = s[key];
    if (Array.isArray(child) && key === "items") {
      for (let i = 0; i < child.length; i++) yield* walkSubschemas(child[i], `${path}/items/${i}`, seen);
    } else if (child && typeof child === "object" && !Array.isArray(child)) {
      yield* walkSubschemas(child, `${path}/${key}`, seen);
    }
  }
  seen.delete(schema);
}

/** Depth-first walk over a JSON value, yielding (path, value), guarded against cycles. */
export function* walk(value: unknown, path = "", seen = new Set<object>()): Generator<[string, unknown]> {
  if (value && typeof value === "object") {
    if (seen.has(value)) return;
    seen.add(value);
  }
  yield [path, value];
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) yield* walk(value[i], `${path}/${i}`, seen);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) yield* walk(v, `${path}/${k}`, seen);
  }
  if (value && typeof value === "object") seen.delete(value);
}

export function severityRank(s: Severity): number {
  return s === "error" ? 3 : s === "warning" ? 2 : 1;
}
