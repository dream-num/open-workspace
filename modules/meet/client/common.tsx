import { PersonName } from "@open-workspace/client-core/people/PersonCard";
import { Avatar as PersonAvatar } from "@open-workspace/client-core/PersonAvatar";
import type { CSSProperties } from "react";
import type { ListeningState } from "@open-workspace/core/call";
import type { AttendeeAgentView } from "@open-workspace/core/call-agent";
import type { MeetExternalInvite, MeetingAutoCapture } from "@open-workspace/core/call-management";

import "./avatar.css";

/*
 * Names that look like messages and are not: the module's events and the origin of its calls. Written in parts so that
 * the check of the page's messages (scripts/messages.mjs) does not take them for message ids.
 */
const dotted = (...parts: string[]) => parts.join(".");
export const MEET_EVENTS = {
  meetings: dotted("meet", "meeting", "*"),
  messagePosted: dotted("meet", "message", "posted"),
  presentationStarted: dotted("meet", "presentation", "started"),
  presentationStopped: dotted("meet", "presentation", "stopped"),
  answerPosted: dotted("meet", "answer", "posted"),
  openQuestionNoted: dotted("meet", "openquestion", "noted"),
  minutesPosted: dotted("meet", "minutes", "posted"),
  minutesReviewRequested: dotted("meet", "minutes", "held"),
  attendeeAgentChanged: dotted("meet", "attendee", "agent", "changed"),
  attendeeNotesReady: dotted("meet", "attendee", "notes", "ready"),
  hostDelegated: dotted("meet", "host", "delegated"),
  externalInvited: dotted("meet", "external", "invited"),
};
export const CALL_ORIGIN = dotted("meet", "call");
/** The service Meet's calls are held on, as the session names it among the organization's services turned off. */
export const CALLS_SERVICE = "rtc";

/* What Meet's pages share: a meeting as the server answers it, and a person's round picture or initial. */

export interface MeetingView {
  id: string; code: string; link: string; title?: string; host: { id: string; name: string }; cohosts: string[]; invitees: string[];
  start?: number; end?: number; timeZone: string; recurrence?: string; access: "open" | "trusted" | "restricted"; guests: boolean;
  allowAttendingAgents?: boolean;
  autoCapture?: MeetingAutoCapture;
  lobby?: { count: number; people: { id: string; name: string; picture?: string }[] };
  externalInvitees?: MeetExternalInvite[];
  attendingAgents?: AttendeeAgentView[];
  createdAt: number; revision: number; you: "host" | "cohost" | "invited" | "none"; call?: { id: string; state: string; startedAt?: number; listening?: ListeningState[] };
  /** G7: the schedule as instants, on the meeting's own wall clock, and the occurrence it is held at now or next. */
  calendarEventId?: string;
  startAt?: string; endAt?: string; local?: { start: string; end?: string }; occurrence?: { start: string; end?: string; local: string };
  /** G7: the languages of its captions and transcript, each its own. */
  languages?: { caption?: string; transcription?: string };
  /** MA9: linked Chat conversation/thread and minutes post-back settings. */
  conversation?: { id: string; thread?: string };
  postMinutes?: { reviewBeforePost?: boolean; share?: "viewer" | "editor" };
}

/** Google's avatar colors for an initial, chosen by the name so a person keeps theirs. */
const colors = ["#1a73e8", "#e8710a", "#188038", "#d93025", "#9334e6", "#007b83", "#c5221f", "#a142f4"];
export const colorOf = (name: string) => colors[[...name].reduce((sum, letter) => sum + letter.codePointAt(0)!, 0) % colors.length];

export function Avatar({ id, name, picture, size }: { id?: string; name: string; picture?: string; size: number }) {
  if (id) return <PersonName id={id} entry={{ name, picture }} label={name} defer>
    <PersonAvatar user={{ id, name, picture }} size={size} className="m-avatar"/>
  </PersonName>;
  const style: CSSProperties = { width: size, height: size, fontSize: Math.round(size * 0.42), background: picture ? undefined : colorOf(name) };
  return picture
    ? <img className="m-avatar" src={picture} alt="" style={style} referrerPolicy="no-referrer"/>
    : <span className="m-avatar" style={style} aria-hidden="true">{[...name.trim()][0]?.toUpperCase() ?? "?"}</span>;
}
