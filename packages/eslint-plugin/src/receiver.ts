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

function withVariable<T>(seen: Set<Scope.Variable>, variable: Scope.Variable, fn: () => T): T {
  seen.add(variable);
  try {
    return fn();
  } finally {
    seen.delete(variable);
  }
}

function isContentDocumentTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  if (target.path.length > 0) return target.path[target.path.length - 1] === "contentDocument";
  const n = unwrapChain(target.node);
  if (n.type === "MemberExpression") return memberName(n) === "contentDocument";
  if (n.type === "LogicalExpression" && (n.operator === "??" || n.operator === "||")) {
    return (
      isContentDocumentTarget({ node: n.left as ESTree.Node, path: [] }, sourceCode, seen) ||
      isContentDocumentTarget({ node: n.right as ESTree.Node, path: [] }, sourceCode, seen)
    );
  }
  if (n.type !== "Identifier") return false;
  const variable = findVariable(n, sourceCode);
  if (!variable || seen.has(variable)) return false;
  const binding = singleBinding(variable);
  if (!binding) return false;
  return withVariable(seen, variable, () => isContentDocumentTarget(binding, sourceCode, seen));
}

function isDocumentTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  if (target.path.length > 0) {
    const prop = target.path[target.path.length - 1];
    const parent: Target = { node: target.node, path: target.path.slice(0, -1) };
    return prop === "document" && isWindowTarget(parent, sourceCode, seen);
  }
  const n = unwrapChain(target.node);
  if (n.type === "Identifier") {
    const variable = findVariable(n, sourceCode);
    if (n.name === "document" && (!variable || variable.defs.length === 0)) return true;
    if (!variable || seen.has(variable)) return false;
    const binding = singleBinding(variable);
    if (!binding) return false;
    return withVariable(seen, variable, () => isDocumentTarget(binding, sourceCode, seen));
  }
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (!prop) return false;
    return isDocumentTarget({ node: n.object as ESTree.Node, path: [prop] }, sourceCode, seen);
  }
  if (n.type === "LogicalExpression" && (n.operator === "??" || n.operator === "||")) {
    return (
      isDocumentTarget({ node: n.left as ESTree.Node, path: [] }, sourceCode, seen) ||
      isDocumentTarget({ node: n.right as ESTree.Node, path: [] }, sourceCode, seen)
    );
  }
  return false;
}

function isWindowTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  if (target.path.length > 0) {
    const prop = target.path[target.path.length - 1];
    const parent: Target = { node: target.node, path: target.path.slice(0, -1) };
    if (WINDOW_SELF_MEMBERS.has(prop)) return isWindowTarget(parent, sourceCode, seen);
    if (prop === "defaultView") return isDocumentTarget(parent, sourceCode, seen);
    return false;
  }
  const n = unwrapChain(target.node);
  if (n.type === "Identifier") {
    const variable = findVariable(n, sourceCode);
    if (WINDOW_GLOBALS.has(n.name) && (!variable || variable.defs.length === 0)) return true;
    if (!variable || seen.has(variable)) return false;
    const binding = singleBinding(variable);
    if (!binding) return false;
    return withVariable(seen, variable, () => isWindowTarget(binding, sourceCode, seen));
  }
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (!prop) return false;
    return isWindowTarget({ node: n.object as ESTree.Node, path: [prop] }, sourceCode, seen);
  }
  if (n.type === "LogicalExpression" && (n.operator === "??" || n.operator === "||")) {
    return (
      isWindowTarget({ node: n.left as ESTree.Node, path: [] }, sourceCode, seen) ||
      isWindowTarget({ node: n.right as ESTree.Node, path: [] }, sourceCode, seen)
    );
  }
  return false;
}

function isNavigatorTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): boolean {
  if (target.path.length > 0) {
    const prop = target.path[target.path.length - 1];
    const parent: Target = { node: target.node, path: target.path.slice(0, -1) };
    return prop === "navigator" && isWindowTarget(parent, sourceCode, seen);
  }
  const n = unwrapChain(target.node);
  if (n.type === "Identifier") {
    const variable = findVariable(n, sourceCode);
    if (n.name === "navigator" && (!variable || variable.defs.length === 0)) return true;
    if (!variable || seen.has(variable)) return false;
    const binding = singleBinding(variable);
    if (!binding) return false;
    return withVariable(seen, variable, () => isNavigatorTarget(binding, sourceCode, seen));
  }
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (!prop) return false;
    return isNavigatorTarget({ node: n.object as ESTree.Node, path: [prop] }, sourceCode, seen);
  }
  if (n.type === "LogicalExpression" && (n.operator === "??" || n.operator === "||")) {
    return (
      isNavigatorTarget({ node: n.left as ESTree.Node, path: [] }, sourceCode, seen) ||
      isNavigatorTarget({ node: n.right as ESTree.Node, path: [] }, sourceCode, seen)
    );
  }
  return false;
}

function receiverKindTarget(target: Target, sourceCode: SourceCode, seen: Set<Scope.Variable>): ReceiverKind | undefined {
  if (target.path.length > 0) {
    const prop = target.path[target.path.length - 1];
    const parent: Target = { node: target.node, path: target.path.slice(0, -1) };
    if (
      prop === "modelContext" &&
      (isDocumentTarget(parent, sourceCode, seen) || isNavigatorTarget(parent, sourceCode, seen) || isContentDocumentTarget(parent, sourceCode, seen))
    ) {
      return "modelContext";
    }
    if (prop === "toolManager" && isWindowTarget(parent, sourceCode, seen)) return "toolManager";
    return undefined;
  }
  const n = unwrapChain(target.node);
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (!prop) return undefined;
    return receiverKindTarget({ node: n.object as ESTree.Node, path: [prop] }, sourceCode, seen);
  }
  if (n.type === "LogicalExpression" && (n.operator === "??" || n.operator === "||")) {
    const left = receiverKindTarget({ node: n.left as ESTree.Node, path: [] }, sourceCode, seen);
    const right = receiverKindTarget({ node: n.right as ESTree.Node, path: [] }, sourceCode, seen);
    if (left && right && left !== right) return "modelContext";
    return left ?? right;
  }
  if (n.type !== "Identifier") return undefined;
  const variable = findVariable(n, sourceCode);
  if (!variable || seen.has(variable)) return undefined;
  const binding = singleBinding(variable);
  if (!binding) return undefined;
  return withVariable(seen, variable, () => receiverKindTarget(binding, sourceCode, seen));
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
