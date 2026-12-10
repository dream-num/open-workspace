import { identity, imageDocument, isInline, turned, type ImageContent, type ImageDocument, type ImageTransform } from "@open-workspace/media-contracts/image";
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
   * Takes the same picture under content that keeps it elsewhere, as an upgrade to version 2 gives it: the frame is
   * the one shown now, and nothing is a step to take back or a change to save.
   */
  moved(document: ImageDocument) {
    if (!this.document) return;
    this.document = { ...document, transform: this.document.transform };
    this.changed();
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
    this.events?.edited();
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
    this.events?.edited();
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
