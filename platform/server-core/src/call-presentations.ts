import type { CallPresentation, PresentableKind, PresentationViewOperation } from "@open-workspace/core/call-presentation";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { Caller } from "./documents.ts";
import { token } from "./module.ts";

/*
 * Ports connecting Meet's active call presentations with RTC's call views and Office's collaboration server
 * (MA4; AGH-130, AGH-131, AGH-133; issue #1017). None of the three modules imports another:
 *
 * - Meet provides CALL_PRESENTATIONS: tracks who is presenting which file in each call and answers whether a
 *   participant currently holds a presentation-scoped temporary view grant for that file.
 * - Office provides PRESENTATION_COLLAB: ensures the file's collaboration unit exists, broadcasts validated
 *   `liveshare.operation` trusted unit events via UniverCollabEndpoint, reads ordered slide/page text & speaker
 *   notes under the presenter's Drive access for spoken narration, and immediately evicts temporary viewer sessions
 *   when a presentation stops or a participant leaves.
 * - RTC consumes CALL_PRESENTATIONS optionally to include `presenting` on CallView.
 */

/** One ordered slide, worksheet, document body, or PDF page extracted for spoken narration (AGH-133). */
export interface PresentationPageContent {
  id: string;
  /** 1-based position in the presentation, workbook, or document. */
  number: number;
  title?: string;
  /** Plain visible text on this slide/sheet/page (empty when blank). */
  text: string;
  /** Slide speaker notes, when present (never exposed to followers). */
  notes?: string;
}

/** Ordered narratable pages of a presented workspace file, read strictly under the presenter's Drive access. */
export interface PresentationDocumentContent {
  fileId: string;
  name: string;
  kind: PresentableKind;
  pages: PresentationPageContent[];
}

export interface CallPresentations {
  /** Capture one interrupted lecture. Only its recorded host consent can continue it after a played answer. */
  afterQuestion?(workspace: string, call: string, delegation: string): (() => void) | undefined;
  /** Active presentation of a running call, or undefined when nothing is presented. */
  get(workspace: string, call: string): CallPresentation | undefined;
  /**
   * Whether `context`'s actor currently has a presentation-scoped temporary view grant for `fileId`:
   * true only while they are an admitted participant of a running call actively presenting `fileId`.
   * Grants view-only reading of the collaboration unit for the duration of the presentation alone — never edit,
   * comment, export, history, or persistent Drive access (AGH-131).
   */
  mayViewPresented(context: ExecutionContext, fileId: string): Promise<boolean>;
  /**
   * Returns the active meeting title when `userId` is participating in a running call currently presenting `fileId`,
   * so Office history records "Edited during <meeting title>" (AGH-136).
   */
  activeMeetingTitle?(workspace: string, userId: string, fileId: string): Promise<string | undefined>;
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
  /**
   * Reads the presented file's ordered slides/pages (including slide speaker notes) strictly under `caller`'s
   * normal Drive read access for spoken narration (AGH-133, HAT-39). Never grants Drive access to anyone else.
   */
  readPages?(caller: Caller, fileId: string): Promise<PresentationDocumentContent | undefined>;
}

export const PRESENTATION_COLLAB = token<PresentationCollab>(
  "office.presentation-collab",
  "collaboration unit broadcast, page reading for narration, and temporary viewer session eviction for call presentations",
  "on-use",
);
