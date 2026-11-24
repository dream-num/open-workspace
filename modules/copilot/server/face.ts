import { WorkspaceError } from "@open-workspace/core/errors";
import { renderAvatarSvg } from "open-bot-avatar";
import type { AgentFace, FaceMood, FaceState } from "@open-workspace/copilot-contracts";
import { shapeDefinition } from "@open-workspace/copilot-contracts/shapes";

/*
 * The agent's face on the server (decision 0061, points 5 and 7): a face's definition is checked with Open Bot
 * Avatar's `validateAvatar` before a face is kept or drawn, and the still twin is drawn here as SVG, by the same
 * package the page moves it with, for mail, notifications, exports and outside clients (`copilot.agent.face`).
 */

/** The definition a face is drawn from, checked; a face whose definition fails the check is refused, not kept. */
export function checkedDefinition(face: AgentFace) {
  try {
    return shapeDefinition(face.shape);
  } catch (failure) {
    throw new WorkspaceError("invalid_input", `The face cannot be drawn: ${failure instanceof Error ? failure.message : String(failure)}`);
  }
}

/** The smallest and largest still drawn, in pixels; without a size the SVG is fluid. */
export const STILL_MIN = 16;
export const STILL_MAX = 1024;

export interface StillOptions {
  /** What a reader of the picture is told: the agent's label. */
  label: string;
  state?: FaceState;
  mood?: FaceMood;
  size?: number;
}

/** Text as an attribute's value or an element's text, escaped as the package escapes the names it writes. */
const escaped = (text: string) => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

/**
 * The face still, as one SVG: the package's still pose (reduced motion, no ribbons, the marks held), named by the
 * label. The package names a picture by its definition's name, which its check keeps to 40 characters without < or >;
 * a label is longer and may hold either, so the name is put in after drawing, escaped. The same face, state and mood
 * give the same SVG.
 */
export function stillSvg(face: AgentFace, { label, state = "idle", mood = "neutral", size }: StillOptions): string {
  const definition = checkedDefinition(face);
  const svg = renderAvatarSvg(definition, {
    color: face.color, eyeColor: face.eyes, state, mood, reducedMotion: true,
    ...(size === undefined ? {} : { size: Math.min(STILL_MAX, Math.max(STILL_MIN, Math.round(size))) }),
  });
  const name = escaped(definition.name);
  return svg.replace(`aria-label="${name}"`, () => `aria-label="${escaped(label)}"`).replace(`<title>${name}</title>`, () => `<title>${escaped(label)}</title>`);
}
