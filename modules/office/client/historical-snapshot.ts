import type { FileVersionApprovalStamp } from "@open-workspace/core/drive-approvals";
import { documentRoute } from "@open-workspace/core/navigation";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { callCapability } from "@open-workspace/client-core/capabilities";
import { formFactor } from "@open-workspace/client-core/form-factor";
import { translate, type Locale } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import type { OfficeKind } from "./kinds";
import type { EditorSession } from "./session";
import "./settings.css";

/*
 * Read-only historical snapshot viewer for Office files (ADR 0081, ADR 0117).
 *
 * Opens a materialized historical Univer revision read-only for any caller with live `read`
 * permission (viewers included), displays its immutable Drive version & approval stamps, focuses
 * the pinned cell/range/paragraph when available, and returns cleanly to the live editor.
 */

export interface HistoricalSnapshotPayload {
  fileId: string;
  name: string;
  kind: string;
  nativeRevision: number;
  currentRevision: number;
  isHistorical: boolean;
  versionNumber?: number;
  createdAt?: number;
  createdByName?: string;
  note?: string;
  approvals: FileVersionApprovalStamp[];
  snapshot: unknown;
}

export interface SnapshotFocusHint {
  sheetId?: string;
  row?: number;
  column?: number;
  startRow?: number;
  endRow?: number;
  startColumn?: number;
  endColumn?: number;
  start?: number;
  segmentId?: string;
  slideId?: string;
  quoteExact?: string;
}

/**
 * Fetches the exact live Univer native collaboration revision token (`collab:<N>`) for pinning
 * evidence and comment stances, falling back cleanly to Drive's content revision.
 */
export async function resolvePinnedFileRevision(fileId: string, fallbackRevision: string): Promise<string> {
  try {
    const info = await callCapability<{ nativeRevision?: number }>("office.version.current", { id: fileId });
    if (typeof info?.nativeRevision === "number" && Number.isInteger(info.nativeRevision) && info.nativeRevision >= 1) {
      return `collab:${info.nativeRevision}`;
    }
  } catch {
    // Non-collaborative or minimal server fallback.
  }
  return fallbackRevision;
}

export async function fetchHistoricalSnapshot(input: {
  id: string;
  revision?: string;
  nativeRevision?: number;
  docVersion?: number;
}): Promise<HistoricalSnapshotPayload | undefined> {
  try {
    return await callCapability<HistoricalSnapshotPayload>("office.version.snapshot", input);
  } catch {
    return undefined;
  }
}

export interface MountedHistoricalSnapshot {
  dispose(): void;
}

function stripSnapshotParams(fileId: string): string {
  const base = "#" + documentRoute(fileId);
  return base;
}

function cleanDisplayNote(note?: string): string {
  if (!note) return "";
  return note.replace(/\bcollab:\d+\s*(?:·\s*)?/, "").trim();
}

export async function mountHistoricalSnapshotOverlay(options: {
  container: HTMLElement;
  fileId: string;
  kind: string;
  locale: Locale;
  payload: HistoricalSnapshotPayload;
  focus?: SnapshotFocusHint;
  onOpenEditHistory?: () => void;
  onClose?: () => void;
}): Promise<MountedHistoricalSnapshot> {
  const { container, fileId, kind, locale, payload, focus, onOpenEditHistory, onClose } = options;
  const hostParent = container.parentElement ?? container;
  if (getComputedStyle(hostParent).position === "static") {
    hostParent.style.position = "relative";
  }

  const overlay = document.createElement("section");
  overlay.className = "office-historical-overlay";
  overlay.dataset.testid = "historical-snapshot-viewer";
  overlay.dataset.nativeRevision = String(payload.nativeRevision);
  if (payload.versionNumber !== undefined) {
    overlay.dataset.docVersion = String(payload.versionNumber);
  }
  overlay.setAttribute("aria-label", translate("office.snapshot.viewingRevision", locale, { revision: String(payload.nativeRevision) }));

  const banner = document.createElement("header");
  banner.className = "office-historical-banner";
  banner.setAttribute("role", "status");
  banner.dataset.testid = "historical-snapshot-banner";

  const info = document.createElement("div");
  info.className = "office-historical-info";

  const title = document.createElement("strong");
  title.className = "office-historical-title";
  title.textContent = payload.versionNumber !== undefined
    ? translate("office.snapshot.viewingVersion", locale, { version: String(payload.versionNumber) })
    : translate("office.snapshot.viewingRevision", locale, { revision: String(payload.nativeRevision) });
  info.appendChild(title);

  const metaParts: string[] = [];
  if (payload.createdByName) metaParts.push(payload.createdByName);
  const note = cleanDisplayNote(payload.note);
  if (note) metaParts.push(note);
  if (payload.isHistorical) {
    metaParts.push(translate("office.snapshot.currentVersionNote", locale, { current: String(payload.currentRevision) }));
  }
  if (metaParts.length > 0) {
    const meta = document.createElement("span");
    meta.className = "office-historical-meta";
    meta.textContent = metaParts.join(" · ");
    info.appendChild(meta);
  }

  if (payload.approvals.length > 0) {
    const stamps = document.createElement("div");
    stamps.className = "office-historical-stamps";
    for (const stamp of payload.approvals) {
      const chip = document.createElement("span");
      chip.className = "office-historical-stamp";
      chip.dataset.testid = "historical-snapshot-approval-stamp";
      chip.textContent = stamp.summary;
      stamps.appendChild(chip);
    }
    info.appendChild(stamps);
  }

  const actions = document.createElement("div");
  actions.className = "office-historical-actions";

  let session: EditorSession | undefined;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    try {
      session?.dispose();
    } catch {
      // Ignore disposal errors from an already-unmounted canvas.
    }
    session = undefined;
    overlay.remove();
  };

  if (onOpenEditHistory) {
    const historyBtn = document.createElement("button");
    historyBtn.type = "button";
    historyBtn.className = "text-button";
    historyBtn.textContent = translate("office.snapshot.openEditHistory", locale);
    historyBtn.addEventListener("click", () => {
      dispose();
      onOpenEditHistory();
    });
    actions.appendChild(historyBtn);
  }

  const latestBtn = document.createElement("button");
  latestBtn.type = "button";
  latestBtn.className = "primary";
  latestBtn.dataset.testid = "historical-snapshot-view-latest";
  latestBtn.textContent = translate("office.snapshot.viewLatest", locale);
  latestBtn.addEventListener("click", () => {
    dispose();
    onClose?.();
    const target = stripSnapshotParams(fileId);
    if (window.location.hash !== target) {
      window.location.hash = target;
    }
  });
  actions.appendChild(latestBtn);

  banner.append(info, actions);

  const canvasHost = document.createElement("div");
  canvasHost.className = "office-historical-canvas univer-host";
  canvasHost.dataset.testid = "historical-snapshot-canvas";
  const loading = document.createElement("p");
  loading.className = "office-historical-loading";
  loading.textContent = translate("office.snapshot.loading", locale);
  canvasHost.appendChild(loading);

  overlay.append(banner, canvasHost);
  hostParent.appendChild(overlay);

  try {
    const { load } = await import("./registry");
    if (disposed) return { dispose };
    const product = await load(kind as OfficeKind);
    if (disposed) return { dispose };
    canvasHost.replaceChildren();
    const syntheticFile: WorkspaceFile = {
      id: payload.fileId,
      name: payload.name,
      kind: payload.kind,
      parentId: null,
      createdAt: payload.createdAt ?? Date.now(),
      modifiedAt: payload.createdAt ?? Date.now(),
      capabilities: {
        canRead: true, canComment: false, canEdit: false, canCreateChild: false,
        canMove: false, canTrash: false, canDelete: false, canSeeAccess: false,
        canShare: false, canManageAccess: false, canCopy: true, canDuplicate: false,
        canPrint: true, canDownload: false, canExport: false, canReadHistory: false,
      },
    };
    const mounted = await product.mount(canvasHost, syntheticFile, payload.snapshot, {
      locale,
      formFactor: formFactor(),
      readOnly: true,
    }) as unknown as EditorSession;
    if (disposed) {
      mounted.dispose();
      return { dispose };
    }
    session = mounted;

    // Best-effort focus on the exact pinned cell, range, paragraph, or slide inside the historical snapshot.
    if (focus && mounted.focusPassage) {
      const resource = { workspace: "default", type: FILE_RESOURCE, id: payload.fileId };
      const rev = String(payload.nativeRevision);
      if (focus.sheetId && focus.row !== undefined && focus.column !== undefined) {
        await Promise.resolve(mounted.focusPassage({
          id: "historical-cell",
          resource,
          revision: rev,
          anchor: { kind: "cell", sheetId: focus.sheetId, row: focus.row, column: focus.column },
          language: "und",
          text: focus.quoteExact ?? "",
          updatedAt: Date.now(),
        })).catch(() => false);
      } else if (
        focus.sheetId && focus.startRow !== undefined && focus.endRow !== undefined
        && focus.startColumn !== undefined && focus.endColumn !== undefined
      ) {
        await Promise.resolve(mounted.focusPassage({
          id: "historical-range",
          resource,
          revision: rev,
          anchor: {
            kind: "range",
            sheetId: focus.sheetId,
            startRow: focus.startRow,
            endRow: focus.endRow,
            startColumn: focus.startColumn,
            endColumn: focus.endColumn,
          },
          language: "und",
          text: focus.quoteExact ?? "",
          updatedAt: Date.now(),
        })).catch(() => false);
      } else if (focus.start !== undefined) {
        await Promise.resolve(mounted.focusPassage({
          id: "historical-paragraph",
          resource,
          revision: rev,
          anchor: { kind: "paragraph", start: focus.start, ...(focus.segmentId ? { segmentId: focus.segmentId } : {}) },
          language: "und",
          text: focus.quoteExact ?? "",
          updatedAt: Date.now(),
        })).catch(() => false);
      } else if (focus.slideId) {
        await Promise.resolve(mounted.focusPassage({
          id: "historical-slide",
          resource,
          revision: rev,
          anchor: { kind: "slide", slideId: focus.slideId },
          language: "und",
          text: focus.quoteExact ?? "",
          updatedAt: Date.now(),
        })).catch(() => false);
      }
    }
  } catch {
    if (!disposed) {
      dispose();
    }
    throw new Error("Historical snapshot viewer could not mount.");
  }

  return { dispose };
}
