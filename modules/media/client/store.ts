import { identity, imageDocument, isInline, turned, upgraded, type ImageContent, type ImageTransform } from "@open-workspace/media-contracts/image";
import type { EditorEvents } from "@open-workspace/client-core/editor/session";
import { readFilePart } from "@open-workspace/client-core/storage";
import { decoded, exported, sourceBlob, thumbnail } from "./render";

/*
 * One open image file: its content, the steps that can be taken back, and what the interface shows of it. The
 * editor's interface reads it and the shell's menus act on it, so both stay in step without knowing each other.
 */

const same = (one: ImageTransform, other: ImageTransform) => JSON.stringify(one) === JSON.stringify(other);

export class ImageStore {
  document: ImageContent | undefined;
  picture: ImageBitmap | undefined;
  mode: "view" | "transform" = "view";
  zoom = 1;
  readOnly = false;
  events: EditorEvents | undefined;
  private past: ImageTransform[] = [];
  private future: ImageTransform[] = [];
  private listeners = new Set<() => void>();
  private changes = 0;
  /** The part a version 1 file's picture is being put into, while it is on its way. */
  private arriving: Promise<void> | undefined;
  /** An edit made while the part was on its way, which the shell has not been told of yet. */
  private held = false;

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  /** Changes with everything the interface draws from. */
  version = () => this.changes;
  private changed() {
    this.changes++;
    for (const listener of this.listeners) listener();
    this.events?.acted();
  }
  /** An edit, which the shell saves: at once, or once the part a version 1 file's picture goes into has landed. */
  private edited() {
    if (this.arriving) this.held = true;
    else this.events?.edited();
  }

  /**
   * Takes a saved content of the file `file`. One of another shape leaves the store empty, and the interface says so.
   * Version 2's picture is read from the part it names, version 1's from inside the content.
   */
  async open(saved: unknown, file: string) {
    const document = imageDocument(saved);
    if (!document) return;
    this.picture = await decoded(isInline(document) ? sourceBlob(document.source) : await readFilePart(file, document.source.part));
    this.document = document;
    this.changed();
  }
  /**
   * Takes the part a version 1 file's picture is being put into (OD2), and saves nothing: what an editor does while a
   * file opens is not an edit (the editor shell, Editor.tsx). Once the part has landed, `document` names it as version
   * 2, with the frame shown then, so the person's next save writes version 2. An edit made while the part is on its way
   * is told to the shell once it has landed or failed, so that its save names the part when it can; failed, the file
   * stays version 1, which reads as before, and the next opening tries again.
   */
  upgrade(part: Promise<string>) {
    const arriving = part.then((name) => {
      if (this.document && isInline(this.document)) this.document = upgraded(this.document, name);
    }, (error: unknown) => {
      console.warn("The image file keeps its picture inside its content for now.", error);
    }).finally(() => {
      if (this.arriving === arriving) this.arriving = undefined;
      this.release();
    });
    this.arriving = arriving;
  }
  /** Whether an edit waits for the part to land before the shell is told of it. */
  get waiting() { return this.held; }
  /**
   * Tells the shell now of an edit that waits for the part, as when the person leaves the editor or the page is hidden:
   * the shell then saves what is there, version 1 with the edit if the part has not landed. Nothing is ever lost to it.
   */
  release() {
    if (!this.held) return;
    this.held = false;
    this.events?.edited();
  }
  close() {
    this.picture?.close();
    this.picture = undefined;
    this.listeners.clear();
  }

  get transform() { return this.document?.transform; }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  get untouched() { return !this.document || same(this.document.transform, identity(this.document.source)); }

  /** Shows a transform while a drag goes on. It is kept by `commit`. */
  show(transform: ImageTransform) {
    if (!this.document || this.readOnly) return;
    this.document = { ...this.document, transform };
    this.changed();
  }
  /** Keeps what `show` left, as one step after `before`. */
  commit(before: ImageTransform) {
    if (!this.document || this.readOnly || same(before, this.document.transform)) return;
    this.past.push(before);
    this.future = [];
    this.changed();
    this.edited();
  }
  /** One step at once. */
  apply(transform: ImageTransform) {
    const before = this.transform;
    if (!before) return;
    this.show(transform);
    this.commit(before);
  }
  private step(from: ImageTransform[], to: ImageTransform[]) {
    const transform = from.pop();
    if (!transform || !this.document || this.readOnly) return;
    to.push(this.document.transform);
    this.document = { ...this.document, transform };
    this.changed();
    this.edited();
  }
  undo() { this.step(this.past, this.future); }
  redo() { this.step(this.future, this.past); }
  turn() { if (this.document) this.apply(turned(this.document.source, this.document.transform)); }
  reset() { if (this.document) this.apply(identity(this.document.source)); }

  setMode(mode: "view" | "transform") {
    if (this.mode === mode || (mode === "transform" && (this.readOnly || !this.document))) return;
    this.mode = mode;
    this.changed();
  }
  setZoom(ratio: number) {
    this.zoom = ratio;
    this.changed();
  }
  setReadOnly(readOnly: boolean) {
    this.readOnly = readOnly;
    if (readOnly) this.mode = "view";
    this.changed();
  }

  export(type: "image/png" | "image/jpeg") {
    return this.document && this.picture ? exported(this.document, this.picture, type) : Promise.resolve(undefined);
  }
  thumbnail() { return this.document && this.picture ? thumbnail(this.document, this.picture) : ""; }
}
