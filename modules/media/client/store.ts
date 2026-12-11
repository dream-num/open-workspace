import { identity, imageDocument, isInline, resetDocument, turned, upgraded, type ImageContent, type ImageTransform } from "@open-workspace/media-contracts/image";
import type { ImageArea } from "@open-workspace/media-contracts/draw";
import type { EditorEvents } from "@open-workspace/client-core/editor/session";
import { translate } from "@open-workspace/client-core/i18n";
import { readFilePart } from "@open-workspace/client-core/storage";
import type { Change } from "./changes";
import { decoded, exported, sourceBlob, thumbnail } from "./render";

/*
 * One open image file: its content, the steps that can be taken back, and what the interface shows of it. The
 * editor's interface reads it and the shell's menus act on it, so both stay in step without knowing each other.
 *
 * A step is a whole content: most change the frame alone, and one a model made (P1.4, ./changes.ts) changes the picture
 * too. Only the picture that is shown is held in memory; one a step returns to is read from its part again.
 */

const same = (one: ImageTransform, other: ImageTransform) => JSON.stringify(one) === JSON.stringify(other);
/** Whether two contents can reuse the currently decoded picture. */
function onePicture(one: ImageContent, other: ImageContent) {
  if (isInline(one)) return isInline(other) && one.source.type === other.source.type && one.source.data === other.source.data;
  return !isInline(other) && one.source.part === other.source.part;
}

/** What a model is doing to the file, while it does (./changes.ts). */
export interface Working { change: Change; cancelling: boolean; cancel(): void }

export class ImageStore {
  document: ImageContent | undefined;
  picture: ImageBitmap | undefined;
  mode: "view" | "transform" = "view";
  zoom = 1;
  readOnly = false;
  events: EditorEvents | undefined;
  /** What a model can be asked for here: nothing until the workspace says so, and then the interface offers nothing. */
  offers: ReadonlySet<Change> = new Set();
  working: Working | undefined;
  /** The part of the result a model is to change, in the result's pixels: none is the whole. It belongs to this visit. */
  area: ImageArea | undefined;
  /** Why the last change did not happen, in the person's words. */
  problem = "";
  /** The file the store has open, and whether it still does. */
  file = "";
  closed = false;
  private past: ImageContent[] = [];
  private future: ImageContent[] = [];
  /** A step's picture is on its way. */
  private loading = false;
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
    this.file = file;
    this.picture = await this.read(document);
    this.document = document;
    this.changed();
  }
  private bytes = async (document: ImageContent) => isInline(document) ? sourceBlob(document.source) : readFilePart(this.file, document.source.part);
  private read = async (document: ImageContent) => decoded(await this.bytes(document));
  /** Shows another content, with its picture when it has another one. Answers whether it is shown. */
  private async put(next: ImageContent) {
    const before = this.document;
    if (!before) return false;
    if (!onePicture(before, next)) {
      this.loading = true;
      this.changed();
      try {
        const picture = await this.read(next);
        if (this.closed) {
          picture.close();
          return false;
        }
        this.picture?.close();
        this.picture = picture;
      } catch (error) {
        console.error(error);
        this.problem = translate("images.change.unread");
        return false;
      } finally {
        this.loading = false;
        this.changed();
      }
    }
    this.document = next;
    this.area = undefined;
    this.changed();
    return true;
  }
  /**
   * Takes what the workspace server saved in the file, after a model changed it there. What was shown is one step back,
   * and nothing is left to save.
   */
  async adopt(saved: unknown) {
    const next = imageDocument(saved), before = this.document;
    if (!next || !before || !await this.put(next)) return;
    this.past.push(before);
    this.future = [];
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
      const named = (content: ImageContent) => isInline(content) ? upgraded(content, name) : content;
      if (this.document) this.document = named(this.document);
      this.past = this.past.map(named);
      this.future = this.future.map(named);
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
    this.closed = true;
    this.picture?.close();
    this.picture = undefined;
    this.listeners.clear();
  }

  get transform() { return this.document?.transform; }
  /** Whether nothing may be changed now: for someone who may only read, or while something else changes the file. */
  get locked() { return this.readOnly || this.loading || Boolean(this.working); }
  get canUndo() { return this.past.length > 0; }
  get canRedo() { return this.future.length > 0; }
  /** Whether the frame shows the whole picture, unturned. */
  get untouched() { return !this.document || same(this.document.transform, identity(this.document.source)); }

  /** Shows a transform while a drag goes on. It is kept by `commit`. */
  show(transform: ImageTransform) {
    if (!this.document || this.locked) return;
    this.document = { ...this.document, transform };
    // A place in the result is another one once the frame has moved.
    this.area = undefined;
    this.changed();
  }
  /** Keeps what `show` left, as one step after `before`. */
  commit(before: ImageTransform) {
    if (!this.document || this.locked || same(before, this.document.transform)) return;
    this.past.push({ ...this.document, transform: before });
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
  private async step(back: boolean) {
    const before = this.document, next = (back ? this.past : this.future).at(-1);
    if (!before || !next || this.locked || !await this.put(next)) return;
    const [from, to] = back ? [this.past, this.future] : [this.future, this.past];
    from.pop();
    to.push(before);
    this.changed();
    this.edited();
  }
  undo() { void this.step(true); }
  redo() { void this.step(false); }
  turn() { if (this.document) this.apply(turned(this.document.source, this.document.transform)); }
  /** The whole picture in the frame, unturned. */
  reset() { if (this.document) this.apply(identity(this.document.source)); }
  /** The picture as it arrived, whole and without what a model made of it. */
  async resetAll() {
    const before = this.document;
    if (!before || this.locked) return;
    const next = resetDocument(before);
    if (onePicture(before, next)) return this.reset();
    if (!await this.put(next)) return;
    this.past.push(before);
    this.future = [];
    this.changed();
    this.edited();
  }

  /** What a model can be asked for, once the workspace has said. The menus offer it from then on. */
  offer(changes: Iterable<Change>) {
    this.offers = new Set(changes);
    this.changed();
    this.events?.grew();
  }
  setArea(area: ImageArea | undefined) {
    if (this.locked) return;
    this.area = area;
    this.changed();
  }
  /** A model starts to change the file: it is shown as it is and edited by nobody until `rest`. */
  work(working: Working) {
    this.working = working;
    this.problem = "";
    this.mode = "view";
    this.changed();
  }
  rest(problem = "") {
    this.working = undefined;
    this.problem = problem;
    this.changed();
  }

  setMode(mode: "view" | "transform") {
    if (this.mode === mode || (mode === "transform" && (this.locked || !this.document))) return;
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

  async export(type: "image/png" | "image/jpeg") {
    const { document, picture } = this;
    return document && picture && exported(document, picture, type, await this.bytes(document));
  }
  thumbnail() { return this.document && this.picture ? thumbnail(this.document, this.picture) : ""; }
}
