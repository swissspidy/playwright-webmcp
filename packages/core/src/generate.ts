/**
 * Schema-driven argument generation for smoke runs. Produces a small,
 * deterministic set of inputs from a tool's inputSchema: a minimal valid
 * call, a full valid call, boundary values, and invalid inputs.
 */
import type { JsonSchema } from "./types.js";

export type ArgumentKind = "valid-minimal" | "valid-full" | "boundary" | "invalid";

export interface GeneratedArguments {
  kind: ArgumentKind;
  /** Short label for reports, e.g. "quantity at minimum". */
  label: string;
  args: Record<string, unknown>;
}

export interface GenerateOptions {
  /** Cap on boundary cases per tool. Default 8. */
  maxBoundary?: number;
  /** Cap on invalid cases per tool. Default 6. */
  maxInvalid?: number;
}

function firstType(schema: JsonSchema): string | undefined {
  const t = schema.type;
  if (Array.isArray(t)) return t.find((x) => x !== "null") as string | undefined;
  return typeof t === "string" ? t : undefined;
}

/** Longest string/array a sample or boundary case builds; larger bounds are capped or skipped. */
const MAX_BOUNDARY_LENGTH = 100_000;
const MAX_SAMPLE_ITEMS = 1_000;

interface SampleState {
  capped: boolean;
}

function sampleString(schema: JsonSchema, name: string, state?: SampleState): string {
  if (typeof schema.default === "string") return schema.default;
  if (Array.isArray(schema.examples) && typeof schema.examples[0] === "string") return schema.examples[0];
  const format = schema.format;
  if (format === "email") return "user@example.com";
  if (format === "uri" || format === "url") return "https://example.com/";
  if (format === "date") return "2026-01-15";
  if (format === "date-time") return "2026-01-15T10:00:00Z";
  if (format === "uuid") return "123e4567-e89b-12d3-a456-426614174000";
  let value = /id$/i.test(name) ? "1" : "example";
  const rawMin = typeof schema.minLength === "number" && Number.isFinite(schema.minLength) ? Math.max(0, Math.floor(schema.minLength)) : 0;
  if (rawMin > MAX_BOUNDARY_LENGTH && state) state.capped = true;
  const min = Math.min(rawMin, MAX_BOUNDARY_LENGTH);
  if (value.length < min) value += "x".repeat(min - value.length);
  const max = typeof schema.maxLength === "number" && Number.isFinite(schema.maxLength) ? Math.max(0, Math.floor(schema.maxLength)) : Infinity;
  if (value.length > max) value = value.slice(0, max);
  return value;
}

function sampleNumber(schema: JsonSchema, integer: boolean): number {
  if (typeof schema.default === "number") return schema.default;
  const minVal = typeof schema.minimum === "number" ? (schema.minimum as number) : undefined;
  const exMinVal = typeof schema.exclusiveMinimum === "number" ? (schema.exclusiveMinimum as number) : undefined;
  const maxVal = typeof schema.maximum === "number" ? (schema.maximum as number) : undefined;
  const exMaxVal = typeof schema.exclusiveMaximum === "number" ? (schema.exclusiveMaximum as number) : undefined;

  // Combine inclusive and exclusive bounds into the strictest lower and upper constraints.
  const lo =
    minVal !== undefined && exMinVal !== undefined
      ? exMinVal >= minVal
        ? { value: exMinVal, exclusive: true }
        : { value: minVal, exclusive: false }
      : minVal !== undefined
        ? { value: minVal, exclusive: false }
        : exMinVal !== undefined
          ? { value: exMinVal, exclusive: true }
          : undefined;
  const hi =
    maxVal !== undefined && exMaxVal !== undefined
      ? exMaxVal <= maxVal
        ? { value: exMaxVal, exclusive: true }
        : { value: maxVal, exclusive: false }
      : maxVal !== undefined
        ? { value: maxVal, exclusive: false }
        : exMaxVal !== undefined
          ? { value: exMaxVal, exclusive: true }
          : undefined;

  if (integer) {
    const minInt = lo ? (lo.exclusive ? Math.floor(lo.value) + 1 : Math.ceil(lo.value)) : undefined;
    const maxInt = hi ? (hi.exclusive ? Math.ceil(hi.value) - 1 : Math.floor(hi.value)) : undefined;
    if (minInt !== undefined) return minInt;
    if (maxInt !== undefined) return Math.min(maxInt, 1);
    return 1;
  }

  if (lo && hi) {
    const candidate = lo.exclusive ? Math.floor(lo.value) + 1 : lo.value;
    const underHi = hi.exclusive ? candidate < hi.value : candidate <= hi.value;
    if (underHi) return candidate;
    return (lo.value + hi.value) / 2;
  }
  if (lo) return lo.exclusive ? lo.value + 1 : lo.value;
  if (hi) return Math.min(hi.exclusive ? hi.value - 1 : hi.value, 1);
  return 1;
}

function sampleValueInternal(schema: JsonSchema | undefined, name: string, state?: SampleState): unknown {
  if (!schema || typeof schema !== "object") return "example";
  if (Array.isArray(schema.enum) && schema.enum.length) return schema.enum[0];
  if (schema.const !== undefined) return schema.const;
  const type = firstType(schema) ?? (schema.properties ? "object" : schema.items ? "array" : "string");
  switch (type) {
    case "string":
      return sampleString(schema, name, state);
    case "number":
      return sampleNumber(schema, false);
    case "integer":
      return sampleNumber(schema, true);
    case "boolean":
      return typeof schema.default === "boolean" ? schema.default : true;
    case "array": {
      const items = (schema.items && typeof schema.items === "object" && !Array.isArray(schema.items) ? schema.items : undefined) as JsonSchema | undefined;
      const rawMin = typeof schema.minItems === "number" && Number.isFinite(schema.minItems) ? Math.floor(schema.minItems) : 1;
      if (rawMin > MAX_SAMPLE_ITEMS && state) state.capped = true;
      const count = Math.min(Math.max(1, rawMin), MAX_SAMPLE_ITEMS);
      return Array.from({ length: count }, () => sampleValueInternal(items, name, state));
    }
    case "object": {
      const props = (schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties) ? schema.properties : {}) as Record<
        string,
        JsonSchema
      >;
      const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(props)) if (required.has(k)) out[k] = sampleValueInternal(v, k, state);
      return out;
    }
    case "null":
      return null;
    default:
      return "example";
  }
}

export function sampleValue(schema: JsonSchema | undefined, name = ""): unknown {
  return sampleValueInternal(schema, name);
}

/** A value of none of the types the property declares, or NO_WRONG_TYPE when it declares none or accepts them all. */
const NO_WRONG_TYPE = Symbol("no wrong type");
function wrongTypeValue(schema: JsonSchema): unknown {
  const declared = (Array.isArray(schema.type) ? schema.type : [schema.type]).filter((t): t is string => typeof t === "string");
  if (!declared.length) return NO_WRONG_TYPE;
  const types = new Set(declared);
  // Any string is wrong where strings are not accepted.
  if (!types.has("string")) {
    const names: Record<string, string> = { number: "not-a-number", integer: "not-a-number", boolean: "yes", array: "not-an-array", object: "not-an-object" };
    return names[declared[0]] ?? "not-the-declared-type";
  }
  if (!types.has("number") && !types.has("integer")) return 12345;
  if (!types.has("boolean")) return true;
  if (!types.has("array")) return [];
  if (!types.has("object")) return {};
  return NO_WRONG_TYPE;
}

export function generateArguments(schema: JsonSchema | null | undefined, options: GenerateOptions = {}): GeneratedArguments[] {
  const maxBoundary = options.maxBoundary ?? 8;
  const maxInvalid = options.maxInvalid ?? 6;
  // A property that is not a schema (null, a string) has nothing to derive a value from.
  const declared = schema?.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties) ? schema.properties : {};
  const props = Object.fromEntries(Object.entries(declared).filter(([, v]) => v && typeof v === "object" && !Array.isArray(v))) as Record<string, JsonSchema>;
  const required = Array.isArray(schema?.required) ? (schema!.required as string[]).filter((r) => Object.hasOwn(props, r)) : [];
  const out: GeneratedArguments[] = [];

  const minimalState: SampleState = { capped: false };
  const minimal: Record<string, unknown> = {};
  for (const r of required) minimal[r] = sampleValueInternal(props[r], r, minimalState);
  if (!minimalState.capped) {
    out.push({ kind: "valid-minimal", label: required.length ? "required parameters only" : "no parameters", args: minimal });
  }

  const fullState: SampleState = { capped: false };
  const full: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(props)) full[k] = sampleValueInternal(v, k, fullState);
  if (!fullState.capped && Object.keys(full).length > Object.keys(minimal).length) {
    out.push({ kind: "valid-full", label: "all parameters", args: full });
  }

  const boundary: GeneratedArguments[] = [];
  for (const [k, v] of Object.entries(props)) {
    const type = firstType(v);
    if (type === "number" || type === "integer") {
      if (typeof v.minimum === "number") boundary.push({ kind: "boundary", label: `${k} at minimum`, args: { ...minimal, [k]: v.minimum } });
      if (typeof v.maximum === "number") boundary.push({ kind: "boundary", label: `${k} at maximum`, args: { ...minimal, [k]: v.maximum } });
    }
    const constrainedString = Array.isArray(v.enum) || typeof v.pattern === "string" || typeof v.format === "string" || v.const !== undefined;
    if (type === "string" && !constrainedString && typeof v.maxLength === "number" && v.maxLength >= 0 && v.maxLength <= MAX_BOUNDARY_LENGTH) {
      boundary.push({ kind: "boundary", label: `${k} at maxLength`, args: { ...minimal, [k]: "x".repeat(v.maxLength) } });
    }
    // An empty string is a boundary only where the schema allows one.
    if (type === "string" && !("maxLength" in v) && !constrainedString && !(typeof v.minLength === "number" && v.minLength > 0)) {
      boundary.push({ kind: "boundary", label: `${k} empty string`, args: { ...minimal, [k]: "" } });
    }
    if (Array.isArray(v.enum)) {
      for (const e of v.enum.slice(1, 4)) boundary.push({ kind: "boundary", label: `${k} = ${JSON.stringify(e)}`, args: { ...minimal, [k]: e } });
    }
    if (type === "array" && !(typeof v.minItems === "number" && v.minItems > 0)) {
      boundary.push({ kind: "boundary", label: `${k} empty array`, args: { ...minimal, [k]: [] } });
    }
  }
  out.push(...boundary.slice(0, maxBoundary));

  const invalid: GeneratedArguments[] = [];
  for (const r of required) {
    const rest = { ...minimal };
    delete rest[r];
    invalid.push({ kind: "invalid", label: `missing required ${r}`, args: rest });
  }
  for (const [k, v] of Object.entries(props)) {
    const wrong = wrongTypeValue(v);
    if (wrong !== NO_WRONG_TYPE) invalid.push({ kind: "invalid", label: `${k} has wrong type`, args: { ...minimal, [k]: wrong } });
    if (Array.isArray(v.enum)) invalid.push({ kind: "invalid", label: `${k} outside enum`, args: { ...minimal, [k]: "__not_in_enum__" } });
    if (typeof v.minimum === "number") invalid.push({ kind: "invalid", label: `${k} below minimum`, args: { ...minimal, [k]: v.minimum - 1 } });
    if (typeof v.maximum === "number") invalid.push({ kind: "invalid", label: `${k} above maximum`, args: { ...minimal, [k]: v.maximum + 1 } });
  }
  out.push(...invalid.slice(0, maxInvalid));
  return out;
}
