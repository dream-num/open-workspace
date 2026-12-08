import { callCapability } from "@open-workspace/client-core/capabilities";
import type { RecordingView, Transcript, TranscriptSegment } from "@open-workspace/core/call-artifacts";
import {
  knowledgeCapabilities,
  normalizeAnchorQuote,
  type KnowledgePassage,
  type KnowledgeSearchPage,
  type PassageAnchor,
  type PassageAnchorQuote,
} from "@open-workspace/core/knowledge";

export type TranscriptSegmentAnchor = Extract<PassageAnchor, { kind: "transcriptSegment" }>;

export interface TranscriptAnchorRouteTarget {
  transcriptId?: string;
  callId?: string;
  revision?: number;
  segmentId?: string;
  startMs?: number;
  endMs?: number;
  quote?: PassageAnchorQuote;
  passageId?: string;
}

export type ResolvedTranscriptSegment =
  | { status: "exact"; transcript: Transcript; segment: TranscriptSegment; startMs: number; recording?: RecordingView }
  | { status: "moved"; transcript: Transcript; segment: TranscriptSegment; startMs: number; recording?: RecordingView }
  | { status: "changed_readonly"; transcript: Transcript; segment: TranscriptSegment; startMs: number; recording?: RecordingView }
  | { status: "unavailable"; reason: "unreadable" | "not_found" };

/** Maximum Unicode code points serialized for `quote.exact` in hash URLs to keep anchor links bounded. */
export const URL_QUOTE_EXACT_MAX_CHARS = 240;

function sliceStartCodePoints(text: string, maxCodePoints: number): string {
  const chars = [...text];
  return chars.length <= maxCodePoints ? text : chars.slice(0, maxCodePoints).join("");
}

function safeDecodeURIComponent(raw: string): string | undefined {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function parseNonNegInt(raw: string | null): number | undefined {
  if (!raw || !/^\d+$/.test(raw)) return undefined;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parseQuoteParams(params: URLSearchParams): PassageAnchorQuote | undefined {
  const exact = params.get("quote");
  if (!exact) return undefined;
  const boundedExact = sliceStartCodePoints(exact, URL_QUOTE_EXACT_MAX_CHARS);
  const prefix = params.get("prefix") ?? undefined;
  const suffix = params.get("suffix") ?? undefined;
  return normalizeAnchorQuote({ exact: boundedExact, ...(prefix ? { prefix } : {}), ...(suffix ? { suffix } : {}) });
}

/**
 * Builds an internal hash href opening Meet's recording/transcript viewer positioned at `anchor.startMs`
 * with `anchor.segmentId` highlighted and optional quote fallback context (Z.17 E.8, E.9).
 */
export function transcriptSegmentHref(
  anchor: TranscriptSegmentAnchor,
  options?: { transcriptId?: string; passageId?: string },
): string {
  const params = new URLSearchParams();
  if (options?.transcriptId) {
    params.set("segment", anchor.segmentId);
    params.set("callId", anchor.callId);
  }
  params.set("startMs", String(Math.max(0, Math.round(anchor.startMs))));
  params.set("endMs", String(Math.max(Math.round(anchor.startMs), Math.round(anchor.endMs))));
  const normalizedQuote = normalizeAnchorQuote(anchor.quote);
  if (normalizedQuote) {
    params.set("quote", sliceStartCodePoints(normalizedQuote.exact, URL_QUOTE_EXACT_MAX_CHARS));
    if (normalizedQuote.prefix) params.set("prefix", normalizedQuote.prefix);
    if (normalizedQuote.suffix) params.set("suffix", normalizedQuote.suffix);
  }
  if (options?.passageId) params.set("passage", options.passageId);

  if (options?.transcriptId) {
    return `#/meet/transcript/${encodeURIComponent(options.transcriptId)}/${encodeURIComponent(anchor.transcriptRevision)}?${params.toString()}`;
  }
  return `#/meet/transcript-anchor/${encodeURIComponent(anchor.callId)}/${encodeURIComponent(anchor.transcriptRevision)}/${encodeURIComponent(anchor.segmentId)}?${params.toString()}`;
}

/** Navigates the page to a `transcriptSegment` anchor in Meet's recording/transcript viewer. */
export function navigateToTranscriptSegment(
  anchor: TranscriptSegmentAnchor,
  options?: { transcriptId?: string; passageId?: string },
): string {
  const href = transcriptSegmentHref(anchor, options);
  if (typeof location !== "undefined") location.hash = href;
  return href;
}

/** Parses Meet's `/meet/transcript/...` and `/meet/transcript-anchor/...` routes into a structured anchor target. */
export function parseTranscriptSegmentRoute(route: string): TranscriptAnchorRouteTarget | undefined {
  const [path, query = ""] = route.split("?", 2);
  const parts = path.replace(/^\/+/, "").split("/").filter(Boolean);
  if (parts[0] !== "meet") return undefined;
  const params = new URLSearchParams(query);
  const startMs = parseNonNegInt(params.get("startMs"));
  const endMs = parseNonNegInt(params.get("endMs"));
  const quote = parseQuoteParams(params);
  const passageId = params.get("passage")?.trim() || undefined;

  if (parts[1] === "transcript" && parts[2] && parts[3] && /^\d+$/.test(parts[3])) {
    const transcriptId = safeDecodeURIComponent(parts[2]);
    if (!transcriptId) return undefined;
    const revision = Number(parts[3]);
    const segmentId = params.get("segment")?.trim() || undefined;
    const callId = params.get("callId")?.trim() || undefined;
    return {
      transcriptId,
      revision,
      ...(callId ? { callId } : {}),
      ...(segmentId ? { segmentId } : {}),
      ...(startMs !== undefined ? { startMs } : {}),
      ...(endMs !== undefined ? { endMs } : {}),
      ...(quote ? { quote } : {}),
      ...(passageId ? { passageId } : {}),
    };
  }

  if (parts[1] === "transcript-anchor" && parts[2] && parts[3] && /^\d+$/.test(parts[3]) && parts[4]) {
    const callId = safeDecodeURIComponent(parts[2]);
    const segmentId = safeDecodeURIComponent(parts[4]);
    if (!callId || !segmentId) return undefined;
    const revision = Number(parts[3]);
    const transcriptId = params.get("transcript")?.trim() || undefined;
    return {
      callId,
      revision,
      segmentId,
      ...(transcriptId ? { transcriptId } : {}),
      ...(startMs !== undefined ? { startMs } : {}),
      ...(endMs !== undefined ? { endMs } : {}),
      ...(quote ? { quote } : {}),
      ...(passageId ? { passageId } : {}),
    };
  }

  return undefined;
}

/** Parses optional transcript anchor query parameters attached to `#/file/<recordingId>?...`. */
export function parseRecordingFileAnchorQuery(hash: string): TranscriptAnchorRouteTarget | undefined {
  const query = hash.includes("?") ? hash.slice(hash.indexOf("?") + 1) : "";
  if (!query) return undefined;
  const params = new URLSearchParams(query);
  const segmentId = params.get("segment")?.trim() || undefined;
  const passageId = params.get("passage")?.trim() || undefined;
  const quote = parseQuoteParams(params);
  if (!segmentId && !passageId && !quote) return undefined;
  const revision = parseNonNegInt(params.get("transcriptRevision")) ?? parseNonNegInt(params.get("revision"));
  const startMs = parseNonNegInt(params.get("startMs"));
  const endMs = parseNonNegInt(params.get("endMs"));
  const callId = params.get("callId")?.trim() || undefined;
  const transcriptId = params.get("transcript")?.trim() || undefined;
  return {
    ...(transcriptId ? { transcriptId } : {}),
    ...(callId ? { callId } : {}),
    ...(revision !== undefined ? { revision } : {}),
    ...(segmentId ? { segmentId } : {}),
    ...(startMs !== undefined ? { startMs } : {}),
    ...(endMs !== undefined ? { endMs } : {}),
    ...(quote ? { quote } : {}),
    ...(passageId ? { passageId } : {}),
  };
}

function neighborText(segments: readonly TranscriptSegment[], index: number, direction: -1 | 1): string {
  for (let i = index + direction; i >= 0 && i < segments.length; i += direction) {
    const text = segments[i].text.trim();
    if (text) return text;
  }
  return "";
}

/**
 * Locates a transcript segment by `PassageAnchorQuote` (exact match plus surrounding prefix/suffix scoring)
 * when a newer transcript revision moved or renumbered the cited passage (Z.17 E.8).
 */
export function locateTranscriptSegmentByQuote(
  segments: readonly TranscriptSegment[],
  quote: PassageAnchorQuote,
): TranscriptSegment | undefined {
  const normalized = normalizeAnchorQuote(quote);
  if (!normalized) return undefined;
  const exact = normalized.exact.trim();
  const candidates: { segment: TranscriptSegment; score: number }[] = [];

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const trimmed = segment.text.trim();
    const matchIndex = trimmed.indexOf(exact);
    if (matchIndex === -1) continue;

    let score = trimmed === exact ? 2 : 1;
    if (normalized.prefix) {
      const before = matchIndex > 0 ? trimmed.slice(0, matchIndex) : neighborText(segments, i, -1);
      if (before.endsWith(normalized.prefix)) score += 3;
      else if (before.endsWith(normalized.prefix.slice(-Math.min(8, normalized.prefix.length)))) score += 1;
    }
    if (normalized.suffix) {
      const afterStart = matchIndex + exact.length;
      const after = afterStart < trimmed.length ? trimmed.slice(afterStart) : neighborText(segments, i, 1);
      if (after.startsWith(normalized.suffix)) score += 3;
      else if (after.startsWith(normalized.suffix.slice(0, Math.min(8, normalized.suffix.length)))) score += 1;
    }
    candidates.push({ segment, score });
  }

  if (!candidates.length) return undefined;
  candidates.sort((left, right) => right.score - left.score);
  return candidates[0].segment;
}

/**
 * Pure resolution of a `transcriptSegment` anchor against a readable transcript revision:
 * 1) Exact match when revision & segmentId (& optional quote) match;
 * 2) Quote-based re-anchoring (`"moved"`) when the transcript revision changed or segment moved;
 * 3) `undefined` so the caller can attempt Step 3 (retained historical revision read-only) or refuse.
 */
export function resolveTranscriptSegmentInTranscript(
  latest: Transcript,
  target: Pick<TranscriptAnchorRouteTarget, "revision" | "segmentId" | "startMs" | "quote">,
): { status: "exact" | "moved"; segment: TranscriptSegment; startMs: number } | undefined {
  if (latest.state !== "ready") return undefined;
  const byId = target.segmentId ? latest.segments.find(item => item.segmentId === target.segmentId) : undefined;
  const sameRevision = target.revision === undefined || latest.revision === target.revision;
  const quote = normalizeAnchorQuote(target.quote);
  const quoteMatchesById = !quote || (byId !== undefined && byId.text.trim().includes(quote.exact.trim()));

  if (sameRevision && byId && quoteMatchesById) {
    return { status: "exact", segment: byId, startMs: byId.startMs };
  }

  if (quote) {
    const relocated = locateTranscriptSegmentByQuote(latest.segments, quote);
    if (relocated) {
      return { status: "moved", segment: relocated, startMs: relocated.startMs };
    }
  }

  return undefined;
}

async function resolveTranscriptIdForCall(
  callId: string,
  quote?: PassageAnchorQuote,
): Promise<{ transcriptId?: string; recording?: RecordingView }> {
  // 1) Check kept live transcripts for the call under caller's current read rights.
  try {
    const liveFound = await callCapability<{ transcript?: string }>("transcription.transcript.find", { call: callId });
    if (liveFound.transcript) return { transcriptId: liveFound.transcript };
  } catch { /* Caller may lack live transcript access or only have a recording transcript. */ }

  // 2) Check readable recordings for the call and find their transcript.
  let readableRecordings: RecordingView[] = [];
  try {
    const listed = await callCapability<{ recordings: RecordingView[] }>("recording.recording.list", { call: callId });
    readableRecordings = listed.recordings ?? [];
  } catch { /* No readable recordings for this call. */ }

  for (const recording of readableRecordings) {
    try {
      const found = await callCapability<{ transcript?: string }>("transcription.transcript.find", {
        recording: recording.id,
        sourceRevision: recording.revision,
      });
      if (found.transcript) return { transcriptId: found.transcript, recording };
    } catch { /* Try next readable recording or authorized knowledge lookup. */ }
  }

  // 3) For shared viewers of a recording transcript, locate via live-authorized knowledge search scoped to the call.
  const query = quote?.exact.trim().slice(0, 200);
  if (query && readableRecordings.length > 0) {
    try {
      const page = await callCapability<KnowledgeSearchPage>(knowledgeCapabilities.search.id, {
        query,
        module: "transcription",
        ranking: "keyword",
        limit: 10,
      });
      const hit = page.passages.find(
        passage => passage.anchor.kind === "transcriptSegment" && passage.anchor.callId === callId,
      );
      if (hit) {
        return {
          transcriptId: hit.resource.id,
          recording: readableRecordings[0],
        };
      }
    } catch { /* Unauthorized or unavailable. */ }
  }

  return {};
}

/**
 * Loads and resolves a `transcriptSegment` anchor strictly under the caller's live current read rights (Z.17 E.8):
 * - Always checks live read rights via `transcription.transcript.get` and `recording.recording.get` first;
 * - Falls back via quote search when the transcript revision changed (`status: "moved"`);
 * - Falls back to retained historical revision read-only when the quoted text itself changed (`status: "changed_readonly"`);
 * - Refuses unreadable or deleted calls cleanly (`status: "unavailable"`).
 */
export async function loadTranscriptSegmentAnchor(target: TranscriptAnchorRouteTarget): Promise<ResolvedTranscriptSegment> {
  let effective: TranscriptAnchorRouteTarget = { ...target };

  // When opened via an opaque Knowledge passage ID, verify live ACLs first and fill only missing target fields
  // so explicitly pinned URL `revision` and `quote` remain intact for `moved` / `changed_readonly` detection.
  if (effective.passageId) {
    try {
      const passage = await callCapability<KnowledgePassage>(knowledgeCapabilities.get.id, { id: effective.passageId });
      if (passage.anchor.kind !== "transcriptSegment") {
        return { status: "unavailable", reason: "not_found" };
      }
      if (effective.transcriptId && effective.transcriptId !== passage.resource.id) {
        return { status: "unavailable", reason: "not_found" };
      }
      if (effective.callId && effective.callId !== passage.anchor.callId) {
        return { status: "unavailable", reason: "not_found" };
      }
      const parsedRev = parseNonNegInt(passage.anchor.transcriptRevision);
      effective = {
        ...effective,
        transcriptId: effective.transcriptId ?? passage.resource.id,
        callId: effective.callId ?? passage.anchor.callId,
        segmentId: effective.segmentId ?? passage.anchor.segmentId,
        startMs: effective.startMs ?? passage.anchor.startMs,
        endMs: effective.endMs ?? passage.anchor.endMs,
        ...(effective.revision !== undefined ? { revision: effective.revision } : parsedRev !== undefined ? { revision: parsedRev } : {}),
        ...(effective.quote ? { quote: effective.quote } : passage.anchor.quote ? { quote: passage.anchor.quote } : {}),
      };
    } catch {
      return { status: "unavailable", reason: "unreadable" };
    }
  }

  let transcriptId = effective.transcriptId;
  let recording: RecordingView | undefined;
  if (!transcriptId && effective.callId) {
    const resolved = await resolveTranscriptIdForCall(effective.callId, effective.quote);
    transcriptId = resolved.transcriptId;
    recording = resolved.recording;
  }
  if (!transcriptId) {
    return { status: "unavailable", reason: "unreadable" };
  }

  // Rights-first read of the latest transcript under caller's live current permissions.
  let latest: Transcript;
  try {
    latest = await callCapability<Transcript>("transcription.transcript.get", { transcript: transcriptId });
  } catch {
    return { status: "unavailable", reason: "unreadable" };
  }
  if (latest.state !== "ready") {
    return { status: "unavailable", reason: "not_found" };
  }

  if (latest.recordingRef) {
    if (!recording || recording.id !== latest.recordingRef.id) {
      try {
        recording = await callCapability<RecordingView>("recording.recording.get", { recording: latest.recordingRef.id });
      } catch {
        return { status: "unavailable", reason: "unreadable" };
      }
    }
    if (effective.callId && recording.callId !== effective.callId) {
      return { status: "unavailable", reason: "unreadable" };
    }
  } else if (effective.callId && latest.liveSource?.call !== effective.callId) {
    return { status: "unavailable", reason: "unreadable" };
  }

  // Step 1 & Step 2: exact match or quote-based re-anchoring in the latest revision.
  const matched = resolveTranscriptSegmentInTranscript(latest, effective);
  if (matched) {
    return {
      status: matched.status,
      transcript: latest,
      segment: matched.segment,
      startMs: matched.startMs,
      ...(recording ? { recording } : {}),
    };
  }

  // Step 3: retained historical revision read-only when the quoted text itself was edited in a newer revision.
  if (effective.revision !== undefined && effective.revision !== latest.revision) {
    try {
      const historical = await callCapability<Transcript>("transcription.transcript.get", {
        transcript: transcriptId,
        revision: effective.revision,
      });
      const historicalSegment =
        (effective.segmentId ? historical.segments.find(item => item.segmentId === effective.segmentId) : undefined)
        ?? (effective.quote ? locateTranscriptSegmentByQuote(historical.segments, effective.quote) : undefined);
      if (historical.state === "ready" && historicalSegment) {
        return {
          status: "changed_readonly",
          transcript: historical,
          segment: historicalSegment,
          startMs: historicalSegment.startMs,
          ...(recording ? { recording } : {}),
        };
      }
    } catch { /* Historical revision not retained or unreadable. */ }
  }

  return { status: "unavailable", reason: "not_found" };
}
