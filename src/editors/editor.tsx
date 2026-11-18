import { AlignCenter, AlignLeft, AlignRight, ArrowDownToLine, ArrowLeft, Bold, Check,
  CircleAlert, Italic, Play, Plus, Redo2, Square, Star, Type, Underline, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CommandType, NamedStyleType } from "@univerjs/core";
import { kinds, type OfficeKind, type WorkspaceFile } from "../model";
import { readContent, saveContent, updateFile } from "../storage";
import { download, KindIcon } from "../workspace";
import type { EditorSession } from "./session";

const engines = {
  doc: () => import("./doc"),
  sheet: () => import("./sheet"),
  slide: () => import("./slide"),
};
const fonts = ["Arial", "Georgia", "Times New Roman", "Verdana", "Courier New"];
const sizes = [9, 10, 11, 12, 14, 16, 18, 24, 32, 48];

type Control = () => unknown;

function Tool({ name, run, disabled, children }: { name: string; run: Control; disabled?: boolean; children: ReactNode }) {
  return <button type="button" className="editor-tool" title={name} aria-label={name} disabled={disabled}
    onMouseDown={(event) => event.preventDefault()} onClick={run}>{children}</button>;
}

function Toolbar({ session, run }: { session: EditorSession; run: (action: Control) => void }) {
  const [zoom, setZoom] = useState("1");
  const formatting = session.format;
  return <div className="editor-toolbar" role="group" aria-label="Editing toolbar">
    <div className="tool-group"><Tool name="Undo" run={() => run(() => session.api.undo())}><Undo2 size={17}/></Tool>
      <Tool name="Redo" run={() => run(() => session.api.redo())}><Redo2 size={17}/></Tool>
    </div>
    <div className="tool-group"><select aria-label="Zoom" value={zoom} onChange={(event) => {
      const next = event.target.value;
      setZoom(next);
      run(() => session.zoom(Number(next)));
    }}>
      {["0.5", "0.75", "1", "1.25", "1.5", "2"].map((ratio) => <option key={ratio} value={ratio}>{Number(ratio) * 100}%</option>)}
    </select></div>
    {session.paragraph && <div className="tool-group"><select aria-label="Paragraph style" value="" onChange={(event) => run(() => session.paragraph!(event.target.value))}>
      <option value="" disabled>Paragraph</option>
      <option value={NamedStyleType.NORMAL_TEXT}>Normal text</option><option value={NamedStyleType.TITLE}>Title</option>
      <option value={NamedStyleType.HEADING_1}>Heading 1</option><option value={NamedStyleType.HEADING_2}>Heading 2</option>
    </select></div>}
    {formatting && <>
      <div className="tool-group"><select aria-label="Font family" value="" onChange={(event) => run(() => formatting("font", event.target.value))}>
        <option value="" disabled>Font</option>{fonts.map((font) => <option key={font}>{font}</option>)}
      </select>
      <select aria-label="Font size" value="" onChange={(event) => run(() => formatting("size", event.target.value))}>
        <option value="" disabled>Size</option>{sizes.map((size) => <option key={size}>{size}</option>)}
      </select></div>
      <div className="tool-group">
        <Tool name="Bold" run={() => run(() => formatting("bold"))}><Bold size={17}/></Tool>
        <Tool name="Italic" run={() => run(() => formatting("italic"))}><Italic size={17}/></Tool>
        <Tool name="Underline" run={() => run(() => formatting("underline"))}><Underline size={17}/></Tool>
        <select aria-label="Text color" value="" onChange={(event) => run(() => formatting("color", event.target.value))}>
          <option value="" disabled>Color</option><option value="#242424">Black</option><option value="#275944">Forest</option>
          <option value="#315998">Blue</option><option value="#a8463f">Red</option>
        </select>
      </div>
    </>}
    {session.alignment && <div className="tool-group">
      {([[AlignLeft, "left"], [AlignCenter, "center"], [AlignRight, "right"]] as const).map(([Icon, value]) =>
        <Tool key={value} name={`Align ${value}`} run={() => run(() => session.alignment!(value))}><Icon size={17}/></Tool>)}
    </div>}
    {session.numberFormat && <div className="tool-group"><select aria-label="Number format" value="" onChange={(event) => run(() => session.numberFormat!(event.target.value))}>
      <option value="" disabled>Number format</option><option value="General">Automatic</option><option value="#,##0.00">Number</option>
      <option value="$#,##0.00">Currency</option><option value="0.0%">Percent</option>
      <option value="yyyy-mm-dd">Date</option>
    </select></div>}
    {session.addSlide && <div className="tool-group">
      <button type="button" className="editor-tool labeled" onClick={() => run(session.addSlide!)}><Plus size={17}/> New slide</button>
      <button type="button" className="editor-tool labeled" onClick={() => run(session.addText!)}><Type size={17}/> Text box</button>
      <button type="button" className="editor-tool labeled" onClick={() => run(session.addShape!)}><Square size={16}/> Shape</button>
    </div>}
  </div>;
}

type SaveState = "saved" | "saving" | "error";

export default function Editor({ file, kind, back }: { file: WorkspaceFile; kind: OfficeKind; back: string }) {
  const host = useRef<HTMLDivElement>(null);
  const initial = useRef(file);
  const flushRef = useRef<() => Promise<void>>(async () => {});
  const [session, setSession] = useState<EditorSession>();
  const [initializationError, setInitializationError] = useState("");
  const [actionError, setActionError] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("saved");
  const [title, setTitle] = useState(file.name);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => { setTitle(file.name); }, [file.name]);

  useEffect(() => {
    const entry = initial.current;
    const container = document.createElement("div");
    container.className = "univer-mount";
    host.current?.appendChild(container);
    let engine: EditorSession | undefined;
    let subscription: { dispose: () => void } | undefined;
    let alive = true;
    let version = 0;
    let committed = 0;
    let timer: number | undefined;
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
    void Promise.all([engines[kind](), readContent(entry.id)]).then(([module, snapshot]) => {
      if (!alive) return;
      engine = module.mount(container, entry, snapshot);
      subscription = engine.api.addEvent(engine.api.Event.CommandExecuted, (event) => {
        if (event.type === CommandType.MUTATION && (!event.params?.unitId || event.params.unitId === entry.id)) markDirty();
      });
      setSession(engine);
      if (!snapshot) markDirty();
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
        subscription?.dispose();
        window.clearTimeout(timer);
        queueMicrotask(() => { active?.dispose(); container.remove(); });
      }
    };
  }, [attempt, kind]);

  function handleError(error: unknown) {
    setActionError(error instanceof Error ? error.message : String(error));
  }
  function run(action: Control) {
    setActionError("");
    try {
      void Promise.resolve(action()).then((result) => {
        if (result === false) setActionError("This action is unavailable for the current selection.");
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
  function exportFile() {
    if (!session) return;
    run(async () => {
      await flushRef.current();
      download(new Blob([JSON.stringify({ sdk: "1.5.2", kind, name: file.name, data: session.save() }, null, 2)], { type: "application/json" }),
        `${file.name}.univer.json`);
    });
  }

  return <main className={`editor-shell editor-${kind}`}>
    <header className="editor-header">
      <a className="editor-back" href={back} aria-label="Back to files" title="Back to files" onClick={(event) => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        void flushRef.current().then(() => { window.location.hash = back; }).catch(handleError);
      }}><ArrowLeft size={20}/></a>
      <KindIcon kind={kind} size={23}/>
      <div className="editor-name">
        <span>{kinds[kind].label}</span>
        <input aria-label="File name" value={title} maxLength={200} onChange={(event) => setTitle(event.target.value)}
          onBlur={rename} onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}/>
      </div>
      <button className={`editor-tool ${file.starred ? "starred" : ""}`} type="button" title={file.starred ? "Remove star" : "Add star"}
        aria-label={file.starred ? "Remove star" : "Add star"} aria-pressed={Boolean(file.starred)}
        onClick={() => run(() => updateFile(file.id, { starred: !file.starred }))}><Star size={18}/></button>
      <div className="editor-header-actions">
        {session && <span className="save-status" role="status">
          {saveState === "saved" ? <><Check size={15}/> Saved locally</> : saveState === "saving" ? "Saving…" :
            <button className="icon-button" onClick={() => run(() => flushRef.current())}><CircleAlert size={15}/> Retry save</button>}
        </span>}
        {session?.present && <button className="secondary" onClick={() => run(session.present!)}><Play size={15}/> Present</button>}
        <button className="secondary editor-download" onMouseDown={(event) => event.preventDefault()} onClick={exportFile} disabled={!session}><ArrowDownToLine size={15}/> Download snapshot</button>
      </div>
    </header>
    {session && <Toolbar session={session} run={run}/>}
    {actionError && <p className="editor-error" role="alert">{actionError}</p>}
    {initializationError ? <div className="message editor-message" role="alert"><h1>Editor could not load</h1><p>{initializationError}</p>
      <button className="secondary" onClick={() => { setInitializationError(""); setAttempt(attempt + 1); }}>Try again</button>
    </div> : !session && <div className="message editor-message" role="status">Opening {kinds[kind].label.toLowerCase()}…</div>}
    <div ref={host} className="univer-host" aria-label={`${kinds[kind].label} canvas`}/>
  </main>;
}
