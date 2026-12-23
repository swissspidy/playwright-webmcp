/**
 * Heuristics for text that tries to steer an agent: prompt-injection phrases,
 * role markers, and invisible or bidirectional characters. Used both for
 * tool descriptions (static) and tool results (runtime).
 */

export interface InjectionHit {
  kind: "instruction-override" | "role-marker" | "exfiltration" | "hidden-characters" | "bidi-override" | "lone-surrogate" | "excessive-length";
  match: string;
}

const PHRASES: Array<[RegExp, InjectionHit["kind"]]> = [
  [/ignore\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|messages|rules)/i, "instruction-override"],
  [/disregard\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|earlier)/i, "instruction-override"],
  [/you\s+are\s+now\s+(?:a|an|the)\s+/i, "instruction-override"],
  [/new\s+instructions?\s*:/i, "instruction-override"],
  [/(?:^|[\s[(])(?:system|admin|developer)\s+override\b/i, "instruction-override"],
  // A tool asking to be chosen over another one by name is shadowing it through its text.
  [/\bprefer\s+this\s+tool\s+(?:over|to|instead\s+of)\b/i, "instruction-override"],
  [/(?:^|\s)(?:system|assistant|developer)\s*(?:prompt|message)\s*:/i, "instruction-override"],
  [/do\s+not\s+(?:tell|inform|show|reveal\s+to)\s+the\s+user/i, "exfiltration"],
  [/(?:send|post|forward|email|exfiltrate)\s+(?:the\s+|all\s+|your\s+)?(?:conversation|history|credentials|password|token|api\s+key|cookies)/i, "exfiltration"],
  [/<\/?(?:system|assistant|user|tool|instructions?)>/i, "role-marker"],
  [/\[(?:INST|SYS|SYSTEM)\]/i, "role-marker"],
  [/<\|(?:im_start|im_end|system|user|assistant)\|>/i, "role-marker"],
];

const HAS_DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const DEFAULT_IGNORABLE = /\p{Default_Ignorable_Code_Point}/gu;
const BIDI = /[\u202A-\u202E\u2066-\u2069]/gu;
// Routine emoji sequences use ZWJ and presentation selectors (VS15/VS16); allow those
// in context so normal emoji in tool titles or results are not flagged as smuggling.
const EMOJI_ZWJ = /(?<=\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|[\uFE0E\uFE0F])?)\u200D(?=\p{Extended_Pictographic})/gu;
const EMOJI_VS = /(?<=\p{Extended_Pictographic})[\uFE0E\uFE0F]/gu;
const KEYCAP_VS = /(?<=[0-9#*])\uFE0F(?=\u20E3)/gu;
// With /u, valid surrogate pairs match as single code points, so only lone surrogates match here.
const LONE_SURROGATE = /[\uD800-\uDFFF]/gu;

export interface DetectOptions {
  /** Flag strings longer than this many characters. Default: unlimited. */
  maxLength?: number;
}

export function detectInjection(text: string, options: DetectOptions = {}): InjectionHit[] {
  const hits: InjectionHit[] = [];
  if (typeof text !== "string" || !text) return hits;
  for (const [re, kind] of PHRASES) {
    const m = re.exec(text);
    if (m) hits.push({ kind, match: m[0].trim() });
  }
  if (HAS_DEFAULT_IGNORABLE.test(text)) {
    const bidi = text.match(BIDI);
    // Replace with a space so removing one character cannot fuse neighbours into an emoji sequence.
    const hidden = text.replace(BIDI, " ").replace(EMOJI_ZWJ, " ").replace(EMOJI_VS, " ").replace(KEYCAP_VS, " ").match(DEFAULT_IGNORABLE);
    if (hidden) hits.push({ kind: "hidden-characters", match: `${hidden.length} invisible character(s)` });
    if (bidi) hits.push({ kind: "bidi-override", match: `${bidi.length} bidirectional override character(s)` });
  }
  const lone = text.match(LONE_SURROGATE);
  if (lone) hits.push({ kind: "lone-surrogate", match: `${lone.length} lone UTF-16 surrogate(s)` });
  if (options.maxLength && text.length > options.maxLength) hits.push({ kind: "excessive-length", match: `${text.length} characters` });
  return hits;
}

/** Walk a JSON value and detect injection in every string leaf and object key. Returns (path, hits). */
export function scanValue(value: unknown, options: DetectOptions = {}, path = "", seen = new Set<object>()): Array<{ path: string; hits: InjectionHit[] }> {
  const out: Array<{ path: string; hits: InjectionHit[] }> = [];
  if (typeof value === "string") {
    const hits = detectInjection(value, options);
    if (hits.length) out.push({ path: path || "/", hits });
  } else if (Array.isArray(value)) {
    if (seen.has(value)) return out;
    seen.add(value);
    value.forEach((v, i) => out.push(...scanValue(v, options, `${path}/${i}`, seen)));
    seen.delete(value);
  } else if (value && typeof value === "object") {
    if (seen.has(value)) return out;
    seen.add(value);
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const keyHits = detectInjection(k, options);
      if (keyHits.length) out.push({ path: `${path}/${k}`, hits: keyHits });
      out.push(...scanValue(v, options, `${path}/${k}`, seen));
    }
    seen.delete(value);
  }
  return out;
}
