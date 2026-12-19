import { createElement, type ComponentType } from "react";
import { DriveImage } from "./DriveImage";
import { loadDialog } from "@open-workspace/client-core/ui/LoadingBar";
import { DriveAdd, Redo2, Undo2 } from "@open-workspace/client-core/ui/icons";
import { localeNames, locales, nounParams, translate, translateText } from "@open-workspace/client-core/i18n";
import { appById, describe, kindById } from "@open-workspace/client-core/apps";
import { can, type Kind } from "@open-workspace/client-core/model";
import { ProductIcon } from "@open-workspace/client-core/shell";
import { sharingHere } from "@open-workspace/client-core/storage";
import { focusSecretaryComposer } from "@open-workspace/client-core/surface";
import { isFileOffline, toggleFileOffline } from "@open-workspace/client-core/home/offline";
import type { MenuAction, MenuEntry, MenuGroup, UnavailableReason } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry, ToolMenuAction } from "@open-workspace/client-core/ui/Toolbar";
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

/** A command by its exported object, or by its ID when the package does not export it. */
export type CommandRef = { id: string } | string;
const commandId = (command: CommandRef) => typeof command === "string" ? command : command.id;

/** An entry backed by an SDK command. It is available only when that command is registered. */
export function commandEntry<S extends EditorSession>(
  session: S, id: string, label: string, command: CommandRef,
  extra: Partial<MenuAction<Context<S>>> & { params?: object } = {},
): MenuAction<Context<S>> {
  const { params, ...rest } = extra;
  const target = commandId(command);
  return {
    id, label, reason: "plugin", ...rest,
    run: session.commands.has(target) ? () => session.commands.execute(target, params) : undefined,
  };
}

/** A toolbar action backed by an SDK command; absent (and so disabled) when the command is not registered. */
export function commandRun<S extends EditorSession>(session: S, command: CommandRef, params?: object) {
  const target = commandId(command);
  return session.commands.has(target) ? () => session.commands.execute(target, params) : undefined;
}

/**
 * A Download entry the workspace server converts. It is disabled while the server is not running, and when the
 * product's exchange client has no such format.
 */
export function driveImageEntry<S extends EditorSession>(insert: (session: S, part: string) => Promise<unknown>): MenuAction<Context<S>> {
  return {
    id: "insert.image.drive", label: "Image from Drive", blocked: ({ server }) => server ? false : "offline",
    run: ({ app, session }) => app.openDialog((props) => createElement(DriveImage, { ...props, insert: (part) => insert(session, part) })),
  };
}

/** Toolbar Image menu item matching `insert.image.drive`. */
export function driveImageTool<S extends EditorSession>(insert: (session: S, part: string) => Promise<unknown>): ToolMenuAction<Context<S>> {
  return {
    id: "tool.image.drive", label: "Image from Drive", icon: DriveAdd, blocked: ({ server }) => server ? false : "offline",
    run: ({ app, session }) => app.openDialog((props) => createElement(DriveImage, { ...props, insert: (part) => insert(session, part) })),
  };
}

/** Tools › Notification settings: opens the in-editor notification preferences dialog (backed by notifications module). */
export function notificationSettingsEntry<S extends EditorSession>(): MenuAction<Context<S>> {
  return {
    id: "tools.notifications", label: "Notification settings",
    blocked: ({ server }) => !server || !sharingHere() ? "offline" : false,
    run: async ({ app }) => app.openDialog((await loadDialog(import("./NotificationSettingsDialog"))).NotificationSettingsDialog),
  };
}

/** Tools › Accessibility: disabled across editors because Univer canvas editors do not expose screen-reader, braille or magnifier modes. */
export function accessibilityEntry<S extends EditorSession>(): MenuAction<Context<S>> {
  return unavailable<Context<S>>("tools.accessibility", "Accessibility", "unsupported");
}

export function exportEntry<S extends EditorSession>(label: string, extension: string): MenuAction<Context<S>> {
  return {
    id: `file.download.${extension}`, label, run: ({ app }) => app.exportAs(extension),
    blocked: ({ session, server }) => !session.exchange?.exports[extension] ? "unsupported" : server ? false : "offline",
  };
}

/** A Download entry for a format Google offers and the Univer SDK cannot write. */
export const noExport = <S extends EditorSession>(label: string, extension: string) =>
  unavailable<Context<S>>(`file.download.${extension}`, label, "unsupported");

/**
 * Why File › Agent changes is off, when it is (AP5): the organization does not offer worktrees, or the SDK does not
 * branch this kind of document. A document whose setting is on keeps the entry, so that whoever manages it can still
 * turn it off and see its worktrees; the dialog says the rest.
 */
export function reviewBlocked(review: EditorSession["review"]): UnavailableReason | false {
  if (!review || review.enabled) return false;
  return review.limit?.code === "not_offered" ? "organization" : review.limit?.code === "kind" ? "unsupported" : false;
}

const productMenuIcons = new Map<Kind, ComponentType<{ size?: number }>>();
function productMenuIcon(kind: Kind): ComponentType<{ size?: number }> {
  let icon = productMenuIcons.get(kind);
  if (!icon) {
    icon = ({ size = 18 }) => createElement(ProductIcon, { kind, size, menu: true });
    productMenuIcons.set(kind, icon);
  }
  return icon;
}

export interface FileMenuOptions<S extends EditorSession> {
  /** This editor's own file kind, so File › New creates this product's type like Google Docs/Sheets/Slides. */
  kind: Kind;
  /** Download formats in the order of the reference product; the Univer snapshot follows them. */
  downloads?: MenuEntry<Context<S>>[];
  /** Product entries placed above Print, such as page setup. */
  extras?: MenuEntry<Context<S>>[];
  /** Opens the product's print dialog. Absent when the product has no print plugin. */
  print?: MenuAction<Context<S>>["run"];
}

export function fileMenu<S extends EditorSession>({ kind, downloads = [], extras = [], print }: FileMenuOptions<S>): MenuGroup<Context<S>> {
  const own = kindById(kind);
  const ownLabel = own?.label ?? kind;
  return {
    id: "file", label: "File", entries: [
      // Mirrors Google Docs/Sheets/Slides: File › New offers this product's type, Help me create, and From a template.
      { id: "file.new", label: "New", children: [
        { id: `file.new.${kind}`, label: ownLabel, icon: productMenuIcon(kind), run: ({ app }) => app.newFile(kind) },
        {
          id: "file.new.help-create", label: "Help me create",
          blocked: ({ server, session }) => session.agent ? "agent" : !appById("copilot") ? "unsupported" : !server ? "offline" : false,
          run: ({ locale }) => {
            const label = describe(kind, locale).label;
            focusSecretaryComposer({ starter: translate("office.new.helpCreateStarter", locale, nounParams(label)) });
          },
        },
        {
          id: "file.new.template", label: "From a template",
          blocked: ({ session }) => session.agent ? "agent" : false,
          run: async ({ app }) => {
            const { TemplatePickerDialog } = await loadDialog(import("./TemplatePickerDialog"));
            app.openDialog((props) => createElement(TemplatePickerDialog, { ...props, app }));
          },
        },
      ] },
      { id: "file.open", label: "Open", shortcut: "Mod+O", run: ({ app }) => app.openFiles() },
      { id: "file.import", label: "Import", run: ({ app }) => app.importFile(),
        blocked: ({ session, server }) => !session.exchange?.importFile ? "unsupported" : server ? false : "offline" },
      { id: "file.copy", label: "Make a copy", run: ({ app }) => app.makeCopy() },
      "separator",
      { id: "file.share", label: "Share", children: [
        { id: "file.share.people", label: "Share with others",
          blocked: ({ session, app }) => session.agent ? "agent" : app?.share ? false : "offline",
          run: ({ app }) => app?.share?.() },
        // On a browser agent's page the person's own actions are left to the person (AGP-053).
        { id: "file.share.link", label: "Copy link", run: ({ app }) => app.copyLink(), blocked: ({ session }) => session.agent ? "agent" : false },
      ] },
      unavailable("file.email", "Email", "server"),
      { id: "file.download", label: "Download", children: [
        ...downloads,
        ...(downloads.length ? ["separator" as const] : []),
        { id: "file.download.snapshot", label: "Univer snapshot (.univer.json)", run: ({ app }) => app.download() },
      ] },
      "separator",
      { id: "file.rename", label: "Rename", run: ({ app }) => app.rename() },
      { id: "file.move", label: "Move", run: ({ app }) => app.move() },
      { id: "file.trash", label: "Move to trash", run: ({ app }) => app.trash() },
      "separator",
      { id: "file.history", label: "Version history",
        blocked: ({ session, file, kind, server }) => session.agent ? "agent"
          : !session.collaboration?.history ? (server && (kind === "pdf" || Boolean(session.collaboration)) ? "unsupported" : "offline")
          : !file || !can(file, "canReadHistory") ? "access" : false,
        run: ({ session }) => session.collaboration?.history?.() },
      // A local workspace is always available offline; on a server each non-protected file is toggled individually.
      { id: "file.offline", label: "Make available offline",
        checked: ({ file, server }) => !server ? true : Boolean(file && isFileOffline(file.id, file.protected)),
        blocked: ({ file, server }) => !server ? "local" : file?.protected ? "access" : false,
        run: ({ file }) => { if (file) toggleFileOffline(file.id, file.protected); } },
      "separator",
      { id: "file.details", label: "Details", run: ({ app }) => app.details() },
      // The document's own locale (G6), after Google Sheets' File › Settings; Language above stays the interface's.
      { id: "file.settings", label: "Settings", blocked: ({ server, session }) => session.agent ? "agent" : server ? false : "offline",
        run: async ({ app }) => app.openDialog((await loadDialog(import("./DocumentSettingsDialog"))).DocumentSettingsDialog) },
      // "Agent changes need review" and the document's worktrees (AP5), beside the document's other settings.
      // On a phone it is among the editor's More actions, so that a reviewer merges from there too.
      { id: "file.review", label: "Agent changes", phone: true, blocked: ({ server, session }) => session.agent ? "agent" : server ? reviewBlocked(session.review) : "offline",
        run: async ({ app }) => app.openDialog((await loadDialog(import("./AgentReviewDialog"))).AgentReviewDialog) },
      // Every protected part of the document, whom it names and how to ask for access to it (PP1), whatever the editor.
      { id: "file.parts", label: "Protected parts", phone: true, blocked: ({ server, session, kind }) => session.agent ? "agent" : kind === "pdf" ? "unsupported" : server ? false : "offline",
        run: async ({ app }) => app.openDialog((await loadDialog(import("./ProtectedParts"))).ProtectedPartsDialog) },
      { id: "file.language", label: "Language", children: locales.map((locale) => ({
        id: `file.language.${locale}`, label: localeNames[locale], literal: true,
        checked: (context) => context.locale === locale, run: ({ app }) => app.setLocale(locale),
      })) },
      "separator",
      ...extras,
      { id: "file.print", label: "Print", shortcut: "Mod+P", reason: "unsupported", run: print },
    ],
  };
}

/** "Find and replace", shared by every product that registers the find-replace plugin. */
export function findReplace<S extends EditorSession>(session: S): MenuAction<Context<S>> {
  return commandEntry(session, "edit.find", "Find and replace", "ui.operation.open-replace-dialog", { shortcut: "Mod+Shift+H" });
}

const watermarks = { confidential: "Confidential", draft: "Draft", doNotCopy: "Do not copy" };

/** A display watermark over the canvas, kept per file. Products without the watermark plugin leave the entry disabled. */
export function watermarkMenu<S extends EditorSession>(session: S): MenuAction<Context<S>> {
  const available = Boolean(session.watermark);
  return { id: "view.watermark", label: "Watermark", reason: "unsupported", children: [
    // The watermark shows the text in the language it was chosen in.
    ...Object.entries(watermarks).map(([key, english]): MenuAction<Context<S>> => {
      const text = (locale: string) => translateText(`office.watermark.${key}`, english, locale);
      return { id: `view.watermark.${key}`, label: english, checked: ({ file, locale }) => file.watermark === text(locale),
        run: available ? ({ app, locale }) => app.watermark(text(locale)) : undefined };
    }),
    { id: "view.watermark.name", label: "File name", checked: ({ file }) => file.watermark === file.name,
      run: available ? ({ app, file }) => app.watermark(file.name) : undefined },
    "separator",
    { id: "view.watermark.none", label: "No watermark", checked: ({ file }) => !file.watermark,
      run: available ? ({ app }) => app.watermark(undefined) : undefined },
  ] };
}

export function undoRedo<S extends EditorSession>(): MenuEntry<Context<S>>[] {
  return [
    { id: "edit.undo", label: "Undo", shortcut: "Mod+Z", run: ({ session }) => session.api.undo() },
    { id: "edit.redo", label: "Redo", shortcut: "Mod+Y", run: ({ session }) => session.api.redo() },
  ];
}

export function zoomMenu<S extends EditorSession>(): MenuAction<Context<S>> {
  return { id: "view.zoom", label: "Zoom", children: zoomLevels.map((ratio) => ({
    id: `view.zoom.${ratio}`, label: `${ratio * 100}%`, literal: true,
    checked: (context) => context.zoom === ratio, run: ({ app }) => app.zoom(ratio),
  })) };
}

export function fullScreen<S extends EditorSession>(): MenuAction<Context<S>> {
  return { id: "view.fullscreen", label: "Full screen", run: ({ app }) => app.fullScreen() };
}

export function helpMenu<S extends EditorSession>(session: S, showPhoneLimits = true): MenuGroup<Context<S>> {
  return { id: "help", label: "Help", entries: [
    { id: "help.docs", label: "Univer documentation", run: () => window.open("https://docs.univer.ai", "_blank", "noopener") },
    ...(showPhoneLimits ? [{
      id: "help.phoneFeatures", label: "Feature availability on phones", phone: true,
      run: async ({ app }: Context<S>) => app.openDialog((await loadDialog(import("./PhoneFeaturesDialog"))).PhoneFeaturesDialog),
    }] : []),
    commandEntry(session, "help.shortcuts", "Keyboard shortcuts", "base-ui.operation.toggle-shortcut-panel",
      { shortcut: "Mod+/", reason: "unsupported" }),
  ] };
}

export function historyTools<S extends EditorSession>(): ToolEntry<Context<S>>[] {
  return [
    { type: "button", id: "tool.undo", label: "Undo", icon: Undo2, shortcut: "Mod+Z", run: ({ session }) => session.api.undo() },
    { type: "button", id: "tool.redo", label: "Redo", icon: Redo2, shortcut: "Mod+Y", run: ({ session }) => session.api.redo() },
  ];
}

export function zoomTool<S extends EditorSession>(): ToolEntry<Context<S>> {
  return {
    type: "select", id: "tool.zoom", label: "Zoom",
    options: zoomLevels.map((ratio) => ({ value: String(ratio), label: `${ratio * 100}%`, literal: true })),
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

export const fontOptions = fonts.map((font) => ({ value: font, label: font, literal: true, style: { fontFamily: font } }));
export const sizeOptions = fontSizes.map((size) => ({ value: String(size), label: String(size), literal: true }));
