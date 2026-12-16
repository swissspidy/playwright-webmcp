/**
 * A rule about how the API is called rather than what a tool declares. It
 * has no `webmcp-lint` counterpart because what it catches never survives to
 * runtime: a listener for an event nothing fires simply never runs.
 */
import type { Rule as ESLintRule } from "eslint";
import type * as ESTree from "estree";
import { memberName, staticValue, unwrap } from "./extract.js";
import { makeResolver } from "./rule.js";
import { findVariable, type SourceCode } from "./scope.js";
import { ruleDocsUrl } from "./docs-url.js";

const DOCS = ruleDocsUrl("valid-event-name");

function unwrapChain(node: ESTree.Node): ESTree.Node {
  let current = unwrap(node);
  while (current.type === "ChainExpression") current = unwrap(current.expression as ESTree.Node);
  return current;
}

type ReceiverKind = "toolManager" | "modelContext";

const WINDOW_GLOBALS = new Set(["window", "globalThis", "self"]);
const WINDOW_SELF_MEMBERS = new Set(["parent", "top", "opener"]);

function isDocumentReceiver(node: ESTree.Node, sourceCode: SourceCode, seen = new Set<string>()): boolean {
  const n = unwrapChain(node);
  if (n.type === "Identifier") {
    if (n.name === "document") return true;
    if (seen.has(n.name)) return false;
    const variable = findVariable(n, sourceCode);
    if (variable?.defs.length !== 1) return false;
    const def = variable.defs[0];
    if (def.type !== "Variable" || def.node.type !== "VariableDeclarator" || !def.node.init || def.node.id.type !== "Identifier") return false;
    if (variable.references.some((ref) => ref.isWrite() && !ref.init)) return false;
    seen.add(n.name);
    return isDocumentReceiver(def.node.init as ESTree.Node, sourceCode, seen);
  }
  if (n.type === "MemberExpression") {
    return memberName(n) === "document" && isWindowReceiver(n.object as ESTree.Node, sourceCode, seen);
  }
  return false;
}

function isWindowReceiver(node: ESTree.Node, sourceCode: SourceCode, seen = new Set<string>()): boolean {
  const n = unwrapChain(node);
  if (n.type === "Identifier") {
    if (WINDOW_GLOBALS.has(n.name)) return true;
    if (seen.has(n.name)) return false;
    const variable = findVariable(n, sourceCode);
    if (variable?.defs.length !== 1) return false;
    const def = variable.defs[0];
    if (def.type !== "Variable" || def.node.type !== "VariableDeclarator" || !def.node.init || def.node.id.type !== "Identifier") return false;
    if (variable.references.some((ref) => ref.isWrite() && !ref.init)) return false;
    seen.add(n.name);
    return isWindowReceiver(def.node.init as ESTree.Node, sourceCode, seen);
  }
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (prop !== undefined && WINDOW_SELF_MEMBERS.has(prop)) return isWindowReceiver(n.object as ESTree.Node, sourceCode, seen);
    if (prop === "defaultView") return isDocumentReceiver(n.object as ESTree.Node, sourceCode, seen);
  }
  return false;
}

/**
 * Identifies `window.toolManager` (or `globalThis`/`self`/frame-window equivalents)
 * or `x.modelContext`, and any `const` (or never reassigned `let`) initialised
 * with it in this file. Unlike the plugin's value resolver this does not treat
 * `mc.ontoolchange = f` as a reason to stop following `mc`: a property written on
 * the object does not change what the binding holds.
 */
function receiverKind(node: ESTree.Node, sourceCode: SourceCode, seen = new Set<string>()): ReceiverKind | undefined {
  const n = unwrapChain(node);
  if (n.type === "MemberExpression") {
    const prop = memberName(n);
    if (prop === "modelContext") return "modelContext";
    if (prop === "toolManager" && isWindowReceiver(n.object as ESTree.Node, sourceCode)) return "toolManager";
    return undefined;
  }
  if (n.type !== "Identifier" || seen.has(n.name)) return undefined;
  const variable = findVariable(n, sourceCode);
  if (variable?.defs.length !== 1) return undefined;
  const def = variable.defs[0];
  if (def.type !== "Variable" || def.node.type !== "VariableDeclarator" || !def.node.init || def.node.id.type !== "Identifier") return undefined;
  if (variable.references.some((ref) => ref.isWrite() && !ref.init)) return undefined;
  seen.add(n.name);
  return receiverKind(def.node.init as ESTree.Node, sourceCode, seen);
}

const EVENTS: Record<ReceiverKind, { target: string; names: readonly string[] }> = {
  toolManager: { target: "ToolManager", names: ["toolactivated", "toolcancel"] },
  modelContext: { target: "ModelContext", names: ["toolchange", "toolactivated", "toolcancel"] },
};

export const validEventName: ESLintRule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "ToolManager fires toolactivated and toolcancel (ModelContext also fires toolchange); a listener on window.toolManager or document.modelContext for any other tool* event never runs.",
      url: DOCS,
    },
    schema: [],
    messages: { unknown: 'No "{{name}}" event is fired; {{target}} fires {{events}}.' },
  },
  create(context) {
    const resolve = makeResolver(context.sourceCode);
    const check = (kind: ReceiverKind, node: ESTree.Node, name: string) => {
      const spec = EVENTS[kind];
      if (!/^tool/i.test(name) || spec.names.includes(name)) return;
      context.report({ node: node as ESLintRule.Node, messageId: "unknown", data: { name, target: spec.target, events: spec.names.join(", ") } });
    };
    // Only a receiver known to be ToolManager or ModelContext: any element may fire its own tool* events.
    return {
      CallExpression(node) {
        const callee = unwrapChain((node as ESTree.CallExpression).callee as ESTree.Node);
        if (callee.type !== "MemberExpression") return;
        const method = memberName(callee);
        if (method !== "addEventListener" && method !== "removeEventListener") return;
        const kind = receiverKind(callee.object as ESTree.Node, context.sourceCode);
        if (!kind) return;
        const first = (node as ESTree.CallExpression).arguments[0];
        if (!first || first.type === "SpreadElement") return;
        const name = staticValue(first as ESTree.Node, resolve);
        if (typeof name === "string") check(kind, first as ESTree.Node, name);
      },
      AssignmentExpression(node) {
        const left = unwrapChain((node as ESTree.AssignmentExpression).left as ESTree.Node);
        if (left.type !== "MemberExpression") return;
        const kind = receiverKind(left.object as ESTree.Node, context.sourceCode);
        if (!kind) return;
        const name = memberName(left);
        if (name && /^ontool/i.test(name)) check(kind, left.property as ESTree.Node, name.slice(2));
      },
    } as ESLintRule.RuleListener;
  },
};
