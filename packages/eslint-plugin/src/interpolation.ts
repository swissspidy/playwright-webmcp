/**
 * Tool text assembled at runtime.
 *
 * Every other rule here judges a string the author wrote. This one judges a
 * string the author only wrote half of: `description: `Search ${siteName}`` is
 * a description whose remainder arrives from somewhere else, and "somewhere
 * else" on a CMS-backed page is a title, a category or a display name that
 * somebody who is not the author can set. Whatever lands there is read by
 * every agent that visits, in the same breath as the rest of the description.
 *
 * It is the one problem in this package that only static analysis can see: by
 * the time a page is running, an interpolated description is just a string,
 * indistinguishable from a literal one. So it is an ESLint rule rather than a
 * `webmcp-lint` rule -- the engine is handed the definition, not the source
 * that built it.
 *
 * Interpolation is not by itself a bug, which is why this warns rather than
 * errors: what it asks is whether the author can name where each interpolated
 * value comes from.
 */
import type { Rule as ESLintRule } from "eslint";
import type * as ESTree from "estree";
import { DYNAMIC, INVALID_NL, findProperty, naturalLanguageObject, propertyKey, staticValue, unwrap, type Resolver } from "./extract.js";
import { discoverTools } from "./discover.js";
import { attributeNode, elementsWithin, tagName, type JSXAttributeNode, type JSXElementNode } from "./jsx.js";
import { makeResolver } from "./rule.js";
import { ruleDocsUrl } from "./docs-url.js";

type Shape = "template" | "concatenation";

/**
 * A `+` chain with a string literal or template somewhere in it: text assembly,
 * not arithmetic. Operands are resolved like every other value this plugin
 * reads, so `prefix + siteName` is judged by what `prefix` holds rather than by
 * the fact that it is an identifier.
 */
function assemblesText(node: ESTree.Node, resolve: Resolver): boolean {
  const n = unwrap(resolve(node));
  if (n.type === "Literal") return typeof n.value === "string";
  if (n.type === "TemplateLiteral") return true;
  if (n.type === "BinaryExpression" && n.operator === "+") {
    return assemblesText(n.left as ESTree.Node, resolve) || assemblesText(n.right, resolve);
  }
  return false;
}

/**
 * How the value is built, or undefined when it is not built at all. A call or
 * a member expression is a *reference* to text -- a translation, a constant --
 * not an interpolation, and is left alone.
 */
export function interpolationOf(node: ESTree.Node, resolve: Resolver): { shape: Shape; node: ESTree.Node } | undefined {
  const n = unwrap(resolve(node));
  if (n.type === "TemplateLiteral" && n.expressions.length > 0) return { shape: "template", node: n };
  // Literals joined with `+` to wrap a long line are written out, not assembled.
  if (n.type === "BinaryExpression" && n.operator === "+" && assemblesText(n, resolve) && staticValue(n, resolve) === DYNAMIC)
    return { shape: "concatenation", node: n };
  return undefined;
}

/** What is at stake for each field, in the words of the finding. */
const FIELDS: Record<string, string> = {
  name: "A tool name built from data can collide with, or shadow, another tool on the page",
  title: "A title is shown to the user and read by the agent",
  description: "A description is read by every agent that visits the page",
};

const PARAM = "A parameter description is read by every agent that visits the page";
const OUTPUT = "An output schema description is read by every agent that visits the page";

/** The expression written inside `attr={...}`, when there is one. */
function attributeExpression(attr: JSXAttributeNode): ESTree.Node | undefined {
  if (!attr.value || attr.value.type !== "JSXExpressionContainer") return undefined;
  const expression = attr.value.expression;
  return expression.type === "JSXEmptyExpression" ? undefined : (expression as ESTree.Node);
}

export const noInterpolatedText: ESLintRule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Tool names, titles and descriptions should be written out, not assembled at runtime from values the author cannot name the source of.",
      url: ruleDocsUrl("no-interpolated-text"),
    },
    schema: [
      {
        type: "object",
        properties: { fields: { type: "array", items: { enum: ["name", "title", "description", "parameters", "output"] } } },
        additionalProperties: false,
      },
    ],
    messages: { finding: "{{message}}" },
  },
  create(context) {
    const options = (context.options[0] ?? {}) as { fields?: string[] };
    const fields = new Set(options.fields ?? ["name", "title", "description", "parameters", "output"]);
    const resolve = makeResolver(context.sourceCode);

    const report = (node: ESTree.Node, shape: Shape, what: string, subject: string) => {
      const how = shape === "template" ? "a template literal" : "string concatenation";
      context.report({
        node: node as ESLintRule.Node,
        messageId: "finding",
        data: {
          message: `${subject} is built with ${how}. ${what}, so whatever is interpolated here reaches the agent as if the page had written it. Make sure you can name where each value comes from.`,
        },
      });
    };

    const checkSchemaDescriptions = (
      schemaObj: ESTree.ObjectExpression,
      seen: Set<ESTree.ObjectExpression>,
      kind: "parameter" | "output",
      subject?: string,
    ) => {
      if (seen.has(schemaObj)) return;
      seen.add(schemaObj);
      const what = kind === "output" ? OUTPUT : PARAM;
      const noun = kind === "output" ? "output field" : "parameter";
      if (subject !== undefined) {
        const description = findProperty(schemaObj, "description");
        if (description && description.value.type !== "AssignmentPattern") {
          const found = interpolationOf(description.value as ESTree.Node, resolve);
          if (found) report(found.node, found.shape, what, subject);
        }
      }
      const properties = findProperty(schemaObj, "properties");
      if (properties && properties.value.type !== "AssignmentPattern") {
        const bag = unwrap(resolve(properties.value as ESTree.Node));
        if (bag.type === "ObjectExpression") {
          for (const prop of bag.properties) {
            if (prop.type !== "Property") continue;
            const param = unwrap(resolve(prop.value as ESTree.Node));
            if (param.type !== "ObjectExpression") continue;
            const key = propertyKey(prop);
            const propSubject = key === undefined ? `The description of ${kind === "output" ? "an" : "a"} ${noun}` : `The description of ${noun} "${key}"`;
            checkSchemaDescriptions(param, seen, kind, propSubject);
          }
        }
      }
      const items = findProperty(schemaObj, "items");
      if (items && items.value.type !== "AssignmentPattern") {
        const itemSchema = unwrap(resolve(items.value as ESTree.Node));
        if (itemSchema.type === "ObjectExpression") {
          const itemSubject = kind === "output" ? "The description of an output item" : "The description of a parameter item";
          checkSchemaDescriptions(itemSchema, seen, kind, itemSubject);
        }
      }
      for (const keyword of ["anyOf", "oneOf", "allOf"] as const) {
        const branchProp = findProperty(schemaObj, keyword);
        if (!branchProp || branchProp.value.type === "AssignmentPattern") continue;
        const branches = unwrap(resolve(branchProp.value as ESTree.Node));
        if (branches.type !== "ArrayExpression") continue;
        const branchSubject = kind === "output" ? "The description of an output schema branch" : "The description of a parameter schema branch";
        for (const el of branches.elements) {
          if (!el || el.type === "SpreadElement") continue;
          const branch = unwrap(resolve(el));
          if (branch.type === "ObjectExpression") checkSchemaDescriptions(branch, seen, kind, branchSubject);
        }
      }
    };

    /** Tool text in an object literal: the three top-level fields plus input/output schema descriptions (nested included). */
    const checkObject = (obj: ESTree.ObjectExpression, label: (field: string) => string, toolManager = false) => {
      const resolvedNl = naturalLanguageObject(obj, resolve);
      // Document-only ToolManagerTool registrations are never exposed to the browser agent.
      if (resolvedNl === undefined && toolManager) return;
      const nl = resolvedNl === DYNAMIC || resolvedNl === INVALID_NL ? undefined : (resolvedNl ?? obj);
      for (const [field, what] of Object.entries(FIELDS)) {
        if (!fields.has(field)) continue;
        const target = field === "name" ? obj : nl;
        if (!target) continue;
        const prop = findProperty(target, field);
        if (!prop || prop.value.type === "AssignmentPattern") continue;
        const found = interpolationOf(prop.value as ESTree.Node, resolve);
        if (found) report(found.node, found.shape, what, label(field));
      }
      if (!nl) return;
      if (fields.has("parameters")) {
        const schema = findProperty(nl, "inputSchema");
        if (schema && schema.value.type !== "AssignmentPattern") {
          const inner = unwrap(resolve(schema.value as ESTree.Node));
          if (inner.type === "ObjectExpression") checkSchemaDescriptions(inner, new Set(), "parameter");
        }
      }
      if (fields.has("output")) {
        const schema = findProperty(nl, "outputSchema");
        if (schema && schema.value.type !== "AssignmentPattern") {
          const inner = unwrap(resolve(schema.value as ESTree.Node));
          if (inner.type === "ObjectExpression") checkSchemaDescriptions(inner, new Set(), "output", label("output schema description"));
        }
      }
    };

    return {
      // Definition objects, not extracted tools: a tool whose name is computed
      // has no definition to lint, and that computation is this rule's subject.
      ...discoverTools(context, resolve, ({ node: obj, toolManager }) => {
        const nameProp = findProperty(obj, "name");
        const name = nameProp && nameProp.value.type !== "AssignmentPattern" ? staticValue(nameProp.value as ESTree.Node, resolve) : undefined;
        const named = typeof name === "string" && name ? ` of "${name}"` : "";
        checkObject(obj, (field) => (field === "name" ? "This tool's name" : `The ${field}${named}`), toolManager);
      }),
      // `<form toolname={...} tooldescription={...}>` and its fields.
      JSXElement(node: unknown) {
        const el = node as JSXElementNode;
        if (tagName(el) !== "form") return;
        const opening = el.openingElement;
        if (!attributeNode(opening, "toolname")) return;
        for (const [attr, field, subject] of [
          ["toolname", "name", "This form's tool name"],
          ["tooldescription", "description", "This form's tooldescription"],
        ] as const) {
          if (!fields.has(field)) continue;
          const written = attributeNode(opening, attr);
          const expression = written && attributeExpression(written);
          const found = expression && interpolationOf(expression, resolve);
          if (found) report(found.node, found.shape, FIELDS[field], subject);
        }
        if (!fields.has("parameters")) return;
        for (const child of elementsWithin(el.children)) {
          const written = attributeNode(child.openingElement, "toolparamdescription");
          const expression = written && attributeExpression(written);
          const found = expression && interpolationOf(expression, resolve);
          if (!found) continue;
          const nameAttr = attributeNode(child.openingElement, "name");
          const literal = nameAttr?.value?.type === "Literal" ? String(nameAttr.value.value) : undefined;
          report(found.node, found.shape, PARAM, literal ? `The description of field "${literal}"` : "A field description");
        }
      },
    } as ESLintRule.RuleListener;
  },
};
