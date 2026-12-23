/**
 * A rule about what a consequential tool's `execute` does with the call's
 * abort signal. The browser passes `execute` a second argument whose `signal`
 * aborts when the browser or the agent cancels the call, and tells the agent
 * the call was canceled; the code keeps running unless it checks. A tool that
 * waits and then does something it cannot take back should read the signal
 * first. What `execute` does with its arguments is not part of the
 * declaration, so this lives in the plugin only.
 *
 * It flags an `execute` that waits (is async, awaits, chains `.then()`, or
 * hands its work to another call by returning it) and never uses its second
 * parameter. Any use counts, including passing it to a helper; a tool whose
 * `execute` is not a function written in this file is left alone.
 */
import type { Rule as ESLintRule, Scope } from "eslint";
import type * as ESTree from "estree";
import { memberName } from "./extract.js";
import { discoverTools } from "./discover.js";
import { makeResolver } from "./rule.js";
import { ruleDocsUrl } from "./docs-url.js";
import { children, resolveExecuteTool, type AnyFunction } from "./navigation.js";
import { unwrapChain } from "./receiver.js";
import type { SourceCode } from "./scope.js";

type Node = ESTree.Node;

const DOCS = ruleDocsUrl("consequential-abort-signal");

/** Names a parameter pattern binds: `client`, `{ signal }`, `{ signal: s = x }`, `[a, ...b]`. */
function boundNames(pattern: ESTree.Pattern, out: string[] = []): string[] {
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern.name);
      break;
    case "ObjectPattern":
      for (const p of pattern.properties) boundNames(p.type === "RestElement" ? p.argument : p.value, out);
      break;
    case "ArrayPattern":
      for (const p of pattern.elements) if (p) boundNames(p, out);
      break;
    case "RestElement":
      boundNames(pattern.argument, out);
      break;
    case "AssignmentPattern":
      boundNames(pattern.left, out);
      break;
  }
  return out;
}

/** Locate the function scope belonging to `fn`. */
function functionScopeOf(fn: AnyFunction, sourceCode: SourceCode): Scope.Scope | undefined {
  let scope: Scope.Scope | null;
  try {
    scope = sourceCode.getScope(fn.body as ESLintRule.Node);
  } catch {
    return undefined;
  }
  while (scope && scope.block !== fn) scope = scope.upper;
  return scope ?? undefined;
}

/** Whether `fn` reads any of its own bound parameter variables (or its own `arguments` if non-arrow). */
function readsParametersOrArguments(fn: AnyFunction, names: Set<string>, sourceCode: SourceCode): boolean {
  const scope = functionScopeOf(fn, sourceCode);
  if (!scope) return false;
  for (const name of names) {
    if (scope.set.get(name)?.references.some((ref) => ref.isRead())) return true;
  }
  return fn.type !== "ArrowFunctionExpression" && Boolean(scope.set.get("arguments")?.references.some((ref) => ref.isRead()));
}

/** Whether an expression represents delegating async work (a call or `new Promise(...)`). */
function isWaitingReturn(node: Node): boolean {
  const expr = unwrapChain(node);
  if (expr.type === "CallExpression") return true;
  if (expr.type === "NewExpression") {
    const callee = unwrapChain(expr.callee as Node);
    return callee.type === "Identifier" && callee.name === "Promise";
  }
  return false;
}

/** Whether the function waits on something, so a cancel can arrive while it runs. */
function waits(fn: AnyFunction): boolean {
  if (fn.async) return true;
  const body = unwrapChain(fn.body as Node);
  // `(args) => placeOrder(args)` or `(args) => new Promise(...)`: the work, and its waiting, is in the expression.
  if (isWaitingReturn(body)) return true;
  const stack: Node[] = [body];
  while (stack.length) {
    const node = stack.pop()!;
    if (node.type === "AwaitExpression") return true;
    // `execute(args) { return placeOrder(args); }`, the block-bodied form of the arrow above.
    if (node.type === "ReturnStatement" && node.argument && isWaitingReturn(node.argument as Node)) return true;
    if (node.type === "CallExpression") {
      const callee = unwrapChain(node.callee as Node);
      if (callee.type === "MemberExpression" && memberName(callee) === "then") return true;
    }
    // A nested function's awaits are its own.
    if (node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" || node.type === "FunctionDeclaration") continue;
    stack.push(...children(node));
  }
  return false;
}

export const consequentialAbortSignal: ESLintRule.RuleModule = {
  meta: {
    type: "suggestion",
    docs: {
      description:
        "A tool that declares consequentialHint and waits in its execute should read the abort signal it is given; a canceled call keeps running otherwise, and its side effect happens after the agent was told it did not.",
      url: DOCS,
    },
    schema: [],
    messages: {
      unread:
        'Tool "{{name}}" declares consequentialHint, but its execute never reads the signal it is given, so a canceled call carries on. Take the second parameter and check client.signal before the side effect (client?.signal?.throwIfAborted()), or pass it on, e.g. to fetch().',
    },
  },
  create(context) {
    const resolve = makeResolver(context.sourceCode);
    return discoverTools(context, resolve, (found) => {
      const tool = resolveExecuteTool(found, resolve, context.sourceCode);
      if (!tool || tool.hints.consequential !== true || !waits(tool.fn)) return;
      // Strip TypeScript's leading `this` parameter, which is erased at runtime.
      const params = tool.fn.params[0]?.type === "Identifier" && tool.fn.params[0].name === "this" ? tool.fn.params.slice(1) : tool.fn.params;
      // `(...args)` keeps the second argument within reach as args[1].
      if (params[0]?.type === "RestElement") return;
      const names = new Set(params.slice(1).flatMap((p) => boundNames(p as ESTree.Pattern)));
      if (readsParametersOrArguments(tool.fn, names, context.sourceCode)) return;
      context.report({
        node: tool.execute as ESLintRule.Node,
        messageId: "unread",
        data: { name: tool.name },
      });
    });
  },
};
