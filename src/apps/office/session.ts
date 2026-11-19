import type { FUniver } from "@univerjs/core/facade";
import type { Locale } from "../../platform/i18n";
import type { Kind, WorkspaceFile } from "../../platform/model";
import type { OfficeKind } from "./kinds";
import type { MenuGroup } from "../../platform/ui/menu";
import type { ToolEntry } from "../../platform/ui/Toolbar";

/** Format at the active cell or cursor, used to reflect state in the toolbar and menus. */
export interface SelectionFormat {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  font?: string;
  size?: number;
  /** The named style of the paragraph at the cursor of a document, as the SDK numbers them. */
  paragraphStyle?: number;
  align?: "left" | "center" | "right";
  valign?: "top" | "middle" | "bottom";
  wrap?: boolean;
}

/** Access to the editor's registered commands, so the UI can tell an installed feature from a missing one. */
export interface CommandBridge {
  has(id: string): boolean;
  execute(id: string, params?: object): Promise<boolean>;
}

/** What every product editor exposes to the application shell. Products extend it with their own Facade roots. */
export interface EditorSession {
  api: FUniver;
  commands: CommandBridge;
  save: () => unknown;
  preview: () => string;
  dispose: () => void;
  /** Commits in-progress input (for example an open text editor) before a snapshot is taken. */
  prepareSave?: () => void;
  zoom: (ratio: number) => unknown;
  /** Absent when the product cannot report the selection's format yet. */
  selectionFormat?: () => SelectionFormat;
  /** Shows a text watermark over the canvas, or removes it. Absent without the watermark plugin. */
  watermark?: (text: string | undefined) => unknown;
  /**
   * Set when the content belongs to another product than the file is filed under, for example a document
   * that was switched to the pageless format before Smart Docs existed. The shell then moves the file there.
   */
  belongsTo?: OfficeKind;
  /** Office and PDF conversion through the workspace server. Absent when the product has no exchange client. */
  exchange?: Exchange;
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
}

export type MountEditor<S extends EditorSession = EditorSession> =
  (container: HTMLElement, file: WorkspaceFile, data: unknown, options: MountOptions) => Promise<S>;

/** Application-level actions the menus can trigger; implemented once by the editor shell. */
export interface AppActions {
  /** Starts a file of any kind an installed app makes, next to the open one. */
  newFile(kind: Kind): unknown;
  openFiles(): unknown;
  makeCopy(): unknown;
  rename(): void;
  /** Opens the dialog that moves the file to another folder or project. */
  move(): void;
  /** Shows what the workspace knows about the file: location, dates and type. */
  details(): void;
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
export interface EditorContext<S extends EditorSession = EditorSession> {
  session: S;
  file: WorkspaceFile;
  kind: OfficeKind;
  locale: Locale;
  zoom: number;
  /** Computed once per render from `session.selectionFormat`. */
  format: SelectionFormat;
  /** Whether the workspace server answered; import and export need it. */
  server: boolean;
  app: AppActions;
}

/**
 * A product is one module: how to mount its editor, and the menus and tools the shell shows for it.
 * Adding a product means adding a module and one line in `registry.ts`.
 */
export interface ProductModule<S extends EditorSession = EditorSession> {
  mount: MountEditor<S>;
  menus: (session: S) => MenuGroup<EditorContext<S>>[];
  toolbar: (session: S) => ToolEntry<EditorContext<S>>[];
  /** Prominent actions for the title bar, such as starting a slideshow. */
  actions?: (session: S) => ToolEntry<EditorContext<S>>[];
}
