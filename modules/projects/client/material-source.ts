import { kindById, type FileRevisions } from "@open-workspace/client-core/apps";
import { can, contentRevision, isContainer, type WorkspaceFile } from "@open-workspace/client-core/model";
import { fileAsNow } from "@open-workspace/client-core/storage";
import { viewerFor } from "@open-workspace/client-core/uploads";
import type { GoalBinding } from "@open-workspace/core/projects";

export interface MaterialSource {
  file: WorkspaceFile;
  current: number;
  provider?: FileRevisions;
}

export async function materialSource(id: string, signal: AbortSignal, listed?: WorkspaceFile): Promise<MaterialSource | undefined> {
  const file = listed ?? await fileAsNow(encodeURIComponent(id));
  if (signal.aborted || !file || file.id !== id || file.trashedAt || file.source || isContainer(file.kind) || !can(file, "canRead")) return;
  const kind = kindById(file.kind);
  if (!kind?.editor && !kind?.View) return;
  const provider = await kind.revisions?.();
  if (signal.aborted) return;
  const current = provider ? await provider.current(id, signal) : contentRevision(file);
  if (current && Number.isSafeInteger(current) && current > 0) return { file, current, provider };
}

// A Drive content revision is a save timestamp. It must never be sent to a native revision viewer.
export function nativePin(item: GoalBinding): number | undefined {
  const token = item.pinnedRevision?.match(/^collab:(\d+)$/);
  const value = item.pinnedNativeRevision ?? (token ? Number(token[1]) : undefined);
  if (!value || value < 1 || !Number.isSafeInteger(value) || (token && Number(token[1]) !== value)) return;
  return value;
}

export function canCompareUpload(file: WorkspaceFile) {
  return file.kind === "upload" && ["text", "markdown", "image", "pdf"].includes(viewerFor(file));
}
