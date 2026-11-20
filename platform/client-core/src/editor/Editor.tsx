import { CircleAlert, CloudCheck, CloudUpload, FolderInput, History, Link, Lock, MessageSquareText, Star, UserPlus, StarFilled } from "../ui/icons";
import { useEffect, useMemo, useRef, useState } from "react";
import { AccountMenu } from "../AccountMenu";
import { getLocale, setLocale, translate, useLocale } from "../i18n";
import { coverAfterEditing } from "../covers";
import { appOfKind, describe, kindById, type FileViewProps } from "../apps";
import { DetailsDialog } from "../FileDetails";
import type { Kind, WorkspaceFile } from "../model";
import { createFile, duplicateFile, filesPlace, listFiles, readContent, saveContent, updateFile } from "../storage";
import { isAvailable, type MenuAction, type MenuEntry } from "../ui/menu";
import { MenuBar } from "../ui/MenuBar";
import { Toolbar } from "../ui/Toolbar";
import "../ui/ui.css";
import { download, FileDialog, format, Popover, ProductIcon } from "../shell";
import { serverStatus } from "../server";
import type { AppActions, EditorContext, EditorModule, EditorSession, SelectionFormat } from "./session";

type Control = () => unknown;
type SaveState = "saved" | "saving" | "error";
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
export default function EditorShell({ file, back }: FileViewProps) {
  const locale = useLocale();
  return <Editor key={locale} file={file} kind={file.kind} back={back}/>;
}

/** The module that edits a kind of file, as the kind's app declares it. */
async function loadEditor(kind: Kind) {
  const load = kindById(kind)?.editor;
  if (!load) throw new Error(`No editor is installed for ${describe(kind).plural.toLowerCase()}.`);
  return load();
}

/** The frame around one open file: title bar, menu bar, toolbar, saving, and the editor's own canvas. */
function Editor({ file, kind, back }: { file: WorkspaceFile; kind: Kind; back: string }) {
  const locale = useLocale();
  const t = (text: string) => translate(text, locale);
  const shell = useRef<HTMLElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const initial = useRef(file);
  const flushRef = useRef<() => Promise<void>>(async () => {});
  const [loaded, setLoaded] = useState<Loaded>();
  const [stage, setStage] = useState(0);
  const [, setRevision] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [initializationError, setInitializationError] = useState("");
  const [actionError, setActionError] = useState("");
  // Google's "Hide the menus": the title and the menu bar go away and the toolbar stays (Ctrl+Shift+F).
  const [menusHidden, setMenusHidden] = useState(false);
  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === "KeyF") { event.preventDefault(); setMenusHidden((hidden) => !hidden); }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, []);
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [title, setTitle] = useState(file.name);
  const [attempt, setAttempt] = useState(0);
  const [server, setServer] = useState(false);
  const [busy, setBusy] = useState("");
  // The move and details dialogs read the file catalog when they open.
  const [panel, setPanel] = useState<{ type: "move" | "details"; files: WorkspaceFile[] }>();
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
      if (document.visibilityState === "hidden") void flush(true).catch(() => {});
    }
    function warnUnsaved(event: BeforeUnloadEvent) {
      if (version > committed) {
        event.preventDefault();
        event.returnValue = true;
      }
    }

    flushRef.current = () => flush(true);
    void Promise.all([loadEditor(kind), readContent(entry.id)]).then(async ([product, stored]) => {
      if (!alive) return;
      let snapshot = stored;
      const converted = stored instanceof Blob;
      if (stored instanceof Blob) {
        // An uploaded Office or PDF file opened with this editor. The exchange client belongs to an editor
        // instance, so a short-lived one converts the bytes; the result then replaces them as the content.
        const converter = await product.mount(container, entry, undefined, { locale: getLocale() });
        try {
          snapshot = await converter.exchange?.importFile?.(new File([stored], entry.importName ?? entry.name));
        } finally {
          converter.dispose();
          container.replaceChildren();
        }
        if (!alive) return;
        if (!snapshot) throw new Error(translate("The file could not be imported. Check its format and that the workspace server is running.", getLocale()));
        await saveContent(entry.id, snapshot, "");
        await updateFile(entry.id, { importName: undefined });
        if (!alive) return;
      }
      const session: EditorSession = await product.mount(container, entry, snapshot, { locale: getLocale() });
      if (!alive) {
        session.dispose();
        return;
      }
      engine = session;
      session.watermark?.(entry.watermark);
      unwatch = session.watch({
        edited: () => { if (touched) markDirty(); },
        acted: refresh,
        // An editor registers many of its commands only once it has rendered or settled.
        grew: () => { if (alive) setStage((stage) => stage + 1); },
      });
      setLoaded({ session, product });
      // A new file is saved once so it has content; a converted one so its card gets a preview.
      if (!snapshot || converted) markDirty();
      void updateFile(entry.id, { openedAt: Date.now() }).catch((error: unknown) => {
        if (alive) setActionError(error instanceof Error ? error.message : String(error));
      });
    }).catch((error: unknown) => {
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
      try {
        active?.prepareSave?.();
        if (active && version > committed) {
          const data = active.save();
          const preview = active.preview();
          void Promise.resolve(pending).catch(() => {}).then(() => {
            if (version > committed) return saveContent(entry.id, data, preview);
          }).catch((error: unknown) => console.error("Workspace save failed", error));
        }
      } finally {
        // Leaving the editor is when the cover is redrawn: the content is settled and nobody is waiting for it.
        coverAfterEditing(entry.id);
        unwatch?.();
        window.clearTimeout(timer);
        cancelAnimationFrame(frame);
        queueMicrotask(() => { active?.dispose(); container.remove(); });
      }
    };
  }, [attempt, kind]);

  // Built per session and again each time the editor has grown: availability depends on what it has loaded by then.
  const view = useMemo(() => loaded && {
    menus: loaded.product.menus(loaded.session),
    tools: loaded.product.toolbar(loaded.session),
    actions: loaded.product.actions?.(loaded.session) ?? [],
  }, [loaded, stage]);

  function handleError(error: unknown) {
    // A browser lets a page reach the clipboard from a menu only while the page has focus and permission.
    const clipboard = error instanceof DOMException && error.name === "NotAllowedError"
      && /clipboard|not focused|permission denied/i.test(error.message);
    setActionError(clipboard ? t("Your browser blocked access to the clipboard. Use the keyboard shortcuts to cut, copy and paste.")
      : error instanceof Error ? error.message : String(error));
  }
  function run(action: Control) {
    setActionError("");
    try {
      void Promise.resolve(action()).then((result) => {
        if (result === false) setActionError(t("This action is unavailable for the current selection."));
      }).catch(handleError);
    } catch (error) {
      handleError(error);
    }
  }
  function rename() {
    const name = title.trim();
    if (!name) { setTitle(file.name); return; }
    if (name !== file.name) void updateFile(file.id, { name }).catch((error: unknown) => {
      setTitle(file.name);
      handleError(error);
    });
  }
  async function exportFile() {
    if (!loaded) return;
    await flushRef.current();
    download(new Blob([JSON.stringify({ sdk: "1.5.2", kind, name: file.name, data: loaded.session.save() }, null, 2)], { type: "application/json" }),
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
    makeCopy: () => leave(async () => `#/file/${(await duplicateFile(file.id, `${t("Copy of")} ${file.name}`)).id}`),
    rename: () => { nameInput.current?.focus(); nameInput.current?.select(); },
    move: () => run(async () => setPanel({ type: "move", files: await listFiles() })),
    details: () => run(async () => setPanel({ type: "details", files: await listFiles() })),
    copyLink: async () => { await navigator.clipboard.writeText(window.location.href); setNote("Link copied"); },
    trash: () => leave(async () => { await updateFile(file.id, { trashedAt: Date.now() }); return back; }),
    download: exportFile,
    fullScreen: () => document.fullscreenElement ? document.exitFullscreen() : shell.current?.requestFullscreen(),
    setLocale,
    zoom: (ratio) => { setZoom(ratio); return loaded?.session.zoom(ratio); },
    saveAs: (content, extension) => download(content, `${file.name}.${extension}`),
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
        if (source) run(() => working("Importing…", async () => {
          const data = await exchange.importFile!(source);
          if (!data) throw new Error(t("The file could not be imported. Check its format and that the workspace server is running."));
          // The imported snapshot becomes a new file next to this one; the editor gives it the new file's ID when it opens.
          const created = await createFile(kind, file.parentId, { name: source.name.replace(/\.[^.]+$/, "") });
          await saveContent(created.id, data, "");
          await leave(() => `#/file/${created.id}`);
        }));
      };
      input.click();
    },
    exportAs: (extension) => working("Exporting…", async () => {
      const convert = loaded?.session.exchange?.exports[extension];
      if (!convert) return false;
      await flushRef.current();
      const result = await convert();
      // Each export counts against the server's monthly quota, so the next check reads it again.
      void serverStatus(true);
      if (!result) throw new Error(t("The file could not be exported. Check that the workspace server is running and has export quota left."));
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
  const comments = context && view ? findEntry(view.menus.flatMap((group) => group.entries), "view.comments") : undefined;
  const status = busy ? t(busy) : saveState === "saved" ? t(filesPlace().saved) : saveState === "saving" ? t("Saving…") : t("Retry save");
  const home = `#/${kind}`;
  const homeLabel = format(t, "{0} home", appOfKind(kind)?.name ?? "", true);

  return <main ref={shell} className={`editor-shell editor-${kind} ${menusHidden ? "menus-hidden" : ""}`}>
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
            <input ref={nameInput} aria-label={t("File name")} value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)}
              onBlur={rename} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}/>
          </span>
          <button className={`editor-tool ${file.starred ? "starred" : ""}`} type="button" title={t(file.starred ? "Remove star" : "Add star")}
            aria-label={t(file.starred ? "Remove star" : "Add star")} aria-pressed={Boolean(file.starred)}
            onClick={() => run(() => updateFile(file.id, { starred: !file.starred }))}>{file.starred ? <StarFilled size={18}/> : <Star size={18}/>}</button>
          <button className="editor-tool" type="button" title={t("Move")} aria-label={t("Move")} onClick={() => app.move()}><FolderInput size={18}/></button>
          {loaded && <span className="save-status" role="status" title={status}>
            {busy ? <><CloudUpload size={18}/>{t(busy)}</> : saveState === "saved" ? <><CloudCheck size={18}/><span className="sr-only">{t(filesPlace().saved)}</span></>
              : saveState === "saving" ? <><CloudUpload size={18}/>{t("Saving…")}</>
                : <button className="icon-button" onClick={() => run(() => flushRef.current())}><CircleAlert size={15}/> {t("Retry save")}</button>}
          </span>}
        </div>
        {/* While a menu is open the editor leaves the keyboard alone: one that is still settling after it opened
            would otherwise take the focus for its canvas, which closes the submenu someone has just opened. An
            editor that can hold back is asked to. One that cannot is made inert, which is cruder: a claim on
            the keyboard made against `inert` fails, and the Univer editors never made theirs again. */}
        {context && view && <MenuBar groups={view.menus} context={context} run={run} label={t("Menu bar")}
          onActive={(active) => {
            if (loaded?.session.holdFocus) loaded.session.holdFocus(active);
            else if (host.current) host.current.inert = active;
          }}/>}
      </div>
      <div className="editor-header-actions">
        <button type="button" className="editor-round" disabled aria-label={t("Version history")}
          title={`${t("Version history")}: ${t("Available once the server is connected")}`}><History size={20}/></button>
        {comments && context && isAvailable(comments, context) && <button type="button" className="editor-round" aria-label={t("Comments")} title={t("Comments")}
          onMouseDown={(event) => event.preventDefault()} onClick={() => run(() => comments.run!(context))}><MessageSquareText size={20}/></button>}
        {context && view?.actions.map((action) => action !== "separator" && action.type === "button" &&
          <button key={action.id} className="secondary" disabled={!action.run} onClick={() => run(() => action.run!(context))}>
            <action.icon size={18}/> {t(action.label)}
          </button>)}
        <Popover className="editor-share" label={t("Share")} icon={<><Lock size={18}/><span>{t("Share")}</span>
          <svg className="editor-caret" width={18} height={18} viewBox="0 0 18 18" aria-hidden><path d="M5 7.5l4 4 4-4z"/></svg></>}>
          <button type="button" disabled title={t("Available once the server is connected")}><UserPlus size={18}/>{t("Share with others")}</button>
          <button type="button" onClick={() => run(() => app.copyLink())}><Link size={18}/>{t("Copy link")}</button>
        </Popover>
        <AccountMenu/>
      </div>
    </header>
    {/* Products that keep the SDK's own layout, such as Base and Board, define no application toolbar. */}
    {context && view && view.tools.length > 0 && <Toolbar entries={view.tools} menus={view.menus} context={context} run={run} label={t("Editing toolbar")}
      modes={loaded?.product.modes} collapsed={menusHidden} onCollapse={setMenusHidden}/>}
    {actionError && <p className="editor-error" role="alert">{t(actionError)}</p>}
    {initializationError ? <div className="message editor-message" role="alert"><h1>{t("Editor could not load")}</h1><p>{initializationError}</p>
      <button className="secondary" onClick={() => { setInitializationError(""); setAttempt(attempt + 1); }}>{t("Try again")}</button>
    </div> : !loaded && <div className="message editor-message" role="status">{t("Opening")} {kindLabel.toLowerCase()}…</div>}
    <div ref={host} className="univer-host" aria-label={`${kindLabel} canvas`}/>
    {note && <div className="editor-toast" role="note">{t(note)}</div>}
    {panel?.type === "move" && <FileDialog action={{ type: "move", files: [file] }} files={panel.files} onClose={() => setPanel(undefined)}
      onSubmit={async (destination) => { await updateFile(file.id, { parentId: destination || null }); setNote("File moved"); }}/>}
    {panel?.type === "details" && <DetailsDialog file={file} files={panel.files} onClose={() => setPanel(undefined)}/>}
  </main>;
}
