import type { Frame } from "@playwright/test";
import type { RecordedCall, RegistrationEvent, ToolEvent } from "@swissspidy/webmcp-lint";
import { canonicalJson } from "./protocol.js";

/**
 * Tracks observed tool calls, registration timeline events, and browser tool
 * lifecycle events (`toolactivated` / `toolcancel`) for a page.
 *
 * Uses per-document ids reported by the in-page init script so same-document
 * SPA navigations (`history.pushState`, hash changes) preserve the current
 * document's timeline and events, while real cross-document navigations and
 * reloads reset cleanly and reject stale reports from previous documents.
 */
export class ObservationStore {
  private recorded: RecordedCall[] = [];
  private timelineEvents: RegistrationEvent[] = [];
  private toolEvents: ToolEvent[] = [];
  private readonly registrationIds = new WeakMap<RegistrationEvent, string>();
  private readonly matchedObservations = new WeakSet<RecordedCall>();
  /** CDP records of invocations the collector made itself; their `via` is known for certain. */
  private readonly ownInvocations = new WeakSet<RecordedCall>();
  private readonly eventListeners = new Set<(event: ToolEvent) => void>();
  /** Active document id per frame, cleared when the top frame loads a new document. */
  private readonly frameDocuments = new Map<Frame, string>();
  private topDocumentId: string | undefined;
  private topTimeOrigin = 0;

  /** Handle a JSON report delivered by the in-page `__webmcpReport` binding. */
  handlePageReport(frame: Frame, json: string): void {
    const entry = JSON.parse(json) as { kind?: string } & Record<string, unknown>;
    const docId = typeof entry.documentId === "string" ? entry.documentId : undefined;
    const isTop = Boolean(entry.isTop);
    const timeOrigin = typeof entry.timeOrigin === "number" ? entry.timeOrigin : 0;

    if (entry.kind === "document") {
      if (isTop && docId && docId !== this.topDocumentId) {
        this.timelineEvents = [];
        this.toolEvents = [];
        this.frameDocuments.clear();
        this.topDocumentId = docId;
        this.topTimeOrigin = timeOrigin;
      }
      if (docId) this.frameDocuments.set(frame, docId);
      return;
    }

    if (entry.kind === "registration") {
      if (this.isStaleFrameEvent(frame, docId, isTop, timeOrigin, Number(entry.at), entry.frameUrl)) return;
      const id = typeof entry.id === "string" ? entry.id : undefined;
      if (entry.type === "rejected") {
        // The page reports a registration as it makes it; the browser refused this one.
        if (id !== undefined) this.timelineEvents = this.timelineEvents.filter((e) => this.registrationIds.get(e) !== id);
        return;
      }
      const event: RegistrationEvent = {
        type: entry.type as RegistrationEvent["type"],
        name: String(entry.name),
        at: this.normalizeAt(isTop, timeOrigin, Number(entry.at)),
        frameUrl: String(entry.frameUrl),
      };
      if (id !== undefined) this.registrationIds.set(event, id);
      this.timelineEvents.push(event);
      return;
    }

    if (entry.kind === "event") {
      if (this.isStaleFrameEvent(frame, docId, isTop, timeOrigin, Number(entry.at), entry.frameUrl)) return;
      const event: ToolEvent = {
        type: entry.type as ToolEvent["type"],
        name: String(entry.name),
        at: this.normalizeAt(isTop, timeOrigin, Number(entry.at)),
        frameUrl: String(entry.frameUrl),
      };
      this.toolEvents.push(event);
      for (const listener of [...this.eventListeners]) listener(event);
      return;
    }

    const { kind: _kind, documentId: _docId, isTop: _isTop, timeOrigin: _origin, ...call } = entry;
    this.recordObserved(call as unknown as RecordedCall);
  }

  private isStaleFrameEvent(frame: Frame, docId: string | undefined, isTop: boolean, timeOrigin: number, at: number, frameUrl: unknown): boolean {
    if (frame.isDetached()) return true;
    if (docId !== undefined) {
      if (isTop && this.topDocumentId !== undefined && docId !== this.topDocumentId) return true;
      const currentDoc = this.frameDocuments.get(frame);
      if (currentDoc !== undefined && currentDoc !== docId) return true;
      // An iframe event from a document predating the current top navigation belongs to the previous page.
      if (!isTop && this.topTimeOrigin > 0 && timeOrigin > 0 && timeOrigin + at < this.topTimeOrigin - 10) return true;
      if (currentDoc === undefined) this.frameDocuments.set(frame, docId);
      return false;
    }
    return typeof frameUrl === "string" && frame.url() !== frameUrl;
  }

  private normalizeAt(isTop: boolean, timeOrigin: number, at: number): number {
    if (isTop || !this.topTimeOrigin || !timeOrigin) return at;
    return Math.max(0, timeOrigin - this.topTimeOrigin + at);
  }

  /**
   * Page-side hooks and the CDP domain both observe an execution the browser
   * mediates. Keep one record: the page hook knows whether page script started
   * it ("api"), the CDP collector knows whether the fixture did ("fixture") and
   * sees agent calls the page cannot. Matching is by tool, arguments and time.
   */
  recordObserved(call: RecordedCall, ownInvocation = false): void {
    const fromCdp = call.source === "cdp";
    const key = canonicalJson(call.args ?? {});
    const twin = this.recorded.find(
      (c) =>
        !this.matchedObservations.has(c) &&
        (c.source === "cdp") !== fromCdp &&
        c.name === call.name &&
        Math.abs(c.startedAt - call.startedAt) < 5000 &&
        canonicalJson(c.args ?? {}) === key,
    );
    if (!twin) {
      if (fromCdp && ownInvocation) this.ownInvocations.add(call);
      this.recorded.push(call);
      return;
    }
    this.matchedObservations.add(twin);
    const cdp = fromCdp ? call : twin;
    const page = fromCdp ? twin : call;
    twin.source = "cdp";
    // The collector knows what it invoked itself (fixture or an agent driver); otherwise the page side knows best.
    // Usually the page reports first, but a canceled call's response can beat the page's report of it.
    twin.via = fromCdp && ownInvocation ? cdp.via : this.ownInvocations.has(twin) ? twin.via : page.via;
    if (twin.result === undefined && cdp.result !== undefined && cdp.result !== "undefined") twin.result = cdp.result;
    if (!twin.error && cdp.error) twin.error = cdp.error;
    if (cdp.canceled || page.canceled) {
      twin.canceled = true;
      if (twin.errorName === "ToolExecutionError") {
        delete twin.errorName;
        delete twin.errorCause;
      }
    }
    if (!twin.canceled) {
      if (!twin.errorName && (page.errorName || cdp.errorName)) twin.errorName = page.errorName ?? cdp.errorName;
      if (twin.errorCause === undefined && (page.errorCause !== undefined || cdp.errorCause !== undefined)) {
        twin.errorCause = page.errorCause !== undefined ? page.errorCause : cdp.errorCause;
      }
    }
  }

  calls(): RecordedCall[] {
    return [...this.recorded].sort((a, b) => a.startedAt - b.startedAt);
  }

  hasCalls(): boolean {
    return this.recorded.length > 0;
  }

  clearCalls(): void {
    this.recorded = [];
  }

  timeline(): RegistrationEvent[] {
    return [...this.timelineEvents];
  }

  events(): ToolEvent[] {
    return [...this.toolEvents];
  }

  addEventListener(listener: (event: ToolEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }
}
