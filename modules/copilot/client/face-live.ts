import { mountAvatar, type AvatarOptions, type MountedAvatar } from "open-bot-avatar/dom";
import { shapeDefinition } from "@open-workspace/copilot-contracts/shapes";
import type { AgentFace, FaceMood, FaceState } from "@open-workspace/copilot-contracts";

/*
 * The living face (decision 0061, points 4 and 6): Open Bot Avatar's canvas renderer, loaded by `import()` from
 * `face.tsx` after the still twin and never part of the first script. It blinks, looks around and follows the
 * pointer; it stops off screen and draws a face under 128 pixels 30 times a second, as the package does.
 */

/** What the package is told of a face, its state and its mood. */
export const optionsOf = (face: AgentFace, state: FaceState, mood: FaceMood): Partial<AvatarOptions> =>
  ({ definition: shapeDefinition(face.shape), color: face.color, eyeColor: face.eyes, state, mood });

/**
 * Mounts the living face in `host`, which the package fills. The host is decorative (`label: ""`): the face component
 * around it is the picture, named by the agent's label.
 */
export function mountFace(host: HTMLElement, face: AgentFace, state: FaceState, mood: FaceMood): MountedAvatar {
  return mountAvatar(host, { ...optionsOf(face, state, mood), definition: shapeDefinition(face.shape), followPointer: true, label: "" });
}
