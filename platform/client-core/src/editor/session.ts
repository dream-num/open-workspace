import type { ComponentType, ReactNode } from "react";
import type { PresentationViewOperation } from "@open-workspace/core/call-presentation";
import type { KnowledgePassage } from "@open-workspace/core/knowledge";
import type { EmbedMutation } from "@open-workspace/core/embedding";
import type { FormFactor } from "../formFactor";
import type { Locale } from "../i18n";
import type { Kind, WorkspaceFile } from "../model";
import type { MenuGroup } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";
import type { EditorSurface } from "../surface";

/*
 * The contract between the editor shell (Editor.tsx) and an editor. The shell is the frame around an open
 * file: the title bar with the name, star, move and save state, the menu bar, the toolbar, saving, and the
 * actions every file has. An editor is a module that mounts into the frame and says which menus and tools it
 * has. A kind of file names its module in the app manifest (`editor` in platform/client-core/src/apps.ts); the shell
 * knows nothing about what the editor is made of.
 */

/** Format at the active cell or cursor, used to reflect state in the toolbar and menus. */
export interface SelectionFormat {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  superscript?: boolean;
  subscript?: boolean;
  font?: string;
  size?: number;
  textColor?: string;
  highlightColor?: string;
  /** The named style of the paragraph at the cursor of a document, as the SDK numbers them. */
  paragraphStyle?: number;
  align?: "left" | "center" | "right" | "justify";
  valign?: "top" | "middle" | "bottom";
  wrap?: boolean;
  /** The list preset type of the active paragraph, such as `BULLET_LIST` or `ORDER_LIST_2`. */
  listType?: string;
  /** Line spacing multiplier of the active paragraph (e.g. 1, 1.15, 1.5, 2). */
  lineSpacing?: number;
  /** Space before the active paragraph, in points. */
  spaceAbove?: number;
  /** Space after the active paragraph, in points. */
  spaceBelow?: number;
}

/** What the editor tells the shell about, between `watch` and the call of the function it returns. */
export interface EditorEvents {
  /** The content changed. The shell saves it. */
  edited(): void;
  /** A persistable, unit-scoped change offered to a host that commits through the collaboration service. */
  mutation?(change: EmbedMutation): void;
  /** Something happened that may change what a menu or a tool should show, such as a move of the selection. */
  acted(): void;
  /** The editor finished loading more of itself, so entries that were unavailable may be available now. */
  grew(): void;
  /**
   * Saves what was edited and waits for it: for an editor that then has the workspace server change the saved file, as
   * the image editor does with a model (P1.4). Rejects when the save fails.
   */
  flush?(): Promise<void>;
}

/** One mounted editor, as the shell sees it. An editor adds what its own menus and tools need. */
export interface EditorSession {
  /** The content to store. What it is made of is the editor's business; the shell only keeps it. */
  save: () => unknown;
  /** Select a source location in the mounted editor, including a read-only preview. */
  focusPassage?(passage: KnowledgePassage): boolean | Promise<boolean>;
  watch: (events: EditorEvents) => () => void;
  preview: () => string;
  dispose: () => void;
  /**
   * Told when one of the shell's menus opens and when the last one has closed. In between the editor leaves
   * the keyboard alone, however far it is with opening, and afterwards it takes it as it would have.
   */
  holdFocus?: (held: boolean) => void;
  /** Commits in-progress input (for example an open text editor) before a snapshot is taken. */
  prepareSave?: () => void;
  /** Selects all content in the active editor surface when Mod+A reaches the shell outside text inputs. */
  selectAll?: () => unknown;
  zoom: (ratio: number) => unknown;
  /** Absent when the product cannot report the selection's format yet. */
  selectionFormat?: () => SelectionFormat;
  /**
   * Keeps the person from changing the content, for someone who may only read or comment (W5). The editor shows
   * its viewing mode; the shell saves nothing either way. Absent: the editor cannot be held, and edits are not kept.
   */
  readOnly?: (readOnly: boolean) => unknown;
  /** Shows a text watermark over the canvas, or removes it. Absent without the watermark plugin. */
  watermark?: (text: string | undefined) => unknown;
  /**
   * Set when the content belongs to another product than the file is filed under, for example a document
   * that was switched to the pageless format before Smart Docs existed. The shell then moves the file there.
   */
  belongsTo?: Kind;
  /** Office and PDF conversion through the workspace server. Absent when the product has no exchange client. */
  exchange?: Exchange;
  /** Present when mounted for collaboration: the service keeps the content, and the shell shows how far it is. */
  collaboration?: CollaborationState;
  /**
   * What is selected and shown, for a reader such as Copilot (the context protocol, platform/client-core/src/surface.ts).
   * Absent: a reader knows which file is open and says it does not see inside it.
   */
  surface?: (saved: boolean) => EditorSurface;
  /** Optional editor-owned floating overlay rendered inside the shell's overlay layer (for example, live word count or non-modal review panel). */
  overlay?: (context: { locale: Locale; file: WorkspaceFile; flush: () => Promise<void>; openDialog: AppActions["openDialog"] }) => ReactNode;
  /**
   * Present when mounted for an in-call file presentation (MA4; AGH-130 to AGH-135): captures and replays whitelisted
   * view operations over the file's collaboration room and exposes in-call deck controls for slide presentations.
   */
  presentation?: PresentationBridge;
}

/** One slide's summary for the presenter's in-call controls (AGH-134). Speaker notes are shown to the presenter alone. */
export interface PresentationSlideInfo {
  id: string;
  index: number;
  title: string;
  speakerNotes: string;
}

/** Current state of a presented slide deck (AGH-134). */
export interface PresentationDeckState {
  playing?: boolean;
  slides: PresentationSlideInfo[];
  activeId: string | undefined;
  activeIndex: number;
}

/** Bridge between a mounted editor and a Meet call presentation (MA4). */
export interface PresentationBridge {
  /** Collaboration memberID of this tab, once joined, so broadcasts skip echoing to the sender's own tab. */
  memberId(): string | undefined;
  /** Captures local whitelisted absolute view operations, throttled leading+trailing at `throttleMs`. */
  capture(throttleMs: number, onOperation: (op: PresentationViewOperation) => void): () => void;
  /** Subscribes to trusted `liveshare.operation` events arriving over the file's collaboration room. */
  listen(onOperations: (ops: PresentationViewOperation[]) => void): () => void;
  /** Applies validated absolute view operations locally with `{ fromCollab: true }` (never mutations). */
  apply(operations: PresentationViewOperation[]): Promise<void>;
  /** Fires when the local user manually navigates away (scroll, slide, sheet, zoom or page, not `fromCollab`). */
  onLocalNavigation(listener: () => void): () => void;
  /** Returns the editor's current absolute view operation(s) for initial sync when starting a presentation. */
  currentView(): PresentationViewOperation[];
  /** Present for slide decks: slide list, active slide, speaker notes and slide navigation (AGH-134). */
  deck?: {
    /** Play the shared deck in place. The optional preview is local to the presenter. */
    play(): boolean;
    stop(): void;
    Preview?: ComponentType<{ slideId: string; index: number }>;
    state(): PresentationDeckState;
    subscribe(listener: (state: PresentationDeckState) => void): () => void;
    goTo(slideId: string): Promise<void>;
    next(): Promise<void>;
    previous(): Promise<void>;
  };
}

/** Where a collaborated document stands with the server. */
export interface CollaborationState {
  /** Other people currently in this file, one entry per person, from the editor’s authorized live room. */
  people?(listener: (people: { id: string; name: string }[]) => void): () => void;
  /** Called whenever the state changes: `saved` once the server has every change and the local recovery state is current. */
  watch(listener: (state: "saved" | "saving" | "offline" | "conflict" | "error") => void): () => void;
  /** Waits until the server has every change made here and the browser has recorded the acknowledgement.
   * With `allowOffline`, drains the local offline cache and returns when collaboration is offline so navigation never hangs. */
  flush(options?: { allowOffline?: boolean }): Promise<void>;
  /** Whether a change made here has not reached the server yet. */
  pending(): boolean;
  /** Whether the local recovery state for this document still has to be written before unloading. */
  pendingCache?(): boolean;
  /** Opens the editor's version history, where the person may see versions. */
  history?(): unknown;
  /**
   * Tells once when the document can no longer follow the server (the SDK's conflict), after the editor's own recovery
   * copy was cleared: why, and whether changes made here had not reached the server. The editor then takes no more
   * edits, and the shell keeps what it holds as a draft (ENT-001). Absent: the shell knows only the state `conflict`.
   */
  conflicts?(listener: (conflict: CollaborationConflict) => void): () => void;
}

/** A document out of step with the server, as `CollaborationState.conflicts` tells it. */
export interface CollaborationConflict {
  /** The SDK's reason: `transform_failed`, `apply_failed`, `changeset_rejected`, `permission_rejected`, `remote_revert` or another. */
  reason: string;
  /** Whether changes made here had not been acknowledged by the server: what a draft keeps. */
  unsaved: boolean;
}

/** One difference between a file and a draft of it, as an editor describes it for the person to compare (ENT-001). */
export interface DraftDifference {
  /** Where, in the product's own terms: a sheet's cell, a slide, a paragraph. */
  place: string;
  /** What the file holds there now; empty when nothing. */
  theirs: string;
  /** What the draft holds there; empty when nothing. */
  mine: string;
}

/** One product's conversions. Each call is a task on the server; a failed task resolves to `undefined`. */
export interface Exchange {
  /** File extensions the product imports, without the dot. */
  imports: string[];
  /** Converts a file into a snapshot that can be stored as a new file of this product. */
  importFile?: (file: File) => Promise<unknown>;
  /** Converts the open file. Keys are the extensions the product exports. */
  exports: Record<string, () => Promise<Blob | undefined>>;
}

export interface MountOptions {
  locale: Locale;
  /**
   * Set when the document is collaborated on through the workspace server (W8): the editor loads the server's unit
   * instead of the content it is handed, as `user`, and its changes go to the collaboration service. A template
   * does not apply then: the unit already starts with it (Editor.tsx).
   */
  collaboration?: { user: { id: string; name: string; avatar?: string } };
  /**
   * The arrangement the editor is shown in (formFactor.ts). An editor without a module of its own for phones uses
   * it to register its mobile interface, as the Office editors register Univer's mobile plugins.
   */
  formFactor: FormFactor;
  /**
   * Set when mounted inside a Meet call presentation (MA4; AGH-130, AGH-131): keeps collaboration connected for live
   * `liveshare.operation` delivery while disabling offline local caching, and holds followers strictly view-only.
   */
  presentation?: {
    role: "presenter" | "follower";
    /** Local to this viewer. Never part of the shared view operations. */
    darkMode?: {
      getSnapshot(): boolean | undefined;
      subscribe(listener: () => void): () => void;
    };
  };
  /**
   * Set when mounting an editor purely as a locked read-only viewer (such as Drive's preview of an original
   * uploaded Office file): locks content edits while keeping inspection tools such as the formula bar.
   */
  readOnly?: boolean;
}

export type MountEditor<S = EditorSession> =
  (container: HTMLElement, file: WorkspaceFile, data: unknown, options: MountOptions) => Promise<S>;

/** A product dialog can save the current editor before starting work on its server-side file. */
export interface EditorDialogProps {
  file: WorkspaceFile;
  flush(): Promise<void>;
  onClose(): void;
}

/** Application-level actions the menus can trigger; implemented once by the editor shell. */
export interface AppActions {
  /** Starts a file of any kind an installed app makes, next to the open one, optionally from a starter template. */
  newFile(kind: Kind, options?: { templateId?: string; name?: string }): unknown;
  /** Saves pending edits (or discards an untouched new file) and opens another workspace file by ID. */
  openFile(id: string): unknown;
  openFiles(): unknown;
  openDialog(dialog: ComponentType<EditorDialogProps>): void;
  makeCopy(): unknown;
  rename(): void;
  /** Opens the dialog that moves the file to another folder or project. */
  move(): void;
  /** Shows what the workspace knows about the file: location, dates and type. */
  details(): void;
  /** Opens the file's sharing dialog when the server supports sharing. */
  share?: () => void;
  /** Puts the address of the file on the clipboard. */
  copyLink(): unknown;
  trash(): unknown;
  download(): unknown;
  fullScreen(): unknown;
  setLocale(locale: Locale): void;
  zoom(ratio: number): unknown;
  /** Downloads generated content, named after the file. */
  saveAs(content: Blob, extension: string): unknown;
  /** Sets or clears the file's watermark and remembers it with the file. */
  watermark(text: string | undefined): unknown;
  /** Lets the person pick an Office or PDF file and opens it as a new file of this product. */
  importFile(): unknown;
  /** Converts the open file on the server and downloads the result. */
  exportAs(extension: string): unknown;
}

/** Passed to every menu and toolbar entry when it runs or reports its state. */
export interface EditorContext<S = EditorSession> {
  session: S;
  file: WorkspaceFile;
  kind: Kind;
  locale: Locale;
  zoom: number;
  /** Computed once per render from `session.selectionFormat`. */
  format: SelectionFormat;
  /** Whether the workspace server answered; import and export need it. */
  server: boolean;
  app: AppActions;
}

/**
 * An editor is one module: how to mount it, and the menus and tools the shell shows for it. The module loads
 * when a file of its kind opens, so a page that shows no editor never pays for one.
 */
export interface EditorModule<S = EditorSession> {
  mount: MountEditor<S>;
  /** Whether it can be mounted for collaboration (`MountOptions.collaboration`). */
  collaborates?: boolean;
  menus: (session: S) => MenuGroup<EditorContext<S>>[];
  toolbar: (session: S) => ToolEntry<EditorContext<S>>[];
  /** Prominent actions for the title bar, such as starting a slideshow. */
  actions?: (session: S) => ToolEntry<EditorContext<S>>[];
  /** Whether the toolbar ends with the switch between editing, suggesting and viewing. */
  modes?: boolean;
  /**
   * Compares a file's content with a draft of it, both as `save` gives them, for the person to choose (ENT-001): at
   * most `limit` differences, the first ones. Absent: the shell says the two differ without saying where.
   */
  compare?: (theirs: unknown, mine: unknown, limit: number) => DraftDifference[];
  /**
   * Draws its own controls on a phone (formFactor.ts), as Univer's mobile interface does: the shell then keeps one row
   * above it, without the menus and the toolbar. An editor without it keeps the desktop frame on a phone.
   */
  phone?: boolean;
}
