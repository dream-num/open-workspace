import { Menu } from "@base-ui/react/menu";
import { PersonChip } from "../people/PersonCard";
import { openedPartnerPlace } from "../account";
import { ArrowLeft, CircleAlert, CloudCheck, CloudUpload, EllipsisVertical, Eye, FolderInput, History, Link, Lock, MessageSquareText, Star, UserPlus, StarFilled } from "../ui/icons";
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type RefObject } from "react";
import type { FileCapabilities } from "@open-workspace/core/access";
import type { FileSyncFreshness } from "@open-workspace/core/data-sync";
import type { ReturnTarget } from "@open-workspace/core/navigation";
import { memberPicture } from "@open-workspace/core/member-portraits";
import { callCapability, partsRefused } from "../capabilities";
import { AccountMenu, Avatar } from "../AccountMenu";
import { AppPanels } from "../panels";
import { declareMessages, getLocale, loadLocale, nounParams, translate, translateText, useLocale } from "../i18n";
import { chooseInterfaceLocale } from "../localization";
import { coverAfterEditing } from "../covers";
import { appName, appOfKind, describe, editorFor, kindById, messagesOf, returnLabel, type FileViewProps } from "../apps";
import { useFormFactor, type FormFactor } from "../formFactor";
import { DetailsDialog } from "../FileDetails";
import { can, formatActivity, portableSnapshot, type Kind, type WorkspaceFile } from "../model";
import { session as whoIsHere, useSession } from "../account";
import { EditorGoalSlot } from "../project-identity";
import { PanelButtons } from "../panels";
import { LoadingBar } from "../ui/LoadingBar";
import { provideSurface } from "../surface";
import { composing, limited, limitedInput, NAME_LENGTH } from "../text";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { CHANGED_ELSEWHERE, contentRevision, type DraftReason, type FileDraft } from "@open-workspace/core/files";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import {
  createFile, discardDraft, discardFreshFile, draftAsCopy, draftOf, duplicateFile, fileAsNow, filesChanged, filesPlace, isFreshFile, keepDraft, keepFreshFile, listFiles,
  markFreshFile, openForCollaboration, readContent, readDraft, saveContent, sharingHere, takePreviewSnapshot, updateFile,
} from "../storage";
import { entryLabel, isAvailable, menuTexts, reasonFor, reasonText, shortcutText, type MenuAction, type MenuEntry, type MenuGroup } from "../ui/menu";
import { arrangeEditor } from "./arrangement";
import { editorFrame } from "../frames/own";
import { PageSurface } from "../frames/PageSurface";
import { claimEditorFocus } from "../ui/focus";
import { MenuBar } from "../ui/MenuBar";
import { Toolbar, toolTexts, type ToolEntry } from "../ui/Toolbar";
import { currentPack, loadSkinPart } from "../interface";
import { download, FileDialog, Popover, ProductIcon, ShareDialog } from "../shell";
import { useOfflineFiles } from "../home/offline";
import { serverStatus } from "../server";
import type { AppActions, EditorContext, EditorDialogProps, EditorModule, EditorSession, SelectionFormat } from "./session";
import { DraftDialog, type DraftPlace } from "./DraftDialog";

void loadSkinPart("editor");
const PartsRefused = lazy(() => import("../PartsRefused"));

type Control = () => unknown;
/** `connecting`: a collaborated document waits for its connection to the server, as after a reload. */
type SaveState = "saved" | "saving" | "connecting" | "error";
interface Loaded { session: EditorSession; product: EditorModule }
/**
 * What the person changed when saving was refused or kept failing (ENT-001, ENT-002): the editor's content then, where it
 * is kept, and whether this open editor is the one that met it. Held in memory only, never in the browser's storage: the
 * server keeps it as a draft beside the file (storage.ts).
 */
interface Unsaved { reason: DraftReason; place: DraftPlace; content?: unknown; preview: string; live: boolean; open: boolean }
/** How many failed saves in a row count as saving that keeps failing (ENT-002). */
const FAILING = 3;
/** How often changes not yet kept as a draft are handed to the server again, in milliseconds. */
const DRAFT_RETRY = 10_000;

/** Finds a menu entry by ID, so a title bar button can run the same action as its menu entry. */
function findEntry<C>(entries: MenuEntry<C>[], id: string): MenuAction<C> | undefined {
  for (const entry of entries) {
    if (entry === "separator") continue;
    if (entry.id === id) return entry;
    const nested = entry.children && findEntry(entry.children, id);
    if (nested) return nested;
  }
}

function hasReviewToolbar(file: WorkspaceFile) {
  return file.kind === "doc" || file.kind === "smartdoc" || file.kind === "slide";
}

function menuAllowed(id: string, file: WorkspaceFile) {
  if (id.startsWith("view.watermark.")) return can(file, "canEdit");
  if (id === "file.rename") return can(file, "canEdit");
  if (hasReviewToolbar(file)) {
    if (id === "insert.comment") return can(file, "canComment");
    if (id === "file.move") return can(file, "canMove");
    if (id === "file.trash") return can(file, "canTrash");
    if (id === "edit.cut") return can(file, "canCopy") && can(file, "canEdit");
    if (/^(insert|format|slide|arrange)\./.test(id) || /^edit\.(undo|redo|paste|delete|duplicate)/.test(id)
      || ["file.rename", "file.page-setup", "view.motion"].includes(id)) return can(file, "canEdit");
  }
  if (id === "edit.copy" || id === "edit.cut") return can(file, "canCopy");
  if (id === "file.print") return can(file, "canPrint");
  if (id === "file.copy") return can(file, "canDuplicate");
  if (id === "file.download.snapshot") return can(file, "canDownload");
  if (id === "file.download.pdf" && file.kind !== "pdf") return can(file, "canExport") && can(file, "canPrint");
  if (id.startsWith("file.download.")) return can(file, "canExport");
  return true;
}

function restrictMenu(entry: MenuEntry<EditorContext>, file: WorkspaceFile): MenuEntry<EditorContext> {
  if (entry === "separator") return entry;
  if (entry.children) return {
    ...entry, children: entry.children.map((child) => restrictMenu(child, file)),
    ...(entry.id === "view.watermark" && !can(file, "canEdit") ? { reason: "access" as const } : {}),
    ...(entry.id === "file.download" && !can(file, "canDownload") && !can(file, "canExport") ? { reason: "access" as const } : {}),
  };
  return menuAllowed(entry.id, file) ? entry : { ...entry, run: undefined, panel: undefined, reason: "access" };
}

function restrictTool(entry: ToolEntry<EditorContext>, file: WorkspaceFile): ToolEntry<EditorContext> {
  return entry !== "separator" && entry.type === "button" && entry.id === "tool.print" && !can(file, "canPrint")
    ? { ...entry, run: undefined, reason: "access" } : entry;
}

function readFormat(session: EditorSession): SelectionFormat {
  try {
    return session.selectionFormat?.() ?? {};
  } catch {
    // There may be no selection yet, for example while the unit is still loading.
    return {};
  }
}

/**
 * How the platform opens a file whose kind names an editor module. An editor is mounted in one language, so a
 * change of language mounts it again and it can load what it needs for the new one.
 */
export default function EditorShell({ file, back, returnTo }: FileViewProps) {
  const locale = useLocale();
  const closing = useRef(Promise.resolve());
  const access = kindById(file.kind)?.mountCapabilities?.map(key => can(file, key)) ?? [];
  const viewport = useFormFactor();
  const [dialogForm, setDialogForm] = useState<FormFactor>();
  const form = dialogForm ?? viewport;
  const reviewOnPhone = form === "mobile" && hasReviewToolbar(file) && !can(file, "canEdit");
  return <Editor key={JSON.stringify([locale, form, reviewOnPhone, ...access])} form={form} setDialogForm={setDialogForm}
    reviewOnPhone={reviewOnPhone} file={file} kind={file.kind} back={back} closing={closing} returnTo={returnTo}/>;
}

/** The module that edits a kind of file, as the kind's app declares it. */
async function loadEditor(kind: Kind, form: FormFactor) {
  const found = kindById(kind);
  const load = found && editorFor(found, form);
  if (!load) throw new Error(translate("workspace.noEditorInstalled", undefined, nounParams(describe(kind).plural)));
  const module = await load();
  // The module may have declared messages of its own, such as its menus; their translations load before it draws.
  await loadLocale();
  return module;
}

/** The frame around one open file: title bar, menu bar, toolbar, saving, and the editor's own canvas. */
function Editor({ file, kind, back, closing, returnTo, reviewOnPhone, form, setDialogForm }: {
  reviewOnPhone: boolean; file: WorkspaceFile; kind: Kind; back: string; returnTo?: ReturnTarget;
  closing: RefObject<Promise<void>>; form: FormFactor; setDialogForm(form?: FormFactor): void;
}) {
  const locale = useLocale();
  const t = (text: string) => translate(text, locale);
  const shell = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const roster = useRef<HTMLUListElement>(null);
  const initial = useRef(file);
  const flushRef = useRef<(options?: { allowOffline?: boolean }) => Promise<void>>(async () => {});
  const [loaded, setLoaded] = useState<Loaded>();
  const [people, setPeople] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    setPeople([]);
    return loaded?.session.collaboration?.people?.(setPeople);
  }, [loaded]);

  const [saveState, setSaveState] = useState<SaveState>("saved");
  const currentSession = useSession();
  const workspace = currentSession?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  const [aiMark, setAiMark] = useState<{ activeText: boolean; editedHistory: boolean; containsAi: boolean }>({ activeText: false, editedHistory: false, containsAi: false });
  useEffect(() => {
    if (!currentSession?.principal) return;
    let alive = true;
    void callCapability<{ containsAiGenerated?: boolean; textMarks?: { humanEdited: boolean }[] }>(
      "models.disclosure.inspect",
      { fileId: file.id },
    ).then((res) => {
      if (!alive || !res) return;
      const marks = res.textMarks ?? [];
      setAiMark({
        activeText: marks.some((m) => !m.humanEdited),
        editedHistory: marks.length > 0 && marks.every((m) => m.humanEdited),
        containsAi: Boolean(res.containsAiGenerated),
      });
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [currentSession?.principal, file.id, saveState]);
  // What is selected in the open file, for a reader such as Copilot: the editor says it when it can (surface.ts).
  useEffect(() => {
    const describe = loaded?.session.surface;
    if (!describe) return;
    const app = appOfKind(kind);
    const ref = { workspace, type: FILE_RESOURCE, id: file.id };
    return provideSurface(() => {
      const own = describe(saveState === "saved");
      return {
        moduleId: app?.service ?? app?.id ?? "workspace", surfaceId: `${kind}:${file.id}`, resources: [ref], revision: String(contentRevision(file)),
        providerId: own.providerId, ...(own.selection === undefined ? {} : { selection: own.selection }), ...(own.viewState === undefined ? {} : { viewState: own.viewState }),
        ...(own.contentRefs?.length ? { contentRefs: own.contentRefs.map((entry) => ({ ...entry, resource: ref })) } : {}),
      };
    }, "editor");
  }, [loaded, file, kind, workspace, saveState]);
  const [stage, setStage] = useState(0);
  const [, setRevision] = useState(0);
  const offlineFiles = useOfflineFiles();
  const [zoom, setZoom] = useState(1);
  const [initializationError, setInitializationError] = useState("");
  const [actionError, setActionError] = useState("");
  // Google's "Hide the menus": the title and the menu bar go away and the toolbar stays (Ctrl+Shift+F).
  const [menusHidden, setMenusHidden] = useState(false);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if (composing(event)) return;
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyF") { event.preventDefault(); setMenusHidden((hidden) => !hidden); }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  const [title, setTitle] = useState(file.name);
  const [attempt, setAttempt] = useState(0);
  /** How often the document was opened again by itself after a conflict with the server. */
  const reopened = useRef(0);
  const [server, setServer] = useState(false);
  const [busy, setBusy] = useState("");
  // The move and details dialogs read the file catalog when they open.
  const [panel, setPanel] = useState<{ type: "move" | "details" | "share"; files: WorkspaceFile[] }>();
  // A viewer or a commenter opens the file to read it (W5): nothing is saved, and the editor is told when it can be.
  const editable = can(file, "canEdit");
  const permissions = JSON.stringify(file.capabilities);
  const canCopy = can(file, "canCopy");
  const canPrint = can(file, "canPrint");
  const [ProductDialog, setProductDialog] = useState<ComponentType<EditorDialogProps>>();
  const [refusedParts, setRefusedParts] = useState<ReturnType<typeof partsRefused>>();
  const dialogOpen = Boolean(panel || ProductDialog || refusedParts);
  const selectAllRef = useRef<(() => void) | undefined>(undefined);
  // Dual-screen slideshow audience windows open the same file URL with `?playMode=1`: keep only the canvas visible.
  const audienceMode = kind === "slide" && new URLSearchParams(window.location.search).get("playMode") === "1";
  // Keep Mod+A from selecting the editor's header/menu/toolbar DOM across all Office products when focus is outside inputs.
  useEffect(() => {
    const onSelectAll = (event: KeyboardEvent) => {
      if (event.defaultPrevented || composing(event) || dialogOpen) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.code !== "KeyA") return;
      const target = event.target;
      if (target instanceof Element && target.closest('input, textarea, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="dialog"], .side-panel')) return;
      if (target === document.body || target === document.documentElement || (target instanceof Node && shell.current?.contains(target))) {
        event.preventDefault();
        selectAllRef.current?.();
      }
    };
    window.addEventListener("keydown", onSelectAll);
    return () => window.removeEventListener("keydown", onSelectAll);
  }, [dialogOpen]);
  useEffect(() => {
    if (canCopy && canPrint) return;
    const fromEditor = (event: Event) => (event.target instanceof Node && host.current?.contains(event.target))
      // Sheets can listen at the page when no cell or other control has focus.
      || (!dialogOpen && event.target === document.body && document.activeElement === document.body);
    const block = (event: Event) => { event.preventDefault(); event.stopImmediatePropagation(); };
    const clipboard = (event: ClipboardEvent) => { if (fromEditor(event)) block(event); };
    const shortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !fromEditor(event)) return;
      const key = event.key.toLowerCase();
      if ((!canCopy && (key === "c" || key === "x")) || (!canPrint && key === "p")) block(event);
    };
    if (!canCopy) {
      window.addEventListener("copy", clipboard, true);
      window.addEventListener("cut", clipboard, true);
    }
    window.addEventListener("keydown", shortcut, true);
    return () => {
      window.removeEventListener("copy", clipboard, true);
      window.removeEventListener("cut", clipboard, true);
      window.removeEventListener("keydown", shortcut, true);
    };
  }, [canCopy, canPrint, dialogOpen]);
  /** Set to `file.id` while leaving an untouched newly-created file so cleanup does not save, flush, or show access-lost. */
  const discardingIdRef = useRef<string | undefined>(undefined);
  // On a workspace server the file's access is asked again every few seconds while it is open (AUTH-08): a change
  // reaches the page's list, and access taken away closes the document here.
  const [lost, setLost] = useState(false);
  // A product dialog can hold unsent feedback and selections. Let it reflow while its editor stays mounted.
  useLayoutEffect(() => {
    if (!ProductDialog || lost) return;
    setDialogForm(form);
    return () => setDialogForm(undefined);
  }, [ProductDialog, lost, form, setDialogForm]);
  useEffect(() => {
    if (!sharingHere()) return;
    let live = true;
    const check = async () => {
      if (discardingIdRef.current === file.id) return;
      const now = await fileAsNow(file.id).catch(() => undefined);
      if (!live || now === undefined || discardingIdRef.current === file.id) return;
      if (now === null) setLost(true);
      else if (now.role !== file.role || JSON.stringify(now.capabilities) !== permissions) filesChanged();
    };
    const timer = window.setInterval(() => void check(), 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, [file.id, file.role, permissions]);
  const [note, setNote] = useState("");
  // BP52 section 4.2: sync freshness bar on synced spreadsheets and smart tables (last synced time, flow name, and Sync now).
  const [freshness, setFreshness] = useState<FileSyncFreshness>();
  const [syncingNow, setSyncingNow] = useState(false);
  useEffect(() => {
    if (!sharingHere() || (kind !== "sheet" && kind !== "base")) { setFreshness(undefined); return; }
    let live = true;
    void callCapability<{ synced: boolean; freshness?: FileSyncFreshness }>("automation.sync.freshness.get", { fileId: file.id })
      .then((res) => { if (live) setFreshness(res.synced ? res.freshness : undefined); })
      .catch(() => { if (live) setFreshness(undefined); });
    return () => { live = false; };
  }, [file.id, kind]);
  const triggerSyncNow = async () => {
    if (!freshness || syncingNow) return;
    setSyncingNow(true);
    setActionError("");
    try {
      await callCapability("automation.sync.now", { fileId: file.id });
      setNote("workspace.sync.started");
      const updated = await callCapability<{ synced: boolean; freshness?: FileSyncFreshness }>("automation.sync.freshness.get", { fileId: file.id }).catch(() => undefined);
      if (updated?.synced && updated.freshness) setFreshness(updated.freshness);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
    } finally {
      setSyncingNow(false);
    }
  };
  // A draft of the person's beside the file (ENT-001): found when the file opens, or kept on a conflict here.
  const [unsaved, setUnsaved] = useState<Unsaved>();
  const [offered, setOffered] = useState<FileDraft>();
  const unsavedRef = useRef<Unsaved>(undefined);
  unsavedRef.current = unsaved;
  useEffect(() => {
    if (!sharingHere() || file.protected) return;
    let live = true;
    void draftOf(file.id).then((found) => { if (live) setOffered(found); }).catch(() => undefined);
    return () => { live = false; };
  }, [file.id, file.protected]);
  // Changes the server has not kept yet are handed to it again until it takes them (ENT-002); this tab holds them meanwhile.
  const handing = unsaved?.place === "pending" ? unsaved : undefined;
  useEffect(() => {
    if (!handing) return;
    let live = true;
    const hand = () => keepDraft(file.id, handing.content, handing.preview, handing.reason).then((kept) => {
      if (!live) return;
      live = false;
      setOffered(kept);
      setUnsaved((now) => now?.place === "pending" ? { ...now, place: "kept" } : now);
    }, () => undefined);
    void hand();
    const timer = window.setInterval(() => { if (live) void hand(); }, DRAFT_RETRY);
    return () => { live = false; window.clearInterval(timer); };
  }, [handing, file.id]);

  useEffect(() => { setTitle(file.name); }, [file.name]);
  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), 2600);
    return () => window.clearTimeout(timer);
  }, [note]);
  // Content that belongs to another product moves there: the file changes kind and reopens in that editor.
  const belongsTo = loaded?.session.belongsTo;
  useEffect(() => {
    if (belongsTo && belongsTo !== kind) void updateFile(file.id, { kind: belongsTo }).catch(handleError);
  }, [belongsTo, kind, file.id]);
  useEffect(() => {
    let live = true;
    void serverStatus().then((status) => { if (live) setServer(Boolean(status?.ok)); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    const entry = initial.current;
    const container = document.createElement("div");
    container.className = "univer-mount";
    host.current?.appendChild(container);
    let engine: EditorSession | undefined;
    const writable = can(entry, "canEdit");
    let unwatch: (() => void) | undefined;
    let alive = true;
    let version = 0;
    let committed = 0;
    let timer: number | undefined;
    let frame = 0;
    let pending: Promise<void> | undefined;
    /** Failed saves in a row; set back by one that works. */
    let failures = 0;
    /** Set once saving was refused for good: nothing more is saved until the person chooses what to keep. */
    let held = false;
    /** Keeps what the editor holds as the person's draft and asks them what to keep (ENT-001, ENT-002). */
    function holdChanges(reason: DraftReason, active: EditorSession) {
      if (held || !alive) return;
      held = true;
      window.clearTimeout(timer);
      let content: unknown;
      let preview = "";
      try {
        active.prepareSave?.();
        content = active.save();
        preview = active.preview();
      } catch (error) {
        console.error(error);
      }
      // A protected file keeps nothing, in this browser or on the server (ENT-025); without a server there is no place
      // beside the file, and the page offers to download the changes instead.
      const place: DraftPlace = entry.protected ? "protected" : together ? "pending" : "local";
      void active.readOnly?.(true);
      setSaveState("error");
      setUnsaved({ reason, place, content: place === "protected" ? undefined : content, preview, live: true, open: true });
    }

    async function flush(finalize = false): Promise<void> {
      window.clearTimeout(timer);
      if (!engine || !alive || held) return;
      if (finalize) {
        engine.prepareSave?.();
        window.clearTimeout(timer);
      }
      if (pending) {
        await pending;
        return flush(finalize);
      }
      if (committed === version) return;

      const revision = version;
      const active = engine;
      pending = Promise.resolve().then(() => saveContent(entry.id, active.save(), active.preview())).then(() => {
        committed = revision;
        failures = 0;
        if (alive && committed === version) setSaveState("saved");
      }).catch((error: unknown) => {
        if (alive) {
          setSaveState("error");
          setActionError(error instanceof Error ? error.message : String(error));
          // Refused because the file moved on, or failing again and again: what was changed here is kept (ENT-001, ENT-002).
          failures += 1;
          const refused = error instanceof Error && error.message === CHANGED_ELSEWHERE;
          if (refused || failures >= FAILING) holdChanges(refused ? "conflict" : "failed", active);
        }
        throw error;
      }).finally(() => { pending = undefined; });
      await pending;
      if (finalize && alive && committed !== version) await flush(true);
    }
    function flushInBackground() { void flush().catch(() => {}); }
    function markDirty() {
      version++;
      if (alive) setSaveState("saving");
      window.clearTimeout(timer);
      timer = window.setTimeout(flushInBackground, 360);
    }
    // Menus and tools read the selection's format on render; one render per frame keeps them current.
    function refresh() {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (alive) setRevision((revision) => revision + 1);
      });
    }
    // What an editor does to a file while it opens is not an edit. A spreadsheet works its formulas out again
    // and reports that as a change; saving it moved the file's date when someone had only looked at it, and made
    // the opening of a second tab look like somebody else's change to the first. A change counts from the
    // moment the person has done something on the page.
    let touched = false;
    const inputs = ["pointerdown", "keydown", "paste", "drop", "compositionstart"] as const;
    function touch(event: Event) {
      const target = event.target as HTMLElement | null;
      // Clicking the product home or return links to leave the editor is not a document interaction.
      if (target?.closest?.(".editor-home, .editor-return")) return;
      touched = true;
      for (const type of inputs) window.removeEventListener(type, touch, true);
    }
    for (const type of inputs) window.addEventListener(type, touch, true);
    function persistWhenHidden() {
      if (document.visibilityState === "hidden") void flushRef.current({ allowOffline: true }).catch(() => {});
    }
    function warnUnsaved(event: BeforeUnloadEvent) {
      const collaboration = engine?.collaboration;
      // Changes the server has not kept as a draft yet go with the tab: no storage of the browser holds them.
      const notKept = unsavedRef.current?.live && unsavedRef.current.place !== "kept";
      if (notKept || (!held && (version > committed || collaboration?.pending() || collaboration?.pendingCache?.()))) {
        event.preventDefault();
        event.returnValue = true;
      }
    }

    flushRef.current = () => flush(true);
    // On a workspace server the editors collaborate (W8): the server's unit is the document, and its content is only
    // read here when an Office file still waits to be converted.
    const together = sharingHere();
    const opening = closing.current.then(async () => {
      if (!alive) return;
      const [product, early, who] = await Promise.all([
        loadEditor(kind, form), together && !entry.importName ? Promise.resolve(undefined) : readContent(entry.id), together ? whoIsHere() : undefined,
      ]);
      if (!alive) return;
      // An editor that does not collaborate has no unit on the server: its content is the file's own there too, and
      // is read once the editor is known to be such a one (the image editor is, modules/media).
      const stored = together && !entry.importName && !product.collaborates ? await readContent(entry.id) : early;
      if (!alive) return;
      // An upload not converted yet has no unit; someone who may not edit it reads a conversion made here instead.
      const person = together && product.collaborates && !(stored instanceof Blob && !writable) ? who?.principal?.user : undefined;
      let snapshot = stored;
      const converted = stored instanceof Blob;
      if (stored instanceof Blob) {
        const stashed = takePreviewSnapshot(entry.id);
        if (stashed !== undefined) {
          snapshot = stashed;
        } else {
          // An uploaded Office or PDF file opened with this editor. The exchange client belongs to an editor
          // instance, so a short-lived one converts the bytes; the result then replaces them as the content.
          const converter = await product.mount(container, entry, undefined, { locale: getLocale(), formFactor: form });
          try {
            snapshot = await converter.exchange?.importFile?.(new File([stored], entry.importName ?? entry.name));
          } finally {
            converter.dispose();
            container.replaceChildren();
          }
          if (!alive) return;
          if (!snapshot) throw new Error(translate("workspace.theFileCouldNotBeImported", getLocale()));
        }
        // Someone who may not change the file reads the conversion and leaves the file as it came.
        if (writable && !person) {
          await saveContent(entry.id, snapshot, "");
          await updateFile(entry.id, { importName: undefined });
        }
        if (!alive) return;
      }
      // A new file from a template starts its unit with the template, as Google copies a template's file: a
      // short-lived editor fills it, as one converts an upload, and the server keeps the result as the first
      // version. One that has a unit already keeps it; the server ignores what it is handed then.
      const templated = Boolean(person && entry.templateId && !entry.savedAt && !converted);
      if (templated) {
        const maker = await product.mount(container, entry, undefined, { locale: getLocale(), formFactor: form });
        try {
          maker.prepareSave?.();
          snapshot = maker.save();
        } finally {
          maker.dispose();
          container.replaceChildren();
        }
        if (!alive) return;
      }
      if (!alive || discardingIdRef.current === entry.id) return;
      // The unit is made from what the server keeps, or from the conversion or the template just made.
      const opened = person ? await openForCollaboration(entry.id, converted || templated ? snapshot : undefined) : undefined;
      if (person && converted && writable) await updateFile(entry.id, { importName: undefined });
      if (!alive || discardingIdRef.current === entry.id) return;
      const session: EditorSession = await product.mount(container, entry, person ? undefined : snapshot, {
        // The native phone workbenches expose authoring controls. Readers use the permission-filtered workspace toolbar.
        locale: getLocale(), formFactor: reviewOnPhone ? "desktop" : form,
        ...(person && opened ? { collaboration: { user: { id: person.id, name: person.name, avatar: memberPicture(person.id, person.picture, who?.defaultAvatarStyle) } } } : {}),
      });
      if (!alive || discardingIdRef.current === entry.id) {
        session.dispose();
        return;
      }
      engine = session;
      if (entry.kind === "doc" || entry.kind === "smartdoc") void openedPartnerPlace({ type: FILE_RESOURCE, id: entry.id });
      session.watermark?.(entry.watermark);
      if (!writable && !session.collaboration) void session.readOnly?.(true);
      // A collaborated document is kept by the server: the shell shows how far it is and saves nothing itself.
      let following = session.collaboration?.watch((state) => {
        if (!alive) return;
        if (state === "saving" && touched) keepFreshFile(entry.id);
        // An editor that tells its conflicts is answered there, where it says whether changes of the person's waited.
        if (state === "conflict" && session.collaboration!.conflicts) return;
        // A document out of step with the server (the SDK's conflict: a change it could not apply, as one a closing
        // tab sent arriving after the new tab read the document) opens again from the server's copy, when nothing
        // of the person's waits to be sent. Twice at most, so that a document that cannot be opened says so.
        if (state === "conflict" && !session.collaboration!.pending() && reopened.current < 2) {
          reopened.current += 1;
          setAttempt((count) => count + 1);
          return;
        }
        setSaveState(state === "saved" ? "saved" : state === "saving" ? "saving" : state === "offline" ? "connecting" : "error");
      });
      // A conflict with changes of the person's that the server had not taken keeps them as a draft (ENT-001); one
      // without opens the document again from the server's copy, twice at most.
      const conflicts = session.collaboration?.conflicts?.((conflict) => {
        if (!alive) return;
        if (conflict.unsaved) return holdChanges("conflict", session);
        if (reopened.current < 2) {
          reopened.current += 1;
          setAttempt((count) => count + 1);
        } else setSaveState("error");
      });
      if (conflicts) {
        const watching = following;
        following = () => { conflicts(); watching?.(); };
      }
      const collaboration = session.collaboration;
      if (collaboration) flushRef.current = async (options) => {
        session.prepareSave?.();
        await collaboration.flush(options);
        // A successful Retry save clears a previous local cache write error, even without another edit.
        if (alive && !collaboration.pending()) setSaveState((current) => current === "error" ? "saved" : current);
      };
      unwatch = session.watch({
        edited: () => {
          if (touched && writable) {
            keepFreshFile(entry.id);
            if (!session.collaboration) markDirty();
          }
        },
        mutation: () => {
          if (touched && writable) keepFreshFile(entry.id);
        },
        acted: refresh,
        // An editor registers many of its commands only once it has rendered or settled.
        grew: () => { if (alive) setStage((stage) => stage + 1); },
        flush: () => flush(true),
      });
      setLoaded({ session, product });
      // A new file is saved once so it has content; a converted one so its card gets a preview.
      if ((!snapshot || converted) && writable && !session.collaboration) markDirty();
      const stopFollowing = following;
      if (stopFollowing) {
        const stopWatching = unwatch;
        unwatch = () => { stopFollowing(); stopWatching?.(); };
      }
      if (!alive || discardingIdRef.current === entry.id) return;
      void updateFile(entry.id, { openedAt: Date.now() }).catch((error: unknown) => {
        if (alive && discardingIdRef.current !== entry.id) setActionError(error instanceof Error ? error.message : String(error));
      });
    }).catch((error: unknown) => {
      if (discardingIdRef.current === entry.id) return;
      // The reason stays in the console too, with where it came from, for whoever looks into it.
      console.error(error);
      if (alive) setInitializationError(error instanceof Error ? error.message : String(error));
    });

    document.addEventListener("visibilitychange", persistWhenHidden);
    window.addEventListener("beforeunload", warnUnsaved);
    return () => {
      document.removeEventListener("visibilitychange", persistWhenHidden);
      window.removeEventListener("beforeunload", warnUnsaved);
      for (const type of inputs) window.removeEventListener(type, touch, true);
      alive = false;
      const active = engine;
      const discarding = discardingIdRef.current === entry.id;
      const discardOnLeave = !discarding && isFreshFile(entry.id) && !window.location.hash.startsWith(`#/file/${entry.id}`);
      const skipPersist = discarding || discardOnLeave;
      let savedSnapshot = Promise.resolve();
      try {
        if (!skipPersist) {
          active?.prepareSave?.();
          if (active && version > committed && !held) {
            const data = active.save();
            const preview = active.preview();
            savedSnapshot = Promise.resolve(pending).catch(() => {}).then(() => {
              if (version > committed) return saveContent(entry.id, data, preview);
            }).catch((error: unknown) => console.error("Workspace save failed", error));
          }
        }
      } finally {
        // Leaving the editor is when the cover is redrawn: the content is settled and nobody is waiting for it.
        if (!skipPersist) coverAfterEditing(entry.id);
        unwatch?.();
        window.clearTimeout(timer);
        cancelAnimationFrame(frame);
        // A collaborated document hands the server what it has not had yet before it goes.
        const sent = !skipPersist && active?.collaboration ? active.collaboration.flush({ allowOffline: true }).catch(() => undefined) : Promise.resolve();
        // A replacement editor must read the committed snapshot and cannot share the old SDK connection.
        closing.current = Promise.all([opening, savedSnapshot, sent]).then(async () => {
          try { active?.dispose(); } finally { container.remove(); }
          if (discardOnLeave) await discardFreshFile(entry.id).catch(() => undefined);
        }).catch((error: unknown) => console.error("Workspace editor cleanup failed", error));
      }
    };
  }, [attempt, kind]);

  // Built per session and again each time the editor has grown: availability depends on what it has loaded by then.
  // The interface pack may arrange the commands otherwise; the menus' search still finds every one of them (arrange.ts).
  const view = useMemo(() => {
    if (!loaded) return undefined;
    const placed = arrangeEditor(kind, loaded.product.menus(loaded.session), loaded.product.toolbar(loaded.session), loaded.product.actions?.(loaded.session) ?? []);
    const restricted = (groups: MenuGroup<EditorContext>[]) => groups.map((group) => ({ ...group, entries: group.entries.map((entry) => restrictMenu(entry, file)) }));
    const menus = restricted(placed.menus);
    const toolbar = hasReviewToolbar(file) ? placed.toolbar.filter(entry => {
      if (entry === "separator") return can(file, "canEdit");
      if (entry.id === "tool.comment") return can(file, "canComment");
      return can(file, "canEdit") || entry.id === "tool.zoom" || entry.id === "tool.print";
    }) : placed.toolbar;
    return {
      menus, searchable: placed.searchable === placed.menus ? menus : restricted(placed.searchable),
      tools: toolbar.map((entry) => restrictTool(entry, file)),
      actions: placed.actions.map((entry) => restrictTool(entry, file)),
    };
  }, [loaded, stage, file, kind, offlineFiles]);

  function handleError(error: unknown) {
    // What was refused for the document's protected parts names them, and offers to ask for access to each.
    const protectedParts = partsRefused(error);
    if (protectedParts) { setRefusedParts(protectedParts); return; }
    // A browser lets a page reach the clipboard from a menu only while the page has focus and permission.
    const clipboard = error instanceof DOMException && error.name === "NotAllowedError"
      && /clipboard|not focused|permission denied/i.test(error.message);
    setActionError(clipboard ? t("workspace.yourBrowserBlockedAccessToThe")
      : error instanceof Error ? error.message : String(error));
  }
  function run(action: Control) {
    setActionError("");
    try {
      void Promise.resolve(action()).then((result) => {
        if (result === false) setActionError(t("workspace.thisActionIsUnavailableForThe"));
      }).catch(handleError);
    } catch (error) {
      handleError(error);
    }
  }
  function rename() {
    // A name that was still being composed when the field was left is held to the limit here.
    const name = limited(title.trim(), NAME_LENGTH);
    if (!name) { setTitle(file.name); return; }
    if (name !== file.name) {
      keepFreshFile(file.id);
      void updateFile(file.id, { name }).catch((error: unknown) => {
        setTitle(file.name);
        handleError(error);
      });
    }
  }
  async function requireFileAccess(capability: keyof FileCapabilities) {
    const current = sharingHere() ? await fileAsNow(file.id) : file;
    if (!current || !can(current, capability)) throw new Error(t("workspace.askForAccess"));
  }

  async function exportFile() {
    if (!loaded) return;
    keepFreshFile(file.id);
    await flushRef.current();
    await requireFileAccess("canDownload");
    download(new Blob([portableSnapshot(kind, file.name, loaded.session.save())], { type: "application/json" }),
      `${file.name}.univer.json`);
  }
  /** Saves pending edits (or discards an untouched newly-created file), runs `next`, then navigates to the route it returns. */
  async function leave(next: () => Promise<string> | string) {
    loaded?.session.prepareSave?.();
    const destination = await next();
    if (isFreshFile(file.id) && !destination.startsWith(`#/file/${file.id}`)) {
      discardingIdRef.current = file.id;
      await discardFreshFile(file.id).catch(() => undefined);
    } else if (editable && !lost) {
      await flushRef.current({ allowOffline: true });
    }
    window.location.hash = destination;
  }

  const app: AppActions = {
    newFile: (next, options) => leave(async () => {
      const created = await createFile(next, file.parentId, {
        ...(options?.templateId ? { templateId: options.templateId } : {}),
        name: options?.name ?? t(describe(next).title),
      });
      markFreshFile(created.id);
      return `#/file/${created.id}`;
    }),
    openFile: (id) => leave(() => `#/file/${id}`),
    openFiles: () => leave(() => back),
    openDialog: (dialog) => { keepFreshFile(file.id); setProductDialog(() => dialog); },
    makeCopy: () => {
      keepFreshFile(file.id);
      return leave(async () => {
        await requireFileAccess("canDuplicate");
        return `#/file/${(await duplicateFile(file.id, translate("workspace.copyOfName", locale, { name: file.name }))).id}`;
      });
    },
    rename: () => {
      if (menusHidden) {
        setMenusHidden(false);
        requestAnimationFrame(() => { claimEditorFocus(nameInput.current, () => nameInput.current?.select()); });
      } else {
        claimEditorFocus(nameInput.current, () => nameInput.current?.select());
      }
    },
    move: () => run(async () => setPanel({ type: "move", files: await listFiles() })),
    details: () => run(async () => setPanel({ type: "details", files: await listFiles() })),
    ...(sharingHere() ? { share: () => { keepFreshFile(file.id); run(async () => setPanel({ type: "share", files: await listFiles() })); } } : {}),
    copyLink: async () => { keepFreshFile(file.id); await navigator.clipboard.writeText(window.location.href); setNote("workspace.linkCopied"); },
    trash: () => { keepFreshFile(file.id); return leave(async () => { await updateFile(file.id, { trashedAt: Date.now() }); return back; }); },
    download: exportFile,
    fullScreen: () => document.fullscreenElement ? document.exitFullscreen() : shell.current?.requestFullscreen(),
    setLocale: chooseInterfaceLocale,
    zoom: (ratio) => { setZoom(ratio); return loaded?.session.zoom(ratio); },
    saveAs: async (content, extension) => {
      keepFreshFile(file.id);
      await requireFileAccess("canExport");
      download(content, `${file.name}.${extension}`);
    },
    watermark: async (text) => {
      keepFreshFile(file.id);
      await updateFile(file.id, { watermark: text });
      loaded?.session.watermark?.(text);
    },
    importFile: () => {
      const exchange = loaded?.session.exchange;
      if (!exchange?.importFile) return false;
      const input = document.createElement("input");
      input.type = "file";
      input.accept = exchange.imports.map((extension) => `.${extension}`).join(",");
      input.onchange = () => {
        const source = input.files?.[0];
        if (source) run(() => working("workspace.importing", async () => {
          const data = await exchange.importFile!(source);
          if (!data) throw new Error(t("workspace.theFileCouldNotBeImported"));
          // The imported snapshot becomes a new file next to this one; the editor gives it the new file's ID when it opens.
          const created = await createFile(kind, file.parentId, { name: source.name.replace(/\.[^.]+$/, "") });
          await saveContent(created.id, data, "");
          await leave(() => `#/file/${created.id}`);
        }));
      };
      input.click();
    },
    exportAs: (extension) => working("workspace.exporting", async () => {
      keepFreshFile(file.id);
      const convert = loaded?.session.exchange?.exports[extension];
      if (!convert) return false;
      await flushRef.current();
      await requireFileAccess("canExport");
      const result = await convert();
      // Each export counts against the server's monthly quota, so the next check reads it again.
      void serverStatus(true);
      if (!result) throw new Error(t("workspace.theFileCouldNotBeExported"));
      download(result, `${file.name}.${extension}`);
    }),
  };
  /** The draft's content: what this tab holds, or what the server kept. */
  async function draftContent() {
    const holding = unsavedRef.current?.content;
    return holding !== undefined ? holding : (await readDraft(file.id)).content;
  }
  const copyName = translate("workspace.draft.copyName", locale, { name: file.name });
  // The choices of ENT-001 and ENT-002 for the person's draft.
  const drafts = {
    contents: async () => ({ theirs: await readContent(file.id), mine: await draftContent() }),
    keepTheirs: async () => {
      const now = unsavedRef.current;
      if (now ? now.place === "kept" : offered) await discardDraft(file.id);
      setOffered(undefined);
      setUnsaved(undefined);
      // The editor that met the conflict takes no more edits: it opens again from what the server keeps.
      if (now?.live) {
        reopened.current = 0;
        setActionError("");
        setAttempt((count) => count + 1);
      }
    },
    keepMine: async () => {
      const copy = await draftAsCopy(file.id, copyName);
      setOffered(undefined);
      setUnsaved(undefined);
      window.location.hash = `#/file/${copy.id}`;
    },
    // Taking the changes out as a file is a download: the file's settings decide it, and the server is asked again.
    download: async () => {
      await requireFileAccess("canDownload");
      download(new Blob([portableSnapshot(kind, file.name, await draftContent())], { type: "application/json" }),
        `${copyName}.univer.json`);
    },
    review: () => setUnsaved({ reason: offered?.reason ?? "conflict", place: "kept", preview: offered?.preview ?? "", live: false, open: true }),
  };
  /** Shows a status while a conversion runs on the server, which can take a few seconds. */
  async function working<T>(label: string, task: () => Promise<T>) {
    setBusy(label);
    try { return await task(); } finally { setBusy(""); }
  }
  const context: EditorContext | undefined = loaded && {
    session: loaded.session, file, kind, locale, zoom, format: readFormat(loaded.session), server, app,
  };
  const selectAllEntry = context && view ? findEntry(view.searchable.flatMap((group) => group.entries), "edit.select-all") : undefined;
  selectAllRef.current = context && selectAllEntry && isAvailable(selectAllEntry, context)
    ? () => run(() => selectAllEntry.run!(context))
    : loaded?.session.selectAll
      ? () => run(() => loaded.session.selectAll!())
      : undefined;
  const kindLabel = t(describe(kind).label);
  // The comments button of the title bar runs the product's own View › Comments entry, where it has one.
  const comments = context && view ? findEntry(view.searchable.flatMap((group) => group.entries), "view.comments") : undefined;
  const status = busy ? t(busy) : saveState === "saved" ? t(filesPlace().saved) : saveState === "saving" ? t("workspace.saving")
    : saveState === "connecting" ? t("workspace.connecting") : t("workspace.retrySave");
  const owner = appOfKind(kind);
  const home = returnTo ? `#${returnTo.route}` : owner ? `#/${owner.id}` : back;
  const messages = owner ? messagesOf(owner) : "workspace";
  const homeLabel = returnTo
    ? translate("workspace.returnFromProduct", locale, { product: owner ? appName(owner, locale) : kind })
    : translate("workspace.productHome", locale, { name: owner ? appName(owner, locale) : "" });
  // Every text the menus and toolbars can show is declared as soon as they are built, shown or not (GLB-021).
  useEffect(() => {
    if (context && view) declareMessages([...menuTexts(messages, view.searchable, context), ...(view.searchable === view.menus ? [] : menuTexts(messages, view.menus, context)), ...toolTexts(messages, [...view.tools, ...view.actions], context)]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // On a phone the frame is one row for an editor that draws its own controls there, and the desktop frame otherwise.
  const phoneFrame = form === "mobile" && (loaded ? loaded.product.phone === true : true);
  const phoneActions = phoneFrame && view ? view.searchable.flatMap(group => group.entries.filter(
    (entry): entry is MenuAction<EditorContext> => entry !== "separator" && (Boolean(entry.phone) || (reviewOnPhone && entry.id === "view.comments")))) : [];
  const Frame = editorFrame();
  const fileFrameOwnsWorkspacePlaces = currentPack()?.capabilities?.fileFrameOwnsWorkspacePlaces !== false;
  return <PageSurface mode="file" app={owner} title={file.name} chrome={{ bar: false }}>
    <Frame root={shell} kind={kind} phone={phoneFrame} menusHidden={menusHidden || audienceMode} printRestricted={!canPrint || lost}
    // Opening a related file makes its product mark a way back to the source.
    home={<a className="editor-home" href={home} aria-label={homeLabel} data-tooltip={returnTo ? t(returnLabel(returnTo)) : homeLabel} onClick={(event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void leave(() => home).catch(handleError);
    }}><ProductIcon kind={kind} size={36}/></a>}
    // The hidden copy of the name gives the field the width of its text.
    name={<span className="editor-name"><span aria-hidden>{title || " "}</span>
      <input ref={nameInput} aria-label={t("workspace.fileName")} value={title} dir="auto" readOnly={!editable} onChange={(event) => setTitle(limitedInput(event, NAME_LENGTH))}
        onBlur={rename} onKeyDown={(event) => { if (event.key === "Enter" && !composing(event)) event.currentTarget.blur(); }}/>
    </span>}
    fileActions={<>
      <button className={`editor-tool ${file.starred ? "starred" : ""}`} type="button" data-tooltip={t(file.starred ? "workspace.removeStar" : "workspace.addStar")}
        aria-label={t(file.starred ? "workspace.removeStar" : "workspace.addStar")} aria-pressed={Boolean(file.starred)}
        onClick={() => { keepFreshFile(file.id); run(() => updateFile(file.id, { starred: !file.starred })); }}>{file.starred ? <StarFilled size={18}/> : <Star size={18}/>}</button>
      <button className="editor-tool" type="button" data-tooltip={can(file, "canMove") ? t("workspace.move") : undefined}
        title={can(file, "canMove") ? undefined : t("workspace.askForAccess")} aria-label={t("workspace.move")}
        disabled={!can(file, "canMove")} onClick={() => app.move()}><FolderInput size={18}/></button>
      {aiMark.activeText && (
        <span className="editor-view-only" data-testid="office-ai-text-mark" title={t("workspace.aiDisclosure.activeTextMeans")}>
          {t("workspace.aiDisclosure.activeText")}
        </span>
      )}
      {!aiMark.activeText && aiMark.editedHistory && (
        <span className="editor-view-only" data-testid="office-ai-text-history" title={t("workspace.aiDisclosure.editedHistoryMeans")}>
          {t("workspace.aiDisclosure.editedHistory")}
        </span>
      )}
      {!aiMark.activeText && !aiMark.editedHistory && aiMark.containsAi && (
        <span className="editor-view-only" data-testid="office-ai-media-mark" title={t("workspace.aiDisclosure.containsAiMeans")}>
          {t("workspace.aiDisclosure.containsAi")}
        </span>
      )}
    </>}
    access={!editable && (can(file, "canComment")
      ? <span className="editor-view-only" title={t("workspace.commentOnlyMeans")}><MessageSquareText size={18}/>{t("workspace.commentOnly")}</span>
      : <span className="editor-view-only" title={t("workspace.viewOnlyMeans")}><Eye size={18}/>{t("workspace.viewOnly")}</span>)}
    // Opened from a Chat thread or another app's page: the way back, which saves first (CHAT-043).
    back={returnTo && <a className="editor-return" href={`#${returnTo.route}`} onClick={(event) => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void leave(() => home).catch(handleError);
    }}><ArrowLeft size={18} className="ow-mirror"/>{t(returnLabel(returnTo))}</a>}
    saveState={loaded && <span className="save-status" role="status" title={status}>
      {busy ? <><CloudUpload size={18}/>{t(busy)}</> : saveState === "saved" ? <><CloudCheck size={18}/><span className="sr-only">{t(filesPlace().saved)}</span></>
        : saveState === "saving" ? <><CloudUpload size={18}/>{t("workspace.saving")}</>
        : saveState === "connecting" ? <><CloudUpload size={18}/><span className="ow-connecting">{t("workspace.connecting")}</span></>
          : <button className="icon-button" onClick={() => run(() => flushRef.current())}><CircleAlert size={16}/> {t("workspace.retrySave")}</button>}
    </span>}
    // While a menu is open the editor leaves the keyboard alone: one that is still settling after it opened would
    // otherwise take the focus for its canvas, which closes the submenu someone has just opened. An editor that can hold
    // back is asked to. One that cannot is made inert, which is cruder: a claim on the keyboard made against `inert`
    // fails, and the Univer editors never made theirs again.
    menus={context && view && <MenuBar groups={view.menus} context={context} run={run} label={t("workspace.menuBar")} messages={messages}
      onActive={(active) => {
        if (loaded?.session.holdFocus) loaded.session.holdFocus(active);
        else if (host.current) host.current.inert = active;
      }}/>}
    actions={<>
      {people.length > 0 && !lost && <Popover focus={roster} label={translate("workspace.editor.peopleHere", locale, { count: people.length })} icon={<Avatar user={people[0]} size={32}/>}>
        <ul ref={roster} tabIndex={-1} className="editor-people" aria-label={t("workspace.editor.otherPeople")}>
          {people.map(person => <li key={person.id}><PersonChip id={person.id} name={person.name}/></li>)}
        </ul>
      </Popover>}
      {context && phoneActions.length > 0 && <Popover label={t("workspace.editorActions")} icon={<EllipsisVertical size={20}/>}>
        {phoneActions.map(entry => <button key={entry.id} type="button" disabled={!isAvailable(entry, context)}
          title={!isAvailable(entry, context) ? reasonText(entry, locale, context) : undefined}
          onClick={() => run(() => entry.run!(context))}>{entryLabel(messages, entry, locale, context)}</button>)}
      </Popover>}
      {(() => {
        // Versions are the collaboration service's: there to open for someone who may see them.
        const history = loaded?.session.collaboration?.history;
        const why = !history ? t("workspace.availableOnceTheServerIsConnected") : can(file, "canReadHistory") ? "" : t("workspace.askForAccess");
        return <button type="button" className="editor-round" disabled={Boolean(why)} aria-label={t("workspace.versionHistory")}
          data-tooltip={why ? undefined : t("workspace.versionHistory")}
          title={why ? `${t("workspace.versionHistory")}: ${why}` : undefined} onClick={() => run(() => history!())}><History size={20}/></button>;
      })()}
      {comments && context && isAvailable(comments, context) && <button type="button" className="editor-round" aria-label={t("workspace.comments")} data-tooltip={t("workspace.comments")}
        onMouseDown={(event) => event.preventDefault()} onClick={() => run(() => comments.run!(context))}><MessageSquareText size={20}/></button>}
      {context && view?.actions.map((action) => {
        if (action === "separator") return null;
        if (action.type === "button") {
          const blocked = action.blocked?.(context);
          const disabled = !action.run || Boolean(blocked);
          const reason = (action.run && blocked) || action.reason;
          return <button key={action.id} type="button" className="secondary" disabled={disabled}
            title={disabled && reason ? reasonFor(reason, locale) : undefined} onClick={() => !disabled && run(() => action.run!(context))}>
            <action.icon size={18}/> {translateText(`${messages}.menu.${action.id}`, action.label, locale)}
          </button>;
        }
        if (action.type === "menu") {
          const label = translateText(`${messages}.menu.${action.id}`, action.label, locale);
          const Icon = action.iconFor?.(context) ?? action.icon;
          const blocked = action.blocked?.(context);
          const disabled = Boolean(blocked);
          const moreLabel = `${label}: ${t("workspace.moreOptions2")}`;
          const caret = <svg className="editor-caret" width={18} height={18} viewBox="0 0 18 18" aria-hidden><path d="M5 7.5l4 4 4-4z"/></svg>;
          return <span key={action.id} className="editor-action-split">
            {action.primary && <button type="button" className="secondary editor-action-main" disabled={disabled}
              title={blocked ? reasonFor(blocked, locale) : undefined}
              onMouseDown={(event) => event.preventDefault()} onClick={() => !disabled && run(() => action.primary!(context))}>
              {Icon && <Icon size={18}/>} {label}
            </button>}
            <Menu.Root modal={false}>
              <Menu.Trigger className={action.primary ? "secondary editor-action-caret" : "secondary"} disabled={disabled}
                aria-label={action.primary ? moreLabel : label} data-tooltip={disabled ? undefined : (action.primary ? moreLabel : undefined)}
                title={blocked ? reasonFor(blocked, locale) : undefined}
                onMouseDown={(event) => event.preventDefault()}>
                {!action.primary && Icon && <Icon size={18}/>}
                {!action.primary && label}
                {caret}
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Positioner className="ow-layer" side="bottom" align="end" sideOffset={4}>
                  <Menu.Popup className="ow-popup ow-list" aria-label={label}>
                    {(action.entries ?? []).map((item, index) => {
                      if (item === "separator") return <Menu.Separator key={`separator-${index}`} className="ow-menu-separator"/>;
                      const variant = item.labelFor?.(context);
                      const itemLabel = item.literal ? (variant?.label ?? item.label)
                        : variant ? translateText(`${messages}.menu.${item.id}.${variant.key}`, variant.label, locale)
                        : translateText(`${messages}.menu.${item.id}`, item.label, locale);
                      const itemBlocked = item.blocked?.(context);
                      return <Menu.Item key={item.id} className="ow-list-item" disabled={Boolean(itemBlocked)}
                        title={itemBlocked ? reasonFor(itemBlocked, locale) : undefined}
                        onClick={() => !itemBlocked && run(() => item.run(context))}>
                        <span className="ow-list-mark">{item.icon && <item.icon size={18}/>}</span>
                        <span>{itemLabel}</span>
                        {item.shortcut && <kbd className="ow-list-shortcut" aria-hidden>{shortcutText(item.shortcut)}</kbd>}
                      </Menu.Item>;
                    })}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            </Menu.Root>
          </span>;
        }
        return null;
      })}
      <Popover className="editor-share" label={t("workspace.share")} icon={<><Lock size={18}/><span>{t("workspace.share")}</span>
        <svg className="editor-caret" width={18} height={18} viewBox="0 0 18 18" aria-hidden><path d="M5 7.5l4 4 4-4z"/></svg></>}>
        <button type="button" disabled={!sharingHere()} title={sharingHere() ? undefined : t("workspace.availableOnceTheServerIsConnected")}
          onClick={() => { keepFreshFile(file.id); run(async () => setPanel({ type: "share", files: await listFiles() })); }}><UserPlus size={18}/>{t("workspace.shareWithOthers")}</button>
        <button type="button" onClick={() => run(() => app.copyLink())}><Link size={18}/>{t("workspace.copyLink")}</button>
      </Popover>
    </>}
    panels={fileFrameOwnsWorkspacePlaces ? <><AppPanels current={owner?.id ?? kind}/><PanelButtons/></> : <AppPanels current={owner?.id ?? kind}/>}
    account={fileFrameOwnsWorkspacePlaces ? <AccountMenu/> : undefined}
    // Products that keep the SDK's own layout, such as Base and Board, define no application toolbar.
    toolbar={!audienceMode && context && view && view.tools.length > 0 && <Toolbar entries={view.tools} menus={view.searchable} context={context} run={run} label={t("workspace.editingToolbar")} messages={messages}
      modes={editable && loaded?.product.modes} collapsed={menusHidden} onCollapse={setMenusHidden}/>}
    error={<>
      {!lost && <EditorGoalSlot fileId={file.id} fileName={file.name} fileKind={file.kind} canEdit={editable}/>}
      {actionError && <p className="editor-error" role="alert">{t(actionError)}</p>}
      {freshness && !lost && <div className="editor-freshness" role="region" aria-label={t("workspace.sync.freshnessLabel")}>
        <span>
          {translate("workspace.sync.lastSynced", locale, { time: formatActivity(freshness.syncedAt, locale), flow: freshness.flowName })}
          {" · "}
          {translate("workspace.sync.rowCount", locale, { count: String(freshness.rowCount) })}
          {freshness.status === "paused_schema_drift" ? ` · ${t("workspace.sync.pausedDrift")}` : freshness.status === "failed" ? ` · ${t("workspace.sync.failed")}` : ""}
        </span>
        {freshness.canSyncNow && <button type="button" className="text-button" disabled={syncingNow} onClick={() => void triggerSyncNow()}>
          {t(syncingNow ? "workspace.sync.syncing" : "workspace.sync.syncNow")}
        </button>}
      </div>}
      {offered && !unsaved?.open && !lost && <div className="editor-draft" role="region" aria-label={t("workspace.draft.label")}>
        <span>{translate("workspace.draft.offered", locale, { time: formatActivity(offered.keptAt, locale) })}</span>
        <button type="button" className="text-button" onClick={drafts.review}>{t("workspace.draft.review")}</button>
        <button type="button" className="text-button" onClick={() => run(drafts.keepTheirs)}>{t("workspace.draft.discard")}</button>
      </div>}
    </>}
    status={initializationError ? <div className="message editor-message" role="alert"><h1>{t("workspace.editorCouldNotLoad")}</h1><p>{initializationError}</p>
      <button className="secondary" onClick={() => { setInitializationError(""); setAttempt(attempt + 1); }}>{t("workspace.tryAgain")}</button>
    </div> : !loaded && !lost && <LoadingBar label={translate("workspace.openingKind", locale, nounParams(kindLabel))}/>}
    canvas={<div ref={host} className="univer-host" data-phone-review={reviewOnPhone || undefined} data-can-edit={editable} aria-label={translate("workspace.kindCanvas", locale, nounParams(kindLabel))} inert={lost || undefined}/>}
    overlays={<>
      {lost && <div className="message editor-message editor-lost" role="alert"><h1>{t("workspace.accessRemoved")}</h1><p>{t("workspace.accessRemovedHint")}</p>
        <a className="secondary" href={back}>{t("workspace.backToFiles")}</a></div>}
      {note && <div className="editor-toast" role="note">{t(note)}</div>}
      {!lost && loaded?.session.overlay?.({ locale, file, flush: () => flushRef.current(), openDialog: app.openDialog })}
      {unsaved?.open && !lost && <DraftDialog reason={unsaved.reason} place={unsaved.place} contents={drafts.contents} compare={loaded?.product.compare}
        canDownload={can(file, "canDownload") && !file.protected} onKeepTheirs={drafts.keepTheirs} onKeepMine={drafts.keepMine} onDownload={drafts.download}
        onLater={unsaved.place === "kept" ? () => setUnsaved({ ...unsaved, open: false }) : undefined} run={run}/>}
      {refusedParts && !lost && <Suspense fallback={<LoadingBar placement="dialog"/>}><PartsRefused refusal={refusedParts} onClose={() => setRefusedParts(undefined)}/></Suspense>}
      {ProductDialog && !lost && <ProductDialog file={file} flush={() => flushRef.current()} onClose={() => setProductDialog(undefined)}/>}
      {panel?.type === "move" && <FileDialog action={{ type: "move", files: [file] }} files={panel.files} onClose={() => setPanel(undefined)}
        onSubmit={async (destination) => { keepFreshFile(file.id); await updateFile(file.id, { parentId: destination || null }); setNote("workspace.fileMoved"); }}/>}
      {panel?.type === "details" && <DetailsDialog file={file} files={panel.files} onClose={() => setPanel(undefined)}/>}
      {panel?.type === "share" && <ShareDialog file={file} files={panel.files} onClose={() => setPanel(undefined)}/>}
    </>}/>
  </PageSurface>;
}
