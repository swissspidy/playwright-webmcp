/**
 * Identifies WebMCP receivers (`window.toolManager`, `document.modelContext`,
 * and the removed `navigator.modelContext`) and follows single-definition,
 * never-reassigned bindings (including object destructuring) in the same file.
 * Kept separate from `rule.ts` and `discover.ts` so both can share it without
 * circular imports.
 */
import type { Scope } from "eslint";
import type * as ESTree from "estree";
import { memberName, propertyKey, unwrap } from "./extract.js";
import { findVariable, type SourceCode } from "./scope.js";

export type ReceiverKind = "toolManager" | "modelContext";

const WINDOW_GLOBALS = new Set(["window", "globalThis", "self"]);
export const WINDOW_SELF_MEMBERS = new Set(["window", "self", "globalThis", "frames", "parent", "top", "opener"]);

export function unwrapChain(node: ESTree.Node): ESTree.Node {
  let current = unwrap(node);
  while (current.type === "ChainExpression") current = unwrap(current.expression as ESTree.Node);
  return current;
}

interface Target {
  node: ESTree.Node;
  path: readonly string[];
}

/** Property path from a destructuring pattern root to a bound identifier (`[]` for a plain identifier). */
function bindingPath(pattern: ESTree.Pattern, target: ESTree.Identifier): string[] | undefined {
  if (pattern === target) return [];
  if (pattern.type === "AssignmentPattern") return bindingPath(pattern.left, target);
  if (pattern.type === "ObjectPattern") {
    for (const prop of pattern.properties) {
      if (prop.type !== "Property") continue;
      const key = propertyKey(prop as unknown as ESTree.Property);
      if (key === undefined) continue;
      const sub = bindingPath(prop.value as ESTree.Pattern, target);
      if (sub !== undefined) return [key, ...sub];
    }
  }
  return undefined;
}

/**
 * The initialiser (plus destructured property path) of a `const` or
 * never-reassigned `let`/`var` binding. Unlike the plugin's value resolver,
 * assigning a property such as `mc.ontoolchange = f` does not stop following
 * `mc`: it does not change what object the binding holds.
 */
function singleBinding(variable: Scope.Variable | undefined): Target | undefined {
  if (variable?.defs.length !== 1) return undefined;
  const def = variable.defs[0];
  if (def.type !== "Variable" || def.node.type !== "VariableDeclarator" || !def.node.init) return undefined;
  if (variable.references.some((ref) => ref.isWrite() && !ref.init && ref.identifier !== def.name)) return undefined;
  const path = bindingPath(def.node.id as ESTree.Pattern, def.name as ESTree.Identifier);
  if (path === undefined) return undefined;
  return { node: def.node.init as ESTree.Node, path };
}

interface TargetMatcher<T> {
  onProp: (prop: string, parent: Target) => T | undefined;
  onGlobal?: (name: string) => T | undefined;
  mergeLogical?: (left: T | undefined, right: T | undefined) => T | undefined;
}

function resolveTarget<T>(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>, match: TargetMatcher<T>): T | undefined {
  if (target.path.length > 0) {
    return match.onProp(target.path[target.path.length - 1], { node: target.node, path: target.path.slice(0, -1) });
  }
  const n = unwrapChain(target.node);
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    return prop ? resolveTarget({ node: n.object as ESTree.Node, path: [prop] }, sourceCode, seen, match) : undefined;
  }
  if (n.type === "LogicalExpression" && (n.operator === "??" || n.operator === "||")) {
    const left = resolveTarget({ node: n.left as ESTree.Node, path: [] }, sourceCode, seen, match);
    if (!match.mergeLogical && left !== undefined) return left;
    const right = resolveTarget({ node: n.right as ESTree.Node, path: [] }, sourceCode, seen, match);
    return match.mergeLogical ? match.mergeLogical(left, right) : right;
  }
  if (n.type !== "Identifier") return undefined;
  const variable = findVariable(n, sourceCode);
  if (match.onGlobal && (!variable || variable.defs.length === 0)) {
    const hit = match.onGlobal(n.name);
    if (hit !== undefined) return hit;
  }
  if (!variable || seen.has(variable)) return undefined;
  const binding = singleBinding(variable);
  if (!binding) return undefined;
  seen.add(variable);
  try {
    return resolveTarget(binding, sourceCode, seen, match);
  } finally {
    seen.delete(variable);
  }
}

function isContentDocumentTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  return Boolean(resolveTarget(target, sourceCode, seen, { onProp: (prop) => (prop === "contentDocument" ? true : undefined) }));
}

function isDocumentTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  return Boolean(
    resolveTarget(target, sourceCode, seen, {
      onGlobal: (name) => (name === "document" ? true : undefined),
      onProp: (prop, parent) => (prop === "document" && isWindowTarget(parent, sourceCode, seen) ? true : undefined),
    }),
  );
}

function isWindowTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  return Boolean(
    resolveTarget(target, sourceCode, seen, {
      onGlobal: (name) => (WINDOW_GLOBALS.has(name) ? true : undefined),
      onProp: (prop, parent) => {
        if (WINDOW_SELF_MEMBERS.has(prop)) return isWindowTarget(parent, sourceCode, seen) ? true : undefined;
        if (prop === "defaultView") return isDocumentTarget(parent, sourceCode, seen) ? true : undefined;
        return undefined;
      },
    }),
  );
}

function isNavigatorTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  return Boolean(
    resolveTarget(target, sourceCode, seen, {
      onGlobal: (name) => (name === "navigator" ? true : undefined),
      onProp: (prop, parent) => (prop === "navigator" && isWindowTarget(parent, sourceCode, seen) ? true : undefined),
    }),
  );
}

function receiverKindTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): ReceiverKind | undefined {
  return resolveTarget<ReceiverKind>(target, sourceCode, seen, {
    onProp: (prop, parent) => {
      if (
        prop === "modelContext" &&
        (isDocumentTarget(parent, sourceCode, seen) || isNavigatorTarget(parent, sourceCode, seen) || isContentDocumentTarget(parent, sourceCode, seen))
      ) {
        return "modelContext";
      }
      if (prop === "toolManager" && isWindowTarget(parent, sourceCode, seen)) return "toolManager";
      return undefined;
    },
    mergeLogical: (left, right) => (left && right && left !== right ? "modelContext" : (left ?? right)),
  });
}

/** Identifies the global `document` (or `window.document` equivalents) and non-reassigned aliases of it. */
export function isDocumentReceiver(node: ESTree.Node, sourceCode: SourceCode): boolean {
  return isDocumentTarget({ node, path: [] }, sourceCode, new Set());
}

/** Identifies `window` / `globalThis` / `self` (and frame-window equivalents) and non-reassigned aliases of it. */
export function isWindowReceiver(node: ESTree.Node, sourceCode: SourceCode): boolean {
  return isWindowTarget({ node, path: [] }, sourceCode, new Set());
}

/** Identifies the global `navigator` (or `window.navigator` equivalents) and non-reassigned aliases of it. */
export function isNavigatorReceiver(node: ESTree.Node, sourceCode: SourceCode): boolean {
  return isNavigatorTarget({ node, path: [] }, sourceCode, new Set());
}

/**
 * Identifies `window.toolManager` (or `globalThis`/`self`/frame-window equivalents)
 * or `document.modelContext` / `navigator.modelContext` (and `*.contentDocument.modelContext`),
 * and any non-reassigned binding initialised with it in this file.
 */
export function receiverKind(node: ESTree.Node, sourceCode: SourceCode): ReceiverKind | undefined {
  return receiverKindTarget({ node, path: [] }, sourceCode, new Set());
}
