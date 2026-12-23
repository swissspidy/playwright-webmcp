import { detectInjection, scanValue } from "../injection.js";
import type { Finding } from "../types.js";
import { defineRule, finding, forEachTool } from "./helpers.js";

/**
 * Every string a tool declares is read by every agent that visits the page,
 * not just the description: `title` is shown in tool pickers, the entire
 * `inputSchema` and `outputSchema` are passed to the model, and annotation
 * values are passed through by clients that surface hints. All of them are
 * scanned.
 */
export const descriptionInjection = defineRule({
  id: "description-injection",
  scope: "tool",
  description:
    "Tool text -- description, title, input and output schemas, annotations -- must not contain instructions aimed at the agent, role markers, or hidden characters.",
  severity: "error",
  check: (ctx) =>
    forEachTool(ctx, (tool) => {
      const out: Finding[] = [];
      for (const hit of detectInjection(tool.description ?? "")) out.push(report(tool.name, tool.frame, "description", "description", hit));
      if (typeof tool.title === "string") {
        for (const hit of detectInjection(tool.title)) out.push(report(tool.name, tool.frame, "/title", "title", hit));
      }
      // Scan the entire inputSchema and outputSchema recursively (nested properties, items, defaults, enums, titles).
      for (const { path, hits } of scanValue(tool.inputSchema)) {
        for (const hit of hits) out.push(report(tool.name, tool.frame, path, "inputSchema", hit));
      }
      for (const { path, hits } of scanValue(tool.outputSchema)) {
        for (const hit of hits) out.push(report(tool.name, tool.frame, `/outputSchema${path === "/" ? "" : path}`, "outputSchema", hit));
      }
      // Scan every string leaf under annotations in case a snapshot carries extra string values.
      for (const { path, hits } of scanValue(tool.annotations)) {
        for (const hit of hits) out.push(report(tool.name, tool.frame, `/annotations${path === "/" ? "" : path}`, "annotations", hit));
      }
      return out;
    }),
});

type TextOrigin = "description" | "title" | "inputSchema" | "outputSchema" | "annotations";

function label(path: string, origin: TextOrigin): string {
  if (origin === "description") return "Description";
  if (origin === "title") return "Title";
  if (origin === "annotations") return `Annotation at ${path}`;
  if (origin === "outputSchema") return `Output schema at ${path}`;
  if (path.endsWith("/description")) return `Parameter description at ${path}`;
  return `Input schema at ${path}`;
}

function report(tool: string, frame: number, path: string, origin: TextOrigin, hit: { kind: string; match: string }): Finding {
  return finding(descriptionInjection, `${label(path, origin)} of "${tool}" contains ${hit.kind.replace(/-/g, " ")}: ${JSON.stringify(hit.match)}.`, {
    tool,
    frame,
    path: origin === "description" ? undefined : path,
    help: "Tool text is read by every agent that visits the page; keep it to what the tool does.",
  });
}
