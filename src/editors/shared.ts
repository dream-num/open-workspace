import { Redo2, Undo2 } from "lucide-react";
import { localeNames, locales } from "../i18n";
import { kinds, officeKinds } from "../model";
import type { MenuAction, MenuEntry, MenuGroup, UnavailableReason } from "../ui/menu";
import type { ToolEntry } from "../ui/Toolbar";
import type { EditorContext, EditorSession } from "./session";

// Menu and toolbar pieces every product shares. Product modules compose them with their own entries.

type Context<S extends EditorSession> = EditorContext<S>;

export const zoomLevels = [0.5, 0.75, 0.9, 1, 1.25, 1.5, 2];
export const fonts = ["Arial", "Georgia", "Times New Roman", "Verdana", "Courier New"];
export const fontSizes = [9, 10, 11, 12, 14, 16, 18, 24, 32, 48];
export const textColors = [
  { value: "#242424", label: "Black" }, { value: "#275944", label: "Forest" },
  { value: "#315998", label: "Blue" }, { value: "#a8463f", label: "Red" },
];

/** An entry kept in its Google position that cannot run yet. */
export function unavailable<C>(id: string, label: string, reason: UnavailableReason, shortcut?: string): MenuAction<C> {
  return { id, label, reason, shortcut };
}

/** An entry backed by an SDK command. It is available only when that command is registered. */
export function commandEntry<S extends EditorSession>(
  session: S, id: string, label: string, command: { id: string },
  extra: Partial<MenuAction<Context<S>>> & { params?: object } = {},
): MenuAction<Context<S>> {
  const { params, ...rest } = extra;
  return {
    id, label, reason: "plugin", ...rest,
    run: session.commands.has(command.id) ? () => session.commands.execute(command.id, params) : undefined,
  };
}

export function fileMenu<S extends EditorSession>(downloads: MenuEntry<Context<S>>[] = []): MenuGroup<Context<S>> {
  return {
    id: "file", label: "File", entries: [
      { id: "file.new", label: "New", children: officeKinds.map((kind) => (
        { id: `file.new.${kind}`, label: kinds[kind].label, run: ({ app }) => app.newFile(kind) })) },
      { id: "file.open", label: "Open", shortcut: "Mod+O", run: ({ app }) => app.openFiles() },
      unavailable("file.import", "Import", "server"),
      { id: "file.copy", label: "Make a copy", run: ({ app }) => app.makeCopy() },
      "separator",
      unavailable("file.share", "Share", "server"),
      { id: "file.download", label: "Download", children: [
        { id: "file.download.snapshot", label: "Univer snapshot (.univer.json)", run: ({ app }) => app.download() },
        ...downloads,
      ] },
      "separator",
      { id: "file.rename", label: "Rename", run: ({ app }) => app.rename() },
      unavailable("file.move", "Move", "files"),
      { id: "file.trash", label: "Move to trash", run: ({ app }) => app.trash() },
      "separator",
      unavailable("file.history", "Version history", "server"),
      "separator",
      { id: "file.language", label: "Language", children: locales.map((locale) => ({
        id: `file.language.${locale}`, label: localeNames[locale],
        checked: (context) => context.locale === locale, run: ({ app }) => app.setLocale(locale),
      })) },
      "separator",
      unavailable("file.print", "Print", "plugin", "Mod+P"),
    ],
  };
}

export function undoRedo<S extends EditorSession>(): MenuEntry<Context<S>>[] {
  return [
    { id: "edit.undo", label: "Undo", shortcut: "Mod+Z", run: ({ session }) => session.api.undo() },
    { id: "edit.redo", label: "Redo", shortcut: "Mod+Y", run: ({ session }) => session.api.redo() },
  ];
}

export function zoomMenu<S extends EditorSession>(): MenuAction<Context<S>> {
  return { id: "view.zoom", label: "Zoom", children: zoomLevels.map((ratio) => ({
    id: `view.zoom.${ratio}`, label: `${ratio * 100}%`,
    checked: (context) => context.zoom === ratio, run: ({ app }) => app.zoom(ratio),
  })) };
}

export function fullScreen<S extends EditorSession>(): MenuAction<Context<S>> {
  return { id: "view.fullscreen", label: "Full screen", run: ({ app }) => app.fullScreen() };
}

export function helpMenu<S extends EditorSession>(): MenuGroup<Context<S>> {
  return { id: "help", label: "Help", entries: [
    { id: "help.docs", label: "Univer documentation", run: () => window.open("https://docs.univer.ai", "_blank", "noopener") },
    unavailable("help.shortcuts", "Keyboard shortcuts", "unsupported", "Mod+/"),
  ] };
}

export function historyTools<S extends EditorSession>(): ToolEntry<Context<S>>[] {
  return [
    { type: "button", id: "tool.undo", label: "Undo", icon: Undo2, run: ({ session }) => session.api.undo() },
    { type: "button", id: "tool.redo", label: "Redo", icon: Redo2, run: ({ session }) => session.api.redo() },
  ];
}

export function zoomTool<S extends EditorSession>(): ToolEntry<Context<S>> {
  return {
    type: "select", id: "tool.zoom", label: "Zoom",
    options: zoomLevels.map((ratio) => ({ value: String(ratio), label: `${ratio * 100}%` })),
    value: (context) => String(context.zoom), run: ({ app }, value) => app.zoom(Number(value)),
  };
}

/** Opens the system file picker and resolves with the chosen image as a data URL, or nothing when cancelled. */
export function pickImage(): Promise<string | undefined> {
  return new Promise((resolve, reject) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = "image/*";
    input.oncancel = () => resolve(undefined);
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(undefined);
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    };
    input.click();
  });
}

export const fontOptions = fonts.map((font) => ({ value: font, label: font }));
export const sizeOptions = fontSizes.map((size) => ({ value: String(size), label: String(size) }));
