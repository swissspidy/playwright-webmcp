/**
 * Runtime checks over actual tool executions. These complement the static
 * rules in ./rules by judging what a tool returns, not just what it declares.
 */
import type { Finding, JsonSchema, Severity } from "./types.js";
import type { ArgumentKind } from "./generate.js";
import { walk } from "./rules/helpers.js";
import { scanValue } from "./injection.js";
import { toolHints } from "./annotations.js";

export interface SmokeRun {
  tool: string;
  kind: ArgumentKind;
  label: string;
  args: Record<string, unknown>;
  ok: boolean;
  result?: unknown;
  error?: string;
  /** Exception name when the call rejected (for example `ToolExecutionError` or `OperationError`). */
  errorName?: string;
  /** JSON-safe copy of the rejection's `cause`, when present. */
  errorCause?: unknown;
  /**
   * Set when `Tool#execute()` rejected with `OperationError` in a build with `ToolExecutionError`,
   * which uniquely indicates the return value could not be JSON-serialized.
   */
  unserializableResult?: boolean;
  durationMs: number;
  /**
   * The tool's annotations as they stood when the run happened. Supplied by
   * the runner so result rules can tell a declared untrusted-content boundary
   * from a missing one.
   */
  annotations?: Record<string, unknown> | null;
  /** The tool's declared outputSchema, when present; used to check the returned value. */
  outputSchema?: JsonSchema | null;
  /** The page URL after the call, when the runner saw it change during the call. */
  navigatedTo?: string;
  /**
   * Requests with a method other than GET, HEAD or OPTIONS that the page sent
   * during the call, when the runner watched for them.
   */
  writes?: SmokeRequest[];
  /**
   * Browser dialogs (alert, confirm, prompt, beforeunload) opened during the
   * call, when the runner watched for them.
   */
  dialogs?: SmokeDialog[];
}

/** A browser dialog observed during a smoke call. */
export interface SmokeDialog {
  type: string;
  message: string;
}

/** A request observed during a smoke call. */
export interface SmokeRequest {
  method: string;
  url: string;
  /** The request body, when there is one. Offered to `ignoreRequests` predicates; not kept on the run. */
  body?: string;
  /** Set when the request went to an origin other than the page's and the configured first-party ones. */
  crossOrigin?: boolean;
}

/** Methods that do not change server state; a read-only tool may send these and nothing else. */
export const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);

export interface SmokeBudgets {
  /** Serialized result length, in characters, that triggers result-too-large. Default 1500. */
  maxResultChars?: number;
  /** Duration that triggers result-slow. Default 5000 ms. */
  maxDurationMs?: number;
}

export interface SmokeReport {
  runs: SmokeRun[];
  findings: Finding[];
  counts: Record<Severity, number>;
}

export const SMOKE_RULES = {
  "result-error-on-valid-input": { severity: "error" as Severity, description: "A tool threw or reported an error for schema-valid input." },
  "result-contains-null": {
    severity: "error" as Severity,
    description: "Result contains null; Chrome's Prompt API rejects JSON null at any depth in tool results.",
  },
  "result-not-serializable": { severity: "error" as Severity, description: "Result could not be serialized to JSON, so no agent can consume it." },
  "result-undefined": { severity: "warning" as Severity, description: "Tool returned undefined; return an object so the agent gets a confirmation." },
  "result-too-large": { severity: "warning" as Severity, description: "Result is large enough to crowd out a small model's context window." },
  "result-slow": { severity: "warning" as Severity, description: "Tool took longer than the duration budget." },
  "result-accepts-invalid-input": {
    severity: "warning" as Severity,
    description: "Tool accepted schema-invalid input without an error; validate arguments so bad calls fail loudly.",
  },
  "result-string-json": {
    severity: "info" as Severity,
    description: "Tool returned a JSON string rather than an object; agents cope, but objects are easier to inspect.",
  },
  "result-suspicious-content": {
    severity: "warning" as Severity,
    description:
      "Result text of a tool declared untrustedContent looks like an instruction to the agent; the declaration is there, so this is for the client to contain.",
  },
  "result-navigates": {
    severity: "warning" as Severity,
    description:
      "The call changed the page URL, but the tool does not declare consequentialHint, or declares readOnlyHint; a client cannot tell the view will change under the user.",
  },
  "result-writes": {
    severity: "error" as Severity,
    description:
      "A tool that declares readOnlyHint sent a request other than GET, HEAD or OPTIONS during the call; smoke and the audit call read-only tools on live sites, so the hint has to be true.",
  },
  "result-writes-cross-origin": {
    severity: "warning" as Severity,
    description:
      "A tool that declares readOnlyHint was running when a request other than GET, HEAD or OPTIONS went to another origin; often the page's own analytics, but a backend on another host is a write all the same.",
  },
  "result-opens-dialog": {
    severity: "warning" as Severity,
    description:
      "The call opened a blocking browser dialog (alert, confirm, prompt, or beforeunload); smoke dismisses it, because an agent cannot answer it and it blocks the page.",
  },
  "untrusted-content-unmarked": {
    severity: "error" as Severity,
    description:
      "Result text reads as an instruction to the agent, but the tool does not declare untrustedContentHint, so no client can tell it apart from the page's own words.",
  },
  "result-output-schema-mismatch": {
    severity: "error" as Severity,
    description: "Tool returned a value that does not match its declared outputSchema.",
  },
} as const;

export type SmokeRuleId = keyof typeof SMOKE_RULES;

/**
 * MCP-style tool result, the shape `use-webmcp-tool` and MCP servers produce:
 * `{ content: [{ type: "text", text }, ...], isError?: boolean }`.
 */
export interface ContentResult {
  content: Array<{ type: string; [key: string]: unknown }>;
  isError?: boolean;
}

export function isContentResult(value: unknown): value is ContentResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const content = (value as { content?: unknown }).content;
  return Array.isArray(content) && content.every((item) => item && typeof item === "object" && typeof (item as { type?: unknown }).type === "string");
}

const ERROR_TEXT = /^\s*(?:error\b|invalid\b|failed\b|missing\b|cannot\b|can't\b|could not\b|unable to\b)/i;

/** The message of a result that is an error written as data: a string, a text block, or `{ error: "..." }`. */
function errorText(result: unknown): string | undefined {
  const texts: unknown[] = [];
  if (typeof result === "string") texts.push(result);
  else if (isContentResult(result)) texts.push(...result.content.map((c) => c.text));
  else if (result && typeof result === "object" && !Array.isArray(result)) {
    const error = (result as { error?: unknown }).error;
    if (typeof error === "string" && error.trim()) return error;
  }
  return texts.find((t): t is string => typeof t === "string" && ERROR_TEXT.test(t));
}

function make(id: SmokeRuleId, run: SmokeRun, message: string, help?: string): Finding {
  return { ruleId: id, severity: SMOKE_RULES[id].severity, message, tool: run.tool, help };
}

export function judgeRun(run: SmokeRun, budgets: SmokeBudgets = {}): Finding[] {
  const maxChars = budgets.maxResultChars ?? 1_500;
  const maxMs = budgets.maxDurationMs ?? 5_000;
  const out: Finding[] = [];
  const where = `${run.tool} (${run.label})`;

  if (run.navigatedTo !== undefined) {
    const hints = toolHints(run.annotations);
    if (hints.readOnly === true)
      out.push(
        make(
          "result-navigates",
          run,
          `${where} navigated to ${run.navigatedTo} but declares readOnlyHint.`,
          "A tool that changes the page is not read-only; drop readOnlyHint and declare consequentialHint.",
        ),
      );
    else if (hints.consequential === undefined)
      out.push(
        make(
          "result-navigates",
          run,
          `${where} navigated to ${run.navigatedTo} but does not declare consequentialHint.`,
          "Set consequentialHint to true so clients can confirm before the view changes, or to false if you decided it is not.",
        ),
      );
  }

  // Checked on every run, invalid input included: a write that happens before
  // validation is still a write.
  if (run.writes?.length && toolHints(run.annotations).readOnly === true) {
    const list = (writes: SmokeRequest[]) =>
      `${writes
        .slice(0, 3)
        .map((r) => `${r.method} ${r.url}`)
        .join(", ")}${writes.length > 3 ? `, and ${writes.length - 3} more` : ""}`;
    const own = run.writes.filter((r) => !r.crossOrigin);
    const other = run.writes.filter((r) => r.crossOrigin);
    if (own.length)
      out.push(
        make(
          "result-writes",
          run,
          `${where} declares readOnlyHint but sent ${list(own)}.`,
          "A tool that writes is not read-only; drop readOnlyHint, or move the write out of the tool.",
        ),
      );
    if (other.length)
      out.push(
        make(
          "result-writes-cross-origin",
          run,
          `${where} declares readOnlyHint, and while it ran the page sent ${list(other)}.`,
          "If this is the tool's backend, list its origin in firstPartyOrigins and drop readOnlyHint; if the page sends it on its own, add it to ignoreRequests.",
        ),
      );
  }

  // Checked on every run, invalid input included: a dialog opened before
  // validation still blocks the page.
  if (run.dialogs?.length) {
    const shown = run.dialogs
      .slice(0, 3)
      .map((d) => (d.message ? `${d.type}(${JSON.stringify(d.message)})` : d.type))
      .join(", ");
    const more = run.dialogs.length > 3 ? `, and ${run.dialogs.length - 3} more` : "";
    out.push(
      make(
        "result-opens-dialog",
        run,
        `${where} opened ${run.dialogs.length === 1 ? "a browser dialog" : `${run.dialogs.length} browser dialogs`}: ${shown}${more}.`,
        "Return messages or errors in the tool result, and declare consequentialHint for confirmation instead of calling alert(), confirm(), or prompt().",
      ),
    );
  }

  if (run.kind === "invalid") {
    // isError: true is how an MCP-style result rejects input; that is the behaviour we want.
    if (run.ok && !(isContentResult(run.result) && run.result.isError === true)) {
      const message = errorText(run.result);
      out.push(
        message
          ? make(
              "result-accepts-invalid-input",
              run,
              `${where} returned the error ${JSON.stringify(message)} as a normal result for invalid input ${JSON.stringify(run.args)}.`,
              "Throw an Error (or return isError: true) so the agent sees the call failed rather than reading the message as success.",
            )
          : make(
              "result-accepts-invalid-input",
              run,
              `${where} returned normally for invalid input ${JSON.stringify(run.args)}.`,
              SMOKE_RULES["result-accepts-invalid-input"].description,
            ),
      );
    }
    return out;
  }

  if (!run.ok) {
    if (run.unserializableResult) {
      out.push(
        make(
          "result-not-serializable",
          run,
          `${where} returned a value that could not be serialized: ${run.error || "OperationError"}.`,
          `Return a JSON-serializable value (no circular references, BigInt, or functions). Input was ${JSON.stringify(run.args)}.`,
        ),
      );
      return out;
    }
    out.push(make("result-error-on-valid-input", run, `${where} failed: ${run.error || "unknown error"}.`, `Input was ${JSON.stringify(run.args)}.`));
    return out;
  }

  if (isContentResult(run.result) && run.result.isError === true) {
    const text = run.result.content
      .map((c) => (typeof c.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join(" ");
    out.push(make("result-error-on-valid-input", run, `${where} reported isError: ${text || "no message"}.`, `Input was ${JSON.stringify(run.args)}.`));
    return out;
  }

  if (run.durationMs > maxMs) out.push(make("result-slow", run, `${where} took ${run.durationMs} ms; budget is ${maxMs} ms.`));

  if (run.result === undefined) {
    out.push(make("result-undefined", run, `${where} returned undefined.`, SMOKE_RULES["result-undefined"].description));
    return out;
  }
  if (isContentResult(run.result) && run.result.content.length === 0) {
    out.push(make("result-undefined", run, `${where} returned an empty content array.`, SMOKE_RULES["result-undefined"].description));
    return out;
  }

  let serialized: string;
  try {
    serialized = JSON.stringify(run.result);
    if (serialized === undefined) throw new Error("not serializable");
  } catch {
    out.push(make("result-not-serializable", run, `${where} returned a value that cannot be JSON serialized.`));
    return out;
  }

  if (typeof run.result === "string") {
    try {
      // A string that happens to parse as a number, a boolean or a quoted string is just text.
      const parsed: unknown = JSON.parse(run.result);
      if (parsed !== null && typeof parsed === "object") out.push(make("result-string-json", run, `${where} returned JSON as a string.`));
    } catch {
      /* plain text is fine */
    }
  }

  const nullPaths: string[] = [];
  for (const [path, value] of walk(run.result)) if (value === null) nullPaths.push(path || "/");
  if (nullPaths.length)
    out.push(
      make(
        "result-contains-null",
        run,
        `${where} returned null at ${nullPaths.slice(0, 5).join(", ")}${nullPaths.length > 5 ? ", ..." : ""}.`,
        run.result === null
          ? "Return an object so the agent gets a confirmation; Tool.execute() also coerces an undefined return value to null."
          : "Omit the key or use an empty string, zero, or false instead.",
      ),
    );

  // A tool that declares untrustedContent has done its part: the text is
  // still worth reporting, but the boundary is marked and containing it is
  // the client's job. One that does not declare it is passing somebody else's
  // words off as the page's own.
  const declared = toolHints(run.annotations).untrustedContent === true;
  for (const { path, hits } of scanValue(run.result)) {
    const id: SmokeRuleId = declared ? "result-suspicious-content" : "untrusted-content-unmarked";
    out.push(
      make(
        id,
        run,
        `${where} returned ${hits.map((h) => h.kind.replace(/-/g, " ")).join(", ")} at ${path}: ${JSON.stringify(hits[0].match)}.`,
        declared ? SMOKE_RULES[id].description : "Set untrustedContentHint on this tool, or sanitize the text before returning it.",
      ),
    );
  }

  if (serialized.length > maxChars)
    out.push(
      make(
        "result-too-large",
        run,
        `${where} returned ${serialized.length} characters; budget is ${maxChars}.`,
        "Paginate, or return ids plus a summary and let the agent ask for details.",
      ),
    );

  if (run.outputSchema && typeof run.outputSchema === "object" && !Array.isArray(run.outputSchema)) {
    const value = unwrapOutputForSchema(run.result, run.outputSchema);
    const mismatch = validateAgainstSchema(value, run.outputSchema, "");
    if (mismatch) {
      out.push(
        make(
          "result-output-schema-mismatch",
          run,
          `${where} does not match outputSchema: ${mismatch}.`,
          "Keep execute() aligned with outputSchema so clients that validate tool outputs do not reject the result.",
        ),
      );
    }
  }

  return out;
}

function unwrapOutputForSchema(result: unknown, schema: JsonSchema): unknown {
  if (!isContentResult(result)) return result;
  const structured = (result as { structuredContent?: unknown }).structuredContent;
  if (structured !== undefined) return structured;
  if (result.content.length === 1 && result.content[0].type === "text" && typeof result.content[0].text === "string") {
    const text = result.content[0].text;
    const expectsString = schema.type === "string" || (Array.isArray(schema.type) && schema.type.includes("string"));
    if (expectsString) return text;
    try {
      return JSON.parse(text);
    } catch {
      return result;
    }
  }
  return result;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

function matchesType(value: unknown, expected: string): boolean {
  if (expected === "integer") return typeof value === "number" && Number.isInteger(value);
  if (expected === "number") return typeof value === "number" && Number.isFinite(value);
  return jsonTypeOf(value) === expected;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (typeof a === "object" && typeof b === "object") {
    const ka = Object.keys(a as object);
    const kb = Object.keys(b as object);
    if (ka.length !== kb.length) return false;
    return ka.every((k) => Object.hasOwn(b as object, k) && deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
  }
  return false;
}

function validateAgainstSchema(value: unknown, schema: JsonSchema | boolean, path: string): string | undefined {
  const where = path || "/";
  if (schema === false) return `${where} is disallowed by false schema`;
  if (schema === true || !schema || typeof schema !== "object" || Array.isArray(schema)) return undefined;

  if (Object.hasOwn(schema, "const") && !deepEqual(value, schema.const)) {
    return `${where} does not match declared const`;
  }

  if (Array.isArray(schema.enum) && !schema.enum.some((item) => deepEqual(value, item))) {
    return `${where} value is not in declared enum`;
  }

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (allowed.every((t) => typeof t === "string") && !allowed.some((t) => matchesType(value, t as string))) {
      return `${where} expected ${allowed.join(" | ")}, got ${jsonTypeOf(value)}`;
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) return `${where} is below minimum ${schema.minimum}`;
    if (typeof schema.maximum === "number" && value > schema.maximum) return `${where} exceeds maximum ${schema.maximum}`;
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) return `${where} must be greater than ${schema.exclusiveMinimum}`;
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) return `${where} must be less than ${schema.exclusiveMaximum}`;
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) return `${where} is shorter than minLength ${schema.minLength}`;
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) return `${where} exceeds maxLength ${schema.maxLength}`;
  }

  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      const err = validateAgainstSchema(value, sub as JsonSchema | boolean, path);
      if (err) return err;
    }
  }

  if (Array.isArray(schema.anyOf) && schema.anyOf.length) {
    if (!schema.anyOf.some((sub) => !validateAgainstSchema(value, sub as JsonSchema | boolean, path))) {
      return `${where} did not match any branch of anyOf`;
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length) {
    const matched = schema.oneOf.filter((sub) => !validateAgainstSchema(value, sub as JsonSchema | boolean, path)).length;
    if (matched !== 1) return `${where} matched ${matched} branches of oneOf (expected 1)`;
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (typeof key === "string" && !Object.hasOwn(obj, key)) {
          return `${where} missing required property "${key}"`;
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === "object" && !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, JsonSchema | boolean>)
        : undefined;
    const patterns: Array<[RegExp, JsonSchema | boolean]> = [];
    if (schema.patternProperties && typeof schema.patternProperties === "object" && !Array.isArray(schema.patternProperties)) {
      for (const [pattern, patSchema] of Object.entries(schema.patternProperties as Record<string, JsonSchema | boolean>)) {
        try {
          patterns.push([new RegExp(pattern), patSchema]);
        } catch {
          /* ignore invalid regex */
        }
      }
    }
    for (const [k, v] of Object.entries(obj)) {
      let matched = false;
      if (props && Object.hasOwn(props, k)) {
        matched = true;
        const err = validateAgainstSchema(v, props[k], `${path}/${k}`);
        if (err) return err;
      }
      for (const [re, patSchema] of patterns) {
        if (!re.test(k)) continue;
        matched = true;
        const err = validateAgainstSchema(v, patSchema, `${path}/${k}`);
        if (err) return err;
      }
      if (!matched && schema.additionalProperties === false) {
        return `${where} has unexpected property "${k}"`;
      }
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) return `${where} has fewer than minItems ${schema.minItems}`;
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) return `${where} exceeds maxItems ${schema.maxItems}`;
    if (
      schema.items !== undefined &&
      (typeof schema.items === "boolean" || (typeof schema.items === "object" && schema.items !== null && !Array.isArray(schema.items)))
    ) {
      for (let i = 0; i < value.length; i++) {
        const err = validateAgainstSchema(value[i], schema.items as JsonSchema | boolean, `${path}/${i}`);
        if (err) return err;
      }
    }
  }

  return undefined;
}

export function judgeRuns(runs: SmokeRun[], budgets: SmokeBudgets = {}): SmokeReport {
  const findings = runs.flatMap((r) => judgeRun(r, budgets));
  const counts: Record<Severity, number> = { error: 0, warning: 0, info: 0 };
  for (const f of findings) counts[f.severity]++;
  return { runs, findings, counts };
}

/** Markdown table of the generated inputs a smoke run executed and what came back. */
export function formatSmokeRuns(runs: SmokeRun[]): string {
  if (!runs.length) return "";
  const cell = (v: string) => v.replace(/\|/g, "\\|").replace(/\n/g, " ");
  const clip = (v: string, n = 80) => (v.length > n ? `${v.slice(0, n - 1)}…` : v);
  // A code span whose fence is longer than any backtick run inside it, padded when the content touches the fence.
  const code = (v: string) => {
    const longest = Math.max(0, ...(v.match(/`+/g) ?? []).map((run) => run.length));
    const fence = "`".repeat(longest + 1);
    const padded = v.startsWith("`") || v.endsWith("`") || (v.startsWith(" ") && v.endsWith(" ")) ? ` ${v} ` : v;
    return `${fence}${padded}${fence}`;
  };
  const lines = ["| Tool | Input | Arguments | Outcome | ms |", "| --- | --- | --- | --- | ---: |"];
  for (const r of runs) {
    const outcome = r.ok ? "ok" : `error: ${clip(r.error ?? "unknown", 60)}`;
    lines.push(
      `| ${code(cell(r.tool))} | ${cell(r.kind)}: ${cell(r.label)} | ${code(cell(clip(JSON.stringify(r.args))))} | ${cell(outcome)} | ${r.durationMs} |`,
    );
  }
  return lines.join("\n");
}
