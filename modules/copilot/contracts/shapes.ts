import { examples, validateAvatar, type AvatarDefinition } from "open-bot-avatar";
import { agentShapes, type AgentShape } from "./agent.ts";
import { gallery } from "./gallery.ts";

/*
 * The definitions of the workspace's set of shapes (decision 0061): the seven Open Bot Avatar ships and the sixteen of
 * its gallery, copied into `gallery.ts`. A definition is checked with the package's `validateAvatar` before it is kept
 * or drawn, whatever its source, and the checked form is what is drawn. This module carries the package, so the page
 * reaches it only by `import()` from the face component, never from the first script; `index.ts` does not export it.
 */

/** The package's own id of a shape the workspace names otherwise. */
const packageIds: Partial<Record<AgentShape, string>> = { "chat-bubble": "chat" };

const checked = new Map<string, AvatarDefinition>();

/** Checks one definition with `validateAvatar`, as decision 0061 asks of any definition before it is kept or drawn. */
export function checkDefinition(definition: unknown): AvatarDefinition {
  const result = validateAvatar(definition);
  if (!result.ok) throw new Error(`Not a face's definition: ${result.errors.join("; ")}`);
  return result.value;
}

/** A shape's definition, checked: the same object for the same shape, so a renderer can keep what it built from it. */
export function shapeDefinition(shape: AgentShape): AvatarDefinition {
  const kept = checked.get(shape);
  if (kept) return kept;
  if (!agentShapes.includes(shape)) throw new Error(`${shape} is not a shape of the workspace's set.`);
  const id = packageIds[shape] ?? shape;
  const source = examples.find((example) => example.id === id) ?? gallery.find((definition) => definition.id === id);
  if (!source) throw new Error(`The shape ${shape} has no definition.`);
  const definition = checkDefinition(source);
  checked.set(shape, definition);
  return definition;
}
