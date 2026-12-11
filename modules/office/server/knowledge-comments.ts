import type { IBaseSnapshot, IDocumentBody, IWorkbookData } from "@univerjs/core";
import type { IBoardData } from "@univerjs-pro/boards";
import type { ISlideData } from "@univerjs-pro/slides";
import { deserializeThreadCommentAnchor, ThreadCommentAnchorKind } from "@univerjs/thread-comment";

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

function ordered<T>(ids: readonly string[] | undefined, entries: Record<string, T> | undefined, visible: (entry: T) => boolean) {
  const found = new Map<string, T>();
  if (!entries) return found;
  for (const id of ids ?? []) {
    if (!Object.hasOwn(entries, id)) continue;
    const entry = entries[id];
    if (entry && visible(entry)) found.set(id, entry);
  }
  return found;
}

const shown = (entry: { visible?: boolean }) => entry.visible !== false;
export const visibleSheets = (book: IWorkbookData) => ordered(book.sheetOrder, book.sheets, sheet => !sheet.hidden);
export const visibleSlides = (deck: ISlideData) => ordered(deck.slideOrder, deck.slides, shown);
export const visibleBoardPages = (board: IBoardData) => ordered(board.pageOrder ?? board.slideOrder, board.pages ?? board.slides, shown);

type Page = { elementOrder: readonly string[]; elements: Record<string, { visible?: boolean }> };
function pageThread(pages: ReadonlyMap<string, Page>, kind: "slide" | "board") {
  const position = kind === "slide" ? ThreadCommentAnchorKind.SLIDE_POSITION : ThreadCommentAnchorKind.BOARD_POSITION;
  const element = kind === "slide" ? ThreadCommentAnchorKind.SLIDE_ELEMENT : ThreadCommentAnchorKind.BOARD_ELEMENT;
  return (id: string, ref: string) => {
    const page = pages.get(id);
    if (!page) return false;
    const anchor = deserializeThreadCommentAnchor(ref);
    if (anchor && "pageId" in anchor && anchor.pageId && anchor.pageId !== id) return false;
    if (anchor?.kind === position) return true;
    if (anchor && (anchor.kind !== element || !("elementId" in anchor))) return false;
    const target = anchor && "elementId" in anchor ? anchor.elementId : ref;
    const entry = page.elements?.[target];
    return !!entry && Object.hasOwn(page.elements, target) && !!page.elementOrder?.includes(target) && shown(entry);
  };
}

/** Whether what a comment stands on, named by its sub unit and its `ref`, is there to see. */
export function commentVisible(kind: string, snapshot: unknown): (id: string, ref: string) => boolean {
  if (kind === "sheet") { const sheets = visibleSheets(snapshot as IWorkbookData); return id => sheets.has(id); }
  if (kind === "slide") return pageThread(visibleSlides(snapshot as ISlideData), kind);
  if (kind === "board") return pageThread(visibleBoardPages(snapshot as IBoardData), kind);
  if (kind === "base") {
    const base = snapshot as IBaseSnapshot;
    return (id, ref) => {
      const records = base.tables?.[id]?.records;
      if (!records || !base.tableOrder?.includes(id) || !Object.hasOwn(base.tables, id)) return false;
      const anchor = deserializeThreadCommentAnchor(ref);
      if (anchor && (anchor.kind !== ThreadCommentAnchorKind.BASE_RECORD || anchor.tableId !== id)) return false;
      const recordId = anchor?.recordId ?? ref;
      return Object.hasOwn(records, recordId) && Boolean(records[recordId]);
    };
  }
  return () => true;
}

export function commentLocations(kind: string, snapshot: unknown) {
  const found: { subUnitId: string; thread: SavedThread }[] = [];
  const resource = resources[kind] && savedResource<Record<string, SavedThread[]>>(snapshot, resources[kind]);
  if (resource && typeof resource === "object") {
    const visible = commentVisible(kind, snapshot);
    for (const [subUnitId, threads] of Object.entries(resource)) {
      if (!Array.isArray(threads)) continue;
      for (const thread of threads) {
        if (thread && typeof thread.threadId === "string" && thread.threadId && typeof thread.id === "string" &&
            typeof thread.ref === "string" && !thread.parentId && visible(subUnitId, thread.ref)) found.push({ subUnitId: subUnitId || (snapshot as { id: string }).id, thread });
      }
    }
  }
  return found;
}
