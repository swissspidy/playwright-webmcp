/**
 * In-page snapshot collector. This function is serialised and evaluated
 * inside every frame by the Playwright fixture, so it must be self contained:
 * no imports, no closures over module state.
 */
import type { DeclarativeField, FrameSnapshot, ToolSnapshot } from "./types.js";

export interface FrameCollectResult {
  frame: Omit<FrameSnapshot, "crossOriginFromTop">;
  tools: Omit<ToolSnapshot, "frame">[];
}

export async function collectFrame(options: { getToolsTimeoutMs?: number } = {}): Promise<FrameCollectResult> {
  const getToolsTimeoutMs = options.getToolsTimeoutMs ?? 3000;
  const d = document as unknown as Record<string, any>;
  const w = window as unknown as Record<string, any>;
  const mc = d.modelContext ?? null;
  const tm = w.toolManager ?? null;
  const getTools: (() => Promise<any[]>) | null =
    typeof w.getTools === "function" ? () => w.getTools() : mc && typeof mc.getTools === "function" ? () => mc.getTools() : null;
  const frame: FrameCollectResult["frame"] = {
    url: location.href,
    origin: location.origin,
    isTop: window === window.top,
    api: (mc || tm || getTools ? "native" : "none") as FrameSnapshot["api"],
  };

  const declarativeForms: Array<ReturnType<typeof describeForm>> = [];
  const declarativeByName = new Map<string, Array<ReturnType<typeof describeForm>>>();
  document.querySelectorAll("form[toolname]").forEach((form) => {
    const info = describeForm(form as HTMLFormElement);
    declarativeForms.push(info);
    let list = declarativeByName.get(info.name);
    if (!list) {
      list = [];
      declarativeByName.set(info.name, list);
    }
    list.push(info);
  });

  const tools: Omit<ToolSnapshot, "frame">[] = [];
  let listed: any[] = [];
  if (getTools) {
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`getTools() did not settle within ${getToolsTimeoutMs} ms`)), getToolsTimeoutMs);
      });
      try {
        listed = (await Promise.race([getTools(), timeout])) ?? [];
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      listed = [];
      frame.error = `getTools() failed: ${String((err as Error)?.message ?? err)}`;
    }
  }
  const matchedForms = new Set<ReturnType<typeof describeForm>>();
  for (const t of listed) {
    if (!t) continue;
    // Only report tools owned by this frame; parent/child tools are collected in their own frames.
    // getTools() lists other frames' tools too. Chrome 160 renamed the registering document's
    // `window` to `source` (null once that document is gone); Chrome 161 dropped `window`.
    // Without either (polyfills, older builds) the tool is taken as this frame's.
    if ("source" in t ? t.source !== window : "window" in t && t.window && t.window !== window) continue;
    const declList = declarativeByName.get(t.name);
    const decl = declList?.find((d) => !matchedForms.has(d)) ?? declList?.[0];
    if (decl) matchedForms.add(decl);
    // A ToolManagerTool registered without naturalLanguageProperties is exposed to documents only:
    // the spec sets description/title to "" and inputSchema/outputSchema/annotations to null.
    const isNonNlp = Boolean(tm) && !decl && t.description === "" && !t.title && t.inputSchema === null && t.outputSchema === null && t.annotations === null;
    tools.push({
      name: String(t.name ?? ""),
      title: typeof t.title === "string" && t.title ? t.title : undefined,
      description: String(t.description ?? ""),
      inputSchema: safeJson(t.inputSchema),
      ...(t.outputSchema != null ? { outputSchema: safeJson(t.outputSchema) } : {}),
      annotations: safeJson(t.annotations) ?? undefined,
      origin: String(t.origin ?? location.origin),
      source: decl ? "declarative" : "imperative",
      ...(isNonNlp ? { hasNaturalLanguageProperties: false } : {}),
      hasExecute: typeof t.execute === "function" || typeof t._execute === "function" ? true : decl ? true : undefined,
      declarative: decl ? decl.info : undefined,
      exposedTo: Array.isArray(t.exposedTo) ? t.exposedTo.map(String) : undefined,
    });
  }
  // Declarative forms the API implementation did not surface (no API at all, or native support missing).
  for (const decl of declarativeForms) {
    if (matchedForms.has(decl)) continue;
    tools.push({
      name: decl.name,
      description: decl.description,
      inputSchema: decl.schema,
      origin: location.origin,
      source: "declarative",
      hasExecute: true,
      declarative: decl.info,
    });
  }
  return { frame, tools };

  function safeJson(v: unknown): Record<string, unknown> | null {
    if (v === undefined || v === null) return null;
    try {
      return JSON.parse(JSON.stringify(v));
    } catch {
      return null;
    }
  }

  /**
   * The text a person sees next to the control: `aria-label`, the text of the
   * elements `aria-labelledby` names, a `<label for>`, or the wrapping label.
   * Chrome uses it as the parameter description when `toolparamdescription`
   * is absent, so the derived schema does the same.
   */
  function labelText(el: Element): string | undefined {
    const aria = el.getAttribute("aria-label");
    if (aria?.trim()) return aria.trim();
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent?.trim() ?? "")
        .filter(Boolean)
        .join(" ");
      if (text) return text;
    }
    const labels = (el as HTMLInputElement).labels ? Array.from((el as HTMLInputElement).labels!) : [];
    for (const label of labels) {
      const text = label.textContent?.trim();
      if (text) return text;
    }
    return undefined;
  }

  function hasLabel(el: Element): boolean {
    const aria = el.getAttribute("aria-label");
    if (aria?.trim()) return true;
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const hasTarget = labelledBy.split(/\s+/).some((id) => Boolean(id && document.getElementById(id)?.textContent?.trim()));
      if (hasTarget) return true;
    }
    if (el.closest("label")) return true;
    const id = el.getAttribute("id");
    if (id && document.querySelector(`label[for="${CSS.escape(id)}"]`)) return true;
    return false;
  }

  function describeForm(form: HTMLFormElement) {
    const name = form.getAttribute("toolname") ?? "";
    const description = form.getAttribute("tooldescription") ?? "";
    const fields: DeclarativeField[] = [];
    const properties: Record<string, Record<string, unknown>> = {};
    const requiredSet = new Set<string>();
    const elements = Array.from(form.elements) as Element[];
    for (const el of elements) {
      const tag = el.tagName.toLowerCase();
      const fieldName = el.getAttribute("name");
      if (!fieldName) continue;
      const type = tag === "input" ? (el.getAttribute("type") ?? "text").toLowerCase() : tag;
      if (type === "submit" || type === "button" || type === "reset" || type === "hidden" || type === "image" || tag === "button" || tag === "fieldset")
        continue;
      const paramDescription = el.getAttribute("toolparamdescription") ?? undefined;
      const autocomplete = el.getAttribute("autocomplete") ?? undefined;
      const selectOptions = tag === "select" ? Array.from((el as HTMLSelectElement).options) : undefined;
      const options = selectOptions?.map((o) => o.value);
      const isRequired = el.hasAttribute("required");
      const labelled = hasLabel(el);
      const fieldDescription = paramDescription ?? labelText(el);
      if (type === "radio") {
        const value = el.getAttribute("value") ?? "on";
        const group = fields.find((f) => f.name === fieldName && f.type === "radio");
        if (group) {
          group.hasLabel &&= labelled;
          group.paramDescription ??= paramDescription;
          if (autocomplete) group.autocomplete = group.autocomplete ? `${group.autocomplete} ${autocomplete}` : autocomplete;
          if (isRequired) {
            group.required = true;
            requiredSet.add(fieldName);
          }
          group.options = [...(group.options ?? []), value];
          const prop = properties[fieldName];
          if (prop) {
            if (fieldDescription && !prop.description) prop.description = fieldDescription;
            prop.enum = group.options;
          }
          continue;
        }
        fields.push({ name: fieldName, type, required: isRequired, hasLabel: labelled, paramDescription, autocomplete, options: [value] });
        const prop: Record<string, unknown> = { type: "string", enum: [value] };
        if (fieldDescription) prop.description = fieldDescription;
        properties[fieldName] = prop;
        if (isRequired) requiredSet.add(fieldName);
        continue;
      }
      fields.push({ name: fieldName, type, required: isRequired, hasLabel: labelled, paramDescription, autocomplete, options });
      const prop: Record<string, unknown> = {};
      if (type === "number" || type === "range") prop.type = "number";
      else if (type === "checkbox") prop.type = "boolean";
      else prop.type = "string";
      if (fieldDescription) prop.description = fieldDescription;
      if (selectOptions && options) {
        // Chrome derives one const per option, titled with the option label, plus the enum.
        prop.anyOf = selectOptions.map((o) => ({ type: "string", const: o.value, title: o.label || o.textContent || o.value }));
        prop.enum = options;
      }
      const min = el.getAttribute("min");
      const max = el.getAttribute("max");
      const pattern = el.getAttribute("pattern");
      if (min !== null && min.trim() !== "" && Number.isFinite(Number(min)) && prop.type === "number") prop.minimum = Number(min);
      if (max !== null && max.trim() !== "" && Number.isFinite(Number(max)) && prop.type === "number") prop.maximum = Number(max);
      if (pattern) prop.pattern = pattern;
      properties[fieldName] = prop;
      if (isRequired) requiredSet.add(fieldName);
    }
    const required = [...requiredSet];
    const schema: Record<string, unknown> = { type: "object", properties };
    if (required.length) schema.required = required;
    const id = form.getAttribute("id");
    return {
      name,
      description,
      schema,
      info: {
        formLocator: id ? `form#${id}` : `form[toolname="${name}"]`,
        autosubmit: form.hasAttribute("toolautosubmit"),
        hasDescription: Boolean(description.trim()),
        fields,
      },
    };
  }
}
