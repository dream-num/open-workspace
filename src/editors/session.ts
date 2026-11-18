import type { FUniver } from "@univerjs/core/facade";
import type { WorkspaceFile } from "../model";

export interface EditorSession {
  api: FUniver;
  save: () => unknown;
  preview: () => string;
  dispose: () => void;
  prepareSave?: () => void;
  zoom: (ratio: number) => unknown;
  format?: (key: "bold" | "italic" | "underline" | "font" | "size" | "color", value?: string) => unknown;
  numberFormat?: (pattern: string) => unknown;
  alignment?: (alignment: "left" | "center" | "right") => unknown;
  paragraph?: (style: string) => unknown;
  addSlide?: () => unknown;
  addText?: () => unknown;
  addShape?: () => unknown;
  present?: () => unknown;
}

export type MountEditor = (container: HTMLElement, file: WorkspaceFile, data: unknown) => EditorSession;
