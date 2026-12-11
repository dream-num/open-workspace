import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { translateFeatures, type ModelUseDeclaration } from "@open-workspace/server-core/models";
import type { Ask, AskedState, ImageAsks } from "./asks.ts";
import zhCN from "./features.zh-CN.ts";
import { idInput, shared, stateSchema } from "./schemas.ts";

/*
 * What a model is asked to do to an image file (P1.4; decision 0092, point 6), as capabilities, uses and features. Each
 * is there only where an administrator turned its feature on and the renderer runs; elsewhere no program is offered it
 * and the editor shows no control for it. How each is carried out is ./asks.ts.
 */

const BACKGROUND_USE = "media.background";
/** The longest word on what to keep, as the Office editors take it. */
const MAX_SUBJECT = 300;

export const mediaUses: ModelUseDeclaration[] = [{
  id: BACKGROUND_USE, kind: "image", priority: "interactive", label: "Remove an image's background", sends: ["documents", "typed"],
  description: "Removes the background of a picture in the image editor and leaves its subject on a transparent one.",
}];
export const mediaFeatures = translateFeatures([{
  id: "media.backgroundRemoval", name: "Background removal in images", uses: [BACKGROUND_USE], runs: "asked",
  description: "Removes the background of a picture in the image editor and keeps the subject. The picture as it arrived stays and can be returned to. It sends the picture as it is shown, without what was cropped away, and the optional words on what to keep to the chosen image model.",
}], { "zh-CN": zhCN });

/** What a person wrote, on one line, without the characters that print nothing. */
const line = (value: string | undefined) => (value ?? "").replace(/[\u0000-\u001f\u007f\u2028\u2029]/gu, " ").replace(/\s+/g, " ").trim();

const AFTER = "The picture as it arrived stays in the file: media.image.reset returns to it, and the file's earlier versions stay in Drive. The new picture is recorded as made with AI and marked as the organization set it. What was cropped away is not sent. Refuses a protected file and one its settings let you take no copy of. Counts as one image of the person's monthly allowance. Returns a task, which workspace.task.cancel stops; nothing changes unless it finishes. Its output is the new state.";
const base = { type: "integer", minimum: 0, description: "The revision you read with media.image.get. When the file was saved since, the call fails with conflict before a model is asked. Without it the file is changed as it is, and a save while the model works still fails the task." } as const;
const changes = {
  ...shared, execution: "task", kind: "command", effect: "write", idempotent: false, openWorld: true, requires: { scopes: ["write"] },
  acts: [{ act: "edit", resource: "drive.file", target: "id" }, { act: "export", resource: "drive.file", target: "id" }],
  output: { ...stateSchema, properties: { ...stateSchema.properties, notices: { type: "array", items: { type: "string" }, description: "What to tell the person about the call, such as a budget that is nearly used up." } } },
} as const;

export function changeCapabilities(asks: ImageAsks): Capability[] {
  function change<Input extends { id: string; base?: number }>(use: string, definition: Omit<Capability["definition"], keyof typeof changes>, ask: (input: Input) => Omit<Ask, "id" | "use" | "base">): Capability<Input, AskedState> {
    return {
      definition: { ...changes, ...definition } as Capability["definition"],
      availability: (context) => asks.availability(use, context),
      run: async (input, context, signal) => asks.run({ ...ask(input), id: input.id, use, base: input.base }, context, signal),
    };
  }

  const background = change<{ id: string; subject?: string; base?: number }>(BACKGROUND_USE, {
    id: "media.image.background.remove",
    description: `Removes the background of an image file's picture with the organization's image model and keeps its subject on a transparent one. ${AFTER}`,
    input: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: { id: idInput, subject: { type: "string", maxLength: MAX_SUBJECT, description: "What to keep, where the picture leaves it open, such as: the red mug." }, base },
    },
  }, ({ subject }) => {
    const kept = line(subject);
    if (kept.length > MAX_SUBJECT) throw new WorkspaceError("invalid_input", `What to keep is said in at most ${MAX_SUBJECT} characters.`);
    return {
      change: "background", clear: true,
      prompt: `Remove the background of this picture completely and keep ${kept ? `only this of it: ${kept}` : "its main subject"}, unchanged in place, size, colours and detail, on a fully transparent background.`,
    };
  });
  return [background] as Capability[];
}
