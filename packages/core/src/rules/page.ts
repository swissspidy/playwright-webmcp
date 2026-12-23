import { cosineWithNorms, lexicalSimilarity, termVector, vectorNorm, type SimilarityFn } from "../similarity.js";
import { defineRule, finding, isAgentTool, opt } from "./helpers.js";

export const duplicateToolName = defineRule({
  id: "duplicate-tool-name",
  scope: "page",
  description: "Two tools with the same name on one page leave the agent guessing which one it gets.",
  severity: "error",
  check: (ctx) => {
    const seen = new Map<string, number[]>();
    ctx.snapshot.tools.forEach((t, i) => {
      let list = seen.get(t.name);
      if (!list) {
        list = [];
        seen.set(t.name, list);
      }
      list.push(i);
    });
    return [...seen.entries()]
      .filter(([, idx]) => idx.length > 1)
      .map(([name, idx]) => {
        const frames = idx.map((i) => ctx.snapshot.tools[i].frame);
        const where = new Set(frames).size > 1 ? `across frames ${[...new Set(frames)].join(", ")}` : "in the same frame";
        return finding(duplicateToolName, `Tool "${name}" is registered ${idx.length} times ${where}.`, { tool: name });
      });
  },
});

export const similarDescriptions = defineRule({
  id: "similar-descriptions",
  scope: "page",
  description: "Tools whose descriptions read almost the same get confused by models; make the distinction explicit.",
  severity: "warning",
  defaults: { threshold: 0.7 },
  check: (ctx) => {
    const threshold = opt(ctx, "threshold", 0.7);
    const similarity = opt<SimilarityFn>(ctx, "similarity", lexicalSimilarity);
    const tools = ctx.snapshot.tools.filter((t) => isAgentTool(t) && t.description?.trim());
    // Precompute unigram/bigram vectors once in O(N) instead of O(N^2) when using the default lexical scorer.
    const precomputed =
      similarity === lexicalSimilarity
        ? tools.map((t) => {
            const vec = termVector(t.description);
            return { vec, norm: vectorNorm(vec) };
          })
        : undefined;
    const out = [];
    for (let i = 0; i < tools.length; i++) {
      for (let j = i + 1; j < tools.length; j++) {
        const score = precomputed
          ? cosineWithNorms(precomputed[i].vec, precomputed[i].norm, precomputed[j].vec, precomputed[j].norm)
          : similarity(tools[i].description, tools[j].description);
        if (score >= threshold)
          out.push(
            finding(similarDescriptions, `"${tools[i].name}" and "${tools[j].name}" have near-identical descriptions (similarity ${score.toFixed(2)}).`, {
              tool: tools[i].name,
              help: "State what differs: scope, side effects, or the shape of the result.",
            }),
          );
      }
    }
    return out;
  },
});

export const tooManyTools = defineRule({
  id: "too-many-tools",
  scope: "page",
  description: "Large tool lists overflow small on-device model contexts and degrade tool selection.",
  severity: "warning",
  defaults: { max: 20 },
  check: (ctx) => {
    const max = opt(ctx, "max", 20);
    const n = ctx.snapshot.tools.filter(isAgentTool).length;
    return n > max
      ? [
          finding(tooManyTools, `${n} tools are exposed on this page; consider keeping it under ${max}.`, {
            help: "Register tools for the current view only and unregister them on navigation.",
          }),
        ]
      : [];
  },
});

export const noTools = defineRule({
  id: "no-tools",
  scope: "page",
  description: "Reports pages that expose no tools at all, which usually means registration failed.",
  severity: "info",
  check: (ctx) => (ctx.snapshot.tools.length === 0 ? [finding(noTools, `No WebMCP tools were found on ${ctx.snapshot.url}.`)] : []),
});
