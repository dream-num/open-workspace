import type { CapabilityAct, CapabilityDefinition } from "@open-workspace/core/capability";
import type { ResourceRef } from "@open-workspace/core/resource";
import { FILE_RESOURCE } from "@open-workspace/core/surface";

export interface Inverse { capability: string; input: Record<string, unknown> }

function resourceId(value: unknown) {
  if (value && typeof value === "object" && "id" in value && typeof value.id === "string" && value.id) return value.id;
}

/** Bind a declared inverse only when the recorded act identifies the resource its command expects. */
export function inverseOf(act: CapabilityAct | undefined, inverse: CapabilityDefinition | undefined, input: unknown, output: unknown,
  workspace: string): { inverse?: Inverse; resource?: ResourceRef; reason?: string } {
  if (!act?.undo || inverse?.id !== act.undo || inverse.kind !== "command") return { reason: "This kind of act cannot be undone from the activity list." };

  // A copy's input identifies the original. Only its result can identify the new resource.
  const made = ["create", "copy", "translate", "publish"].includes(act.act);
  // For in-place changes the original input is safe only when the inverse acts on that same resource.
  const inPlace = ["trash", "restore", "enable", "disable"].includes(act.act);
  if (!made && !inPlace) return { reason: "The inverse command needs input the activity did not record." };
  const id = resourceId(made ? output : input);
  if (!id) return { reason: "The affected resource is not known, so it cannot be undone from here." };

  const type = act.resource === "drive.folder" ? FILE_RESOURCE : act.resource;
  const resource = { workspace, type, id };
  const required = inverse.input.required;
  if (Array.isArray(required) && required.length === 1) {
    const [key] = required;
    if (key === "id" || (key === "event" && type === "calendar.event") || (key === "item" && type === "todos.todo")
      || (key === "list" && type === "todos.list")) {
      return { inverse: { capability: inverse.id, input: { [key]: id } }, resource };
    }
  }
  return { resource, reason: "The inverse command needs input the activity did not record." };
}
