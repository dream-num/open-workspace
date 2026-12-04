import type { CapabilityAct, CapabilityDefinition } from "@open-workspace/core/capability";
import type { ResourceRef } from "@open-workspace/core/resource";

/*
 * Undoing a recorded act by the capability its own declares as its undo (AGP-024, AGP-042). The audit keeps
 * identifiers and no input, so an act can be undone from its record only when one resource says all the inverse
 * needs: something the act made, named by its result, or something it changed in place, named by its input. Whatever
 * else an inverse would need, the old values of an edit for instance, no record holds, and such an act is not offered
 * an undo. The pipeline uses `actedResource` when it records a call; whoever shows the record uses `inverseCall`.
 */

/** Acts whose result is a new resource: only the output names it. */
const makes = ["create", "copy", "translate", "publish", "post", "reply"];
/** Acts that change a resource in place, and whose inverse acts on the same one. */
const inPlace = ["trash", "restore", "enable", "disable"];

const idOf = (value: unknown, key = "id") => {
  const found = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  return typeof found === "string" && found ? found : undefined;
};

/** The one act of a call that declares an undo. A call that is several such acts cannot be undone in one step. */
export function reversibleAct<Act extends Pick<CapabilityAct, "undo">>(acts: readonly Act[]): Act | undefined {
  const reversible = acts.filter((act) => act.undo);
  return reversible.length === 1 ? reversible[0] : undefined;
}

/** What an act made or changed in place, by its id: the result's for something made, the input's otherwise. */
export function actedResource(act: Pick<CapabilityAct, "act" | "resource" | "target">, input: unknown, output: unknown, workspace: string): ResourceRef | undefined {
  const id = makes.includes(act.act) ? idOf(output) : idOf(input, act.target ?? "id");
  return id ? { workspace, type: act.resource, id } : undefined;
}

export interface InverseCall { capability: string; input: Record<string, unknown> }

/** The call that undoes a recorded act on the resource it recorded, or why there is none. */
export function inverseCall(act: Pick<CapabilityAct, "act" | "undo"> | undefined, inverse: CapabilityDefinition | undefined, resource: ResourceRef | undefined): { inverse: InverseCall } | { reason: string } {
  if (!act?.undo || inverse?.id !== act.undo || inverse.kind !== "command") return { reason: "This kind of act declares no undo." };
  if (!makes.includes(act.act) && !inPlace.includes(act.act)) return { reason: "Undoing it needs what the record does not hold." };
  if (!resource) return { reason: "The record does not name what it made, so it cannot be undone from here." };
  const required = inverse.input.required;
  const targets = inverse.acts.flatMap((each) => each.target ? [each.target] : []);
  // One required input is the resource; an inverse that names its target says which input that is.
  if (!Array.isArray(required) || required.length !== 1 || typeof required[0] !== "string" || (targets.length > 0 && !targets.includes(required[0]))) {
    return { reason: "Undoing it needs what the record does not hold." };
  }
  return { inverse: { capability: inverse.id, input: { [required[0]]: resource.id } } };
}
