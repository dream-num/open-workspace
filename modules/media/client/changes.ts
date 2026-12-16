import { finished, type TaskView } from "@open-workspace/core/task";
import { callCapability, capabilityAvailability } from "@open-workspace/client-core/capabilities";
import { translate } from "@open-workspace/client-core/i18n";
import { filesChanged, partsHere, readContent } from "@open-workspace/client-core/storage";
import type { ImageStore } from "./store";

/*
 * A model's change to the open image file (P1.4). The workspace server makes it, for this editor as for any program
 * (modules/media/server/changes.ts): what was edited here is saved first, the picture is shown and not edited while the
 * model works, and what the server saved is then taken over as one step, which Undo takes back. Leaving the editor
 * leaves the work to the server. Where the workspace has no model for it, nothing of this is offered.
 */

/** What can be asked for, by the capability that does it. */
const capabilities = { prompt: "media.image.edit", text: "media.image.text.set", background: "media.image.background.remove" } as const;
export type Change = keyof typeof capabilities;

const POLL_MS = 700;

/** Asks the workspace once what a model may be asked for here. */
export async function offered(store: ImageStore) {
  if (!partsHere()) return;
  const keys = Object.keys(capabilities) as Change[];
  const states = await Promise.all(keys.map(key => capabilityAvailability(capabilities[key]).catch(() => undefined)));
  const changes = keys.filter((_, index) => states[index]?.state === "ready");
  if (changes.length && !store.closed) store.offer(changes);
}

/** Why a task failed, in the person's language where the reason has words of its own. */
function reason({ error }: TaskView) {
  if (error?.code === "conflict") return translate("images.change.conflict");
  if (error?.code === "unsupported") return translate("images.change.unusable");
  return error?.message ?? translate("images.change.failed");
}

/** Has a model change the file. Answers whether it did. */
export async function change(store: ImageStore, what: Change, input: object = {}): Promise<boolean> {
  if (store.locked || !store.document) return false;
  let cancelled = false;
  const working = { change: what, cancelling: false, cancel: () => {
    cancelled = true;
    store.work({ ...working, cancelling: true });
  } };
  store.work(working);
  let problem = "", done = false;
  try {
    // The server changes what is saved.
    await store.events?.flush?.();
    let task = await callCapability<TaskView>(capabilities[what], { id: store.file, ...input }, { idempotencyKey: crypto.randomUUID() });
    let told = false;
    while (!finished(task.state)) {
      if (cancelled && !told) {
        told = true;
        await callCapability("workspace.task.cancel", { id: task.id });
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      if (store.closed) return false;
      task = await callCapability<TaskView>("workspace.task.get", { id: task.id });
    }
    if (task.state === "done") {
      await store.adopt(await readContent(store.file));
      filesChanged();
      done = true;
    } else if (task.state === "failed") {
      problem = reason(task);
    }
  } catch (error) {
    console.error(error);
    problem = error instanceof Error ? error.message : translate("images.change.failed");
  }
  if (!store.closed) store.rest(problem || (done ? store.problem : ""));
  return done;
}
