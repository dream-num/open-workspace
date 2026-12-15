import type { DelegationLists } from "@open-workspace/core/agent-delegation";
import type { MeetingAgenda } from "@open-workspace/core/call-agenda";
import type { AttendeeLeaveReason, AttendeeNoteItem, CallAgentAdmitRule, CallAnswerChannel, CallAnswerStatus, CallHostActNotice, CallSourceCitation } from "@open-workspace/core/call-agent";
import type { ActionFollowupState, MeetingConversationLink, MeetingMinutesPostPreview, MeetingMinutesPostState, MeetingPostMinutesSettings, MinutesShareRole } from "@open-workspace/core/call-after-meeting";
import type { AppearanceTouchUp, MeetingAutoCapture } from "@open-workspace/core/call-management";
import type { RecordingQuality } from "@open-workspace/core/call-artifacts";
import type { LocaleTag } from "@open-workspace/core/localization";
import type { EventTime } from "@open-workspace/intl/recurrence";
import { createTimeService, epochMilliseconds, icalendarDstPolicy } from "@open-workspace/intl/time";
import { WorkspaceError } from "@open-workspace/core/errors";
import { token } from "@open-workspace/server-core/module";

/*
 * What Meet keeps (R2; DESIGN.md): meetings, the business objects people join by a link, and the messages written in a
 * meeting's call. Each time a meeting is held is a call of the RTC module (RTC-009); calls, participants and their
 * media are RTC's tables, never Meet's.
 */

/** Who may join a meeting without a host letting them in, as Google Meet's meeting access says it. */
export const meetingAccess = ["open", "trusted", "restricted"] as const;
export type MeetingAccess = (typeof meetingAccess)[number];

/**
 * The languages of what is said in a meeting (GLB-050), each kept on its own: the captions people read and the
 * transcript a transcription writes. Neither is taken from anyone's interface language, which is each participant's
 * own and decides only the page they see, nor from the meeting's time zone. Left out: not chosen, and whoever turns
 * captions or a transcription on chooses then.
 */
export interface MeetingLanguages {
  caption?: LocaleTag;
  transcription?: LocaleTag;
}

/** Resolve Calendar wall times consistently for live projections and pre-link rooms read after migration. */
export function linkedScheduleTime(when: EventTime, roomZone: string, clock = createTimeService()) {
  const timeZone = when.kind === "zoned" ? when.timeZone : roomZone;
  const millis = (value: string) => {
    if (when.kind === "instant") return Date.parse(value);
    const local = when.kind === "allDay" ? value + "T00:00:00" : value;
    const result = clock.toInstant(local, timeZone, when.kind === "zoned" ? when.dst : icalendarDstPolicy);
    if (!result.instant) throw new WorkspaceError("invalid_input", "The event time cannot be scheduled in this time zone.");
    return epochMilliseconds(result.instant);
  };
  return { start: millis(when.start), end: millis(when.end), timeZone };
}

export interface MeetingRecord {
  id: string;
  workspace: string;
  calendarSchedule?: { event: string; series?: import("@open-workspace/intl/recurrence").EventSeries; cancelled?: boolean };
  /** The code in its link, `abc-defg-hij`: unique across the deployment. */
  code: string;
  title?: string;
  host: string;
  cohosts: string[];
  /** Members invited by name, who join without asking. */
  invitees: string[];
  /** When it is scheduled, in milliseconds since 1970; absent for an instant meeting. */
  start?: number;
  end?: number;
  /** The meeting's own time zone, the organizer's when it was made (GAT-12). */
  timeZone: string;
  /** A rule for repeating it, as iCalendar writes one (RFC 5545 RRULE); each time it is held is a call of its own. */
  recurrence?: string;
  access: MeetingAccess;
  /** The languages of its captions and its transcript (G7); absent when neither was chosen. */
  languages?: MeetingLanguages;
  /** Drive file IDs attached to the meeting for grounding answers; still checked against every participant (MA6). */
  files?: string[];
  /** Linked Chat conversation/thread this meeting belongs to, for posting minutes back (MA9; AGH-180). */
  conversation?: MeetingConversationLink;
  /** Host settings for posting minutes back: reviewBeforePost ('show me first') and the role on the posted file (MA9). */
  postMinutes?: MeetingPostMinutesSettings;
  /** Whether the organization's guests may ask to join. */
  guests: boolean;
  /** Whether invited members may send their personal agent to attend this meeting for them (MA10; AGH-190). Default true. */
  allowAttendingAgents?: boolean;
  /** Per-meeting auto-capture settings (recording, transcript, notes, quality) chosen by the host (BP27). */
  autoCapture?: MeetingAutoCapture;
  createdBy: string;
  createdAt: number;
  revision: number;
}

export interface MessageRecord {
  id: string;
  workspace: string;
  meeting: string;
  call: string;
  author: string;
  authorName: string;
  /** True when posted by the hosting agent, so clients show the AI mark (AGH-100, AGH-150). */
  byAgent?: boolean;
  files?: string[];
  text: string;
  at: number;
}

/**
 * One grounded answer given by the hosting agent during a call (MA6; AGH-150 to AGH-154):
 * - `visibility: "public"`: shown to everyone in the call's Sources panel (with per-reader access checks on links).
 * - `visibility: "private"`: visible ONLY to `recipient` (never spoken, never in public Sources or minutes).
 */
export interface CallAnswerRecord {
  id: string;
  workspace: string;
  call: string;
  visibility: "public" | "private";
  recipient?: string;
  channel: CallAnswerChannel;
  status: CallAnswerStatus;
  askedBy: string;
  askedByName: string;
  agentId: string;
  agentName: string;
  question: string;
  answer: string;
  citations: CallSourceCitation[];
  offeredOpenQuestion?: boolean;
  openQuestionId?: string;
  messageId?: string;
  utteranceId?: string;
  at: number;
}

/** A public unanswered question noted for the meeting's minutes (MA6; AGH-153, HAT-49). Never stores private questions. */
export interface CallOpenQuestionRecord {
  id: string;
  workspace: string;
  call: string;
  question: string;
  askedBy: string;
  askedByName: string;
  notedBy: string;
  notedByName: string;
  at: number;
}

/**
 * A host's appointment of their own agent to a meeting (MA1; docs/design/agent-host.md, sections 5 and 8): what Meet
 * keeps of it. The appointment itself is a delegation, kept beside the grants (AGENT_DELEGATIONS); here is what is the
 * meeting's: whether it waits for the meeting's next call or is in force for one, whether every occurrence gets one,
 * and what the host chose for it. One per meeting, since one agent hosts a call.
 */
export interface AgentAppointmentRecord {
  workspace: string;
  meeting: string;
  /** Who appointed: the meeting's host then. The appointment ends when they no longer are. */
  host: string;
  /** `waiting`: the meeting's next call gets it when it starts. `appointed`: in force for `call`, by `delegation`. */
  state: "waiting" | "appointed";
  call?: string;
  delegation?: string;
  /** For a recurring meeting: every occurrence's call gets an appointment of its own (AGH-003). */
  series: boolean;
  /** What the host chose: the lists, admission rule, attendance, hosting skill, extra instructions, and hearing/voice/post-meeting rules (MA2, MA3, MA8, MA9, AX4). */
  settings: { lists?: DelegationLists; hear?: boolean; notes?: boolean; voice?: string; language?: string; quiet?: boolean; admitRule?: CallAgentAdmitRule; attendance?: boolean; reviewBeforePost?: boolean; minutesShare?: MinutesShareRole; skill?: string; instructions?: string };
  revision: number;
  updatedAt: number;
}

export interface PollOptionRecord {
  id: string;
  text: string;
}

export interface PollRecord {
  id: string;
  workspace: string;
  call: string;
  kind: "poll" | "quiz";
  question: string;
  options: PollOptionRecord[];
  correctOptions?: string[];
  explanation?: string;
  multipleChoice: boolean;
  anonymous: boolean;
  showResults: boolean;
  state: "open" | "closed";
  createdBy: string;
  createdByName: string;
  createdAt: number;
  closedAt?: number;
  closedBy?: string;
}

export interface PollVoteRecord {
  id: string;
  workspace: string;
  poll: string;
  /** Always absent for anonymous polls/quizzes so ballots cannot be linked to voters. */
  voterId?: string;
  voterName?: string;
  optionIds: string[];
  isCorrect?: boolean;
  votedAt: number;
}

export interface QuestionRecord {
  id: string;
  workspace: string;
  call: string;
  authorId?: string;
  authorName?: string;
  anonymous: boolean;
  text: string;
  state: "open" | "answered" | "hidden";
  answerText?: string;
  answeredBy?: string;
  answeredByName?: string;
  assignedTo?: string;
  assignedToName?: string;
  answeredAt?: number;
  createdAt: number;
}

export interface BreakoutRoomRecord {
  id: string;
  name: string;
  breakoutCallId?: string;
  participants: string[];
  /** Host/co-host user IDs of the main call, stored so breakout admission never re-enters RTC authorization. */
  hostIds?: string[];
  helpRequestedAt?: number;
  helpRequestedBy?: string;
  helpRequestedByName?: string;
  helpMessage?: string;
}

export interface BreakoutBroadcastRecord {
  id: string;
  text: string;
  by: string;
  byName: string;
  at: number;
}

export interface BreakoutSessionRecord {
  workspace: string;
  call: string;
  state: "draft" | "open" | "closing" | "closed";
  rooms: BreakoutRoomRecord[];
  broadcasts: BreakoutBroadcastRecord[];
  openedAt?: number;
  endsAt?: number;
  countdownSeconds: number;
  closedAt?: number;
  updatedAt: number;
}

export interface CallInteractionSettingsRecord {
  workspace: string;
  call: string;
  reactionsEnabled: boolean;
  updatedAt: number;
}

export interface AgentActRecord extends CallHostActNotice {
  workspace: string;
}

/** Tracks posting a meeting's ONE set of minutes back to its linked Chat conversation (MA9; AGH-180, HAT-61). */
export interface MinutesPostRecord {
  workspace: string;
  summary: string;
  meeting: string;
  call: string;
  conversation: string;
  thread?: string;
  host: string;
  state: MeetingMinutesPostState;
  share: MinutesShareRole;
  reviewBeforePost: boolean;
  file?: string;
  message?: string;
  summaryRevision: number;
  preview?: MeetingMinutesPostPreview;
  error?: string;
  createdAt: number;
  updatedAt: number;
  postedAt?: number;
}

/** Tracks one meeting action item followed by the hosting agent until done, dismissed, muted, or expired (MA9; AGH-183). */
export interface ActionFollowupRecord {
  id: string;
  workspace: string;
  meeting: string;
  call: string;
  summary: string;
  todoId: string;
  host: string;
  owner: string;
  title: string;
  dueDate?: string;
  state: ActionFollowupState;
  remindedBeforeAt?: number;
  overdueNotifiedAt?: number;
  followUntil?: number;
  createdAt: number;
  updatedAt: number;
}

/** An invited member's configuration to send their personal agent to attend a meeting (MA10; AGH-190, AGH-192). */
export interface AttendeeAgentRecord {
  workspace: string;
  meeting: string;
  person: string;
  personName?: string;
  agentId?: string;
  agentName?: string;
  enabled: boolean;
  preparedUpdate?: string;
  call?: string;
  delegation?: string;
  updatedAt: number;
}

/** Private meeting notes captured by an attending agent strictly for its person (MA10; AGH-191, AGH-193). */
export interface AttendeeNotesRecord {
  id: string;
  workspace: string;
  call: string;
  meeting?: string;
  meetingTitle?: string;
  person: string;
  agentId: string;
  agentName: string;
  preparedUpdate?: string;
  spokeUpdate: boolean;
  spokenText?: string;
  leftReason?: AttendeeLeaveReason;
  items: AttendeeNoteItem[];
  summary: string;
  createdAt: number;
  updatedAt: number;
  deliveredAt?: number;
}
/** An external guest email invited to a meeting, subject to meet.guests and trusted-domain policy (BP27). */
export interface ExternalInviteRecord {
  id: string;
  workspace: string;
  meeting: string;
  email: string;
  name?: string;
  invitedBy: string;
  invitedAt: number;
  revokedAt?: number;
}

/** Per-user Meet device, enhancement and recording quality preferences (BP27). */
export interface UserPreferencesRecord {
  workspace: string;
  user: string;
  noiseSuppression: boolean;
  studioSound: boolean;
  appearanceTouchUp: AppearanceTouchUp;
  lightingAdjustment: boolean;
  recordingQuality: RecordingQuality;
  updatedAt: number;
}

export interface MeetRepository {
  /** Project the organizer event while Calendar holds its transaction. Lock and reread the room before applying the change. */
  projectSchedule(workspace: string, id: string, change: (room: MeetingRecord) => MeetingRecord | undefined): Promise<MeetingRecord | undefined>;
  agentAppointment(workspace: string, meeting: string): Promise<AgentAppointmentRecord | undefined>;
  /** The appointment in force for a call. */
  agentAppointmentOfCall(workspace: string, call: string): Promise<AgentAppointmentRecord | undefined>;
  putAgentAppointment(appointment: AgentAppointmentRecord): Promise<void>;
  removeAgentAppointment(workspace: string, meeting: string): Promise<void>;
  /** A meeting's planned agenda (`meeting:<id>`) or a specific call's agenda (`call:<id>`). */
  agenda(workspace: string, scopeKey: string): Promise<MeetingAgenda | undefined>;
  /** The agenda recorded for a specific call, if any. */
  agendaByCall(workspace: string, call: string): Promise<MeetingAgenda | undefined>;
  /** The most recent call's agenda for a meeting (excluding `excludeCall`), to recall open items on recurrence (AGH-016). */
  previousCallAgenda(workspace: string, meeting: string, excludeCall?: string): Promise<MeetingAgenda | undefined>;
  putAgenda(scopeKey: string, agenda: MeetingAgenda): Promise<void>;
  /** Records one host-control act performed by an appointed agent in a call (AGH-173, AGH-176). */
  putAgentAct(entry: AgentActRecord): Promise<void>;
  /** Lists agent-attributed host-control acts for a call, oldest first. */
  agentActs(workspace: string, call: string, limit: number): Promise<AgentActRecord[]>;
  meeting(workspace: string, id: string): Promise<MeetingRecord | undefined>;
  meetingByCode(code: string): Promise<MeetingRecord | undefined>;
  /** Reserve a new meeting. A collision on its id or public code leaves both existing meetings untouched. */
  insertMeeting(meeting: MeetingRecord): Promise<boolean>;
  putMeeting(meeting: MeetingRecord): Promise<void>;
  /** The meetings a person hosts, co-hosts or was invited to, the newest first. */
  meetingsOf(workspace: string, user: string, limit: number): Promise<MeetingRecord[]>;
  callFiles(workspace: string, call: string): Promise<string[]>;
  messages(workspace: string, call: string, limit: number): Promise<MessageRecord[]>;
  putMessage(message: MessageRecord): Promise<void>;
  /** Records a public or private grounded answer for a call (MA6). */
  putCallAnswer(answer: CallAnswerRecord): Promise<void>;
  callAnswer(workspace: string, call: string, id: string): Promise<CallAnswerRecord | undefined>;
  /** Lists public answers, or one user's own private answers when `privateFor` is set (never another user's). */
  callAnswers(workspace: string, call: string, options?: { visibility?: "public" | "private"; privateFor?: string; limit?: number }): Promise<CallAnswerRecord[]>;
  setAnswerOpenQuestion(workspace: string, call: string, answerId: string, openQuestionId: string): Promise<void>;
  /** Notes a public open question for a call's minutes (MA6; AGH-153, HAT-49). */
  putOpenQuestion(entry: CallOpenQuestionRecord): Promise<void>;
  openQuestions(workspace: string, call: string, limit?: number): Promise<CallOpenQuestionRecord[]>;
  /** Polls and quick quizzes of a call (MA7). */
  polls(workspace: string, call: string): Promise<PollRecord[]>;
  poll(workspace: string, id: string): Promise<PollRecord | undefined>;
  putPoll(poll: PollRecord): Promise<void>;
  /** Atomically records that a user voted in a poll (separate from ballots); returns false if already voted. */
  recordPollVoter(workspace: string, poll: string, userId: string, votedAt: number): Promise<boolean>;
  pollVoters(workspace: string, poll: string): Promise<string[]>;
  putPollVote(vote: PollVoteRecord): Promise<void>;
  pollVotes(workspace: string, poll: string): Promise<PollVoteRecord[]>;
  /** Q&A queue of a call (MA7). */
  questions(workspace: string, call: string): Promise<QuestionRecord[]>;
  question(workspace: string, id: string): Promise<QuestionRecord | undefined>;
  putQuestion(question: QuestionRecord): Promise<void>;
  questionVotes(workspace: string, call: string): Promise<{ question: string; userId: string }[]>;
  setQuestionVote(workspace: string, question: string, userId: string, upvote: boolean, at: number): Promise<void>;
  /** Breakout room sessions (MA7). */
  breakout(workspace: string, call: string): Promise<BreakoutSessionRecord | undefined>;
  breakoutByRoom(workspace: string, roomId: string): Promise<BreakoutSessionRecord | undefined>;
  putBreakout(session: BreakoutSessionRecord): Promise<void>;
  expiredBreakouts(at: number): Promise<BreakoutSessionRecord[]>;
  /** Per-call interaction toggles (such as reactionsEnabled). */
  callInteractionSettings(workspace: string, call: string): Promise<CallInteractionSettingsRecord | undefined>;
  putCallInteractionSettings(settings: CallInteractionSettingsRecord): Promise<void>;
  /** Minutes post-back state per summary (MA9; AGH-180). */
  minutesPost(workspace: string, summary: string): Promise<MinutesPostRecord | undefined>;
  minutesPosts(workspace: string, filter?: { meeting?: string; call?: string; limit?: number }): Promise<MinutesPostRecord[]>;
  putMinutesPost(record: MinutesPostRecord): Promise<void>;
  /** Action-item follow-up tracker records (MA9; AGH-183). */
  actionFollowup(workspace: string, id: string): Promise<ActionFollowupRecord | undefined>;
  actionFollowupByTodo(workspace: string, todoId: string): Promise<ActionFollowupRecord | undefined>;
  actionFollowups(workspace: string, filter?: { meeting?: string; call?: string; owner?: string; host?: string; state?: ActionFollowupState; limit?: number }): Promise<ActionFollowupRecord[]>;
  putActionFollowup(record: ActionFollowupRecord): Promise<void>;
  /** Attending agent plans per meeting and person (MA10; AGH-190). */
  attendeeAgent(workspace: string, meeting: string, person: string): Promise<AttendeeAgentRecord | undefined>;
  attendeeAgents(workspace: string, meeting: string): Promise<AttendeeAgentRecord[]>;
  attendeeAgentByCall(workspace: string, call: string, person: string): Promise<AttendeeAgentRecord | undefined>;
  putAttendeeAgent(record: AttendeeAgentRecord): Promise<void>;
  removeAttendeeAgent(workspace: string, meeting: string, person: string): Promise<void>;
  /** Private attending-agent notes strictly scoped to `(workspace, person)` (MA10; AGH-191, AGH-193). */
  attendeeNotes(workspace: string, call: string, person: string): Promise<AttendeeNotesRecord | undefined>;
  attendeeNotesByMeeting(workspace: string, meeting: string, person: string): Promise<AttendeeNotesRecord | undefined>;
  attendeeNotesOfPerson(workspace: string, person: string, limit?: number): Promise<AttendeeNotesRecord[]>;
  putAttendeeNotes(record: AttendeeNotesRecord): Promise<void>;
  /** External guest invitations for a meeting (BP27). */
  externalInvites(workspace: string, meeting: string): Promise<ExternalInviteRecord[]>;
  externalInviteByEmail(workspace: string, meeting: string, email: string): Promise<ExternalInviteRecord | undefined>;
  putExternalInvite(record: ExternalInviteRecord): Promise<void>;
  revokeExternalInvite(workspace: string, meeting: string, email: string, at: number): Promise<boolean>;
  /** Per-user Meet audio/video enhancement and recording quality preferences (BP27). */
  userPreferences(workspace: string, user: string): Promise<UserPreferencesRecord | undefined>;
  putUserPreferences(record: UserPreferencesRecord): Promise<void>;
  atomically<T>(change: (store: MeetRepository) => Promise<T>): Promise<T>;
}

export const MEET_REPOSITORY = token<MeetRepository>("meet.repository", "where meetings and the messages of their calls are kept");
