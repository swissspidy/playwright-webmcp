/**
 * Rules about how the API is called rather than what a tool declares. They
 * have no `webmcp-lint` counterpart because what they catch never survives to
 * runtime: a listener for an event nothing fires simply never runs, a removed
 * API fails at the call site, and flat properties on a `ToolManagerTool` are
 * silently dropped by WebIDL.
 */
import type { Rule as ESLintRule } from "eslint";
import type * as ESTree from "estree";
import { initialisesMutatedBinding, typedAsToolManagerTool } from "./discover.js";
import { ruleDocsUrl } from "./docs-url.js";
import { NL_FIELDS, findProperty, isUndefinedExpr, memberName, naturalLanguageObject, propertyKey, staticValue, unwrap } from "./extract.js";
import { WINDOW_SELF_MEMBERS, isDocumentReceiver, isNavigatorReceiver, isWindowReceiver, receiverKind, unwrapChain, type ReceiverKind } from "./receiver.js";
import { makeResolver } from "./rule.js";
import { toolObjectsEnabled } from "./settings.js";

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
      url: ruleDocsUrl("valid-event-name"),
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

const LEGACY_METHODS = new Set(["provideContext", "clearContext", "unregisterTool"]);

type DestructureRole = "window" | "navigator" | "document" | ReceiverKind;

export const noLegacyApi: ESLintRule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "Flags WebMCP APIs removed from the specification: navigator.modelContext (moved to document.modelContext) and provideContext(), clearContext() and unregisterTool() (replaced by registerTool(tool, { signal })).",
      url: ruleDocsUrl("no-legacy-api"),
    },
    schema: [],
    messages: {
      navigatorModelContext: "navigator.modelContext was removed from WebMCP; use document.modelContext (or window.toolManager to register tools).",
      provideContext: "provideContext() was removed from WebMCP; register tools with registerTool(tool, { signal }) and abort the signal to remove them.",
      clearContext: "clearContext() was removed from WebMCP; pass a shared AbortSignal to registerTool(tool, { signal }) and abort it to remove those tools.",
      unregisterTool: "unregisterTool() was removed from WebMCP; pass an AbortSignal to registerTool(tool, { signal }) and abort it to unregister the tool.",
    },
  },
  create(context) {
    const resolve = makeResolver(context.sourceCode);
    const checkPattern = (pattern: ESTree.ObjectPattern, role: DestructureRole) => {
      for (const prop of pattern.properties) {
        if (prop.type !== "Property") continue;
        const key = propertyKey(prop as unknown as ESTree.Property, resolve);
        if (!key) continue;
        const val = prop.value.type === "AssignmentPattern" ? prop.value.left : prop.value;
        if (role === "navigator") {
          if (key === "modelContext") {
            context.report({ node: prop.key as ESLintRule.Node, messageId: "navigatorModelContext" });
            if (val.type === "ObjectPattern") checkPattern(val, "modelContext");
          }
        } else if (role === "window") {
          if (key === "navigator" && val.type === "ObjectPattern") checkPattern(val, "navigator");
          else if (key === "document" && val.type === "ObjectPattern") checkPattern(val, "document");
          else if (key === "toolManager" && val.type === "ObjectPattern") checkPattern(val, "toolManager");
          else if (WINDOW_SELF_MEMBERS.has(key) && val.type === "ObjectPattern") checkPattern(val, "window");
        } else if (role === "document") {
          if (key === "modelContext" && val.type === "ObjectPattern") checkPattern(val, "modelContext");
          else if (key === "defaultView" && val.type === "ObjectPattern") checkPattern(val, "window");
        } else if (LEGACY_METHODS.has(key)) {
          context.report({ node: prop.key as ESLintRule.Node, messageId: key });
        }
      }
    };
    const checkDestructure = (pattern: ESTree.ObjectPattern, source: ESTree.Node) => {
      if (isNavigatorReceiver(source, context.sourceCode)) checkPattern(pattern, "navigator");
      else if (isWindowReceiver(source, context.sourceCode)) checkPattern(pattern, "window");
      else if (isDocumentReceiver(source, context.sourceCode)) checkPattern(pattern, "document");
      else {
        const kind = receiverKind(source, context.sourceCode);
        if (kind) checkPattern(pattern, kind);
      }
    };
    return {
      MemberExpression(node) {
        const member = node as ESTree.MemberExpression;
        const prop = memberName(member, resolve);
        if (!prop) return;
        if (prop === "modelContext" && isNavigatorReceiver(member.object as ESTree.Node, context.sourceCode)) {
          context.report({ node: member.property as ESLintRule.Node, messageId: "navigatorModelContext" });
          return;
        }
        if (LEGACY_METHODS.has(prop) && receiverKind(member.object as ESTree.Node, context.sourceCode)) {
          context.report({ node: member.property as ESLintRule.Node, messageId: prop });
        }
      },
      BinaryExpression(node) {
        const bin = node as ESTree.BinaryExpression;
        if (bin.operator !== "in" || bin.left.type === "PrivateIdentifier") return;
        const key = staticValue(bin.left as ESTree.Node, resolve);
        if (typeof key !== "string") return;
        if (key === "modelContext" && isNavigatorReceiver(bin.right as ESTree.Node, context.sourceCode)) {
          context.report({ node: bin as ESLintRule.Node, messageId: "navigatorModelContext" });
          return;
        }
        if (LEGACY_METHODS.has(key) && receiverKind(bin.right as ESTree.Node, context.sourceCode)) {
          context.report({ node: bin as ESLintRule.Node, messageId: key });
        }
      },
      VariableDeclarator(node) {
        const decl = node as ESTree.VariableDeclarator;
        if (!decl.init || decl.id.type !== "ObjectPattern") return;
        checkDestructure(decl.id, decl.init as ESTree.Node);
      },
      AssignmentExpression(node) {
        const assign = node as ESTree.AssignmentExpression;
        if (assign.operator !== "=" || assign.left.type !== "ObjectPattern") return;
        checkDestructure(assign.left, assign.right as ESTree.Node);
      },
    } as ESLintRule.RuleListener;
  },
};

export const noFlatToolProperties: ESLintRule.RuleModule = {
  meta: {
    type: "problem",
    docs: {
      description:
        "ToolManagerTool nests title, description, inputSchema, outputSchema and annotations under naturalLanguageProperties; top-level copies are silently ignored by WebIDL.",
      url: ruleDocsUrl("no-flat-tool-properties"),
    },
    schema: [],
    messages: {
      flatWithoutNlp:
        'ToolManagerTool ignores top-level "{{field}}"; move it into naturalLanguageProperties, or this tool is registered as document-to-document only.',
      flatWithNlp: 'ToolManagerTool ignores top-level "{{field}}"; move it into naturalLanguageProperties.',
    },
  },
  create(context) {
    const resolve = makeResolver(context.sourceCode);
    const shaped = toolObjectsEnabled(context.settings);
    const checked = new Set<ESTree.ObjectExpression>();
    const check = (obj: ESTree.ObjectExpression) => {
      if (checked.has(obj)) return;
      checked.add(obj);
      const hasSpread = obj.properties.some((p) => p.type === "SpreadElement");
      const hasNlp = hasSpread || naturalLanguageObject(obj, resolve) !== undefined;
      for (const field of NL_FIELDS) {
        const prop = findProperty(obj, field);
        if (!prop) continue;
        if (!prop.method && prop.kind === "init" && isUndefinedExpr(prop.value as ESTree.Node, resolve)) continue;
        context.report({
          node: prop.key as ESLintRule.Node,
          messageId: hasNlp ? "flatWithNlp" : "flatWithoutNlp",
          data: { field },
        });
      }
    };
    return {
      CallExpression(node) {
        const call = node as ESTree.CallExpression;
        const callee = unwrapChain(call.callee as ESTree.Node);
        if (callee.type !== "MemberExpression" || memberName(callee) !== "registerTool") return;
        if (receiverKind(callee.object as ESTree.Node, context.sourceCode) !== "toolManager") return;
        const first = call.arguments[0];
        if (!first || first.type === "SpreadElement") return;
        const target = unwrap(resolve(first as ESTree.Node));
        if (target.type === "ObjectExpression") check(target);
      },
      ObjectExpression(node) {
        if (!shaped) return;
        const obj = node as ESTree.ObjectExpression;
        if (typedAsToolManagerTool(obj) && !initialisesMutatedBinding(obj, context.sourceCode)) check(obj);
      },
    } as ESLintRule.RuleListener;
  },
};
