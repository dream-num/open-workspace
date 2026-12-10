/*
 * What a capture leaves on the system clipboard (CHAT-173). A browser's clipboard takes text, HTML and PNG pictures
 * and nothing else, so a picture is copied as itself and any other file as its link; a desktop shell that can put the
 * file itself there says so through `installClipboard`, and no caller changes.
 *
 * Browsers accept a write only inside the click that asked for it. A picture that is still being drawn, or a link that
 * waits for an upload, is therefore handed over as a promise in that same click, which the browser waits for.
 */

export interface ClipboardCapabilities { image: boolean; file: boolean }

export interface WorkspaceClipboard {
  capabilities(): ClipboardCapabilities;
  /** Copies a PNG. Answers whether it was copied; never throws. */
  copyImage(png: Blob | Promise<Blob>): Promise<boolean>;
  /** Copies a file: itself where the shell can, else its link once the link is known. */
  copyFile(file: Blob, link: string | Promise<string>): Promise<boolean>;
}

type Item = new (items: Record<string, Blob | Promise<Blob>>) => unknown;

const webClipboard: WorkspaceClipboard = {
  capabilities: () => ({
    image: typeof navigator !== "undefined" && Boolean(navigator.clipboard?.write) && typeof (globalThis as { ClipboardItem?: Item }).ClipboardItem === "function",
    file: false,
  }),
  async copyImage(png) {
    const ClipboardItem = (globalThis as { ClipboardItem?: Item }).ClipboardItem;
    if (typeof navigator === "undefined" || !navigator.clipboard?.write || !ClipboardItem) return false;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png }) as ClipboardItem]);
      return true;
    } catch {
      return false;
    }
  },
  async copyFile(_file, link) {
    if (typeof navigator === "undefined" || !navigator.clipboard) return false;
    const ClipboardItem = (globalThis as { ClipboardItem?: Item }).ClipboardItem;
    try {
      if (typeof link === "string") {
        await navigator.clipboard.writeText(link);
      } else if (navigator.clipboard.write && ClipboardItem) {
        const text = link.then((value) => new Blob([value], { type: "text/plain" }));
        await navigator.clipboard.write([new ClipboardItem({ "text/plain": text }) as ClipboardItem]);
      } else {
        await navigator.clipboard.writeText(await link);
      }
      return true;
    } catch {
      return false;
    }
  },
};

let installed: WorkspaceClipboard | undefined;

export const workspaceClipboard = (): WorkspaceClipboard => installed ?? webClipboard;

/** A shell whose clipboard takes files puts its own here (a desktop client, or a test). */
export function installClipboard(clipboard: WorkspaceClipboard | undefined) { installed = clipboard; }
