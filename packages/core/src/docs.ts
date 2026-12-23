/**
 * Render a Markdown reference of a page's tools for humans and agents.
 */
import { toolHints } from "./annotations.js";
import type { ToolContract } from "./contract.js";
import { schemaProperties, schemaRequired } from "./rules/helpers.js";
import type { RecordedCall } from "./types.js";

export interface DocsOptions {
  title?: string;
  /** Recorded calls used to pick example invocations. */
  calls?: RecordedCall[];
  /** Page URL, mentioned in the intro. */
  url?: string;
}

/** Text for a Markdown table cell: one line, with the column separator escaped. */
function cell(text: string): string {
  return text.replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|");
}

function typeOf(prop: Record<string, unknown> | null | undefined): string {
  if (Array.isArray(prop?.enum)) return prop.enum.map((e) => cell(JSON.stringify(e))).join(" \\| ");
  const t = prop?.type;
  return Array.isArray(t) ? t.join(" \\| ") : typeof t === "string" ? t : "any";
}

function appendSchemaTable(lines: string[], header: string, props: Record<string, Record<string, unknown>>, required: Set<string>): void {
  lines.push(`| ${header} | Type | Required | Description |`, "| --- | --- | --- | --- |");
  for (const name of Object.keys(props)) {
    const p = props[name];
    lines.push(
      `| \`${cell(name)}\` | ${typeOf(p)} | ${required.has(name) ? "yes" : "no"} | ${typeof p?.description === "string" ? cell(p.description) : ""} |`,
    );
  }
  lines.push("");
}

export function renderToolDocs(contract: ToolContract, options: DocsOptions = {}): string {
  const lines: string[] = [];
  lines.push(`# ${options.title ?? "WebMCP tools"}`, "");
  if (options.url) lines.push(`Tools exposed at ${options.url}. ${contract.tools.length} tool(s).`, "");
  for (const tool of contract.tools) {
    lines.push(`## \`${tool.name}\``, "");
    if (tool.title) lines.push(`**${tool.title}**`, "");
    if (tool.description) lines.push(tool.description, "");
    const meta: string[] = [`Registered ${tool.source === "declarative" ? "declaratively (form)" : "imperatively"}`];
    if (tool.hasNaturalLanguageProperties === false) meta.push("document-only (not exposed to agents)");
    const hints = toolHints(tool.annotations);
    if (hints.readOnly) meta.push("read-only");
    if (hints.consequential) meta.push("consequential");
    if (hints.untrustedContent) meta.push("returns untrusted content");
    if (hints.debugging) meta.push("for debugging");
    if (hints.autosubmit) meta.push("auto-submits");
    lines.push(`_${meta.join(", ")}._`, "");
    const props = schemaProperties(tool.inputSchema);
    const required = new Set(schemaRequired(tool.inputSchema));
    if (Object.keys(props).length) {
      appendSchemaTable(lines, "Parameter", props, required);
    } else if (tool.hasNaturalLanguageProperties === false) {
      lines.push("No natural-language schema (document-to-document only).", "");
    } else {
      lines.push("No parameters.", "");
    }
    if (tool.outputSchema && typeof tool.outputSchema === "object" && !Array.isArray(tool.outputSchema)) {
      const outProps = schemaProperties(tool.outputSchema);
      if (Object.keys(outProps).length) {
        appendSchemaTable(lines, "Output field", outProps, new Set(schemaRequired(tool.outputSchema)));
      } else if (tool.outputSchema.type !== undefined || Array.isArray(tool.outputSchema.enum)) {
        const type = typeOf(tool.outputSchema).replace(/\\\|/g, "|");
        const desc =
          typeof tool.outputSchema.description === "string" && tool.outputSchema.description.trim() ? ` — ${cell(tool.outputSchema.description).trim()}` : "";
        lines.push(`Returns: ${type}${desc}`, "");
      }
    }
    const example = options.calls?.find((c) => c.name === tool.name && !c.error);
    if (example) {
      lines.push("Example:", "", "```json", JSON.stringify({ tool: example.name, arguments: example.args, result: example.result }, null, 2), "```", "");
    }
  }
  return lines.join("\n");
}
