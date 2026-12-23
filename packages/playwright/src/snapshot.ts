import type { Frame, Page } from "@playwright/test";
import { collectFrame, type FrameCollectResult, type PageSnapshot, type ToolSnapshot } from "@swissspidy/webmcp-lint";
import type { CdpCollector, CdpTool } from "./cdp.js";
import { normalizeCdpAnnotations, safeOrigin } from "./protocol.js";

const debug = process.env.WEBMCP_DEBUG
  ? (...args: unknown[]) => console.error(`[webmcp fixture ${new Date().toISOString().slice(11, 23)}]`, ...args)
  : () => {};

export async function collectInFrame(frame: Frame, getToolsTimeoutMs = 3000): Promise<FrameCollectResult | null> {
  try {
    return await frame.evaluate(collectFrame, { getToolsTimeoutMs });
  } catch {
    return null;
  }
}

/** A registration the CDP domain reported, as the page-side collector would have described it. */
export function toolFromRegistry(tool: CdpTool, origin: string): Omit<ToolSnapshot, "frame"> {
  const declarative = tool.backendNodeId !== undefined;
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema ?? null,
    ...(tool.outputSchema != null ? { outputSchema: tool.outputSchema } : {}),
    annotations: normalizeCdpAnnotations(tool.annotations, declarative),
    origin,
    source: declarative ? "declarative" : "imperative",
    location: tool.location,
  };
}

/** Build O(F + T) indexes mapping each Playwright frame index to its CDP frameId and tools. */
function indexRegistry(frames: Frame[], cdp: CdpCollector): { frameIds: Array<string | undefined>; byFrameIndex: CdpTool[][] } {
  const byFrameId = new Map<string, CdpTool[]>();
  for (const tool of cdp.list()) {
    const list = byFrameId.get(tool.frameId);
    if (list) list.push(tool);
    else byFrameId.set(tool.frameId, [tool]);
  }
  const seenUrlCount = new Map<string, number>();
  const frameIdsByUrl = new Map<string, string[]>();
  const frameIds: Array<string | undefined> = [];
  const byFrameIndex: CdpTool[][] = [];
  for (const f of frames) {
    const url = f.url();
    const pos = seenUrlCount.get(url) ?? 0;
    seenUrlCount.set(url, pos + 1);
    let ids = frameIdsByUrl.get(url);
    if (!ids) {
      ids = cdp.frameIdsFor(url);
      frameIdsByUrl.set(url, ids);
    }
    const frameId = ids[pos];
    frameIds.push(frameId);
    byFrameIndex.push(frameId === undefined ? [] : (byFrameId.get(frameId) ?? []));
  }
  return { frameIds, byFrameIndex };
}

/** Collect tools and frame facts from every frame of the page, reconciled with CDP when enabled. */
export async function collectSnapshot(page: Page, cdp: CdpCollector | undefined): Promise<PageSnapshot> {
  const frames = page.frames();
  const topOrigin = safeOrigin(page.url());
  // With the CDP registry at hand a page-side getTools() that hangs is not fatal, so wait less for it.
  const getToolsTimeoutMs = cdp?.enabled ? 1000 : 3000;
  const results = await Promise.all(frames.map((f) => collectInFrame(f, getToolsTimeoutMs)));
  debug(
    "snapshot collected",
    results.map((r, i) => `${frames[i].url()}: ${r ? (r.frame.error ? `error(${r.frame.error})` : r.tools.map((t) => t.name).join("+")) : "none"}`),
  );

  let indexed: ReturnType<typeof indexRegistry> | undefined;
  let retried = false;
  if (cdp?.enabled) {
    // The browser's registry is the source of truth. When a frame's own getTools() has not
    // caught up with a tool the CDP domain already reported for it, look at that frame again.
    await cdp.refreshFrames();
    for (let attempt = 0; attempt < 20; attempt++) {
      indexed = indexRegistry(frames, cdp);
      const lagging = frames
        .map((_f, i) => i)
        .filter((i) => {
          const r = results[i];
          if (!r || r.frame.error) return false; // filled from the registry below
          const listed = new Set(r.tools.map((t) => t.name));
          return indexed!.byFrameIndex[i].some((c) => !listed.has(c.name));
        });
      if (!lagging.length) break;
      retried = true;
      await new Promise((resolve) => setTimeout(resolve, 50));
      const refreshed = await Promise.all(lagging.map((i) => collectInFrame(frames[i], getToolsTimeoutMs)));
      for (let j = 0; j < lagging.length; j++) results[lagging[j]] = refreshed[j];
    }
    if (retried || !indexed || indexed.frameIds.some((id) => id === undefined)) {
      await cdp.refreshFrames();
      indexed = indexRegistry(frames, cdp);
    }
  }

  const snapshot: PageSnapshot = { url: page.url(), capturedAt: new Date().toISOString(), frames: [], tools: [] };
  for (let i = 0; i < frames.length; i++) {
    let r = results[i];
    if (cdp?.enabled && indexed && (!r || r.frame.error)) {
      // getTools() failed or never settled in this frame (seen on Chrome under load); the
      // registry the browser reported over CDP stands in for missing tools while preserving any
      // declarative DOM tools already collected.
      const url = frames[i].url();
      const fromRegistry = indexed.byFrameIndex[i];
      debug(
        "snapshot fallback",
        url,
        "registry:",
        fromRegistry.map((c) => c.name),
        "frame ids for url:",
        cdp.frameIdsFor(url),
      );
      if (fromRegistry.length) {
        const frame: FrameCollectResult["frame"] = r?.frame ?? {
          url,
          origin: fallbackFrameOrigin(frames[i], topOrigin),
          isTop: i === 0,
          api: "native",
          error: "evaluate failed",
        };
        const existingNames = new Set((r?.tools ?? []).map((t) => t.name));
        const mergedTools = [...(r?.tools ?? []), ...fromRegistry.filter((c) => !existingNames.has(c.name)).map((c) => toolFromRegistry(c, frame.origin))];
        r = { frame, tools: mergedTools };
        results[i] = r;
      }
    }
    if (!r) {
      const origin = fallbackFrameOrigin(frames[i], topOrigin);
      snapshot.frames.push({ url: frames[i].url(), origin, isTop: i === 0, api: "none", crossOriginFromTop: i > 0 && origin !== topOrigin });
      continue;
    }
    snapshot.frames.push({ ...r.frame, crossOriginFromTop: i > 0 && r.frame.origin !== topOrigin });
    for (const t of r.tools) snapshot.tools.push({ ...t, frame: i });
  }

  if (cdp?.enabled && indexed) {
    for (const tool of snapshot.tools) {
      const frameTools = indexed.byFrameIndex[tool.frame];
      const frameId = indexed.frameIds[tool.frame];
      // Only fall back to cross-frame name lookup when this Playwright frame has no mapped CDP frame id,
      // and never for document-only tools (which are not exposed to the agent registry and could match another frame).
      const frameMatch = frameTools.find((c) => c.name === tool.name);
      const native = frameMatch ?? (frameId === undefined && tool.hasNaturalLanguageProperties !== false ? cdp.find(tool.name) : undefined);
      if (!native) continue;
      const declarative = native.backendNodeId !== undefined;
      if (native.location) tool.location = native.location;
      if (native.annotations && !tool.annotations) tool.annotations = normalizeCdpAnnotations(native.annotations, declarative);
      if (frameMatch?.outputSchema != null && tool.outputSchema === undefined) tool.outputSchema = frameMatch.outputSchema;
      if (declarative && tool.source !== "declarative") tool.source = "declarative";
      if (tool.hasNaturalLanguageProperties === false && (declarative || tool.outputSchema != null || tool.annotations || Boolean(frameMatch?.description))) {
        delete tool.hasNaturalLanguageProperties;
      }
    }
  }
  return snapshot;
}

/**
 * Derive a frame's origin when page evaluation was unavailable: `about:blank`
 * and `about:srcdoc` documents inherit their creator's origin rather than
 * having an opaque `"null"` origin.
 */
function fallbackFrameOrigin(frame: Frame, topOrigin: string): string {
  let cur: Frame | null = frame;
  while (cur) {
    const u = cur.url();
    if (u && u !== "about:blank" && !u.startsWith("about:srcdoc")) return safeOrigin(u);
    cur = cur.parentFrame();
  }
  return topOrigin;
}
