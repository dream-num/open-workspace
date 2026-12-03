import type { IDocumentBody } from "@univerjs/core";

type Reply = { id: string; threadId: string; text?: IDocumentBody };
interface SavedThread extends Reply { ref: string; parentId?: string; children?: Reply[] }

// The persisted SDK resource contains root locations. Collaboration stores the live thread bodies separately.
const resources: Record<string, string> = { sheet: "SHEET_UNIVER_THREAD_COMMENT_PLUGIN", doc: "DOC_UNIVER_THREAD_COMMENT_PLUGIN",
  smartdoc: "DOC_UNIVER_THREAD_COMMENT_PLUGIN", slide: "SLIDE_UNIVER_THREAD_COMMENT_PLUGIN", base: "BASE_UNIVER_THREAD_COMMENT_PLUGIN",
  board: "BOARD_UNIVER_THREAD_COMMENT_PLUGIN" };

export function savedResource<T>(snapshot: unknown, name: string): T | undefined {
  const items = (snapshot as { resources?: { name: string; data: string }[] } | undefined)?.resources;
  if (!Array.isArray(items)) return;
  const data = items.find(item => item?.name === name)?.data;
  if (typeof data !== "string" || !data) return;
  try { return JSON.parse(data) ?? undefined; }
  catch { return undefined; }
}

export function commentLocations(kind: string, snapshot: unknown) {
  const found: { subUnitId: string; thread: SavedThread }[] = [];
  const resource = resources[kind] && savedResource<Record<string, SavedThread[]>>(snapshot, resources[kind]);
  if (resource && typeof resource === "object") {
    for (const [subUnitId, threads] of Object.entries(resource)) {
      if (!Array.isArray(threads)) continue;
      for (const thread of threads) {
        if (thread && typeof thread.threadId === "string" && thread.threadId && typeof thread.id === "string" &&
            typeof thread.ref === "string" && !thread.parentId) found.push({ subUnitId: subUnitId || (snapshot as { id: string }).id, thread });
      }
    }
  }
  return found;
}
