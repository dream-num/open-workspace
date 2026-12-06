import { renderAvatarSvg } from "open-bot-avatar";
import { isAgentFace } from "@open-workspace/core/agent-face";
import { shapeDefinition } from "@open-workspace/copilot-contracts/shapes";
import type { AgentFace, FaceMood, FaceState } from "@open-workspace/copilot-contracts";

/*
 * The face's still twin in the page (decision 0061, point 5), loaded by `import()` from `face.tsx` and never part of
 * the first script: Open Bot Avatar's still pose of a checked definition, without motion, ribbons or blinking.
 */

/** The still SVG of a face, or nothing when its definition does not pass the check. */
export function drawStill(face: AgentFace, state: FaceState, mood: FaceMood): string {
  if (!isAgentFace(face)) return "";
  try {
    return renderAvatarSvg(shapeDefinition(face.shape), { color: face.color, eyeColor: face.eyes, state, mood, reducedMotion: true });
  } catch {
    return "";
  }
}
