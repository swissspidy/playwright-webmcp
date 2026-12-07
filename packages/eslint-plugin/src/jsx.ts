/**
 * Declarative tools written as JSX: `<form toolname="..." tooldescription="...">`
 * with named fields, as React and other JSX frameworks render them. The form
 * is turned into the same declarative snapshot the browser collector
 * produces, so the `declarative-*` rules judge it statically.
 */
import type * as ESTree from "estree";
import type { DeclarativeField, DeclarativeInfo, JsonSchema, ToolDefinitionLike } from "@swissspidy/webmcp-lint";
import { DYNAMIC, staticValue, unwrap, type Resolver } from "./extract.js";

// ESTree has no JSX node types; these are the parts read here (espree, @typescript-eslint and oxc agree on them).
export interface JSXIdentifierNode {
  type: "JSXIdentifier";
  name: string;
}
export interface JSXAttributeNode {
  type: "JSXAttribute";
  name: JSXIdentifierNode | { type: "JSXNamespacedName"; namespace: JSXIdentifierNode; name: JSXIdentifierNode };
  value: null | ESTree.Literal | { type: "JSXExpressionContainer"; expression: ESTree.Node | { type: "JSXEmptyExpression" } } | JSXElementNode;
}
export interface JSXOpeningElementNode {
  type: "JSXOpeningElement";
  name: JSXIdentifierNode | { type: string };
  attributes: Array<JSXAttributeNode | { type: "JSXSpreadAttribute"; argument?: ESTree.Node }>;
}
export interface JSXElementNode {
  type: "JSXElement";
  openingElement: JSXOpeningElementNode;
  children: unknown[];
}

export interface ExtractedForm {
  node: JSXElementNode;
  definition: ToolDefinitionLike;
  /** Opening elements of the fields, by field name, for locating findings. */
  fieldNodes: Map<string, JSXOpeningElementNode>;
  /**
   * What could not be read statically: "description" for a computed
   * `tooldescription`, and "/properties/<field>" for a field with a spread or
   * a computed `toolparamdescription`. Findings about these are not reported.
   */
  dynamic: Set<string>;
}

export function tagName(el: JSXElementNode): string | undefined {
  const name = el.openingElement.name;
  return name.type === "JSXIdentifier" ? (name as JSXIdentifierNode).name : undefined;
}

function attributeName(attr: JSXAttributeNode): string {
  return attr.name.type === "JSXIdentifier" ? attr.name.name.toLowerCase() : `${attr.name.namespace.name}:${attr.name.name.name}`.toLowerCase();
}

/** First JSXAttribute matching `name` (case-insensitive, preserving XML namespaces), or undefined. */
export function attributeNode(el: JSXOpeningElementNode, name: string): JSXAttributeNode | undefined {
  const target = name.toLowerCase();
  for (const attr of el.attributes) {
    if (attr.type === "JSXAttribute" && attributeName(attr) === target) return attr;
  }
  return undefined;
}

/** Attribute value as static data: `true` for a bare attribute, DYNAMIC when computed, undefined when absent. */
function attribute(el: JSXOpeningElementNode, name: string, resolve: Resolver): unknown {
  const attr = attributeNode(el, name);
  if (!attr) return undefined;
  if (attr.value === null) return true;
  if (attr.value.type === "Literal") return attr.value.value;
  if (attr.value.type === "JSXExpressionContainer") {
    const expression = attr.value.expression;
    if (expression.type === "JSXEmptyExpression") return undefined;
    return staticValue(expression as ESTree.Node, resolve);
  }
  return DYNAMIC;
}

/** Whether a boolean-ish attribute was written with a static value: bare, or any string. */
function isPresent(value: unknown): boolean {
  return value === true || typeof value === "string";
}

function hasSpread(el: JSXOpeningElementNode): boolean {
  return el.attributes.some((a) => a.type === "JSXSpreadAttribute");
}

/** Whether a spread comes after the last time the attribute is written (or it is not written) and may supply it. */
function spreadMaySet(el: JSXOpeningElementNode, name: string): boolean {
  const target = name.toLowerCase();
  let written = -1;
  el.attributes.forEach((a, i) => {
    if (a.type === "JSXAttribute" && attributeName(a) === target) written = i;
  });
  return el.attributes.some((a, i) => {
    if (a.type !== "JSXSpreadAttribute" || i <= written) return false;
    if (!a.argument) return true;
    // Only trust direct object literals; aliased objects may be mutated through another reference.
    const arg = unwrap(a.argument);
    if (arg.type !== "ObjectExpression") return true;
    for (const prop of arg.properties) {
      if (prop.type !== "Property" || prop.computed) return true;
      const key =
        prop.key.type === "Identifier" ? prop.key.name : prop.key.type === "Literal" && typeof prop.key.value === "string" ? prop.key.value : undefined;
      if (!key || key.toLowerCase() === target) return true;
    }
    return false;
  });
}

const CONDITIONAL_NODES = new Set(["ConditionalExpression", "LogicalExpression", "IfStatement", "SwitchStatement", "SwitchCase"]);

function* elementsWithContext(
  node: unknown,
  conditional = false,
  inComponent = false,
  seen = new Set<unknown>(),
): Generator<{ el: JSXElementNode; conditional: boolean; inComponent: boolean }> {
  if (!node || typeof node !== "object" || seen.has(node)) return;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) yield* elementsWithContext(item, conditional, inComponent, seen);
    return;
  }
  const record = node as Record<string, unknown>;
  if (record.type === "JSXElement") {
    const el = record as unknown as JSXElementNode;
    yield { el, conditional, inComponent };
    if (tagName(el) === "form") return;
    // Children of a custom component may be transformed or omitted at runtime.
    yield* elementsWithContext(el.children, conditional, inComponent || isComponentElement(el), seen);
    return;
  }
  const nextConditional = conditional || (typeof record.type === "string" && CONDITIONAL_NODES.has(record.type));
  for (const [key, value] of Object.entries(record)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (value && typeof value === "object") yield* elementsWithContext(value, nextConditional, inComponent, seen);
  }
}

/** JSX elements inside a node, in document order, not descending into nested forms. */
export function* elementsWithin(node: unknown, seen = new Set<unknown>()): Generator<JSXElementNode> {
  for (const { el } of elementsWithContext(node, false, false, seen)) yield el;
}

const SKIPPED_TYPES = new Set(["submit", "button", "reset", "hidden", "image"]);

type StaticText = string | typeof DYNAMIC | undefined;

function isComponentElement(el: JSXElementNode): boolean {
  const name = tagName(el);
  return !name || /^[A-Z]/.test(name);
}

/**
 * The text inside a JSX element, nested elements and fragments included,
 * collapsed like the browser's `textContent`. Returns `DYNAMIC` when any
 * runtime expression or custom component contributes non-static text (e.g.
 * `<label>{t("email")}</label>`), or undefined when there is no text.
 */
function staticText(children: unknown[], resolve: Resolver): StaticText {
  const parts: string[] = [];
  let isDynamic = false;
  const visit = (nodes: unknown[]) => {
    for (const child of nodes as Array<{
      type?: string;
      value?: unknown;
      expression?: unknown;
      openingElement?: JSXOpeningElementNode;
      children?: unknown[];
    } | null>) {
      if (!child) continue;
      if (child.type === "JSXText" && typeof child.value === "string") {
        parts.push(child.value);
      } else if (child.type === "JSXExpressionContainer") {
        const expr = child.expression as { type?: string } | undefined;
        if (!expr || expr.type === "JSXEmptyExpression") continue;
        const val = staticValue(expr as ESTree.Node, resolve);
        if (val === DYNAMIC) isDynamic = true;
        else if (typeof val === "string" || typeof val === "number") parts.push(String(val));
      } else if (child.type === "JSXFragment" && Array.isArray(child.children)) {
        visit(child.children);
      } else if (child.type === "JSXElement") {
        const el = child as unknown as JSXElementNode;
        // Capitalized/member components (e.g. <Trans>...</Trans>, <ShortText>...</ShortText>)
        // may transform or ignore their children at runtime, so treat their output as dynamic.
        if (isComponentElement(el)) {
          isDynamic = true;
        } else if (Array.isArray(el.children)) {
          visit(el.children);
        }
      }
    }
  };
  visit(children);
  const text = parts.join("").replace(/\s+/g, " ").trim();
  if (isDynamic) return DYNAMIC;
  return text || undefined;
}

function elementText(el: JSXElementNode, resolve: Resolver): StaticText {
  return isComponentElement(el) ? DYNAMIC : staticText(el.children, resolve);
}

/** Extract a declarative tool from a `<form toolname>` element, or undefined when it is not one. */
export function formTool(el: JSXElementNode, resolve: Resolver): ExtractedForm | undefined {
  if (tagName(el) !== "form") return undefined;
  const opening = el.openingElement;
  const name = attribute(opening, "toolname", resolve);
  if (typeof name !== "string") return undefined;
  const description = attribute(opening, "tooldescription", resolve);
  const autosubmit = attribute(opening, "toolautosubmit", resolve);

  const fields: DeclarativeField[] = [];
  const fieldNodes = new Map<string, JSXOpeningElementNode>();
  const dynamic = new Set<string>();
  // A spread on the form may supply a missing or empty description, unless an attribute written after it overrides it.
  // Keep non-empty literal descriptions linted (e.g. for description-injection) even when a trailing spread is present.
  if (description === DYNAMIC || (!(typeof description === "string" && description.trim()) && spreadMaySet(opening, "tooldescription"))) {
    dynamic.add("description");
  }
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  const labelledIds = new Set<string>();
  const labelTexts = new Map<string, StaticText>();
  const wrappingLabels = new Map<JSXElementNode, StaticText>();
  // Static or dynamic text by element id, for aria-labelledby.
  const textById = new Map<string, StaticText>();

  // A <label htmlFor> or aria-labelledby target does not have to sit inside the form; the browser
  // looks through the whole document, so look through the whole JSX tree the form is written in.
  let root = el as JSXElementNode & { parent?: { type?: string } };
  while (root.parent?.type === "JSXElement" || root.parent?.type === "JSXFragment") root = root.parent as typeof root;
  if (root !== el) {
    for (const { el: outer, conditional, inComponent } of elementsWithContext((root as { children?: unknown[] }).children ?? [])) {
      const uncertain = conditional || inComponent;
      const outerId = attribute(outer.openingElement, "id", resolve);
      if (typeof outerId === "string") {
        const text = uncertain ? DYNAMIC : elementText(outer, resolve);
        if (text !== undefined) textById.set(outerId, text);
      }
      if (tagName(outer) !== "label") continue;
      const htmlFor = attribute(outer.openingElement, "htmlFor", resolve) ?? attribute(outer.openingElement, "for", resolve);
      if (typeof htmlFor !== "string") continue;
      labelledIds.add(htmlFor);
      const text = uncertain ? DYNAMIC : staticText(outer.children, resolve);
      if (text !== undefined) labelTexts.set(htmlFor, text);
    }
  }

  // Then the form's own: <label htmlFor="id">, fields wrapped in <label>, and anything with an id.
  for (const { el: child, conditional, inComponent } of elementsWithContext(el.children)) {
    const uncertain = conditional || inComponent;
    const childId = attribute(child.openingElement, "id", resolve);
    if (typeof childId === "string") {
      const text = uncertain ? DYNAMIC : elementText(child, resolve);
      if (text !== undefined) textById.set(childId, text);
    }
    if (tagName(child) !== "label") continue;
    const htmlFor = attribute(child.openingElement, "htmlFor", resolve) ?? attribute(child.openingElement, "for", resolve);
    const wrapText = inComponent ? DYNAMIC : staticText(child.children, resolve);
    const refText = uncertain ? DYNAMIC : wrapText;
    if (typeof htmlFor === "string") {
      labelledIds.add(htmlFor);
      if (refText !== undefined) labelTexts.set(htmlFor, refText);
    }
    for (const inner of elementsWithin(child.children)) {
      const innerTag = tagName(inner);
      if (innerTag === "input" || innerTag === "select" || innerTag === "textarea") {
        wrappingLabels.set(inner, wrapText);
      }
    }
  }

  for (const child of elementsWithin(el.children)) {
    const tag = tagName(child);
    if (tag !== "input" && tag !== "select" && tag !== "textarea") continue;
    const fieldName = attribute(child.openingElement, "name", resolve);
    if (typeof fieldName !== "string" || !fieldName) continue;
    const typeAttr = tag === "input" ? attribute(child.openingElement, "type", resolve) : undefined;
    const type = tag === "input" ? (typeof typeAttr === "string" ? typeAttr.toLowerCase() : "text") : tag;
    if (SKIPPED_TYPES.has(type)) continue;
    const id = attribute(child.openingElement, "id", resolve);
    const paramDescriptionValue = attribute(child.openingElement, "toolparamdescription", resolve);
    const paramDescription = typeof paramDescriptionValue === "string" ? paramDescriptionValue : undefined;
    const ariaLabel = attribute(child.openingElement, "aria-label", resolve);
    const ariaLabelledBy = attribute(child.openingElement, "aria-labelledby", resolve);
    const requiredValue = attribute(child.openingElement, "required", resolve);
    const autocompleteValue = attribute(child.openingElement, "autocomplete", resolve);
    const autocomplete = typeof autocompleteValue === "string" ? autocompleteValue : undefined;
    // Anything computed or spread onto the element may carry a label; findings about the field are dropped.
    // A computed autocomplete is not a label, so it only makes the autosubmit rule treat it as absent.
    if (hasSpread(child.openingElement) || paramDescriptionValue === DYNAMIC || ariaLabel === DYNAMIC || ariaLabelledBy === DYNAMIC) {
      dynamic.add(`/properties/${fieldName}`);
    }
    let labelledByText: StaticText;
    if (typeof ariaLabelledBy === "string" && ariaLabelledBy.trim()) {
      const refs = ariaLabelledBy.trim().split(/\s+/);
      const resolved = refs.map((ref) => textById.get(ref));
      if (resolved.some((t) => t === DYNAMIC)) {
        labelledByText = DYNAMIC;
      } else {
        labelledByText = resolved.filter((t): t is string => typeof t === "string" && t.length > 0).join(" ") || undefined;
      }
    }
    const forLabelText = typeof id === "string" ? labelTexts.get(id) : undefined;
    const wrapLabelText = wrappingLabels.get(child);
    const labelText: StaticText = typeof ariaLabel === "string" ? ariaLabel : (labelledByText ?? forLabelText);
    // An empty aria-label labels nothing, as in the browser.
    const hasLabel = Boolean(
      (typeof ariaLabel === "string" && ariaLabel) ||
      (typeof ariaLabelledBy === "string" && ariaLabelledBy) ||
      (typeof id === "string" && labelledIds.has(id)) ||
      wrappingLabels.has(child),
    );
    // A boolean attribute is present whatever its value, as in HTML (`required="false"` still requires).
    const isRequired = isPresent(requiredValue) || requiredValue === DYNAMIC;
    // The browser uses the label's text as the description when toolparamdescription is absent.
    const derivedDescription: StaticText = paramDescription ?? labelText ?? wrapLabelText;
    const fieldDescription = typeof derivedDescription === "string" ? derivedDescription : undefined;
    const descPath = `/properties/${fieldName}/description`;
    // The radios of a group are one parameter, reported once: labelled when every option is, described
    // when any option is. Other controls that share a name stay separate fields, so that a password
    // input is still seen next to a text input of the same name.
    const group = type === "radio" ? fields.find((f) => f.name === fieldName && f.type === "radio") : undefined;
    if (group) {
      group.hasLabel &&= hasLabel;
      group.paramDescription ??= paramDescription;
      if (fieldDescription) {
        if (!properties[fieldName].description) properties[fieldName].description = fieldDescription;
        dynamic.delete(descPath);
      } else if (derivedDescription === DYNAMIC && !properties[fieldName].description) {
        dynamic.add(descPath);
      }
      if (isRequired && !group.required) {
        group.required = true;
        required.push(fieldName);
      }
      continue;
    }
    if (derivedDescription === DYNAMIC) dynamic.add(descPath);
    else dynamic.delete(descPath);
    fields.push({ name: fieldName, type, required: isRequired, hasLabel, paramDescription, autocomplete });
    fieldNodes.set(fieldName, child.openingElement);
    const prop: JsonSchema = { type: type === "number" || type === "range" ? "number" : type === "checkbox" ? "boolean" : "string" };
    if (fieldDescription) prop.description = fieldDescription;
    properties[fieldName] = prop;
    if (isRequired && !required.includes(fieldName)) required.push(fieldName);
  }

  const schema: JsonSchema = { type: "object", properties };
  if (required.length) schema.required = required;
  const info: DeclarativeInfo = {
    formLocator: `form[toolname="${name}"]`,
    autosubmit: isPresent(autosubmit),
    hasDescription: typeof description === "string" && description.trim().length > 0,
    fields,
  };
  return {
    node: el,
    definition: {
      name,
      description: typeof description === "string" ? description : "",
      inputSchema: schema,
      source: "declarative",
      declarative: info,
    },
    fieldNodes,
    dynamic,
  };
}
