import type { CallPresentation, PresentationViewOperation } from "@open-workspace/core/call-presentation";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Caller } from "./documents.ts";
import { token } from "./module.ts";

/*
 * Ports connecting Meet's active call presentations with RTC's call views and Office's collaboration server
 * (MA4; AGH-130, AGH-131; issue #1017). None of the three modules imports another:
 *
 * - Meet provides CALL_PRESENTATIONS: tracks who is presenting which file in each call and answers whether a
 *   participant currently holds a presentation-scoped temporary view grant for that file.
 * - Office provides PRESENTATION_COLLAB: ensures the file's collaboration unit exists, broadcasts validated
 *   `liveshare.operation` trusted unit events via UniverCollabEndpoint, and immediately evicts temporary viewer
 *   sessions when a presentation stops or a participant leaves.
 * - RTC consumes CALL_PRESENTATIONS optionally to include `presenting` on CallView.
 */

export interface CallPresentations {
  /** Active presentation of a running call, or undefined when nothing is presented. */
  get(workspace: string, call: string): CallPresentation | undefined;
  /**
   * Whether `context`'s actor currently has a presentation-scoped temporary view grant for `fileId`:
   * true only while they are an admitted participant of a running call actively presenting `fileId`.
   * Grants view-only reading of the collaboration unit for the duration of the presentation alone — never edit,
   * comment, export, history, or persistent Drive access (AGH-131).
   */
  mayViewPresented(context: ExecutionContext, fileId: string): Promise<boolean>;
}

export const CALL_PRESENTATIONS = token<CallPresentations>(
  "meet.call-presentations",
  "active file presentations in calls and their temporary presentation-scoped view grants",
  "on-use",
);

export interface PresentationCollab {
  /** Ensures the file's collaboration unit exists using the presenter's authorized caller. */
  ensureUnit(caller: Caller, fileId: string): Promise<{ revision: number }>;
  /** Broadcasts a validated `liveshare.operation` trusted unit event to the file's collaboration room. */
  publishOperation(input: {
    unitID: string;
    memberID: string;
    userID: string;
    presenter: string;
    operation: PresentationViewOperation;
  }): Promise<void>;
  /**
   * Immediately evicts collaboration sessions for `unitID` whose users no longer have read access
   * (temporary presentation viewers after stop, replacement, participant departure, or call end).
   * Users who still have normal Drive read access are unaffected.
   */
  evictUnauthorized(workspace: string, unitID: string, userIDs?: string[]): Promise<void>;
}

export const PRESENTATION_COLLAB = token<PresentationCollab>(
  "office.presentation-collab",
  "collaboration unit broadcast and temporary viewer session eviction for call presentations",
  "on-use",
);
