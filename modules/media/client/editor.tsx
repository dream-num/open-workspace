import { createRoot } from "react-dom/client";
import { isInline, partDocument } from "@open-workspace/media-contracts/image";
import type { EditorContext, EditorModule, EditorSession, MountOptions } from "@open-workspace/client-core/editor/session";
import { can, type WorkspaceFile } from "@open-workspace/client-core/model";
import { partsHere, putFilePart } from "@open-workspace/client-core/storage";
import { Crop, Download, Redo2, Rotate90Ccw, Undo2 } from "@open-workspace/client-core/ui/icons";
import type { MenuEntry, MenuGroup } from "@open-workspace/client-core/ui/menu";
import type { ToolEntry } from "@open-workspace/client-core/ui/Toolbar";
import { change, offered } from "./changes";
import { ImageEditor } from "./ImageEditor";
import { refusalText } from "./make";
import { importImage, inlineDocument, pictureBlob, sourceBlob, type Picture } from "./render";
import { ImageStore } from "./store";

/*
 * The image editor as the editor shell sees it: how an image file is mounted, what the menus and the toolbar offer,
 * and how an uploaded picture becomes an image file. The file's content and its rules are the contract's
 * (modules/media/contracts/image.ts).
 *
 * Where the picture's bytes are (OD2, decision 0093): on a workspace server they are a part of the image file, which
 * its content names (version 2); a page without a server keeps them inside the content (version 1). Only someone who
 * may change the file adds a part to it, so someone who may only read it sees what is there and changes nothing.
 */

/**
 * The extensions of the uploads this editor makes an image file from. The manifest offers these to Drive, and TIFF,
 * which the workspace server makes into one before an editor sees it (./make.ts).
 */
export const IMPORTS = ["png", "jpg", "jpeg", "webp", "bmp", "avif", "svg"];

export interface ImageSession extends EditorSession { store: ImageStore }
type Context = EditorContext<ImageSession>;

/** Someone who may only read the file changes nothing in it. */
const held = ({ session }: Context) => session.store.readOnly ? "access" as const : false;
/** The picture that arrived is returned to in one step, with what a model made of it. */
const resetAll = ({ session }: Context) => { void session.store.resetAll(); };

/** Whether this opening may put the picture into a part of the file: on a server, by someone who may edit it, in the editor itself. */
const keepsParts = (file: WorkspaceFile, options: MountOptions) =>
  partsHere() && can(file, "canEdit") && !options.readOnly && !options.presentation;

/** A new image file's content: the picture as a part of the file where it may have one, inside the content otherwise. */
async function imported(picture: Picture, upload: File, file: WorkspaceFile, parts: boolean) {
  if (!parts) return inlineDocument(picture);
  // A picture drawn from a vector is no longer the upload's bytes, so it does not keep the upload's name.
  const part = await putFilePart(file.id, pictureBlob(picture), picture.drawn ? {} : { fileName: upload.name });
  return partDocument(picture.type, picture.size, part.name);
}

/**
 * A version 1 file's picture put as a part of the file in the background, for version 2 (OD2): the store names it once
 * it has landed, and the person's next save writes version 2. Nothing is saved for the opening itself, so an opening
 * moves no date, records no version, resets no approval and makes no other tab's content stale; the menus do not
 * wait for the put either.
 */
function upgrade(store: ImageStore, file: WorkspaceFile) {
  const document = store.document;
  if (!document || !isInline(document)) return;
  store.upgrade(putFilePart(file.id, sourceBlob(document.source)).then((part) => part.name));
}

const ZOOMS = [50, 75, 100, 150, 200];

/** What a model can do, in the Image menu where the workspace has one for it and nowhere otherwise (decision 0054). */
const modelEntries = ({ store }: ImageSession): MenuEntry<Context>[] => [
  ...(store.offers.has("background") ? [{ id: "image.background", label: "Remove background", run: ({ session }: Context) => { void change(session.store, "background"); }, blocked: held }] : []),
];

const menus = (session: ImageSession): MenuGroup<Context>[] => [
  { id: "file", label: "File", entries: [
    { id: "file.copy", label: "Make a copy", run: ({ app }) => app.makeCopy() },
    { id: "file.download", label: "Download", icon: Download, children: [
      { id: "file.download.png", label: "PNG image (.png)", run: ({ app }) => app.exportAs("png") },
      { id: "file.download.jpg", label: "JPEG image (.jpg)", run: ({ app }) => app.exportAs("jpg") },
    ] },
    "separator",
    { id: "file.rename", label: "Rename", run: ({ app }) => app.rename() },
    { id: "file.move", label: "Move", run: ({ app }) => app.move() },
    { id: "file.trash", label: "Move to trash", run: ({ app }) => app.trash() },
    "separator",
    { id: "file.details", label: "Details", run: ({ app }) => app.details() },
  ] },
  { id: "edit", label: "Edit", entries: [
    { id: "edit.undo", label: "Undo", shortcut: "Mod+Z", icon: Undo2, run: ({ session }) => session.store.undo(), blocked: held },
    { id: "edit.redo", label: "Redo", shortcut: "Mod+Y", icon: Redo2, run: ({ session }) => session.store.redo(), blocked: held },
  ] },
  { id: "view", label: "View", entries: [
    { id: "view.zoom", label: "Zoom", children: ZOOMS.map((percent) => (
      { id: `view.zoom.${percent}`, label: `${percent}%`, literal: true, run: ({ app }: Context) => app.zoom(percent / 100), checked: ({ zoom }: Context) => zoom === percent / 100 })) },
    { id: "view.fullscreen", label: "Full screen", run: ({ app }) => app.fullScreen() },
  ] },
  { id: "image", label: "Image", entries: [
    { id: "image.transform", label: "Crop and rotate", icon: Crop, run: ({ session }) => session.store.setMode(session.store.mode === "transform" ? "view" : "transform"),
      checked: ({ session }) => session.store.mode === "transform", blocked: held },
    { id: "image.turn", label: "Rotate 90° counterclockwise", icon: Rotate90Ccw, run: ({ session }) => session.store.turn(), blocked: held },
    ...modelEntries(session),
    "separator",
    { id: "image.reset", label: "Reset to the original picture", run: resetAll, blocked: held },
  ] },
];

const toolbar = (): ToolEntry<Context>[] => [
  { type: "button", id: "edit.undo", label: "Undo", icon: Undo2, run: ({ session }) => session.store.undo() },
  { type: "button", id: "edit.redo", label: "Redo", icon: Redo2, run: ({ session }) => session.store.redo() },
  "separator",
  { type: "button", id: "image.transform", label: "Crop and rotate", icon: Crop, showLabel: true,
    run: ({ session }) => session.store.setMode(session.store.mode === "transform" ? "view" : "transform"), active: ({ session }) => session.store.mode === "transform" },
  { type: "button", id: "image.turn", label: "Rotate 90° counterclockwise", icon: Rotate90Ccw, run: ({ session }) => session.store.turn() },
];

const imageEditor: EditorModule<ImageSession> = {
  async mount(container, file, data, options) {
    const store = new ImageStore();
    await store.open(data, file.id);
    if (options.readOnly) store.setReadOnly(true);
    const parts = keepsParts(file, options);
    const host = document.createElement("div");
    host.className = "mi-host";
    container.append(host);
    const root = createRoot(host);
    // Mounted without content, the editor only converts an upload for the shell and shows nothing.
    if (data !== undefined) root.render(<ImageEditor store={store} name={file.name}/>);
    // The shell shows the shortcuts in its menus; the editor is the one that answers them.
    const keys = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      // In a field, undo is the field's own.
      if ((event.target as Element).closest("textarea, input:not([type=range])")) return;
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") return;
      event.preventDefault();
      if (key === "y" || event.shiftKey) store.redo(); else store.undo();
    };
    host.addEventListener("keydown", keys);
    // An edit that waits for the part has not reached the shell, which warns before a page with unsaved changes
    // closes; this warns for it.
    const unsaved = (event: BeforeUnloadEvent) => {
      if (!store.waiting) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", unsaved);
    if (parts) upgrade(store, file);
    // Someone who may change the file is shown what a model can do to it, once the workspace has answered.
    if (parts && store.document) void offered(store).catch((error: unknown) => console.error(error));
    return {
      store,
      // A content this editor cannot read is kept as it is: opening a file never empties it.
      save: () => store.document ?? data,
      // The shell asks before it saves for good (leaving the editor, a hidden page): an edit still waiting for the
      // part is handed over then, and saved as it is.
      prepareSave: () => store.release(),
      preview: () => store.thumbnail(),
      watch: (events) => {
        store.events = events;
        return () => { store.events = undefined; };
      },
      zoom: (ratio) => store.setZoom(ratio),
      readOnly: (readOnly) => store.setReadOnly(readOnly),
      dispose: () => {
        host.removeEventListener("keydown", keys);
        window.removeEventListener("beforeunload", unsaved);
        root.unmount();
        host.remove();
        store.close();
      },
      exchange: {
        imports: IMPORTS,
        importFile: async (upload) => {
          let picture: Picture;
          try {
            picture = await importImage(upload, !partsHere());
          } catch (error) {
            throw new Error(refusalText(error));
          }
          // Mounted without content, the editor converts this very file's upload, so the picture may become a part of
          // it. One that holds content hands the result to another file, which reads it and upgrades it when it opens.
          return imported(picture, upload, file, parts && data === undefined);
        },
        exports: { png: () => store.export("image/png"), jpg: () => store.export("image/jpeg") },
      },
    };
  },
  menus,
  toolbar,
  actions: () => [
    { type: "button", id: "download", label: "Download", icon: Download, showLabel: true, run: ({ app }) => app.exportAs("png") },
  ],
};

/** The shell hands every menu and tool the session this module mounted, so it may take the module as any editor's. */
export const editor = imageEditor as unknown as EditorModule;
