/**
 * Tool annotations arrive under two spellings. The WebMCP specification and
 * `webmcp-types` use MCP-style hints (`readOnlyHint`, `consequentialHint`,
 * `untrustedContentHint`) plus `debugging`; the CDP `WebMCP` domain reports
 * the same facts as `readOnly`, `consequential`, `untrustedContent`,
 * `debugging` and adds `autosubmit` for declarative tools. Everything in this
 * repository reads annotations through `toolHints()` so both spellings behave
 * the same.
 */

export interface ToolHints {
  readOnly?: boolean;
  consequential?: boolean;
  untrustedContent?: boolean;
  /** The tool exists for developer tooling rather than end users. */
  debugging?: boolean;
  /** Declarative tools only: the form carries `toolautosubmit`. */
  autosubmit?: boolean;
}

/**
 * Annotation keys defined by WebMCP's `ToolAnnotations` dictionary.
 * Checked at compile time against `webmcp-types` in
 * `packages/playwright/tests/annotations.typecheck.ts`.
 */
export const SPEC_ANNOTATION_KEYS = ["readOnlyHint", "consequentialHint", "untrustedContentHint", "debugging"] as const;

export type SpecAnnotationKey = (typeof SPEC_ANNOTATION_KEYS)[number];

const SPEC_HINT_FIELDS: Record<SpecAnnotationKey, keyof ToolHints> = {
  readOnlyHint: "readOnly",
  consequentialHint: "consequential",
  untrustedContentHint: "untrustedContent",
  debugging: "debugging",
};

/** Additional spellings reported by the CDP `WebMCP` domain. */
const CDP_HINT_FIELDS: Record<string, keyof ToolHints> = {
  readOnly: "readOnly",
  consequential: "consequential",
  untrustedContent: "untrustedContent",
  autosubmit: "autosubmit",
};

/** Maps each known annotation key (spec or CDP spelling) to its `ToolHints` field. Spec spellings come first. */
export const HINT_FIELD_BY_KEY: ReadonlyMap<string, keyof ToolHints> = new Map<string, keyof ToolHints>([
  ...(Object.entries(SPEC_HINT_FIELDS) as Array<[string, keyof ToolHints]>),
  ...(Object.entries(CDP_HINT_FIELDS) as Array<[string, keyof ToolHints]>),
]);

/** All annotation keys defined by WebMCP or reported by the CDP `WebMCP` domain. */
export const KNOWN_ANNOTATION_KEYS: ReadonlySet<string> = new Set(HINT_FIELD_BY_KEY.keys());

/**
 * Read own boolean annotation hints under either spec or CDP spelling (spec
 * spellings take precedence). Inherited properties are ignored to match
 * plain-JSON snapshots and guard against `Object.prototype` pollution.
 */
export function toolHints(annotations: Record<string, unknown> | null | undefined): ToolHints {
  const out: ToolHints = {};
  if (!annotations || typeof annotations !== "object") return out;
  for (const [key, hint] of HINT_FIELD_BY_KEY) {
    if (out[hint] !== undefined || !Object.hasOwn(annotations, key)) continue;
    const value = annotations[key];
    if (typeof value === "boolean") out[hint] = value;
  }
  return out;
}

/** True when the tool declares itself read-only under either spelling. */
export function isReadOnlyTool(tool: { annotations?: Record<string, unknown> | null }): boolean {
  return toolHints(tool.annotations).readOnly === true;
}
