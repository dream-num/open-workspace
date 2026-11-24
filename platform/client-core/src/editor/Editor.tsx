import { ArrowLeft, CircleAlert, CloudCheck, CloudUpload, EllipsisVertical, Eye, FolderInput, History, Link, Lock, MessageSquareText, Star, UserPlus, StarFilled } from "../ui/icons";
import { useEffect, useMemo, useRef, useState, type ComponentType, type RefObject } from "react";
import type { FileCapabilities } from "@open-workspace/core/access";
import type { ReturnTarget } from "@open-workspace/core/navigation";
import { AccountMenu } from "../AccountMenu";
import { AppPanels } from "../panels";
import { declareMessages, getLocale, loadLocale, nounParams, translate, translateText, useLocale } from "../i18n";
import { chooseInterfaceLocale } from "../localization";
import { coverAfterEditing } from "../covers";
import { appName, appOfKind, describe, editorFor, kindById, messagesOf, returnLabel, type FileViewProps } from "../apps";
import { formFactor, type FormFactor } from "../formFactor";
import { DetailsDialog } from "../FileDetails";
import { can, type Kind, type WorkspaceFile } from "../model";
import { session as whoIsHere, useSession } from "../account";
import { PanelButtons } from "../panels";
import { provideSurface } from "../surface";
import { composing, limited, limitedInput, NAME_LENGTH } from "../text";
import { DEFAULT_WORKSPACE } from "@open-workspace/core/context";
import { contentRevision } from "@open-workspace/core/files";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { createFile, duplicateFile, fileAsNow, filesChanged, filesPlace, listFiles, openForCollaboration, readContent, saveContent, sharingHere, updateFile } from "../storage";
import { entryLabel, isAvailable, menuTexts, reasonText, type MenuAction, type MenuEntry, type MenuGroup } from "../ui/menu";
import { arrangeEditor } from "./arrangement";
import { MenuBar } from "../ui/MenuBar";
import { Toolbar, toolTexts, type ToolEntry } from "../ui/Toolbar";
import "../ui/ui.css";
import { download, FileDialog, Popover, ProductIcon, ShareDialog } from "../shell";
import { serverStatus } from "../server";
import type { AppActions, EditorContext, EditorDialogProps, EditorModule, EditorSession, SelectionFormat } from "./session";

type Control = () => unknown;
/** `connecting`: a collaborated document waits for its connection to the server, as after a reload. */
type SaveState = "saved" | "saving" | "connecting" | "error";
interface Loaded { session: EditorSession; product: EditorModule }

/** Finds a menu entry by ID, so a title bar button can run the same action as its menu entry. */
function findEntry<C>(entries: MenuEntry<C>[], id: string): MenuAction<C> | undefined {
  for (const entry of entries) {
    if (entry === "separator") continue;
    if (entry.id === id) return entry;
    const nested = entry.children && findEntry(entry.children, id);
    if (nested) return nested;
  }
}

function menuAllowed(id: string, file: WorkspaceFile) {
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
    ...(entry.id === "file.download" && !can(file, "canDownload") && !can(file, "canExport") ? { reason: "access" as const } : {}),
  };
  return menuAllowed(entry.id, file) ? entry : { ...entry, run: undefined, reason: "access" };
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
  return <Editor key={JSON.stringify([locale, ...access])} file={file} kind={file.kind} back={back} closing={closing} returnTo={returnTo}/>;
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
function Editor({ file, kind, back, closing, returnTo }: { file: WorkspaceFile; kind: Kind; back: string; returnTo?: ReturnTarget; closing: RefObject<Promise<void>> }) {
  const locale = useLocale();
  // Read once: the page opens the file again when the form factor changes (workspace.tsx).
  const [form] = useState(formFactor);
  const t = (text: string) => translate(text, locale);
  const shell = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const initial = useRef(file);
  const flushRef = useRef<() => Promise<void>>(async () => {});
  const [loaded, setLoaded] = useState<Loaded>();
  const workspace = useSession()?.principal?.workspace?.id ?? DEFAULT_WORKSPACE;
  // What is selected in the open file, for a reader such as Copilot: the editor says it when it can (surface.ts).
  useEffect(() => {
    const describe = loaded?.session.surface;
    if (!describe) return;
    const app = appOfKind(kind);
    const ref = { workspace, type: FILE_RESOURCE, id: file.id };
    return provideSurface(() => {
      const own = describe();
      return {
        moduleId: app?.service ?? app?.id ?? "workspace", surfaceId: `${kind}:${file.id}`, resources: [ref], revision: String(contentRevision(file)),
        providerId: own.providerId, ...(own.selection === undefined ? {} : { selection: own.selection }), ...(own.viewState === undefined ? {} : { viewState: own.viewState }),
        ...(own.contentRefs?.length ? { contentRefs: own.contentRefs.map((entry) => ({ ...entry, resource: ref })) } : {}),
      };
    }, "editor");
  }, [loaded, file, kind, workspace]);
  const [stage, setStage] = useState(0);
  const [, setRevision] = useState(0);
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
  const [saveState, setSaveState] = useState<SaveState>("saved");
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
  const dialogOpen = Boolean(panel || ProductDialog);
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
  // On a workspace server the file's access is asked again every few seconds while it is open (AUTH-08): a change
  // reaches the page's list, and access taken away closes the document here.
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (!sharingHere()) return;
    let live = true;
    const check = async () => {
      const now = await fileAsNow(file.id).catch(() => undefined);
      if (!live || now === undefined) return;
      if (now === null) setLost(true);
      else if (now.role !== file.role || JSON.stringify(now.capabilities) !== permissions) filesChanged();
    };
    const timer = window.setInterval(() => void check(), 3000);
    return () => { live = false; window.clearInterval(timer); };
  }, [file.id, file.role, permissions]);
  const [note, setNote] = useState("");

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

    async function flush(finalize = false): Promise<void> {
      window.clearTimeout(timer);
      if (!engine || !alive) return;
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
        if (alive && committed === version) setSaveState("saved");
      }).catch((error: unknown) => {
        if (alive) {
          setSaveState("error");
          setActionError(error instanceof Error ? error.message : String(error));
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
    function touch() {
      touched = true;
      for (const type of inputs) window.removeEventListener(type, touch, true);
    }
    for (const type of inputs) window.addEventListener(type, touch, true);
    function persistWhenHidden() {
      if (document.visibilityState === "hidden") void flushRef.current().catch(() => {});
    }
    function warnUnsaved(event: BeforeUnloadEvent) {
      const collaboration = engine?.collaboration;
      if (version > committed || collaboration?.pending() || collaboration?.pendingCache?.()) {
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
      const [product, stored, who] = await Promise.all([
        loadEditor(kind, form), together && !entry.importName ? Promise.resolve(undefined) : readContent(entry.id), together ? whoIsHere() : undefined,
      ]);
      if (!alive) return;
      // An upload not converted yet has no unit; someone who may not edit it reads a conversion made here instead.
      const person = together && product.collaborates && !(stored instanceof Blob && !writable) ? who?.principal?.user : undefined;
      let snapshot = stored;
      const converted = stored instanceof Blob;
      if (stored instanceof Blob) {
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
      // The unit is made from what the server keeps, or from the conversion or the template just made.
      const opened = person ? await openForCollaboration(entry.id, converted || templated ? snapshot : undefined) : undefined;
      if (person && converted && writable) await updateFile(entry.id, { importName: undefined });
      if (!alive) return;
      const session: EditorSession = await product.mount(container, entry, person ? undefined : snapshot, {
        locale: getLocale(), formFactor: form,
        ...(person && opened ? { collaboration: { user: { id: person.id, name: person.name, avatar: person.picture } } } : {}),
      });
      if (!alive) {
        session.dispose();
        return;
      }
      engine = session;
      session.watermark?.(entry.watermark);
      if (!writable && !session.collaboration) void session.readOnly?.(true);
      // A collaborated document is kept by the server: the shell shows how far it is and saves nothing itself.
      const following = session.collaboration?.watch((state) => {
        if (!alive) return;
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
      const collaboration = session.collaboration;
      if (collaboration) flushRef.current = async () => {
        session.prepareSave?.();
        await collaboration.flush();
        // A successful Retry save clears a previous local cache write error, even without another edit.
        if (alive && !collaboration.pending()) setSaveState("saved");
      };
      unwatch = session.watch({
        edited: () => { if (touched && writable && !session.collaboration) markDirty(); },
        acted: refresh,
        // An editor registers many of its commands only once it has rendered or settled.
        grew: () => { if (alive) setStage((stage) => stage + 1); },
      });
      setLoaded({ session, product });
      // A new file is saved once so it has content; a converted one so its card gets a preview.
      if ((!snapshot || converted) && writable && !session.collaboration) markDirty();
      if (following) {
        const stopWatching = unwatch;
        unwatch = () => { following(); stopWatching?.(); };
      }
      void updateFile(entry.id, { openedAt: Date.now() }).catch((error: unknown) => {
        if (alive) setActionError(error instanceof Error ? error.message : String(error));
      });
    }).catch((error: unknown) => {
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
      let savedSnapshot = Promise.resolve();
      try {
        active?.prepareSave?.();
        if (active && version > committed) {
          const data = active.save();
          const preview = active.preview();
          savedSnapshot = Promise.resolve(pending).catch(() => {}).then(() => {
            if (version > committed) return saveContent(entry.id, data, preview);
          }).catch((error: unknown) => console.error("Workspace save failed", error));
        }
      } finally {
        // Leaving the editor is when the cover is redrawn: the content is settled and nobody is waiting for it.
        coverAfterEditing(entry.id);
        unwatch?.();
        window.clearTimeout(timer);
        cancelAnimationFrame(frame);
        // A collaborated document hands the server what it has not had yet before it goes.
        const sent = active?.collaboration ? active.collaboration.flush().catch(() => undefined) : Promise.resolve();
        // A replacement editor must read the committed snapshot and cannot share the old SDK connection.
        closing.current = Promise.all([opening, savedSnapshot, sent]).then(() => {
          try { active?.dispose(); } finally { container.remove(); }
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
    return {
      menus, searchable: placed.searchable === placed.menus ? menus : restricted(placed.searchable),
      tools: placed.toolbar.map((entry) => restrictTool(entry, file)),
      actions: placed.actions.map((entry) => restrictTool(entry, file)),
    };
  }, [loaded, stage, file, kind]);

  function handleError(error: unknown) {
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
    if (name !== file.name) void updateFile(file.id, { name }).catch((error: unknown) => {
      setTitle(file.name);
      handleError(error);
    });
  }
  async function requireFileAccess(capability: keyof FileCapabilities) {
    const current = sharingHere() ? await fileAsNow(file.id) : file;
    if (!current || !can(current, capability)) throw new Error(t("workspace.askForAccess"));
  }

  async function exportFile() {
    if (!loaded) return;
    await flushRef.current();
    await requireFileAccess("canDownload");
    download(new Blob([JSON.stringify({ sdk: "1.6.0", kind, name: file.name, data: loaded.session.save() }, null, 2)], { type: "application/json" }),
      `${file.name}.univer.json`);
  }
  /** Saves pending edits, runs `next`, then navigates to the route it returns. */
  async function leave(next: () => Promise<string> | string) {
    await flushRef.current();
    window.location.hash = await next();
  }

  const app: AppActions = {
    newFile: (next) => leave(async () => `#/file/${(await createFile(next, file.parentId, { name: t(describe(next).title) })).id}`),
    openFiles: () => leave(() => back),
    openDialog: (dialog) => setProductDialog(() => dialog),
    makeCopy: () => leave(async () => {
      await requireFileAccess("canDuplicate");
      return `#/file/${(await duplicateFile(file.id, translate("workspace.copyOfName", locale, { name: file.name }))).id}`;
    }),
    rename: () => { nameInput.current?.focus(); nameInput.current?.select(); },
    move: () => run(async () => setPanel({ type: "move", files: await listFiles() })),
    details: () => run(async () => setPanel({ type: "details", files: await listFiles() })),
    copyLink: async () => { await navigator.clipboard.writeText(window.location.href); setNote("workspace.linkCopied"); },
    trash: () => leave(async () => { await updateFile(file.id, { trashedAt: Date.now() }); return back; }),
    download: exportFile,
    fullScreen: () => document.fullscreenElement ? document.exitFullscreen() : shell.current?.requestFullscreen(),
    setLocale: chooseInterfaceLocale,
    zoom: (ratio) => { setZoom(ratio); return loaded?.session.zoom(ratio); },
    saveAs: async (content, extension) => {
      await requireFileAccess("canExport");
      download(content, `${file.name}.${extension}`);
    },
    watermark: async (text) => {
      loaded?.session.watermark?.(text);
      await updateFile(file.id, { watermark: text });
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
  /** Shows a status while a conversion runs on the server, which can take a few seconds. */
  async function working<T>(label: string, task: () => Promise<T>) {
    setBusy(label);
    try { return await task(); } finally { setBusy(""); }
  }
  const context: EditorContext | undefined = loaded && {
    session: loaded.session, file, kind, locale, zoom, format: readFormat(loaded.session), server, app,
  };
  const kindLabel = t(describe(kind).label);
  // The comments button of the title bar runs the product's own View › Comments entry, where it has one.
  const comments = context && view ? findEntry(view.searchable.flatMap((group) => group.entries), "view.comments") : undefined;
  const status = busy ? t(busy) : saveState === "saved" ? t(filesPlace().saved) : saveState === "saving" ? t("workspace.saving")
    : saveState === "connecting" ? t("workspace.connecting") : t("workspace.retrySave");
  const home = `#/${kind}`;
  const owner = appOfKind(kind);
  const messages = owner ? messagesOf(owner) : "workspace";
  const homeLabel = translate("workspace.productHome", locale, { name: owner ? appName(owner, locale) : "" });
  // Every text the menus and toolbars can show is declared as soon as they are built, shown or not (GLB-021).
  useEffect(() => {
    if (context && view) declareMessages([...menuTexts(messages, view.searchable, context), ...(view.searchable === view.menus ? [] : menuTexts(messages, view.menus, context)), ...toolTexts(messages, [...view.tools, ...view.actions])]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view]);

  // On a phone the frame is one row for an editor that draws its own controls there, and the desktop frame otherwise.
  const phoneFrame = form === "mobile" && (loaded ? loaded.product.phone === true : true);
  const phoneActions = phoneFrame && view ? view.searchable.flatMap(group => group.entries.filter(
    (entry): entry is MenuAction<EditorContext> => entry !== "separator" && Boolean(entry.phone))) : [];
  return <main ref={shell} className={`editor-shell editor-${kind} editor-${phoneFrame ? "mobile" : "desktop"} ${menusHidden ? "menus-hidden" : ""}`}
    data-print-restricted={!canPrint || lost || undefined}>
    <header className="editor-header">
      {/* As in the Google editors, the product icon leads to that product's home page. */}
      <a className="editor-home" href={home} aria-label={homeLabel} title={homeLabel} onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void leave(() => home).catch(handleError);
      }}><ProductIcon kind={kind} size={36}/></a>
      {/* As in the Google editors: the title row and the menu bar stack to the right of the product icon. */}
      <div className="editor-titleblock">
        <div className="editor-titlerow">
          {/* The hidden copy of the name gives the field the width of its text. */}
          <span className="editor-name"><span aria-hidden>{title || " "}</span>
            <input ref={nameInput} aria-label={t("workspace.fileName")} value={title} dir="auto" readOnly={!editable} onChange={(event) => setTitle(limitedInput(event, NAME_LENGTH))}
              onBlur={rename} onKeyDown={(event) => { if (event.key === "Enter" && !composing(event)) event.currentTarget.blur(); }}/>
          </span>
          <button className={`editor-tool ${file.starred ? "starred" : ""}`} type="button" title={t(file.starred ? "workspace.removeStar" : "workspace.addStar")}
            aria-label={t(file.starred ? "workspace.removeStar" : "workspace.addStar")} aria-pressed={Boolean(file.starred)}
            onClick={() => run(() => updateFile(file.id, { starred: !file.starred }))}>{file.starred ? <StarFilled size={18}/> : <Star size={18}/>}</button>
          <button className="editor-tool" type="button" title={t(can(file, "canMove") ? "workspace.move" : "workspace.askForAccess")} aria-label={t("workspace.move")}
            disabled={!can(file, "canMove")} onClick={() => app.move()}><FolderInput size={18}/></button>
          {!editable && (can(file, "canComment")
            ? <span className="editor-view-only" title={t("workspace.commentOnlyMeans")}><MessageSquareText size={18}/>{t("workspace.commentOnly")}</span>
            : <span className="editor-view-only" title={t("workspace.viewOnlyMeans")}><Eye size={18}/>{t("workspace.viewOnly")}</span>)}
          {/* Opened from a Chat thread or another app's page: the way back, which saves first (CHAT-043). */}
          {returnTo && <a className="editor-return" href={`#${returnTo.route}`} onClick={(event) => {
            if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            void leave(() => `#${returnTo.route}`).catch(handleError);
          }}><ArrowLeft size={18} className="ow-mirror"/>{t(returnLabel(returnTo))}</a>}
          {loaded && <span className="save-status" role="status" title={status}>
            {busy ? <><CloudUpload size={18}/>{t(busy)}</> : saveState === "saved" ? <><CloudCheck size={18}/><span className="sr-only">{t(filesPlace().saved)}</span></>
              : saveState === "saving" ? <><CloudUpload size={18}/>{t("workspace.saving")}</>
              : saveState === "connecting" ? <><CloudUpload size={18}/>{t("workspace.connecting")}</>
                : <button className="icon-button" onClick={() => run(() => flushRef.current())}><CircleAlert size={15}/> {t("workspace.retrySave")}</button>}
          </span>}
        </div>
        {/* While a menu is open the editor leaves the keyboard alone: one that is still settling after it opened
            would otherwise take the focus for its canvas, which closes the submenu someone has just opened. An
            editor that can hold back is asked to. One that cannot is made inert, which is cruder: a claim on
            the keyboard made against `inert` fails, and the Univer editors never made theirs again. */}
        {context && view && <MenuBar groups={view.menus} context={context} run={run} label={t("workspace.menuBar")} messages={messages}
          onActive={(active) => {
            if (loaded?.session.holdFocus) loaded.session.holdFocus(active);
            else if (host.current) host.current.inert = active;
          }}/>}
      </div>
      <div className="editor-header-actions">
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
            title={why ? `${t("workspace.versionHistory")}: ${why}` : t("workspace.versionHistory")} onClick={() => run(() => history!())}><History size={20}/></button>;
        })()}
        {comments && context && isAvailable(comments, context) && <button type="button" className="editor-round" aria-label={t("workspace.comments")} title={t("workspace.comments")}
          onMouseDown={(event) => event.preventDefault()} onClick={() => run(() => comments.run!(context))}><MessageSquareText size={20}/></button>}
        {context && view?.actions.map((action) => action !== "separator" && action.type === "button" &&
          <button key={action.id} className="secondary" disabled={!action.run}
            title={!action.run && action.reason ? reasonText(action, locale, context) : undefined} onClick={() => run(() => action.run!(context))}>
            <action.icon size={18}/> {translateText(`${messages}.menu.${action.id}`, action.label, locale)}
          </button>)}
        <Popover className="editor-share" label={t("workspace.share")} icon={<><Lock size={18}/><span>{t("workspace.share")}</span>
          <svg className="editor-caret" width={18} height={18} viewBox="0 0 18 18" aria-hidden><path d="M5 7.5l4 4 4-4z"/></svg></>}>
          <button type="button" disabled={!sharingHere()} title={sharingHere() ? undefined : t("workspace.availableOnceTheServerIsConnected")}
            onClick={() => run(async () => setPanel({ type: "share", files: await listFiles() }))}><UserPlus size={18}/>{t("workspace.shareWithOthers")}</button>
          <button type="button" onClick={() => run(() => app.copyLink())}><Link size={18}/>{t("workspace.copyLink")}</button>
        </Popover>
        <AppPanels current={owner?.id ?? kind}/>
        <PanelButtons/>
        <AccountMenu/>
      </div>
    </header>
    {/* Products that keep the SDK's own layout, such as Base and Board, define no application toolbar. */}
    {context && view && view.tools.length > 0 && <Toolbar entries={view.tools} menus={view.searchable} context={context} run={run} label={t("workspace.editingToolbar")} messages={messages}
      modes={loaded?.product.modes} collapsed={menusHidden} onCollapse={setMenusHidden}/>}
    {actionError && <p className="editor-error" role="alert">{t(actionError)}</p>}
    {initializationError ? <div className="message editor-message" role="alert"><h1>{t("workspace.editorCouldNotLoad")}</h1><p>{initializationError}</p>
      <button className="secondary" onClick={() => { setInitializationError(""); setAttempt(attempt + 1); }}>{t("workspace.tryAgain")}</button>
    </div> : !loaded && <div className="message editor-message" role="status">{translate("workspace.openingKind", locale, nounParams(kindLabel))}</div>}
    <div ref={host} className="univer-host" aria-label={translate("workspace.kindCanvas", locale, nounParams(kindLabel))} inert={lost || undefined}/>
    {lost && <div className="message editor-message editor-lost" role="alert"><h1>{t("workspace.accessRemoved")}</h1><p>{t("workspace.accessRemovedHint")}</p>
      <a className="secondary" href={back}>{t("workspace.backToFiles")}</a></div>}
    {note && <div className="editor-toast" role="note">{t(note)}</div>}
    {ProductDialog && !lost && <ProductDialog file={file} flush={() => flushRef.current()} onClose={() => setProductDialog(undefined)}/>}
    {panel?.type === "move" && <FileDialog action={{ type: "move", files: [file] }} files={panel.files} onClose={() => setPanel(undefined)}
      onSubmit={async (destination) => { await updateFile(file.id, { parentId: destination || null }); setNote("workspace.fileMoved"); }}/>}
    {panel?.type === "details" && <DetailsDialog file={file} files={panel.files} onClose={() => setPanel(undefined)}/>}
    {panel?.type === "share" && <ShareDialog file={file} files={panel.files} onClose={() => setPanel(undefined)}/>}
  </main>;
}
