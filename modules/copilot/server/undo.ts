import type { ResourceRef } from "@open-workspace/core/resource";
import { FILE_RESOURCE } from "@open-workspace/core/surface";
import { CALENDAR_EVENT_RESOURCE } from "@open-workspace/copilot-contracts";

/*
 * What undoes an act of the agent in one step (WSA-013): the capability that takes it back and its input, from the
 * act's input and what it answered. A capability does not declare its inverse yet, so the acts the agent can take back
 * are this table's (DESIGN.md, Open); an act not in it is listed with the reason it cannot be undone from the list.
 * `todos.todo.create` is named for the to-dos of L2, which are not built yet: their ids here are the ones L2 is to
 * offer, and L2 corrects them if they differ.
 */

type Values = Record<string, unknown>;
export interface Inverse { capability: string; input: Values }
export interface Undoable {
  /** The capability that takes the act back, with its input. */
  inverse(input: Values, output: Values): Inverse | undefined;
  /** What the act made or changed, to open where it lives. */
  resource?(input: Values, output: Values, workspace: string): ResourceRef | undefined;
}

const text = (value: unknown) => typeof value === "string" && value ? value : undefined;
const file = (id: unknown, workspace: string): ResourceRef | undefined => text(id) ? { workspace, type: FILE_RESOURCE, id: id as string } : undefined;
const madeFile: Undoable = {
  inverse: (_input, output) => text(output.id) ? { capability: "drive.file.trash", input: { id: output.id } } : undefined,
  resource: (_input, output, workspace) => file(output.id, workspace),
};

export const undoable: Readonly<Record<string, Undoable>> = {
  // A block of time in the person's calendar: deleted again.
  "calendar.event.create": {
    inverse: (_input, output) => text(output.id) ? { capability: "calendar.event.delete", input: { event: output.id } } : undefined,
    resource: (_input, output, workspace) => text(output.id) ? { workspace, type: CALENDAR_EVENT_RESOURCE, id: output.id as string } : undefined,
  },
  // A document, a folder or a copy the agent made: moved to the trash, where its person can still restore it.
  "office.document.create": madeFile,
  "drive.folder.create": madeFile,
  "drive.file.copy": madeFile,
  // A file the agent trashed: restored.
  "drive.file.trash": {
    inverse: (input) => text(input.id) ? { capability: "drive.file.restore", input: { id: input.id } } : undefined,
    resource: (input, _output, workspace) => file(input.id, workspace),
  },
  // A to-do of the person's (L2): deleted again.
  "todos.todo.create": {
    inverse: (_input, output) => text(output.id) ? { capability: "todos.todo.delete", input: { id: output.id } } : undefined,
    resource: (_input, output, workspace) => text(output.id) ? { workspace, type: "todos.todo", id: output.id as string } : undefined,
  },
};

/** How an act is undone, and what it made, or why it cannot be undone from the activity list. */
export function inverseOf(capability: string, input: unknown, output: unknown, workspace: string): { inverse?: Inverse; resource?: ResourceRef; reason?: string } {
  const entry = undoable[capability];
  const given = (input && typeof input === "object" ? input : {}) as Values;
  const answered = (output && typeof output === "object" ? output : {}) as Values;
  if (!entry) return { reason: "This kind of act cannot be undone from the activity list." };
  const inverse = entry.inverse(given, answered);
  const resource = entry.resource?.(given, answered, workspace);
  return { ...(inverse ? { inverse } : { reason: "What it made is not known, so it cannot be undone from here." }), ...(resource ? { resource } : {}) };
}
