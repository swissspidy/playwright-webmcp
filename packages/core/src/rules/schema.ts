import type { Finding } from "../types.js";
import { defineRule, finding, forEachTool, opt, propertySchemas, schemaProperties, walk, walkSubschemas } from "./helpers.js";

export const schemaShape = defineRule({
  id: "schema-shape",
  scope: "tool",
  description:
    "inputSchema must be an object schema whose `required` entries exist in `properties`; outputSchema, when present, must be a valid schema object whose `required` entries exist in `properties`.",
  severity: "error",
  check: (ctx) =>
    forEachTool(ctx, (tool) => {
      const out: Finding[] = [];
      const s = tool.inputSchema;
      if (s !== null && s !== undefined) {
        if (typeof s !== "object" || Array.isArray(s)) {
          out.push(finding(schemaShape, `inputSchema of "${tool.name}" is not an object.`, { tool: tool.name, frame: tool.frame }));
        } else {
          if (s.type !== undefined && s.type !== "object")
            out.push(
              finding(schemaShape, `inputSchema of "${tool.name}" has type "${String(s.type)}"; tool inputs must be an object.`, {
                tool: tool.name,
                frame: tool.frame,
                path: "/type",
              }),
            );
          const props = schemaProperties(s);
          if (Array.isArray(s.required)) {
            for (const r of s.required) {
              if (typeof r !== "string" || !Object.hasOwn(props, r))
                out.push(
                  finding(schemaShape, `"${String(r)}" is listed as required in "${tool.name}" but is not a property.`, {
                    tool: tool.name,
                    frame: tool.frame,
                    path: "/required",
                  }),
                );
            }
          }
        }
      }
      const o = tool.outputSchema;
      if (o !== null && o !== undefined) {
        if (typeof o !== "object" || Array.isArray(o)) {
          out.push(finding(schemaShape, `outputSchema of "${tool.name}" is not an object.`, { tool: tool.name, frame: tool.frame, path: "/outputSchema" }));
        } else if (Array.isArray(o.required)) {
          const props = schemaProperties(o);
          for (const r of o.required) {
            if (typeof r !== "string" || !Object.hasOwn(props, r))
              out.push(
                finding(schemaShape, `"${String(r)}" is listed as required in outputSchema of "${tool.name}" but is not a property.`, {
                  tool: tool.name,
                  frame: tool.frame,
                  path: "/outputSchema/required",
                }),
              );
          }
        }
      }
      return out;
    }),
});

export const schemaNulls = defineRule({
  id: "schema-no-null-literals",
  scope: "tool",
  description: "Chrome's Prompt API rejects JSON null at any depth; avoid null literals in schemas.",
  severity: "error",
  check: (ctx) =>
    forEachTool(ctx, (tool) => {
      const out: Finding[] = [];
      for (const [path, value] of walk(tool.inputSchema)) {
        if (value === null && path !== "")
          out.push(
            finding(schemaNulls, `inputSchema of "${tool.name}" contains a null literal at ${path}.`, {
              tool: tool.name,
              frame: tool.frame,
              path,
            }),
          );
      }
      for (const [path, value] of walk(tool.outputSchema)) {
        if (value === null && path !== "")
          out.push(
            finding(schemaNulls, `outputSchema of "${tool.name}" contains a null literal at ${path}.`, {
              tool: tool.name,
              frame: tool.frame,
              path: `/outputSchema${path}`,
            }),
          );
      }
      return out;
    }),
});

export const schemaDepth = defineRule({
  id: "schema-depth",
  scope: "tool",
  description: "Deeply nested input schemas are hard for small models to fill.",
  severity: "warning",
  defaults: { max: 3 },
  check: (ctx) => {
    const max = opt(ctx, "max", 3);
    return forEachTool(ctx, (tool) => {
      let deepest = 0;
      for (const [path] of walk(tool.inputSchema)) {
        const depth = path.split("/properties/").length - 1;
        if (depth > deepest) deepest = depth;
      }
      return deepest > max
        ? [
            finding(schemaDepth, `inputSchema of "${tool.name}" nests ${deepest} levels of properties; keep it to ${max}.`, {
              tool: tool.name,
              frame: tool.frame,
            }),
          ]
        : [];
    });
  },
});

const RISKY_KEYWORDS = ["$ref", "allOf", "oneOf", "anyOf", "not", "patternProperties", "if", "then", "else", "dependentSchemas"];

export const schemaKeywords = defineRule({
  id: "schema-unsupported-keywords",
  scope: "tool",
  description: "Composition keywords are unevenly supported across agents and model tool mappers.",
  severity: "warning",
  defaults: { keywords: RISKY_KEYWORDS },
  check: (ctx) => {
    const keywords = new Set(opt<string[]>(ctx, "keywords", RISKY_KEYWORDS));
    return forEachTool(ctx, (tool) => {
      const out: Finding[] = [];
      // Declarative schemas are derived by the browser (Chrome emits anyOf/const for <select>); the author cannot change them.
      if (tool.source === "declarative") return out;
      for (const [path, subschema] of walkSubschemas(tool.inputSchema)) {
        for (const k of Object.keys(subschema)) {
          if (keywords.has(k))
            out.push(
              finding(schemaKeywords, `inputSchema of "${tool.name}" uses "${k}" at ${path || "/"}.`, {
                tool: tool.name,
                frame: tool.frame,
                path: `${path}/${k}`,
                help: "Prefer flat object schemas with explicit types and enums.",
              }),
            );
        }
      }
      return out;
    });
  },
});

const SENSITIVE_RE =
  /(password|passcode|secret|token|api[-_]?key|ssn|social[-_]?security|credit[-_]?card|card[-_]?number|cvv|cvc|iban|account[-_]?number|routing)/i;

export const sensitiveParams = defineRule({
  id: "sensitive-params",
  scope: "tool",
  description: "Tools should not ask agents for credentials or payment secrets; collect those through the page UI instead.",
  severity: "warning",
  defaults: { pattern: SENSITIVE_RE.source },
  check: (ctx) => {
    const pattern = opt(ctx, "pattern", SENSITIVE_RE.source);
    const re = pattern === SENSITIVE_RE.source ? SENSITIVE_RE : new RegExp(pattern, "i");
    return forEachTool(ctx, (tool) => {
      const out: Finding[] = [];
      for (const [name, path] of propertySchemas(tool.inputSchema)) {
        if (re.test(name)) {
          out.push(
            finding(sensitiveParams, `Parameter "${name}" of "${tool.name}" looks like sensitive data.`, {
              tool: tool.name,
              frame: tool.frame,
              path,
              help: "The WebMCP privacy questionnaire flags non-minimal data requests; let the user enter this in the page.",
            }),
          );
        }
      }
      return out;
    });
  },
});
