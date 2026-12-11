import { finished, type TaskView } from "@open-workspace/core/task";
import { IMAGE_KIND } from "@open-workspace/media-contracts/image";
import { sniffed } from "@open-workspace/media-contracts/pictures";
import { callCapability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import { translate } from "@open-workspace/client-core/i18n";
import type { WorkspaceFile } from "@open-workspace/client-core/model";
import { createFromUpload, filesChanged, partsHere, readFile, readUpload } from "@open-workspace/client-core/storage";
import { importImage, ImportRefused, type Refusal } from "./render";

/*
 * An uploaded picture as it is about to become an image file, when a person chooses Edit in Drive: checked before
 * the file is made, so that a picture this editor refuses leaves no file behind that cannot open. A TIFF or a
 * HEIC, which browsers do not decode, is made into an image file by the workspace server, or refused by it: it knows
 * whether it has the picture renderer, and whether that has a reader for HEIC.
 */

/** Each reason a picture is refused for, as its message. The server names the same reasons (contracts/pictures.ts). */
const refusals = {
  type: "images.import.type", heic: "images.import.heic", animated: "images.import.animated", pages: "images.import.pages",
  large: "images.import.large", bytes: "images.import.bytes", decode: "images.import.decode", time: "images.import.time", memory: "images.import.time",
} as const;
/** Why a picture was refused, for the person. */
export const refusalText = (error: unknown) => translate(refusals[error instanceof ImportRefused ? error.reason : "decode"]);

const POLL_MS = 500;

/** Makes the image file on the server and waits for it: the caller shows that it is being made. */
async function madeOnServer(upload: WorkspaceFile, name: string) {
  let task: TaskView;
  try {
    task = await callCapability<TaskView>("media.image.create", { file: upload.id, name }, { idempotencyKey: crypto.randomUUID() });
    while (!finished(task.state)) {
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      task = await callCapability<TaskView>("workspace.task.get", { id: task.id });
    }
  } catch (error) {
    throw error instanceof CapabilityRefusal && error.code === "not_configured" ? new Error(translate("images.import.renderer")) : error;
  }
  if (task.state !== "done") {
    const picture = (task.error?.detail as { picture?: Refusal } | undefined)?.picture;
    throw new Error(picture && Object.hasOwn(refusals, picture) ? translate(refusals[picture])
      : task.error?.code === "not_configured" ? translate("images.import.renderer") : task.error?.message ?? translate(refusals.decode));
  }
  filesChanged();
  return readFile((task.output as { id: string }).id);
}

/**
 * Refuses the upload with the reason, makes its image file where only the server can, or has Drive make it, which says
 * first whether the picture may be a part of a file and has room as one. What is drawn from a vector is a part of a
 * size nobody knows yet.
 */
export async function fromUpload(upload: WorkspaceFile, name: string): Promise<WorkspaceFile | undefined> {
  const bytes = await readUpload(upload.id);
  if (!bytes) throw new Error(translate(refusals.decode));
  const type = sniffed(new Uint8Array(await bytes.slice(0, 1024).arrayBuffer()));
  if (type === "image/tiff" || type === "image/heic") return madeOnServer(upload, name);
  try {
    await importImage(bytes);
  } catch (error) {
    throw new Error(refusalText(error));
  }
  return partsHere() && type !== "image/svg+xml" ? createFromUpload(upload.id, IMAGE_KIND, name, { asPart: true }) : undefined;
}
