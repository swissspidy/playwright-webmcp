/**
 * Identifies WebMCP receivers (`window.toolManager`, `x.modelContext`, and the
 * removed `navigator.modelContext`) and follows single-definition, never
 * reassigned bindings in the same file. Kept separate from `rule.ts` and
 * `discover.ts` so both can share it without circular imports.
 */
import type { Scope } from "eslint";
import type * as ESTree from "estree";
import { memberName, unwrap } from "./extract.js";
import { findVariable, type SourceCode } from "./scope.js";

export type ReceiverKind = "toolManager" | "modelContext";

const WINDOW_GLOBALS = new Set(["window", "globalThis", "self"]);
const WINDOW_SELF_MEMBERS = new Set(["parent", "top", "opener"]);

export function unwrapChain(node: ESTree.Node): ESTree.Node {
  let current = unwrap(node);
  while (current.type === "ChainExpression") current = unwrap(current.expression as ESTree.Node);
  return current;
}

/**
 * The initialiser of a `const` (or never-reassigned `let`/`var`) binding.
 * Unlike the plugin's value resolver, assigning a property such as
 * `mc.ontoolchange = f` does not stop following `mc`: it does not change what
 * object the binding holds.
 */
function singleBindingInit(variable: Scope.Variable | undefined): ESTree.Node | undefined {
  if (variable?.defs.length !== 1) return undefined;
  const def = variable.defs[0];
  if (def.type !== "Variable" || def.node.type !== "VariableDeclarator" || !def.node.init || def.node.id.type !== "Identifier") return undefined;
  if (variable.references.some((ref) => ref.isWrite() && !ref.init)) return undefined;
  return def.node.init as ESTree.Node;
}

function isDocumentReceiver(node: ESTree.Node, sourceCode: SourceCode, seen = new Set<string>()): boolean {
  const n = unwrapChain(node);
  if (n.type === "Identifier") {
    if (seen.has(n.name)) return false;
    const variable = findVariable(n, sourceCode);
    if (n.name === "document" && (!variable || variable.defs.length === 0)) return true;
    const init = singleBindingInit(variable);
    if (!init) return false;
    seen.add(n.name);
    return isDocumentReceiver(init, sourceCode, seen);
  }
  if (n.type === "MemberExpression") {
    return memberName(n) === "document" && isWindowReceiver(n.object as ESTree.Node, sourceCode, seen);
  }
  return false;
}

export function isWindowReceiver(node: ESTree.Node, sourceCode: SourceCode, seen = new Set<string>()): boolean {
  const n = unwrapChain(node);
  if (n.type === "Identifier") {
    if (seen.has(n.name)) return false;
    const variable = findVariable(n, sourceCode);
    if (WINDOW_GLOBALS.has(n.name) && (!variable || variable.defs.length === 0)) return true;
    const init = singleBindingInit(variable);
    if (!init) return false;
    seen.add(n.name);
    return isWindowReceiver(init, sourceCode, seen);
  }
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (prop !== undefined && WINDOW_SELF_MEMBERS.has(prop)) return isWindowReceiver(n.object as ESTree.Node, sourceCode, seen);
    if (prop === "defaultView") return isDocumentReceiver(n.object as ESTree.Node, sourceCode, seen);
  }
  return false;
}

/** Identifies the global `navigator` (or `window.navigator` equivalents) and non-reassigned aliases of it. */
export function isNavigatorReceiver(node: ESTree.Node, sourceCode: SourceCode, seen = new Set<string>()): boolean {
  const n = unwrapChain(node);
  if (n.type === "Identifier") {
    if (seen.has(n.name)) return false;
    const variable = findVariable(n, sourceCode);
    if (n.name === "navigator" && (!variable || variable.defs.length === 0)) return true;
    const init = singleBindingInit(variable);
    if (!init) return false;
    seen.add(n.name);
    return isNavigatorReceiver(init, sourceCode, seen);
  }
  if (n.type === "MemberExpression") {
    return memberName(n) === "navigator" && isWindowReceiver(n.object as ESTree.Node, sourceCode, seen);
  }
  return false;
}

/**
 * Identifies `window.toolManager` (or `globalThis`/`self`/frame-window equivalents)
 * or `x.modelContext`, and any non-reassigned binding initialised with it in this file.
 */
export function receiverKind(node: ESTree.Node, sourceCode: SourceCode, seen = new Set<string>()): ReceiverKind | undefined {
  const n = unwrapChain(node);
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (prop === "modelContext") return "modelContext";
    if (prop === "toolManager" && isWindowReceiver(n.object as ESTree.Node, sourceCode)) return "toolManager";
    return undefined;
  }
  if (n.type !== "Identifier" || seen.has(n.name)) return undefined;
  const init = singleBindingInit(findVariable(n, sourceCode));
  if (!init) return undefined;
  seen.add(n.name);
  return receiverKind(init, sourceCode, seen);
}
