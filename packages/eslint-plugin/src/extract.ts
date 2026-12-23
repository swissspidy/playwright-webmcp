/**
 * Finds WebMCP tool definitions in a file and turns the static parts into
 * plain data the webmcp-lint rules can judge. Which calls count as
 * definition sites comes from ./settings.ts; by default:
 *
 *   x.registerTool({ name, description, inputSchema, annotations, execute }, { exposedTo })
 *   useWebMCP({ name, description, inputSchema, execute })
 *   provideExperimentalWebMcpTools([{ name, ... }, ...])         (Angular)
 *   declareExperimentalWebMcpTool({ name, ... })                  (Angular)
 *   form(model, schema?, { experimentalWebMcpTool: { name, description } })   (Angular Signal Forms)
 *
 * Only literal values are read. An identifier that refers to a `const` or
 * `let` initialised with a literal in the same file is followed (`const tool =
 * {...}; mc.registerTool(tool)`). A field whose value is computed (a call, a
 * spread, a template with expressions) is reported as dynamic so the rules
 * that depend on it can be skipped for that tool rather than produce false
 * findings.
 */
import type * as ESTree from "estree";
import type { ToolDefinitionLike } from "@swissspidy/webmcp-lint";
import type { DefinitionSite } from "./settings.js";

type Node = ESTree.Node;

/** Marker for values that cannot be evaluated statically. */
export const DYNAMIC: unique symbol = Symbol("dynamic");
/** Marker for a `naturalLanguageProperties` value that is statically not an object (e.g. `null`, primitive, array). */
export const INVALID_NL: unique symbol = Symbol("invalid-nl");
export type Static = unknown | typeof DYNAMIC;

/** Follows an expression to the node that holds its value, e.g. an identifier to its initialiser. Returns the input when it cannot. */
export type Resolver = (node: Node) => Node;

export interface ExtractedTool {
  /** The object literal that defines the tool. */
  node: ESTree.ObjectExpression;
  definition: ToolDefinitionLike;
  /** Top-level fields whose value was not a literal (the definition omits them). */
  dynamic: Set<string>;
  /** The `exposedTo` value in the options argument, when one was written. */
  exposedToNode?: Node;
}

export const TS_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion"]);

/** Unwrap TypeScript-only wrappers (`x as T`, `x satisfies T`, `x!`). */
export function unwrap(node: Node): Node {
  let n = node as { type: string; expression?: Node };
  while (TS_WRAPPERS.has(n.type) && n.expression) n = n.expression as typeof n;
  return n as Node;
}

const identity: Resolver = (node) => node;

export function propertyKey(prop: ESTree.Property, resolve?: Resolver): string | undefined {
  if (prop.computed) {
    if (resolve) {
      const value = staticValue(prop.key as Node, resolve);
      return typeof value === "string" ? value : undefined;
    }
    const key = prop.key;
    if (key.type === "Literal" && typeof key.value === "string") return key.value;
    if (key.type === "TemplateLiteral" && key.expressions.length === 0) return key.quasis[0]?.value.cooked ?? undefined;
    return undefined;
  }
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal") return String(prop.key.value);
  return undefined;
}

/** True when an expression statically evaluates to `undefined` (`undefined` or side-effect-free `void ...`). */
export function isUndefinedExpr(node: Node, resolve: Resolver = identity): boolean {
  const n = unwrap(resolve(node));
  if (n.type === "Identifier" && n.name === "undefined") return true;
  if (n.type === "UnaryExpression" && n.operator === "void") return staticValue(n.argument, resolve) !== DYNAMIC;
  return false;
}

/** Evaluate a literal expression tree to JSON-like data, or DYNAMIC. Functions become DYNAMIC. */
export function staticValue(input: Node, resolve: Resolver = identity): Static {
  const node = unwrap(resolve(input));
  switch (node.type) {
    case "Literal":
      if ("regex" in node && node.regex) return DYNAMIC;
      if ("bigint" in node && node.bigint) return DYNAMIC;
      return node.value;
    case "TemplateLiteral":
      return node.expressions.length === 0 ? (node.quasis[0]?.value.cooked ?? "") : DYNAMIC;
    case "Identifier":
      return node.name === "undefined" ? undefined : DYNAMIC;
    case "BinaryExpression": {
      // Text split over lines with `+` is still a literal: "Move the player. " + "Returns ...".
      if (node.operator !== "+") return DYNAMIC;
      const left = staticValue(node.left as Node, resolve);
      const right = staticValue(node.right, resolve);
      if (typeof left !== "string" || typeof right !== "string") return DYNAMIC;
      return left + right;
    }
    case "UnaryExpression": {
      const v = staticValue(node.argument, resolve);
      if (v === DYNAMIC) return DYNAMIC;
      if (node.operator === "void") return undefined;
      if (node.operator === "-" && typeof v === "number") return -v;
      if (node.operator === "+" && typeof v === "number") return v;
      if (node.operator === "!") return !v;
      return DYNAMIC;
    }
    case "ArrayExpression": {
      const out: unknown[] = [];
      for (const el of node.elements) {
        if (!el || el.type === "SpreadElement") return DYNAMIC;
        const v = staticValue(el, resolve);
        if (v === DYNAMIC) return DYNAMIC;
        out.push(v);
      }
      return out;
    }
    case "ObjectExpression": {
      // Null-prototype so a literal `__proto__` key is data, not a prototype swap.
      const out: Record<string, unknown> = Object.create(null);
      for (const prop of node.properties) {
        if (prop.type !== "Property") return DYNAMIC;
        const key = propertyKey(prop);
        if (key === undefined) return DYNAMIC;
        // A method or accessor is code, not data; the object cannot be judged.
        if (prop.method || prop.kind !== "init") return DYNAMIC;
        const v = staticValue(prop.value as Node, resolve);
        if (v === DYNAMIC) return DYNAMIC;
        if (v !== undefined) out[key] = v;
      }
      return out;
    }
    default:
      return DYNAMIC;
  }
}

/** Find the property node for a key on an object literal. The last one wins, as it does at runtime. */
export function findProperty(obj: ESTree.ObjectExpression, key: string): ESTree.Property | undefined {
  for (let i = obj.properties.length - 1; i >= 0; i--) {
    const prop = obj.properties[i];
    if (prop.type === "Property" && propertyKey(prop) === key) return prop;
  }
  return undefined;
}

/** Follow a JSON-pointer-ish path ("/properties/query/description") through nested literals. */
export function nodeAtPath(obj: ESTree.ObjectExpression, path: string, resolve: Resolver = identity): Node | undefined {
  let current: Node = obj;
  for (const segment of path.split("/").filter(Boolean)) {
    const n = unwrap(resolve(current));
    if (n.type === "ObjectExpression") {
      const prop = findProperty(n, segment);
      if (!prop) return undefined;
      current = prop.value as Node;
    } else if (n.type === "ArrayExpression") {
      const el = n.elements[Number(segment)];
      if (!el || el.type === "SpreadElement") return undefined;
      current = el;
    } else return undefined;
  }
  return current;
}

export const NL_FIELDS = ["title", "description", "inputSchema", "outputSchema", "annotations"] as const;
const TOOL_FIELDS = ["name", ...NL_FIELDS] as const;

/**
 * The `naturalLanguageProperties` object literal on a `ToolManagerTool`:
 * - `undefined` when the property is absent or statically `undefined` (`undefined` / `void 0`),
 * - `INVALID_NL` when statically a non-object (`null`, primitive, array),
 * - `DYNAMIC` when the property is present but cannot be resolved to an object literal,
 * - the `ObjectExpression` when statically known.
 */
export function naturalLanguageObject(
  obj: ESTree.ObjectExpression,
  resolve: Resolver = identity,
): ESTree.ObjectExpression | typeof DYNAMIC | typeof INVALID_NL | undefined {
  const prop = findProperty(obj, "naturalLanguageProperties");
  if (!prop) return undefined;
  if (prop.method || prop.kind !== "init") return DYNAMIC;
  const n = unwrap(resolve(prop.value as Node));
  if (isUndefinedExpr(n, resolve)) return undefined;
  if (n.type === "ObjectExpression") return n;
  // WebIDL treats null as an empty dictionary and rejects primitives/arrays with TypeError;
  // statically non-object values contribute no NL fields rather than suppressing rules as DYNAMIC.
  if (
    n.type === "Literal" ||
    n.type === "ArrayExpression" ||
    (n.type === "TemplateLiteral" && n.expressions.length === 0) ||
    (n.type === "UnaryExpression" && (n.operator === "!" || n.operator === "-" || n.operator === "+" || n.operator === "~" || n.operator === "typeof"))
  ) {
    return INVALID_NL;
  }
  return DYNAMIC;
}

export interface ExposedTo {
  value: Static;
  node?: Node;
}

/** One tool definition literal found at a definition site, before it is read. */
export interface ToolObject {
  node: ESTree.ObjectExpression;
  exposedTo: ExposedTo;
  /** Fields the framework fills in at this site; findings about them are dropped like those about computed fields. */
  derived?: string[];
  /** True when registered exclusively through `window.toolManager.registerTool()` or typed as `ToolManagerTool`. */
  toolManager?: boolean;
}

/** Reads one definition literal into data the lint rules can judge; undefined when its name is not static. */
export function toolFromObject(
  obj: ESTree.ObjectExpression,
  exposedTo: ExposedTo,
  resolve: Resolver,
  derived: string[] = [],
  toolManager = false,
): ExtractedTool | undefined {
  const definition: ToolDefinitionLike = Object.assign(Object.create(null), { name: "" });
  const record = definition as Record<string, unknown>;
  const dynamic = new Set<string>();
  const markNestedDynamic = () => {
    for (const field of NL_FIELDS) {
      dynamic.add(field);
      delete record[field];
    }
  };
  const readProps = (target: ESTree.ObjectExpression, allowed: readonly string[], isOuter: boolean) => {
    // Later properties override earlier ones, as they do at runtime.
    for (const prop of target.properties) {
      if (prop.type !== "Property") {
        if (isOuter) dynamic.add("*");
        else markNestedDynamic();
        continue;
      }
      const key = propertyKey(prop);
      if (key === undefined) {
        if (isOuter) dynamic.add("*");
        else markNestedDynamic();
        continue;
      }
      if (!allowed.includes(key)) continue;
      const v = prop.method || prop.kind !== "init" ? DYNAMIC : staticValue(prop.value as Node, resolve);
      if (v === DYNAMIC) {
        dynamic.add(key);
        delete record[key];
      } else {
        dynamic.delete(key);
        if (v === undefined) delete record[key];
        else record[key] = v;
      }
    }
  };
  const nl = naturalLanguageObject(obj, resolve);
  if (nl !== undefined) {
    // ToolManagerTool shape: NL fields come exclusively from the final naturalLanguageProperties,
    // regardless of whether flat fields appear before or after it.
    readProps(obj, ["name"], true);
    if (nl === DYNAMIC) markNestedDynamic();
    else if (nl !== INVALID_NL) readProps(nl, NL_FIELDS, false);
  } else if (toolManager) {
    // ToolManagerTool without naturalLanguageProperties is document-to-document only;
    // WebIDL ignores flat NL fields (flagged separately by no-flat-tool-properties).
    readProps(obj, ["name"], true);
    definition.hasNaturalLanguageProperties = false;
  } else {
    readProps(obj, TOOL_FIELDS, true);
  }
  if (dynamic.has("name") || typeof definition.name !== "string") return undefined;
  // What the framework fills in is as unknown here as a computed field, whatever the literal says.
  for (const field of derived) dynamic.add(field);
  if (exposedTo.value === DYNAMIC) dynamic.add("exposedTo");
  else if (Array.isArray(exposedTo.value)) definition.exposedTo = exposedTo.value.map(String);
  return { node: obj, definition, dynamic, exposedToNode: exposedTo.node };
}

/** The name of a non-computed property, or of a computed one that evaluates statically to a string. */
export function memberName(node: ESTree.MemberExpression, resolve: Resolver = identity): string | undefined {
  if (!node.computed) return node.property.type === "Identifier" ? node.property.name : undefined;
  const value = staticValue(node.property as Node, resolve);
  return typeof value === "string" ? value : undefined;
}

function calleeName(callee: Node): string | undefined {
  const c = unwrap(callee);
  if (c.type === "Identifier") return c.name;
  return c.type === "MemberExpression" ? memberName(c) : undefined;
}

/** The tool object literals a value holds: the object itself, or each object in an array literal. */
function objectsIn(value: Node, resolve: Resolver): ESTree.ObjectExpression[] {
  const node = unwrap(resolve(value));
  if (node.type === "ObjectExpression") return [node];
  if (node.type !== "ArrayExpression") return [];
  const out: ESTree.ObjectExpression[] = [];
  for (const el of node.elements) {
    if (!el || el.type === "SpreadElement") continue;
    const item = unwrap(resolve(el));
    if (item.type === "ObjectExpression") out.push(item);
  }
  return out;
}

function argumentAt(call: ESTree.CallExpression, index: number): Node | undefined {
  const arg = call.arguments[index];
  return arg && arg.type !== "SpreadElement" ? arg : undefined;
}

/**
 * The tool definition literals passed to one call expression, if it matches a
 * definition site, paired with the `exposedTo` written alongside them.
 *
 * Separate from `toolsFromCall` because a rule can care about a definition
 * that rule cannot read: a tool whose `name` is computed has no snapshot to
 * lint, but the computation itself may be the finding.
 */
export function toolObjectsFromCall(call: ESTree.CallExpression, sites: DefinitionSite[], resolve: Resolver = identity): ToolObject[] {
  const method = calleeName(call.callee as Node);
  if (!method) return [];
  const out: ToolObject[] = [];
  for (const site of sites) {
    if (site.call !== method) continue;
    const derived = site.derived ? { derived: site.derived } : {};
    const exposedTo: ExposedTo = { value: undefined };
    if (site.options !== undefined) {
      const options = argumentAt(call, site.options);
      if (options) {
        const opts = unwrap(resolve(options));
        if (opts.type === "ObjectExpression") {
          const prop = findProperty(opts, "exposedTo");
          if (prop) {
            exposedTo.node = prop.value as Node;
            exposedTo.value = staticValue(exposedTo.node, resolve);
          }
        } else exposedTo.value = DYNAMIC;
      }
    }
    if (site.property) {
      // An options object that may sit at different positions: each argument that is one and has the property.
      const indexes = site.argument !== undefined ? [site.argument] : call.arguments.map((_a, i) => i);
      for (const i of indexes) {
        const candidate = argumentAt(call, i);
        if (!candidate) continue;
        const opts = unwrap(resolve(candidate));
        if (opts.type !== "ObjectExpression") continue;
        const prop = findProperty(opts, site.property);
        if (!prop) continue;
        const obj = unwrap(resolve(prop.value as Node));
        if (obj.type === "ObjectExpression") out.push({ node: obj, exposedTo, ...derived });
      }
      continue;
    }
    const arg = argumentAt(call, site.argument ?? 0);
    if (!arg) continue;
    const found = (obj: ESTree.ObjectExpression) => out.push({ node: obj, exposedTo, ...derived });
    if (site.tools) {
      const ctx = unwrap(resolve(arg));
      if (ctx.type !== "ObjectExpression") continue;
      const tools = findProperty(ctx, site.tools);
      if (tools) objectsIn(tools.value as Node, resolve).forEach(found);
    } else objectsIn(arg, resolve).forEach(found);
  }
  return out;
}

/** Tool definitions passed to one call expression, as data the lint rules can judge. */
export function toolsFromCall(call: ESTree.CallExpression, sites: DefinitionSite[], resolve: Resolver = identity): ExtractedTool[] {
  const out: ExtractedTool[] = [];
  for (const { node, exposedTo, derived } of toolObjectsFromCall(call, sites, resolve)) {
    const extracted = toolFromObject(node, exposedTo, resolve, derived);
    if (extracted) out.push(extracted);
  }
  return out;
}
