/**
 * Which object literals in a file are tool definitions. Two ways in:
 *
 * - Passed to a definition site (`registerTool()`, `useWebMCP()`, the calls
 *   named in settings), directly or through a `const`.
 * - Shaped like one anywhere else: a literal string `name`, an `execute` and an
 *   `inputSchema` or `naturalLanguageProperties`, or any object typed as
 *   `ModelContextTool` or `ToolManagerTool`. This is how a tool reads when it
 *   is defined in one module and registered in another:
 *
 *     export const searchFlightsTool = { name: "searchFlights", inputSchema: {...}, execute };
 *
 *   `name`, `description` and `execute` alone also describe CLI commands and
 *   chat commands, so `inputSchema`, `naturalLanguageProperties` (or the type)
 *   is what tips it. Projects whose own objects match can turn this off with
 *   `settings.webmcp.toolObjects: false`.
 *
 * Each literal is handed over once, whichever way it was found.
 */
import type { Rule as ESLintRule } from "eslint";
import type * as ESTree from "estree";
import { TS_WRAPPERS, findProperty, memberName, staticValue, toolObjectsFromCall, unwrap, type Resolver, type ToolObject } from "./extract.js";
import { receiverKind, unwrapChain } from "./receiver.js";
import { definitionSites, toolObjectsEnabled } from "./settings.js";

type WithParent = ESTree.Node & { parent?: WithParent };

/**
 * Whether a reference to a binding is the target of an in-place mutation:
 * `tool.name = x`, `tool.inputSchema.properties.q = x`, `delete tool.x`,
 * `tool.count++`, or `Object.assign(tool, ...)`.
 */
export function mutates(identifier: ESTree.Node): boolean {
  let node = identifier as WithParent;
  let parent = node.parent;
  let accessedMember = false;
  while (parent) {
    if (parent.type === "MemberExpression" && parent.object === node) {
      accessedMember = true;
      node = parent;
      parent = node.parent;
    } else if (TS_WRAPPERS.has(parent.type)) {
      node = parent;
      parent = node.parent;
    } else {
      break;
    }
  }
  if (!parent) return false;
  if (!accessedMember) {
    // `Object.assign(tool, ...)` with the binding as the target.
    if (parent.type !== "CallExpression" || parent.arguments[0] !== node) return false;
    const callee = unwrap(parent.callee as ESTree.Node);
    return (
      callee.type === "MemberExpression" &&
      callee.object.type === "Identifier" &&
      callee.object.name === "Object" &&
      callee.property.type === "Identifier" &&
      callee.property.name === "assign"
    );
  }
  if (parent.type === "AssignmentExpression" || parent.type === "AssignmentPattern") return parent.left === node;
  if (parent.type === "UpdateExpression") return true;
  if (parent.type === "UnaryExpression") return parent.operator === "delete";
  if (parent.type === "ForInStatement" || parent.type === "ForOfStatement") return parent.left === node;
  // A destructuring target: `[tool.x] = arr`, `({ y: tool.x } = obj)` (not computed key `{ [tool.k]: v } = obj`).
  if (parent.type === "ArrayPattern" || parent.type === "RestElement") return true;
  if (parent.type === "Property") return parent.value === node && parent.parent?.type === "ObjectPattern";
  return false;
}

type ToolTypeName = "ModelContextTool" | "ToolManagerTool";
const TOOL_TYPES = new Set<string>(["ModelContextTool", "ToolManagerTool"]);

/** The name of a TypeScript type reference, `ModelContextTool`, `ToolManagerTool`, or `WebMCP.*`. */
function typeName(annotation: unknown): string | undefined {
  const t = annotation as { type?: string; typeName?: { type: string; name?: string; right?: { name?: string } } } | undefined;
  if (t?.type !== "TSTypeReference" || !t.typeName) return undefined;
  return t.typeName.type === "TSQualifiedName" ? t.typeName.right?.name : t.typeName.name;
}

/**
 * The outermost WebMCP tool type when the literal is written as a `ModelContextTool` or
 * `ToolManagerTool`: `x satisfies T`, `x as T`, or `const x: T = ...`, through any other
 * wrappers on the way (`{...} as const satisfies T`, `const x: T = {...} as const`).
 */
function toolTypeOf(obj: ESTree.ObjectExpression): ToolTypeName | undefined {
  type Wrapper = WithParent & { typeAnnotation?: unknown; init?: unknown; id?: { typeAnnotation?: { typeAnnotation?: unknown } } };
  let matched: ToolTypeName | undefined;
  let node = obj as WithParent;
  let parent = node.parent as Wrapper | undefined;
  while (parent && TS_WRAPPERS.has(parent.type)) {
    const name = typeName(parent.typeAnnotation);
    if (name && TOOL_TYPES.has(name)) matched = name as ToolTypeName;
    node = parent;
    parent = node.parent as Wrapper | undefined;
  }
  if (parent?.type === "VariableDeclarator" && parent.init === node) {
    const name = typeName(parent.id?.typeAnnotation?.typeAnnotation);
    if (name && TOOL_TYPES.has(name)) matched = name as ToolTypeName;
  }
  return matched;
}

function typedAsTool(obj: ESTree.ObjectExpression): boolean {
  return toolTypeOf(obj) !== undefined;
}

/** True when the literal is explicitly typed as `ToolManagerTool` (`satisfies`, `as`, or a variable annotation). */
export function typedAsToolManagerTool(obj: ESTree.ObjectExpression): boolean {
  return toolTypeOf(obj) === "ToolManagerTool";
}

/**
 * A literal typed `ModelContextTool` or `ToolManagerTool` is a tool whatever its name holds (a
 * computed name is what no-interpolated-text is for). Otherwise it takes a
 * literal `name`, an `execute`, and an `inputSchema` or `naturalLanguageProperties`.
 */
export function isToolShaped(obj: ESTree.ObjectExpression, resolve: Resolver): boolean {
  if (typedAsTool(obj)) return true;
  const name = findProperty(obj, "name");
  if (!name || typeof staticValue(name.value as ESTree.Node, resolve) !== "string") return false;
  return !!findProperty(obj, "execute") && (!!findProperty(obj, "inputSchema") || !!findProperty(obj, "naturalLanguageProperties"));
}

/**
 * True when the literal initialises a binding that is later reassigned or changed in place
 * (`tool = ...`, `tool.description = ...`, `Object.assign(tool, ...)`). What it holds when
 * registered is not what the literal says, so it is left alone, as when a definition site is
 * handed such a binding.
 */
export function initialisesMutatedBinding(obj: ESTree.ObjectExpression, sourceCode: ESLintRule.RuleContext["sourceCode"]): boolean {
  let node = obj as WithParent;
  while (node.parent && TS_WRAPPERS.has(node.parent.type)) node = node.parent;
  const declarator = node.parent;
  if (declarator?.type !== "VariableDeclarator" || declarator.init !== node || declarator.id.type !== "Identifier") return false;
  try {
    return sourceCode
      .getDeclaredVariables(declarator)
      .some((variable) => variable.references.some((ref) => (ref.isWrite() && !ref.init) || mutates(ref.identifier as ESTree.Node)));
  } catch {
    return false;
  }
}

interface DiscoveryState {
  registrations: Map<ESTree.ObjectExpression, ToolObject[]>;
  candidates: ESTree.ObjectExpression[];
  resolved?: Array<{ tool: ToolObject; repeat: boolean }>;
}

const discoveryCaches = new WeakMap<object, Map<unknown, DiscoveryState>>();

function getDiscoveryState(sourceCode: ESLintRule.RuleContext["sourceCode"], settings: unknown): { state: DiscoveryState; isCollector: boolean } {
  let bySettings = discoveryCaches.get(sourceCode);
  if (!bySettings) discoveryCaches.set(sourceCode, (bySettings = new Map()));
  let state = bySettings.get(settings);
  if (state) return { state, isCollector: false };
  state = { registrations: new Map(), candidates: [] };
  bySettings.set(settings, state);
  return { state, isCollector: true };
}

function finalizeDiscovery(
  state: DiscoveryState,
  resolve: Resolver,
  sourceCode: ESLintRule.RuleContext["sourceCode"],
): Array<{ tool: ToolObject; repeat: boolean }> {
  if (state.resolved) return state.resolved;
  const resolved: Array<{ tool: ToolObject; repeat: boolean }> = [];
  const seen = new Set<ESTree.ObjectExpression>();
  for (const [obj, list] of state.registrations) {
    // A field is the framework's only when every site that registers the literal fills it in:
    // `form(model, { experimentalWebMcpTool: t })` and `registerTool(t)` still owe a title.
    const derived = list.map((t) => t.derived ?? []).reduce((a, b) => a.filter((f) => b.includes(f)));
    // Likewise, a literal registered on both toolManager and modelContext still gets modelContext checks;
    // no-flat-tool-properties flags the toolManager call separately.
    const toolManager = list.every((t) => t.toolManager === true);
    const withShared = (t: ToolObject): ToolObject => {
      const { derived: _ignored, toolManager: _tm, ...rest } = t;
      return { ...rest, ...(derived.length ? { derived } : {}), ...(toolManager ? { toolManager: true } : {}) };
    };
    seen.add(obj);
    resolved.push({ tool: withShared(list[0]), repeat: false });
    for (const t of list.slice(1)) if (t.exposedTo.node) resolved.push({ tool: withShared(t), repeat: true });
  }
  for (const obj of state.candidates) {
    if (seen.has(obj) || !isToolShaped(obj, resolve) || initialisesMutatedBinding(obj, sourceCode)) continue;
    seen.add(obj);
    const isTm = typedAsToolManagerTool(obj) || !!findProperty(obj, "naturalLanguageProperties");
    const tool: ToolObject = isTm ? { node: obj, exposedTo: { value: undefined }, toolManager: true } : { node: obj, exposedTo: { value: undefined } };
    resolved.push({ tool, repeat: false });
  }
  state.resolved = resolved;
  return resolved;
}

/**
 * Listener entries that call `onTool` once for every tool definition literal
 * in the file. Merge them into a rule's own listener.
 *
 * A literal registered again, with options of its own, comes back with
 * `repeat` set when `repeats` is on: its definition was already judged, but
 * that call's `exposedTo` was not.
 *
 * Discovery work is shared across all rules inspecting the same file and
 * settings, so CallExpression/ObjectExpression traversal runs once per file.
 */
export function discoverTools(
  context: ESLintRule.RuleContext,
  resolve: Resolver,
  onTool: (tool: ToolObject, repeat: boolean) => void,
  { repeats = false }: { repeats?: boolean } = {},
): Pick<ESLintRule.RuleListener, "CallExpression" | "ObjectExpression" | "Program:exit"> {
  const { state, isCollector } = getDiscoveryState(context.sourceCode, context.settings);
  const exitListener = () => {
    for (const entry of finalizeDiscovery(state, resolve, context.sourceCode)) {
      if (entry.repeat && !repeats) continue;
      onTool(entry.tool, entry.repeat);
    }
  };
  if (!isCollector) return { "Program:exit": exitListener };

  const sites = definitionSites(context.settings);
  const shaped = toolObjectsEnabled(context.settings);
  return {
    CallExpression(node) {
      const call = node as ESTree.CallExpression;
      const found = toolObjectsFromCall(call, sites, resolve);
      if (!found.length) return;
      const callee = unwrapChain(call.callee as ESTree.Node);
      const kind =
        callee.type === "MemberExpression" && memberName(callee) === "registerTool"
          ? receiverKind(callee.object as ESTree.Node, context.sourceCode)
          : undefined;
      const isTmCall = kind === "toolManager";
      for (const item of found) {
        const isTm = isTmCall || (typedAsToolManagerTool(item.node) && kind !== "modelContext");
        const tool = isTm ? { ...item, toolManager: true } : item;
        const list = state.registrations.get(tool.node);
        if (list) list.push(tool);
        else state.registrations.set(tool.node, [tool]);
      }
    },
    ObjectExpression(node) {
      if (shaped) state.candidates.push(node as ESTree.ObjectExpression);
    },
    // A literal defined above the call that registers it is only known to be a
    // definition site's argument once that call has been visited.
    "Program:exit": exitListener,
  };
}
