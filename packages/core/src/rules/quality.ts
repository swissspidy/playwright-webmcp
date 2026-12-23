/**
 * Declarations the API accepts and a project may still want to tighten: a
 * missing title, a name that does not follow the project's convention, hints
 * left to their defaults, unknown annotations the API drops, and `exposedTo`
 * entries written as URLs rather than origins.
 */
import { HINT_FIELD_BY_KEY, KNOWN_ANNOTATION_KEYS, SPEC_ANNOTATION_KEYS, toolHints } from "../annotations.js";
import { namingStyle, type NamingStyle } from "./naming.js";
import type { Finding } from "../types.js";
import { defineRule, finding, forEachTool, isAgentTool, opt } from "./helpers.js";

export const annotationsExplicit = defineRule({
  id: "annotations-explicit",
  scope: "tool",
  description: "Require the listed hints to be declared on every imperative tool, so nobody relies on a default they did not choose.",
  severity: "warning",
  enabled: false,
  defaults: { fields: ["readOnlyHint", "consequentialHint"] },
  check: (ctx) => {
    const fields = opt<string[]>(ctx, "fields", ["readOnlyHint", "consequentialHint"]);
    return forEachTool(ctx, (tool) => {
      if (tool.source === "declarative" || !isAgentTool(tool)) return [];
      const annotations = (tool.annotations ?? {}) as Record<string, unknown>;
      const hints = toolHints(tool.annotations);
      return fields
        .filter((field) => {
          const hintKey = HINT_FIELD_BY_KEY.get(field);
          if (hintKey) return typeof hints[hintKey] !== "boolean";
          return !Object.hasOwn(annotations, field) || typeof annotations[field] !== "boolean";
        })
        .map((field) =>
          finding(annotationsExplicit, `Tool "${tool.name}" does not declare "${field}".`, {
            tool: tool.name,
            frame: tool.frame,
            path: "/annotations",
            help: `Set annotations.${field} to true or false; the default is false, which clients act on.`,
          }),
        );
    });
  },
});

function unknownAnnotationHelp(key: string, value: unknown, consequential: boolean | undefined, hasTitle: boolean): string {
  switch (key) {
    case "destructiveHint":
      if (consequential === false && value === true) {
        return "Clients ignore MCP's destructiveHint and read consequentialHint (currently false). Remove destructiveHint, and set consequentialHint: true if this tool is consequential.";
      }
      if (typeof consequential === "boolean") {
        return "Clients ignore MCP's destructiveHint and read consequentialHint, which is already set. Remove destructiveHint.";
      }
      if (value === true) {
        return "Clients ignore MCP's destructiveHint and treat this tool as not consequential. Replace it with consequentialHint: true.";
      }
      return "Clients ignore MCP's destructiveHint. Replace it with consequentialHint, or remove it if the tool is not consequential.";
    case "idempotentHint":
    case "openWorldHint":
      return `Clients ignore MCP's ${key}; WebMCP has no equivalent annotation. Remove it.`;
    case "title":
      return hasTitle
        ? "Clients ignore MCP's annotations.title, and this tool already sets title. Remove annotations.title."
        : "Clients ignore MCP's annotations.title. Move it to the tool's title field (or naturalLanguageProperties.title for window.toolManager).";
    default:
      return `Clients ignore it; WebMCP defines ${SPEC_ANNOTATION_KEYS.join(", ")}. Remove it, or add "${key}" to this rule's "allow" option if it is intentional.`;
  }
}

/**
 * WebMCP's `ToolAnnotations` is a closed WebIDL dictionary, so browsers silently
 * drop any key it does not define — including MCP-only annotations such as
 * `destructiveHint`, `idempotentHint`, `openWorldHint` and `title`, as well as
 * typos. CDP-domain spellings are accepted so snapshots collected over CDP pass.
 */
export const noUnknownAnnotations = defineRule({
  id: "no-unknown-annotations",
  scope: "tool",
  description:
    "Tool annotations must be keys defined by WebMCP's ToolAnnotations; browsers silently ignore unknown keys, including MCP-only hints such as destructiveHint.",
  severity: "warning",
  defaults: { allow: [] as string[] },
  check: (ctx) => {
    const allow = new Set(opt<string[]>(ctx, "allow", []));
    return forEachTool(ctx, (tool) => {
      const annotations = tool.annotations;
      if (!annotations || typeof annotations !== "object" || Array.isArray(annotations)) return [];
      const { consequential } = toolHints(annotations);
      const hasTitle = typeof tool.title === "string" && Boolean(tool.title.trim());
      const out: Finding[] = [];
      for (const [key, value] of Object.entries(annotations)) {
        if (value === undefined || KNOWN_ANNOTATION_KEYS.has(key) || allow.has(key)) continue;
        out.push(
          finding(noUnknownAnnotations, `Tool "${tool.name}" sets annotation "${key}", which WebMCP does not define.`, {
            tool: tool.name,
            frame: tool.frame,
            path: `/annotations/${key}`,
            help: unknownAnnotationHelp(key, value, consequential, hasTitle),
          }),
        );
      }
      return out;
    });
  },
});

export const toolTitleMissing = defineRule({
  id: "tool-title-missing",
  scope: "tool",
  description: "A title is what a client shows a person when it lists or confirms a tool; without one the name is shown as is.",
  severity: "info",
  enabled: false,
  check: (ctx) =>
    forEachTool(ctx, (tool) =>
      tool.source === "declarative" || !isAgentTool(tool) || (typeof tool.title === "string" && tool.title.trim())
        ? []
        : [finding(toolTitleMissing, `Tool "${tool.name}" has no title.`, { tool: tool.name, frame: tool.frame, path: "/title" })],
    ),
});

const STYLES: NamingStyle[] = ["snake_case", "camelCase", "kebab-case", "dot.separated", "PascalCase"];

export const toolNameStyle = defineRule({
  id: "tool-name-style",
  scope: "tool",
  description: "Tool names follow the project's naming convention: one style, optionally a prefix.",
  severity: "warning",
  enabled: false,
  defaults: { style: "snake_case", prefix: "" },
  enums: { style: STYLES },
  check: (ctx) => {
    const style = opt<string>(ctx, "style", "snake_case");
    const prefix = opt<string>(ctx, "prefix", "");
    return forEachTool(ctx, (tool) => {
      const out: Finding[] = [];
      if (prefix && !tool.name.startsWith(prefix))
        out.push(finding(toolNameStyle, `Tool name "${tool.name}" does not start with "${prefix}".`, { tool: tool.name, frame: tool.frame }));
      const bare = prefix && tool.name.startsWith(prefix) ? tool.name.slice(prefix.length) : tool.name;
      const actual = namingStyle(bare);
      if (actual !== "single" && actual !== style)
        out.push(finding(toolNameStyle, `Tool name "${tool.name}" is ${actual}; the project uses ${style}.`, { tool: tool.name, frame: tool.frame }));
      return out;
    });
  },
});

export const exposedToOriginOnly = defineRule({
  id: "exposed-to-origin-only",
  scope: "tool",
  description: "exposedTo entries are origins; a path, query, fragment or credentials in the entry is ignored by the API, so it does not narrow anything.",
  severity: "warning",
  check: (ctx) =>
    ctx.snapshot.tools.flatMap((t) =>
      (t.exposedTo ?? []).flatMap((entry) => {
        let url: URL;
        try {
          url = new URL(entry);
        } catch {
          return []; // does not parse: exposed-to-secure-origins reports it
        }
        const extras: string[] = [];
        if (url.username || url.password) extras.push("credentials");
        if (url.pathname && url.pathname !== "/") extras.push(`the path ${url.pathname}`);
        if (url.search) extras.push("a query");
        if (url.hash) extras.push("a fragment");
        if (!extras.length) return [];
        return [
          finding(exposedToOriginOnly, `Tool "${t.name}" is exposed to ${entry}, which carries ${extras.join(", ")}; only the origin ${url.origin} counts.`, {
            tool: t.name,
            frame: t.frame,
            help: `Write ${url.origin}. An origin cannot be narrowed to a path.`,
          }),
        ];
      }),
    ),
});
