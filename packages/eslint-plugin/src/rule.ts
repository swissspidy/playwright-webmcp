/**
 * Turns one tool-scoped webmcp-lint rule into an ESLint rule. Each rule
 * extracts the tool definitions in the file (see ./discover.ts),
 * runs only its own webmcp-lint rule against each, and maps the findings back
 * to source locations. Nothing beyond the ESLint rule contract is used
 * (CallExpression visitor, `context.sourceCode.getScope`, `context.settings`,
 * `context.report`), so the rules also load in oxlint's JS plugin runner.
 */
import type { Rule as ESLintRule } from "eslint";
import type * as ESTree from "estree";
import { snapshotFromTools, type Finding, type PageSnapshot, type Rule as LintRule } from "@swissspidy/webmcp-lint";
import { DYNAMIC, INVALID_NL, findProperty, naturalLanguageObject, nodeAtPath, toolFromObject, unwrap, type ExtractedTool, type Resolver } from "./extract.js";
import { discoverTools, mutates } from "./discover.js";
import { formTool, type ExtractedForm, type JSXElementNode } from "./jsx.js";
import { ruleDocsUrl } from "./docs-url.js";
import { findVariable, type SourceCode } from "./scope.js";

/**
 * Which field of the definition a finding was derived from, so findings about
 * a field the extractor could not read are dropped rather than guessed at. A
 * finding with a path is about the input schema; the rest are keyed by rule.
 */
const EXPOSED_TO_RULES = new Set(["exposed-to-secure-origins", "exposed-to-origin-only"]);
const PARAM_DESCRIPTION_RULES = new Set(["param-description-missing", "param-description-length"]);

const NEEDS: Record<string, string[]> = {
  name: ["tool-name-valid", "tool-name-style"],
  description: ["description-missing", "description-length", "description-when-to-use", "description-injection", "declarative-description"],
  inputSchema: [
    "param-description-missing",
    "param-description-length",
    "schema-shape",
    "schema-no-null-literals",
    "schema-depth",
    "schema-unsupported-keywords",
    "sensitive-params",
  ],
  exposedTo: [...EXPOSED_TO_RULES],
};

type ToolField = "title" | "annotations" | "outputSchema";

/**
 * Rules whose paths start at the tool (`/title`, `/annotations/...`) and not at its input schema.
 * A schema can have a `title` of its own, so the path alone does not say which is meant.
 */
const TOOL_PATH_RULES = new Set(["tool-title-missing", "annotations-explicit", "no-unknown-annotations", "description-injection"]);
/** Rules that also report findings under `/outputSchema/...` (kept separate so an inputSchema `/title` stays on inputSchema). */
const OUTPUT_SCHEMA_PATH_RULES = new Set(["schema-shape", "schema-no-null-literals", "description-injection"]);

function hasOutputSchemaKey(inputSchema: unknown): boolean {
  if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) return false;
  return Object.keys(inputSchema).some((key) => key === "outputSchema" || key.startsWith("outputSchema/"));
}

function toolField(finding: Finding, allowOutputSchema = true): ToolField | undefined {
  if (allowOutputSchema && OUTPUT_SCHEMA_PATH_RULES.has(finding.ruleId) && finding.path?.match(/^\/outputSchema(?:\/|$)/)) return "outputSchema";
  if (!TOOL_PATH_RULES.has(finding.ruleId)) return undefined;
  return finding.path?.match(/^\/(title|annotations)(?:\/|$)/)?.[1] as "title" | "annotations" | undefined;
}

function fieldOf(finding: Finding, allowOutputSchema = true): string | undefined {
  const field = toolField(finding, allowOutputSchema);
  if (field) return field;
  if (finding.path) return "inputSchema";
  for (const [field, ids] of Object.entries(NEEDS)) if (ids.includes(finding.ruleId)) return field;
  return undefined;
}

/** True when the finding concerns something the extractor marked dynamic. */
function aboutDynamic(finding: Finding, dynamic: Set<string>, allowOutputSchema = true): boolean {
  const field = fieldOf(finding, allowOutputSchema);
  if (field && dynamic.has(field)) return true;
  // Dynamic paths are input schema paths; a tool-level path such as /title is not one of them.
  if (finding.path && field === "inputSchema") {
    if (PARAM_DESCRIPTION_RULES.has(finding.ruleId) && dynamic.has(`${finding.path}/description`)) return true;
    for (const entry of dynamic) if (entry.startsWith("/") && (finding.path === entry || finding.path.startsWith(`${entry}/`))) return true;
  }
  return false;
}

function optionSchema(rule: LintRule): ESLintRule.RuleMetaData["schema"] {
  const defaults = rule.defaults ?? {};
  const properties: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(defaults)) {
    if (rule.enums?.[key]) properties[key] = { enum: [...rule.enums[key]] };
    else if (typeof value === "number") properties[key] = { type: "number" };
    else if (typeof value === "string") properties[key] = { type: "string" };
    else if (typeof value === "boolean") properties[key] = { type: "boolean" };
    else if (Array.isArray(value)) properties[key] = { type: "array", items: { type: "string" } };
    else properties[key] = {};
  }
  return [{ type: "object", properties, additionalProperties: false }];
}

function locate(tool: ExtractedTool, finding: Finding, resolve: Resolver, allowOutputSchema = true): ESTree.Node {
  if (EXPOSED_TO_RULES.has(finding.ruleId) && tool.exposedToNode) return tool.exposedToNode;
  const resolvedNl = naturalLanguageObject(tool.node, resolve);
  if (resolvedNl === INVALID_NL) {
    const nlProp = findProperty(tool.node, "naturalLanguageProperties");
    if (nlProp && (toolField(finding, allowOutputSchema) || finding.path || finding.ruleId.startsWith("description-"))) {
      return nlProp.value as ESTree.Node;
    }
  }
  const nl = resolvedNl && resolvedNl !== DYNAMIC && resolvedNl !== INVALID_NL ? resolvedNl : tool.node;
  // Findings on `title`, `annotations`, and `outputSchema` carry the field as their path.
  const field = toolField(finding, allowOutputSchema);
  if (field) {
    // no-unknown-annotations only reports direct keys of `annotations`, so look up the
    // remainder as one key instead of splitting on `/` (which could follow a nested object).
    if (finding.ruleId === "no-unknown-annotations" && finding.path!.startsWith("/annotations/")) {
      const annotationsProp = findProperty(nl, "annotations");
      if (annotationsProp && annotationsProp.value.type !== "AssignmentPattern") {
        const inner = unwrap(resolve(annotationsProp.value as ESTree.Node));
        const key = finding.path!.slice("/annotations/".length);
        const prop = inner.type === "ObjectExpression" ? findProperty(inner, key) : undefined;
        return (prop?.value ?? annotationsProp.value) as ESTree.Node;
      }
    }
    const at = nodeAtPath(nl, finding.path!.slice(1), resolve) ?? findProperty(nl, field)?.value;
    if (at) return at as ESTree.Node;
    // The tool does not have the field. Its path is about the tool, so it must not be looked up in the
    // input schema, where a schema's own `title` would be mistaken for it: point at the tool's name.
    return (findProperty(tool.node, "name")?.value as ESTree.Node | undefined) ?? tool.node;
  }
  if (finding.path) {
    const schema = findProperty(nl, "inputSchema");
    if (schema && schema.value.type !== "AssignmentPattern") {
      const inner = unwrap(resolve(schema.value as ESTree.Node));
      if (inner.type === "ObjectExpression") {
        const at = nodeAtPath(inner, finding.path, resolve);
        if (at) return at;
        // A missing property description points at the property itself.
        const parent = nodeAtPath(inner, finding.path.replace(/\/[^/]+$/, ""), resolve);
        if (parent) return parent;
      }
      return schema.value as ESTree.Node;
    }
  }
  if (finding.ruleId.startsWith("description-")) {
    const description = findProperty(nl, "description");
    if (description) return description.value as ESTree.Node;
  }
  const name = findProperty(tool.node, "name");
  return (name?.value as ESTree.Node | undefined) ?? tool.node;
}

function locateInForm(form: ExtractedForm, finding: Finding): ESTree.Node {
  const field = finding.path?.match(/^\/properties\/([^/]+)/)?.[1];
  const node = (field && form.fieldNodes.get(field)) ?? form.node.openingElement;
  return node as unknown as ESTree.Node;
}

/**
 * Follows an identifier to the literal it was initialised with, when it is a
 * `const` or `let` declared once in this file. Anything else is returned as is.
 */
export function makeResolver(sourceCode: SourceCode): Resolver {
  // Every rule asks for the same file's resolver; they share one.
  const cached = fileCache(sourceCode);
  return (cached.resolve ??= createResolver(sourceCode));
}

/**
 * What the rules work out about a file, kept for as long as its SourceCode lives. Each rule runs on
 * its own, but all of them read the same definitions, so the extraction is done once per file
 * rather than once per rule.
 */
interface FileCache {
  resolve?: Resolver;
  /** Extracted tools by settings object, then definition literal, then the `exposedTo` node of the call. */
  tools: Map<unknown, Map<ESTree.ObjectExpression, Map<ESTree.Node | undefined, ExtractedTool | undefined>>>;
  forms: Map<JSXElementNode, ExtractedForm | undefined>;
  snapshots: Map<ExtractedTool["definition"], PageSnapshot>;
}

const fileCaches = new WeakMap<object, FileCache>();

function fileCache(sourceCode: SourceCode): FileCache {
  let cache = fileCaches.get(sourceCode);
  if (!cache) fileCaches.set(sourceCode, (cache = { tools: new Map(), forms: new Map(), snapshots: new Map() }));
  return cache;
}

function createResolver(sourceCode: SourceCode): Resolver {
  const seen = new Set<ESTree.Node>();
  const resolve: Resolver = (node) => {
    const n = unwrap(node);
    if (n.type !== "Identifier" || seen.has(n)) return node;
    const variable = findVariable(n, sourceCode);
    if (variable?.defs.length !== 1) return node;
    const def = variable.defs[0];
    if (def.type !== "Variable" || def.node.type !== "VariableDeclarator" || !def.node.init) return node;
    const declarator = def.node as ESTree.VariableDeclarator & { parent?: ESTree.Node };
    const declaration = ((def as { parent?: ESTree.Node | null }).parent ?? declarator.parent) as ESTree.VariableDeclaration | undefined;
    if (declaration?.type === "VariableDeclaration" && declaration.kind === "var") return node;
    if (def.node.id.type !== "Identifier") return node;
    // Only a binding that is never written after its initialiser, and whose value is not
    // visibly mutated in place, can be trusted. A reference handed to another function is
    // assumed not to mutate it.
    if (variable.references.some((ref) => (ref.isWrite() && !ref.init) || mutates(ref.identifier as ESTree.Node))) return node;
    seen.add(n);
    const target = resolve(def.node.init as ESTree.Node);
    seen.delete(n);
    return target;
  };
  return resolve;
}

function validateRuleEnums(rule: LintRule, options: Record<string, unknown>): void {
  for (const name of Object.keys(rule.enums ?? {})) {
    const allowed = rule.enums![name];
    const value = options[name];
    if (value !== undefined && !allowed.includes(value as string)) {
      throw new TypeError(`${rule.id}: "${name}" must be one of ${allowed.join(", ")}, got ${JSON.stringify(value)}`);
    }
  }
}

export function createRule(rule: LintRule): ESLintRule.RuleModule {
  return {
    meta: {
      type: rule.severity === "error" ? "problem" : "suggestion",
      docs: {
        description: rule.description,
        url: ruleDocsUrl(rule.id),
      },
      schema: optionSchema(rule),
      messages: { finding: "{{message}}" },
    },
    create(context) {
      const options = { ...(rule.defaults ?? {}), ...((context.options[0] ?? {}) as Record<string, unknown>) };
      validateRuleEnums(rule, options);
      const resolve = makeResolver(context.sourceCode);
      const cache = fileCache(context.sourceCode);
      const snapshotFor = (definition: ExtractedTool["definition"]): PageSnapshot => {
        let snapshot = cache.snapshots.get(definition);
        if (!snapshot) {
          snapshot = snapshotFromTools([definition], { url: "about:blank" });
          cache.snapshots.set(definition, snapshot);
        }
        return snapshot;
      };
      const emit = (
        findings: Finding[],
        dynamic: Set<string>,
        locateFinding: (finding: Finding, allowOutputSchema: boolean) => ESTree.Node,
        allowOutputSchema: boolean,
      ) => {
        for (const finding of findings) {
          if (aboutDynamic(finding, dynamic, allowOutputSchema)) continue;
          context.report({
            node: locateFinding(finding, allowOutputSchema) as ESLintRule.Node,
            messageId: "finding",
            data: { message: finding.help ? `${finding.message} ${finding.help}` : finding.message },
          });
        }
      };
      const report = (
        definition: ExtractedTool["definition"],
        dynamic: Set<string>,
        locateFinding: (finding: Finding, allowOutputSchema: boolean) => ESTree.Node,
      ) => {
        if (dynamic.has("*")) return;
        // A top-level `outputSchema` key inside inputSchema emits `/outputSchema...` paths that
        // collide with the tool's own outputSchema; check them separately so a dynamic or static
        // outputSchema neither suppresses nor mis-locates the inputSchema finding.
        if (OUTPUT_SCHEMA_PATH_RULES.has(rule.id) && hasOutputSchemaKey(definition.inputSchema)) {
          const withoutOutput = Object.assign(Object.create(null), definition) as ExtractedTool["definition"];
          delete withoutOutput.outputSchema;
          emit(rule.check({ snapshot: snapshotFromTools([withoutOutput], { url: "about:blank" }), options }), dynamic, locateFinding, false);
          if (definition.outputSchema != null && !dynamic.has("outputSchema")) {
            const outputOnly = { name: definition.name, outputSchema: definition.outputSchema };
            emit(rule.check({ snapshot: snapshotFromTools([outputOnly], { url: "about:blank" }), options }), dynamic, locateFinding, true);
          }
          return;
        }
        emit(rule.check({ snapshot: snapshotFor(definition), options }), dynamic, locateFinding, true);
      };
      let toolsForSettings = cache.tools.get(context.settings);
      if (!toolsForSettings) cache.tools.set(context.settings, (toolsForSettings = new Map()));
      return {
        ...discoverTools(
          context,
          resolve,
          ({ node, exposedTo, derived, toolManager }, repeat) => {
            // A second registration of a judged literal only brings its own exposedTo.
            if (repeat && !EXPOSED_TO_RULES.has(rule.id)) return;
            let byExposedTo = toolsForSettings.get(node);
            if (!byExposedTo) toolsForSettings.set(node, (byExposedTo = new Map()));
            if (!byExposedTo.has(exposedTo.node)) byExposedTo.set(exposedTo.node, toolFromObject(node, exposedTo, resolve, derived, toolManager));
            const tool = byExposedTo.get(exposedTo.node);
            if (tool) report(tool.definition, tool.dynamic, (finding, allowOutputSchema) => locate(tool, finding, resolve, allowOutputSchema));
          },
          { repeats: true },
        ),
        // `<form toolname="...">` in JSX: the declarative tool the browser would derive from it.
        JSXElement(node: unknown) {
          const el = node as JSXElementNode;
          if (!cache.forms.has(el)) cache.forms.set(el, formTool(el, resolve));
          const form = cache.forms.get(el);
          if (form) report(form.definition, form.dynamic, (finding) => locateInForm(form, finding));
        },
      } as ESLintRule.RuleListener;
    },
  };
}
