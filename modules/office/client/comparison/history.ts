import { ErrorCode, type IFetchMissingChangesetsResponse } from "@univerjs/protocol";
import { createWorktreeCollaborationConfig, WorktreeClient } from "@univerjs-pro/collaboration-worktree-client";
import { comparisonType, type ComparisonInput } from "./engine";

const trunk = "/universer-api/snapshot";

// Read only the missing interval via the same permission-checked service as the editor.
// An incomplete response (including a compacted range) cannot establish alignment.
async function interval(url: string, file: string, type: number, start: number, end: number, signal: AbortSignal) {
  if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(end) || end < start) return;
  if (start === end) return [];
  const response = await fetch(`${url}/${type}/unit/${encodeURIComponent(file)}/fetchmissing?from=${start}&to=${end}`, { signal });
  if (!response.ok) return;
  const { changesets, error } = await response.json() as IFetchMissingChangesetsResponse;
  if (error && error.code !== ErrorCode.OK) return;
  if (!Array.isArray(changesets) || changesets.length !== end - start) return;
  if (!changesets.every((change, index) => change.unitID === file && Number(change.type) === type
    && change.revision === start + index + 1 && Array.isArray(change.mutations))) return;
  return changesets;
}

export async function historyFor(input: ComparisonInput, cancelled: AbortSignal, worktreeID?: string) {
  const { fileId, kind, left, right } = input;
  const type = comparisonType(kind);
  if (!type || !left.revision) return;
  const signal = AbortSignal.any([cancelled, AbortSignal.timeout(5000)]);
  try {
    if (worktreeID) {
      const origin = window.location.origin;
      const client = new WorktreeClient({ origin, fetch: (url, init) => fetch(url, { ...init, signal }) });
      const branch = await client.getWorktree(worktreeID);
      const unit = branch.units.find(candidate => candidate.unitID === fileId);
      // A transformed merge preview is no longer the original branch head.
      if (!unit?.readyDraftHeadRevision || unit.baselineTrunkRevision !== left.revision) return;
      const { snapshotServerUrl } = createWorktreeCollaborationConfig({ origin, worktreeID });
      if (!snapshotServerUrl) return;
      const changes = await interval(snapshotServerUrl, fileId, type, left.revision, unit.readyDraftHeadRevision, signal);
      if (changes) return { commonBaseRevision: left.revision, leftChangesets: [], rightChangesets: changes };
    } else if (right.revision) {
      const from = Math.min(left.revision, right.revision);
      const changes = await interval(trunk, fileId, type, from, Math.max(left.revision, right.revision), signal);
      if (changes) return {
        commonBaseRevision: from,
        leftChangesets: left.revision === from ? [] : changes,
        rightChangesets: right.revision === from ? [] : changes,
      };
    }
  } catch { /* The two authorized snapshots stay usable if history cannot be read. */ }
}
