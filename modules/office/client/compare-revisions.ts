import { comparisonOf } from "./compare.ts";
import type { HistoricalSnapshotPayload } from "./historical-snapshot.ts";

export interface RevisionPair {
  fileId: string;
  kind: string;
  left: number;
  right: number;
}

type Revision = Pick<HistoricalSnapshotPayload, "fileId" | "kind" | "nativeRevision" | "snapshot">;

// As in MergeReview, keep one extra result so a partial list never looks complete.
export const comparisonPreviewSize = 50;

function matches(pair: RevisionPair, revision: number, source: Revision) {
  if (source.fileId !== pair.fileId || source.kind !== pair.kind || source.nativeRevision !== revision) return false;
  const data = source.snapshot;
  if (!data || typeof data !== "object") return false;
  if (pair.kind === "sheet") {
    return "sheets" in data && data.sheets !== null && typeof data.sheets === "object" && !Array.isArray(data.sheets);
  }
  return "body" in data && data.body !== null && typeof data.body === "object"
    && "dataStream" in data.body && typeof data.body.dataStream === "string";
}

/** Never compare a different file, a substituted live revision, or an unavailable snapshot as empty. */
export function compareRevisions(pair: RevisionPair, before: Revision, after: Revision) {
  const { kind, left, right } = pair;
  if (kind !== "sheet" && kind !== "doc" && kind !== "smartdoc") return undefined;
  if (!matches(pair, left, before) || !matches(pair, right, after)) return undefined;
  return comparisonOf(kind)?.(before.snapshot, after.snapshot, comparisonPreviewSize + 1);
}
