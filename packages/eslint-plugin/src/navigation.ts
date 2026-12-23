/**
 * A rule about what a tool's `execute` does rather than what the tool
 * declares. Navigating away (a cross-document load) unregisters every tool
 * on the page and discards what the user had in front of them; a same-document
 * route change still swaps the view under them. Neither is visible to the
 * engine at runtime, which only ever sees the declaration, so this lives in the
 * plugin only.
 *
 * Detection is a heuristic over the source: assignments to `location`,
 * `location.assign()`/`replace()`/`reload()`, the History and Navigation APIs,
 * router objects (`router.push()`, `this.router.navigate()`), and a bare
 * `navigate()` as returned by React Router's `useNavigate()`. Calls to
 * functions defined in the same file are followed a few levels deep, so a
 * handler written next to the tool is read too.
 */
import type { Rule as ESLintRule } from "eslint";
import type * as ESTree from "estree";
import { toolHints } from "@swissspidy/webmcp-lint";
import { DYNAMIC, INVALID_NL, findProperty, memberName, naturalLanguageObject, propertyKey, staticValue, unwrap, type Resolver } from "./extract.js";
import { findVariable, type SourceCode } from "./scope.js";
import { discoverTools } from "./discover.js";
import { makeResolver } from "./rule.js";
import { ruleDocsUrl } from "./docs-url.js";

type Node = ESTree.Node;
export type AnyFunction = ESTree.FunctionExpression | ESTree.ArrowFunctionExpression | ESTree.FunctionDeclaration;

const DOCS = ruleDocsUrl("navigation-consequential");
/** How many calls to local functions are followed from `execute`. */
const MAX_DEPTH = 3;

const LOCATION_PROPS = new Set(["href", "pathname", "search"]);
const LOCATION_METHODS = new Set(["assign", "replace", "reload"]);
const HISTORY_METHODS = new Set(["pushState", "replaceState", "back", "forward", "go", "push", "replace"]);
const NAVIGATION_METHODS = new Set(["navigate", "back", "forward", "traverseTo", "reload"]);
const ROUTER_METHODS = new Set(["push", "replace", "navigate", "navigateByUrl", "back", "go"]);
const NAVIGATE_FUNCTIONS = new Set(["navigate", "navigateTo"]);

/** The last name in `a.b.c`, `this`, or a bare identifier. */
function lastName(node: Node): string | undefined {
  const n = unwrap(node);
  if (n.type === "Identifier") return n.name;
  if (n.type === "ThisExpression") return "this";
  return n.type === "MemberExpression" ? memberName(n) : undefined;
}

const GLOBAL_OBJECTS = new Set(["window", "document", "globalThis", "self"]);

/** True when the identifier is a parameter of an enclosing function: tool input, not the browser's global. */
function isParameter(identifier: ESTree.Identifier, sourceCode: SourceCode): boolean {
  return findVariable(identifier, sourceCode)?.defs.some((def) => def.type === "Parameter") ?? false;
}

type ScopeLike = { type?: string; upper?: ScopeLike | null };

/** Nearest enclosing function/module/global execution scope (ignoring block-level scopes). */
function executionScope(scope: ScopeLike | null | undefined): ScopeLike | null {
  let cur: ScopeLike | null = scope ?? null;
  while (cur && cur.type !== "function" && cur.type !== "module" && cur.type !== "global" && cur.type !== "class-static-block") {
    cur = cur.upper ?? null;
  }
  return cur;
}

/**
 * `location`, `window.location`, `document.location`: the browser's own object. Not `args.location`,
 * a `location` parameter, or a local `const location = ...` variable holding unrelated data.
 * When `allowAlias` is false (bare assignment target), local bindings are never treated as browser location.
 */
function isLocation(node: Node, sourceCode: SourceCode, seen = new Set<object>(), allowAlias = true): boolean {
  const n = unwrap(node);
  if (n.type === "Identifier") {
    const variable = findVariable(n, sourceCode);
    if (variable && variable.defs.length > 0) {
      if (!allowAlias || seen.has(variable)) return false;
      // A local binding only refers to browser location if it aliases `window.location` / `document.location`
      // and is not reassigned before this use (or across a different function scope).
      if (variable.defs.length === 1) {
        const def = variable.defs[0];
        const useRef = variable.references.find((ref) => ref.identifier === n);
        const useExecScope = executionScope(useRef?.from as ScopeLike | undefined);
        const usePos = (n as { range?: [number, number] }).range?.[0];
        const reassigned = variable.references.some((ref) => {
          if (!ref.isWrite() || ref.identifier === def.name) return false;
          const writeExecScope = executionScope(ref.from as ScopeLike | undefined);
          if (!useExecScope || !writeExecScope || writeExecScope !== useExecScope) return true;
          const writePos = (ref.identifier as { range?: [number, number] }).range?.[0];
          return usePos === undefined || writePos === undefined || writePos < usePos;
        });
        if (!reassigned && def.type === "Variable" && def.node.type === "VariableDeclarator" && def.node.init) {
          seen.add(variable);
          return isLocation(def.node.init as Node, sourceCode, seen, true);
        }
      }
      return false;
    }
    return n.name === "location";
  }
  if (n.type !== "MemberExpression" || lastName(n) !== "location") return false;
  const object = unwrap(n.object as Node);
  return object.type === "Identifier" && GLOBAL_OBJECTS.has(object.name);
}

/** A short description of how a node navigates, or undefined when it does not. */
function navigationAt(node: Node, sourceCode: SourceCode): string | undefined {
  if (node.type === "AssignmentExpression") {
    const left = unwrap(node.left as Node);
    if (isLocation(left, sourceCode, new Set(), false)) return "assigns location";
    if (left.type === "MemberExpression" && isLocation(left.object as Node, sourceCode)) {
      const prop = lastName(left);
      if (prop && LOCATION_PROPS.has(prop)) return `sets location.${prop}`;
    }
    return undefined;
  }
  if (node.type !== "CallExpression") return undefined;
  const callee = unwrap(node.callee as Node);
  if (callee.type === "Identifier") return NAVIGATE_FUNCTIONS.has(callee.name) ? `calls ${callee.name}()` : undefined;
  if (callee.type !== "MemberExpression") return undefined;
  const method = lastName(callee);
  if (!method) return undefined;
  const object = unwrap(callee.object as Node);
  if (isLocation(object, sourceCode)) return LOCATION_METHODS.has(method) ? `calls location.${method}()` : undefined;
  // A parameter named history or router is the tool's input (a list, a string), not the API.
  if (object.type === "Identifier" && isParameter(object, sourceCode)) return undefined;
  const receiver = lastName(object) ?? "";
  if (receiver === "location") return undefined;
  if (receiver === "history" && HISTORY_METHODS.has(method)) return `calls history.${method}()`;
  if (receiver === "navigation" && NAVIGATION_METHODS.has(method)) return `calls navigation.${method}()`;
  if (/router$/i.test(receiver) && ROUTER_METHODS.has(method)) return `calls ${receiver}.${method}()`;
  if (method === "navigate") return `calls ${receiver ? `${receiver}.` : ""}navigate()`;
  return undefined;
}

/** The function a node stands for: a function literal, or an identifier bound to one in this file. */
export function functionOf(node: Node, resolve: Resolver, sourceCode: SourceCode): AnyFunction | undefined {
  const n = unwrap(resolve(node));
  if (n.type === "FunctionExpression" || n.type === "ArrowFunctionExpression" || n.type === "FunctionDeclaration") return n;
  if (n.type !== "Identifier") return undefined;
  const variable = findVariable(n, sourceCode);
  const def = variable?.defs.length === 1 ? variable.defs[0] : undefined;
  return def?.type === "FunctionName" ? (def.node as ESTree.FunctionDeclaration) : undefined;
}

const SKIP_KEYS = new Set(["parent", "loc", "range", "start", "end", "typeAnnotation", "returnType", "typeParameters"]);

export function* children(node: Node): Generator<Node> {
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue;
    if (Array.isArray(value)) {
      for (const item of value) if (item && typeof item === "object" && typeof item.type === "string") yield item as Node;
    } else if (value && typeof value === "object" && typeof (value as { type?: unknown }).type === "string") yield value as Node;
  }
}

interface Hit {
  node: Node;
  how: string;
}

/** The first navigation reachable from a function body, following calls to local functions. */
function findNavigation(fn: AnyFunction, resolve: Resolver, sourceCode: SourceCode, depth = 0, seen = new Map<AnyFunction, number>()): Hit | undefined {
  if ((seen.get(fn) ?? Infinity) <= depth) return undefined;
  seen.set(fn, depth);
  const stack: Node[] = [fn.body as Node];
  while (stack.length) {
    const node = stack.pop()!;
    const how = navigationAt(node, sourceCode);
    if (how) return { node, how };
    if (node.type === "CallExpression" && depth < MAX_DEPTH) {
      const target = functionOf(node.callee as Node, resolve, sourceCode);
      if (target) {
        const hit = findNavigation(target, resolve, sourceCode, depth + 1, seen);
        if (hit) return hit;
      }
    }
    stack.push(...[...children(node)].reverse());
  }
  return undefined;
}

export interface ResolvedExecuteTool {
  execute: ESTree.Property;
  fn: AnyFunction;
  hints: ReturnType<typeof toolHints>;
  name: string;
}

/**
 * Shared prelude for execute-body rules (`navigation-consequential` and `consequential-abort-signal`):
 * resolves a tool's `execute` function, static `annotations` hints, and tool name when statically inspectable.
 */
export function resolveExecuteTool(
  found: { node: ESTree.ObjectExpression; derived?: readonly string[]; toolManager?: boolean },
  resolve: Resolver,
  sourceCode: SourceCode,
): ResolvedExecuteTool | undefined {
  const { node: obj, derived, toolManager } = found;
  if (derived?.includes("annotations")) return undefined;
  // A spread or unresolved computed key may carry annotations or execute this rule cannot see.
  if (obj.properties.some((p) => p.type !== "Property" || propertyKey(p) === undefined)) return undefined;
  const execute = findProperty(obj, "execute");
  if (!execute) return undefined;
  const fn = functionOf(execute.value as Node, resolve, sourceCode);
  if (!fn) return undefined;
  const resolvedNl = naturalLanguageObject(obj, resolve);
  if (resolvedNl === DYNAMIC || resolvedNl === INVALID_NL || (resolvedNl === undefined && toolManager)) return undefined;
  const nl = resolvedNl ?? obj;
  if (nl !== obj && nl.properties.some((p) => p.type !== "Property" || propertyKey(p) === undefined)) return undefined;
  const annotationsProp = findProperty(nl, "annotations");
  const annotations = annotationsProp ? staticValue(annotationsProp.value as Node, resolve) : undefined;
  if (annotations === DYNAMIC) return undefined;
  const nameProp = findProperty(obj, "name");
  const name = nameProp ? staticValue(nameProp.value as Node, resolve) : undefined;
  return {
    execute,
    fn,
    hints: toolHints(annotations as Record<string, unknown> | undefined),
    name: typeof name === "string" ? name : "(computed)",
  };
}

export const navigationConsequential: ESLintRule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "A tool whose execute navigates changes what the user sees and, across documents, unregisters the page's tools; it should say so with consequentialHint and must not claim readOnlyHint.",
      url: DOCS,
    },
    schema: [],
    messages: {
      readOnly: 'Tool "{{name}}" declares readOnlyHint but its execute {{how}}; a tool that navigates is not read-only.',
      undeclared:
        'Tool "{{name}}" {{how}} in its execute but does not declare consequentialHint. Set it to true so clients can confirm before the view changes, or to false if you decided it is not.',
    },
  },
  create(context) {
    const resolve = makeResolver(context.sourceCode);
    return discoverTools(context, resolve, (found) => {
      const tool = resolveExecuteTool(found, resolve, context.sourceCode);
      if (!tool) return;
      if (tool.hints.readOnly !== true && tool.hints.consequential !== undefined) return;
      const hit = findNavigation(tool.fn, resolve, context.sourceCode);
      if (!hit) return;
      context.report({
        node: hit.node as ESLintRule.Node,
        messageId: tool.hints.readOnly === true ? "readOnly" : "undeclared",
        data: { name: tool.name, how: hit.how },
      });
    });
  },
};
