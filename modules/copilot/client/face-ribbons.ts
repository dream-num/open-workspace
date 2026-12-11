import type { FaceState } from "@open-workspace/copilot-contracts";

/*
 * Ribbon policy for an agent's face (docs/ui/chat.md, "Agents in the drawer and agent avatars"):
 * Open Bot Avatar draws orbital ribbons for `working` (a sweeping hoop) and `done` (a repeating celebration cage that
 * extends outside the face's box). By default only `working` shows ribbons; `done` rests as `idle` so a conversation
 * header stays quiet after an answer, and hovering or keyboard-focusing a resting face (`idle` or `done`) plays the
 * `done` celebration ribbons until the pointer or focus leaves. Still faces and reduced motion never show ribbons.
 */

export interface FacePresentation {
  /** The state passed to Open Bot Avatar. */
  drawnState: FaceState;
  /** Whether orbital ribbons are currently active on the face. */
  ribbons: "on" | "off";
}

export function facePresentation(state: FaceState, engaged: boolean, isStill: boolean): FacePresentation {
  if (isStill) {
    return { drawnState: state === "done" ? "idle" : state, ribbons: "off" };
  }
  if (state === "working") {
    return { drawnState: "working", ribbons: "on" };
  }
  if (state === "thinking" || state === "waiting" || state === "blocked") {
    return { drawnState: state, ribbons: "off" };
  }
  if (engaged) {
    return { drawnState: "done", ribbons: "on" };
  }
  return { drawnState: "idle", ribbons: "off" };
}
