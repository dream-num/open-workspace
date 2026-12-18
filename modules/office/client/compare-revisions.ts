import type { HistoricalSnapshotPayload } from "./historical-snapshot.ts";

export interface RevisionPair {
  fileId: string;
  kind: string;
  left: number;
  right: number;
}

export type Revision = Pick<HistoricalSnapshotPayload, "fileId" | "kind" | "nativeRevision" | "snapshot">;

function record(data: unknown): data is Record<string, unknown> {
  return !!data && typeof data === "object" && !Array.isArray(data);
}

function matches(pair: RevisionPair, revision: number, source: Revision) {
  if (source.fileId !== pair.fileId || source.kind !== pair.kind || source.nativeRevision !== revision) return false;
  const data = source.snapshot;
  if (!record(data) || !Number.isSafeInteger(revision) || revision < 1) return false;
  switch (pair.kind) {
    case "sheet": return record(data.sheets);
    case "doc":
    case "smartdoc": return record(data.body) && typeof data.body.dataStream === "string";
    case "slide": return record(data.slides);
    case "board": return record(data.pages ?? data.slides);
    case "base": return record(data.tables);
    default: return false;
  }
}

/** Never present a deleted or substituted revision as an empty file. */
export function comparisonInput(pair: RevisionPair, before: Revision, after: Revision) {
  if (!matches(pair, pair.left, before) || !matches(pair, pair.right, after)) return;
  return {
    fileId: pair.fileId, kind: pair.kind,
    left: { revision: pair.left, unitData: before.snapshot },
    right: { revision: pair.right, unitData: after.snapshot },
  };
}
