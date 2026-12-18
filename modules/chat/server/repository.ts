import type { Events } from "@open-workspace/server-core/events";
import type { AgentFace } from "@open-workspace/core/agent-face";
import type { PrivateChannelAddress } from "@open-workspace/server-core/chat-targets";
import type { ThreadListInput, DigestDelivery, DigestFrequency, DigestItem, SharedRole, ForwardRuleView, AnswerKept, ChatTaskState, ConversationKind, ConversationRole, HistoryGrant, MeetingCard, MessageClip, Notice, NotificationReason, NotifyLevel, OutsideLinkPreview, SearchMessageType, SpaceSettings, VoiceClip } from "@open-workspace/chat-contracts";
import type { DelegatedAgent, DelegationEnd } from "@open-workspace/core/agent-delegation";
import type { SpaceAgentContact, SpaceAgentDuty, SpaceAgentMode, SpaceAgentRoute, SpaceAgentSource, SpaceAgentWelcome } from "@open-workspace/core/space-agent";
import type { StoredResourceLink } from "@open-workspace/core/resource-links";
import type { SpaceMeetingSlot, SpaceMeetingState } from "@open-workspace/core/space-meeting";
import type { ChatSurveyQuestion, ChatSurveyQuestionSummary, PollState, StandupAnswerEntry, StandupRoundState } from "@open-workspace/core/space-async";
import { token } from "@open-workspace/server-core/module";

/*
 * What Chat keeps in the workspace database, in both of its forms (platform/database/src/schema/chat.ts): the
 * conversations and who is in them, which the workspace decides (CHAT-002); an index of the messages, with who wrote
 * each where and when, its thread, its mentions and files, never its text, which the provider keeps (DESIGN, Data);
 * each person's read positions, followed threads, notifications and preferences; how far the provider's events have
 * been read; and each person's upload folders in Drive. Every row carries its organization.
 */

export interface StoredEphemeralConfig {
  initiator: string;
  readSeconds: number;
  unreadSeconds: number;
}

/** Last reconciled source sets. People outside managed retain their independent Chat membership. */
export interface StoredSpaceGroups {
  workspace: string;
  conversation: string;
  revision: number;
  links: (import("@open-workspace/core/groups").GroupSpaceSettings & { groupId: string; users: string[] })[];
  managed: string[];
  removing: string[];
}

export interface StoredConversation {
  workspace: string;
  id: string;
  kind: ConversationKind;
  /** Set only by the organization administrator, independently of conversation and membership edits. */
  department?: string;
  /** Projected with the call notice, independent of conversation settings and edits. */
  huddle?: string;
  name: string;
  description?: string;
  /** Content-addressed raster key (`<sha256>.(png|jpg|webp)`) of a custom uploaded cover avatar in `BLOB_STORAGE`. */
  avatarKey?: string;
  /** The provider's room, once it was made there. */
  room?: string;
  encrypted?: boolean;
  /** Whether history is on for this conversation (default true; CHT-BP-001, CHT-BP-002). */
  historyEnabled?: boolean;
  /** Ephemeral conversation timer configuration when `kind === "ephemeral"` (CHAT-158). */
  ephemeralConfig?: StoredEphemeralConfig;
  /** Epoch ms when an ephemeral conversation was ended for both participants (CHAT-160). */
  ephemeralEndedAt?: number;
  /** Participant id who ended the ephemeral conversation (CHAT-160). */
  ephemeralEndedBy?: string;
  allowsGuests: boolean;
  discoverable: boolean;
  settings: SpaceSettings;
  /** For a direct message, its two people in order, so that a second one is not made. */
  directKey?: string;
  ownerId?: string;
  createdBy: string;
  createdAt: number;
  changedAt: number;
  /** The position of the latest message of the main timeline, and when anything was last written. */
  lastPosition: number;
  lastActivityAt: number;
  deletedAt?: number;
  version: number;
}

export type MemberState = "active" | "left" | "removed";

export type ChatInvitationState = "pending" | "accepted" | "declined";

/** A pending or answered Chat invitation when `chat.autoAcceptInvitations` is off (CHT-BP-004). */
export interface StoredChatInvitation {
  workspace: string;
  id: string;
  conversation: string;
  user: string;
  invitedBy: string;
  role: ConversationRole;
  history: HistoryGrant;
  state: ChatInvitationState;
  createdAt: number;
  respondedAt?: number;
}

/** A person's custom sidebar section in Chat (migration 828). */
export interface StoredChatSection {
  workspace: string;
  id: string;
  user: string;
  name: string;
  position: number;
  collapsed: boolean;
  createdAt: number;
  changedAt: number;
}

/** Single-membership mapping of one conversation into one personal custom section (migration 828). */
export interface StoredChatSectionItem {
  workspace: string;
  user: string;
  conversation: string;
  section: string;
  assignedAt: number;
}

export interface StoredMember {
  workspace: string;
  conversation: string;
  user: string;
  role: ConversationRole;
  state: MemberState;
  /** The first message they may read: what they were given of the history when added (CHAT-004). */
  firstPosition: number;
  history: HistoryGrant;
  addedBy?: string;
  addedAt: number;
  notify: NotifyLevel;
  muted: boolean;
  conversationPausedUntil?: number;
  /** Private list preference. A later post restores the direct conversation. */
  hiddenThrough?: number;
  blockedPeer?: string;
  starred: boolean;
  /** Epoch ms when the member pinned this conversation, independent of starring (CHAT-154). */
  pinnedAt?: number;
  /** Monotonic personal clear position floor; messages at or before this position are hidden (CHAT-155). */
  clearedBeforePosition?: number;
  changedAt: number;
}

/**
 * A voice message's recording as the index keeps it (VOI-033): what a reader is shown, and where the provider keeps
 * the bytes. The transcript's text is the provider's, like every message's: `editEvent` names the event that holds it.
 */
export interface StoredVoice extends VoiceClip {
  /** The recording in the provider's media store, as the provider names it. */
  media: string;
}

/** Pending Matrix transactions contain only ids. Retention seals the row before looking up remote edits. */
export interface EditState { retaining: boolean; pending: string[] }

export interface StoredMessage {
  workspace: string;
  conversation: string;
  id: string;
  /** The provider's event; a notice of the workspace's own has `notice:<id>`. */
  eventId: string;
  position: number;
  /** The thread's root, or "" for the main timeline. */
  thread: string;
  /** A person's id, or the connector's id when the app posted this message. */
  sender: string;
  app?: { name: string; organizationAgent?: true; spaceAgent?: true; spaceFace?: AgentFace; personalFace?: AgentFace; platform?: string; requester: string; task?: string; state?: ChatTaskState; kept?: AnswerKept };
  /** Highest task state sequence projected from the provider. */
  stateSequence?: number;
  sentAt: number;
  editedAt?: number;
  /** The provider's event that holds the text in effect: after an edit, or a voice message's transcript. */
  editEvent?: string;
  removedAt?: number;
  removedBy?: "author" | "manager" | "administrator" | "retention" | "expiry";
  removedKind?: "remove" | "recall";
  removedMode?: "remove" | "recall";
  /** Per-message history flag captured at send time (`false` when sent with history off; CHAT-157). */
  historyEnabled?: boolean;
  /** Effective expiry timestamp in epoch ms (CHAT-150, CHAT-157, CHAT-159). */
  expiresAt?: number;
  /** Unread expiry deadline for ephemeral messages (CHAT-159). */
  unreadExpiresAt?: number;
  /** Server timestamp when first confirmed display started the read countdown (CHAT-159). */
  readTriggeredAt?: number;
  /** Structured content classification flags for type-filtered search (CHAT-070, CHAT-153). */
  hasImage?: boolean;
  hasVideo?: boolean;
  hasLink?: boolean;
  hasFile?: boolean;
  /** Epoch ms when the message was classified for type-filtered search; absent if unclassified. */
  classifiedAt?: number;
  /** Personal notifications index. The provider keeps the full references and ranges with the text. */
  mentions: string[];
  everyone: boolean;
  files: string[];
  /** Workspace resource links recognized on this message: URL, ResourceRef, and optional target only (CHAT-130). */
  links?: StoredResourceLink[];
  /**
   * What its posting gave the conversation's members on each file, by file id (the owner's answer of 2026-12-04, item
   * 10): a document posted into a conversation is a card sent as "can view" or "can edit".
   */
  shared?: Record<string, SharedRole>;
  meeting?: MeetingCard;
  notice?: Notice;
  /** A voice message's recording. */
  voice?: StoredVoice;
  /** A video message: its one file is the sender's camera recording (CHAT-166). */
  clip?: MessageClip;
  /** Accepted outside https link preview stored on this message (CHAT-131). */
  linkPreview?: OutsideLinkPreview;
}

export interface StoredEmoji {
  id: string;
  name: string;
  status: "pending" | "approved" | "removed";
  creator: string;
  blob: string;
}

export interface StoredReaction { workspace: string; conversation: string; message: string; user: string; emoji: string; eventId: string; at: number }
export type ChatWriteScope =
  | { kind: "checkpoint" }
  | { kind: "stream"; transaction: string }
  | { kind: "read"; conversation: string; user: string }
  | { kind: "post"; conversation: string; message: string; event: string; sender?: string };

export type PostScope = Extract<ChatWriteScope, { kind: "post" }>;
export type PublishPosts = NonNullable<Events["publishOrdered"]>;
export interface PendingRead {
  entry: ReadPosition;
  /** Personal preference and its revision must be read inside the writer. */
  receipt?: Omit<ReceiptShare, "revision"> & { personal: boolean };
  publication: Parameters<PublishPosts>[0][number];
}

export interface PostSnapshot {
  conversation: StoredConversation;
  members: Awaited<ReturnType<ChatRepository["projectionMembers"]>>;
  blockedBy: string[];
  candidates?: string[];
}

export interface PreparedPost {
  entry: Omit<StoredMessage, "position">;
  at: number;
  alerts: Omit<StoredNotification, "position">[];
  publications(added: Omit<StoredNotification, "position">[]): Parameters<PublishPosts>[0];
}

export function scopedWrite<T>(repository: ChatRepository, workspace: string, scope: ChatWriteScope, change: (store: ChatRepository) => Promise<T>) {
  return repository.scoped ? repository.scoped(workspace, scope, change) : repository.atomically(workspace, change);
}

export interface ReceiptShare { policy: string; revision: number; joined: number; floor: number }
export interface ReadPosition { workspace: string; conversation: string; user: string; thread: string; position: number; at: number; markedUnread?: boolean }
export interface StoredStarredMessage { workspace: string; personId: string; messageId: string; conversationId: string; starredAt: number }
export interface Follow { workspace: string; conversation: string; thread: string; user: string; following: boolean; at: number }
export interface StoredNotification {
  workspace: string; id: string; user: string; conversation: string; thread: string; message: string; position: number;
  reason: NotificationReason; at: number; readAt?: number;
}
export interface ThreadStats { root: string; replies: number; lastAt: number; lastPosition: number; repliers: string[] }
export interface ConversationDetails { hasThreads?: boolean; members: string[]; formerBlocked?: string[]; last?: StoredMessage; read?: ReadPosition }
export interface UnreadCounts { conversation: string; unread: number; mentions: number; threadUnread: number }
export interface ThreadUnread { root: string; unread: number; mentions: number }

/** Minimal receipt retained for a forwarded message. The message body stays at its provider. */
export interface ForwardOrigin { platform?: string; conversation: string; message: string; conversationName: string; authorName: string; sentAt: number }
export interface ForwardDelivery {
  address: string; message?: string; task?: string; origin: ForwardOrigin;
}
/** One page of optional message data. Stars are private to the requesting person. */
export interface MessageDetails {
  reactions: StoredReaction[];
  starredIds: string[];
  proposals: StoredSpaceMeeting[];
  polls: StoredPoll[];
  surveys: StoredSurvey[];
  forwards: { message: string; origin: ForwardOrigin }[];
}
/** Private progress of a one-way rule. Message contents stay at the provider. Removed rules retain only their operation binding. */
export interface StoredForwardRule extends ForwardRuleView {
  workspace: string;
  position: number;
  activeSince: number;
  incoming?: PrivateChannelAddress;
  removed?: boolean;
  routingVersion?: string;
  /** Reserved before Drive creates the private file. Retried preparation reuses the same id. */
  candidate?: { id: string; manager: string; version: number };
  /** The previous sender drains every pre-handover position, including any outstanding transport receipt. */
  flowAfter?: number;
  /** A paused rule converted with its Flow off may be resumed by its manager activating the Flow. */
  awaitingFlowEnable?: boolean;
  pending?: { message: string; position: number; task?: string; flowEvent?: string; sourceRevision?: string; targets?: string[] };
}
/**
 * What a space keeps about its agent (CA1; AGH-200, AGH-201). The appointment itself is a delegation the identity
 * module keeps (AX1); `delegation` names the one in force and is absent once it ended. The duties, the sources and
 * the tone are the space's: they stay when an appointment ends, for whoever is appointed next (AGH-015). The mode is
 * the appointment's, and every new one starts as `mentioned`.
 */
export interface StoredSpaceAgent {
  workspace: string;
  conversation: string;
  delegation?: string;
  /** The agent appointed now, with whose it is; absent while the space has none. */
  agent?: DelegatedAgent & { customName?: true; face?: AgentFace };
  mode: SpaceAgentMode;
  duties: SpaceAgentDuty[];
  /** The sources the managers named, by type and id: a name is read for each reader, never kept. */
  sources: Pick<SpaceAgentSource, "type" | "id">[];
  tone?: string;
  /** Explicitly chosen organization managing skill id, when pinned instead of inheriting the organization default (AGH-021). */
  skill?: string;
  /** Extra space-specific instructions added by the space's managers (instructions only; never widens permissions; AGH-021). */
  instructions?: string;
  /** Who answers what, the managers' list the agent hands a question over to (AGH-213). */
  contacts?: SpaceAgentContact[];
  /** Written rules of the space, shared in welcomes and checked when flagging violations to managers (AGH-220, AGH-225). */
  rules?: string[];
  /** Optional welcome greeting and where-to-start guidance for new members (AGH-220). */
  welcome?: SpaceAgentWelcome;
  /** Other spaces to suggest once for off-topic questions (AGH-223). */
  relatedSpaces?: Pick<SpaceAgentRoute, "conversation" | "topic">[];
  /** Optional directory group ids whose active members match the space's admission rule for join requests (AGH-221). */
  admitGroups?: string[];
  appointedBy?: string;
  appointedAt?: number;
  expiresAt?: number;
  /** How the last appointment ended, for the managers who are told and may appoint anew (AGH-204). */
  ended?: { at: number; reason: DelegationEnd; agent: DelegatedAgent; appointedBy: string; by?: string };
  /** The space's digest, set by its managers (CA5, AGH-241). */
  digest?: DigestSettings;
  /** The space's decision log, a document in Drive its agent made and posted as a card (CA5, AGH-243). */
  decisionLog?: { file: string; message?: string; at: number };
  /** Raised by every change. */
  revision: number;
  changedAt: number;
}

/** A message the space's agent posted without being mentioned, kept for the limits of managed mode (AGH-032, AGH-212). */
export interface UnpromptedMessage { workspace: string; conversation: string; message: string; thread: string; at: number }

/** A thread taken as done, by whoever started it or a manager (AGH-242); its root is the thread's id. */
export interface ThreadResolution { workspace: string; conversation: string; thread: string; at: number; by: string }
/**
 * A frequent question of a space (AGH-214): proposed by the agent from a resolved thread, kept once a manager accepts
 * it, edited or removed by the managers, and dropped with its thread. The words are the space's, written by people.
 */
export interface StoredFaq {
  workspace: string; conversation: string; id: string; state: "proposed" | "accepted"; thread: string;
  question: string; answer: string; by: string; at: number; changedAt: number; changedBy?: string; version: number;
  /** The reply its answer was copied from, while no manager rewrote the answer: the entry goes when that reply is removed. */
  source?: string;
}
/** What a member said of the agent's answer: helpful or wrong; a manager's `corrected` ends a dispute (AGH-215). */
export interface AnswerFeedback { workspace: string; conversation: string; message: string; user: string; verdict: "helpful" | "wrong" | "corrected"; at: number }

/** A space's digest as its managers set it (AGH-241): kept with the space's agent, so it stays when an appointment ends. */
export interface DigestSettings {
  frequency: DigestFrequency; delivery: DigestDelivery; at: string;
  /** The space's last position when it was set: the first digest covers what came after. */
  startsAfter: number;
  changedBy: string; changedAt: number;
}
/** A digest made, posted (`reader` empty) or one member's own; one per reader and period. */
export interface StoredDigest {
  workspace: string; conversation: string; id: string; reader: string; period: string;
  /** The last position it covered: the next one starts after it. */
  through: number;
  items: DigestItem[]; files: string[];
  /** The message it was posted as. */
  message?: string;
  at: number;
}
/** A decision the agent added to the space's decision log, once per thread (AGH-243). */
export interface StoredDecision {
  workspace: string; conversation: string; thread: string; file: string; text: string;
  /** Who decided, as the thread names them. */
  by?: string;
  /** Held for review: the addition went into the agent's worktree of the log (AGP-050). */
  worktree?: true;
  at: number;
}
/** A member who asked for the space's digest in private. */
export interface DigestSubscriber { workspace: string; conversation: string; user: string; at: number }

/** A reminder posted (or sent privately) by the space agent for a space to-do (CA4, AGH-232). */
export interface StoredTodoReminder {
  workspace: string;
  conversation: string;
  todo: string;
  kind: "before_due" | "overdue";
  dueKey: string;
  owner: string;
  /** The reminder message posted in Chat; absent when sent in private. */
  message?: string;
  thread?: string;
  sentAt: number;
}
/** A member's preference for how the space agent reminds them about to-dos in a space (AGH-232). */
export interface StoredTodoPreference {
  workspace: string;
  conversation: string;
  user: string;
  remindInPrivate: boolean;
  updatedAt: number;
}
/** A weekly list of open items recorded for a space and week period (AGH-233). */
export interface StoredTodoWeekly {
  workspace: string;
  conversation: string;
  period: string;
  message?: string;
  sentAt: number;
}

/** A meeting arranged from a Chat space thread (CA6; AGH-250 to AGH-253). */
export interface StoredSpaceMeeting {
  workspace: string;
  id: string;
  conversation: string;
  thread: string;
  state: SpaceMeetingState;
  title: string;
  durationMinutes: number;
  askedBy: string;
  invitees: string[];
  agenda: string;
  slots: SpaceMeetingSlot[];
  /** Slot index (stringified) to list of active member user ids who voted for that slot. */
  votes: Record<string, string[]>;
  chosenSlot?: number;
  calendarEventId?: string;
  meetId?: string;
  meetCode?: string;
  meetLink?: string;
  pollMessageId?: string;
  confirmMessageId?: string;
  reminderMessageId?: string;
  startMessageId?: string;
  minutesMessageId?: string;
  minutesFileId?: string;
  minutesShare?: SharedRole;
  reviewMinutesFirst?: boolean;
  hostAgentAppointed?: boolean;
  reminderMinutes?: number;
  /** Atomic in-flight claim while confirm() creates Meet + Calendar resources, preventing duplicate invitations. */
  confirmClaim?: { token: string; slot: number; at: number };
  /** Atomic in-flight claim while postMinutesInternal creates/posts the minutes card. */
  minutesClaim?: { token: string; at: number };
  createdAt: number;
  updatedAt: number;
  version: number;
}

/** A message pinned in a conversation (CHAT-014, AGH-224). */
export interface StoredPin { workspace: string; conversation: string; message: string; pinnedBy: string; pinnedAt: number; note?: string; byAgent?: string }
/** A member waiting to be welcomed together with others who joined within the batch window (AGH-220). */
export interface PendingWelcome { workspace: string; conversation: string; user: string; joinedAt: number; batchId: string }
/** A rule violation flagged privately by the space agent to the space's managers (AGH-225). */
export interface StoredFlag {
  workspace: string; id: string; conversation: string; message: string; rule: string; reason: string;
  state: "open" | "dismissed" | "acknowledged"; flaggedBy: string; flaggedAt: number; resolvedBy?: string; resolvedAt?: number;
}
/** An inactive member proposed for removal to the space's managers (AGH-226). */
export interface StoredInactiveProposal {
  workspace: string; id: string; conversation: string; user: string; lastActiveAt: number; inactiveDays: number;
  state: "proposed" | "removed" | "dismissed"; proposedBy: string; proposedAt: number; decidedBy?: string; decidedAt?: number;
}
/** Each active member's latest post and read times in a conversation, for inactivity checks (AGH-226). */
export interface MemberActivity { user: string; lastMessageAt: number; lastReadAt: number }

/** A poll in Chat (CA7; AGH-260). */
export interface StoredPoll {
  workspace: string;
  id: string;
  conversation: string;
  thread?: string;
  messageId: string;
  question: string;
  options: string[];
  multiple: boolean;
  anonymous: boolean;
  state: PollState;
  createdBy: string;
  createdByAgent?: boolean;
  closesAt?: number;
  closedAt?: number;
  closedBy?: string;
  resultMessageId?: string;
  createdAt: number;
  version: number;
}

/** A vote in a NAMED poll (never used for anonymous polls). */
export interface StoredPollVote {
  workspace: string;
  poll: string;
  user: string;
  optionIndex: number;
  votedAt: number;
}

/** An unlinked vote in an ANONYMOUS poll: carries NO user id and NO timestamp. */
export interface StoredPollAnonVote {
  workspace: string;
  poll: string;
  id: string;
  optionIndex: number;
}

/** A short survey in Chat (CA7; AGH-261). */
export interface StoredSurvey {
  workspace: string;
  id: string;
  conversation: string;
  thread?: string;
  messageId: string;
  title: string;
  description?: string;
  anonymous: boolean;
  state: PollState;
  questions: ChatSurveyQuestion[];
  createdBy: string;
  createdByAgent?: boolean;
  closesAt?: number;
  closedAt?: number;
  closedBy?: string;
  resultMessageId?: string;
  compiled?: ChatSurveyQuestionSummary[];
  overview?: string;
  createdAt: number;
  version: number;
}

/** One submitted answer for a survey question. */
export interface StoredSurveyAnswer {
  questionId: string;
  choiceIndices?: number[];
  text?: string;
}

/**
 * A survey submission row. For anonymous surveys (`survey.anonymous === true`), `respondent` and `submittedAt` are
 * ALWAYS omitted (`NULL` in SQL) and `id` is a random UUID so no query or export can link a response to a person.
 */
export interface StoredSurveyResponse {
  workspace: string;
  survey: string;
  id: string;
  respondent?: string;
  answers: StoredSurveyAnswer[];
  submittedAt?: number;
}

/** Daily stand-up configuration for a space (CA7; AGH-262). */
export interface StoredStandupConfig {
  workspace: string;
  conversation: string;
  enabled: boolean;
  time: string;
  cutoffMinutes: number;
  remindAfterMinutes: number;
  questions: string[];
  participants: string[];
  businessCalendar?: string;
  timeZone?: string;
  updatedBy?: string;
  updatedAt: number;
  version: number;
}

/** One working-day stand-up round for a space (CA7; AGH-262). */
export interface StoredStandupRound {
  workspace: string;
  id: string;
  conversation: string;
  date: string;
  state: StandupRoundState;
  questions: string[];
  expected: string[];
  /** Active members who were off by their calendar on this date (never shown publicly or reminded). */
  off: string[];
  messageId?: string;
  askedAt: number;
  remindAt: number;
  cutoffAt: number;
  compiledAt?: number;
  digest?: string;
  createdAt: number;
  version: number;
}

/** One participant's prompt, reminder, and check-in answers for a stand-up round. */
export interface StoredStandupPrompt {
  workspace: string;
  round: string;
  conversation: string;
  user: string;
  promptedAt: number;
  remindedAt?: number;
  submittedAt?: number;
  answers?: StandupAnswerEntry[];
  blockers?: string;
}

/** Chat's built-in stateless provider event kinds stored in the workspace database. */
export type ProviderEventType = "message" | "edit" | "transcript" | "reaction" | "redaction";

/** One event stored by the built-in stateless Chat provider (SQLite + PostgreSQL). */
export interface StoredProviderEvent {
  workspace: string;
  seq: number;
  room: string;
  eventId: string;
  txKey?: string;
  type: ProviderEventType;
  sender?: string;
  target?: string;
  at: number;
  payload: Record<string, unknown>;
  searchText?: string;
  redactedAt?: number;
}

/** Voice recording metadata for the built-in stateless Chat provider; bytes live in BLOB_STORAGE. */
export interface StoredProviderMedia {
  workspace: string;
  id: string;
  blobKey: string;
  mediaType: string;
  size: number;
  createdAt: number;
}

/** Per-organization cached outside link preview entry (migration 776; CHAT-131, CHAT-132). */
export interface StoredLinkPreviewCache {
  workspace: string;
  urlHash: string;
  url: string;
  title: string;
  description?: string;
  siteName?: string;
  faviconUrl?: string;
  imageKey?: string;
  fetchedAt: number;
}

export interface ChatRepository {
  /** Pinned messages of a conversation, newest pin first (CHAT-014, AGH-224). */
  pins(workspace: string, conversation: string): Promise<StoredPin[]>;
  pin(workspace: string, conversation: string, message: string): Promise<StoredPin | undefined>;
  putPin(entry: StoredPin): Promise<void>;
  removePin(workspace: string, conversation: string, message: string): Promise<boolean>;
  /** Pending welcome joins in a space, oldest join first (AGH-220). */
  pendingWelcomes(workspace: string, conversation: string, batchId?: string): Promise<PendingWelcome[]>;
  putPendingWelcome(entry: PendingWelcome): Promise<void>;
  clearPendingWelcomes(workspace: string, conversation: string, batchId: string): Promise<PendingWelcome[]>;
  /** Rule violation flags for a space, newest first (AGH-225). */
  flags(workspace: string, conversation: string): Promise<StoredFlag[]>;
  flag(workspace: string, id: string): Promise<StoredFlag | undefined>;
  /** Inserts a flag once per (workspace, conversation, message, rule); answers false if already flagged. */
  putFlag(entry: StoredFlag): Promise<boolean>;
  updateFlag(entry: StoredFlag): Promise<void>;
  /** Inactive member removal proposals for a space, newest first (AGH-226). */
  inactiveProposals(workspace: string, conversation: string): Promise<StoredInactiveProposal[]>;
  inactiveProposal(workspace: string, id: string): Promise<StoredInactiveProposal | undefined>;
  /** Inserts a proposal once while an open proposal exists for the user; answers false if already open. */
  putInactiveProposal(entry: StoredInactiveProposal): Promise<boolean>;
  updateInactiveProposal(entry: StoredInactiveProposal): Promise<void>;
  /** Latest non-removed human post and read times per user in a conversation (AGH-226). */
  memberActivity(workspace: string, conversation: string): Promise<MemberActivity[]>;
  /** Forgets pins and flags for removed messages or a deleted conversation, plus pending welcomes and inactive proposals for a deleted conversation. */
  forgetManagementRecords(workspace: string, conversation: string, messages?: readonly string[]): Promise<void>;
  /** Who asked for a space's digest in private, in the order they asked. */
  digestSubscribers(workspace: string, conversation: string): Promise<DigestSubscriber[]>;
  putDigestSubscriber(entry: DigestSubscriber): Promise<void>;
  removeDigestSubscriber(workspace: string, conversation: string, user: string): Promise<void>;
  /** Keeps a digest once per reader and period: answers false where that one was made already. */
  putDigest(entry: StoredDigest): Promise<boolean>;
  /** A reader's digests of a space, newest first; the posted ones under the empty reader. */
  digests(workspace: string, conversation: string, reader: string, limit: number): Promise<StoredDigest[]>;
  /** Keeps a decision once per thread: answers false where that thread's was kept already. */
  putDecision(entry: StoredDecision): Promise<boolean>;
  /** The decisions added to a space's log, oldest first. */
  decisions(workspace: string, conversation: string): Promise<StoredDecision[]>;
  /** Records a to-do reminder once per (todo, kind, dueKey): answers false if already sent (AGH-232). */
  putTodoReminder(entry: StoredTodoReminder): Promise<boolean>;
  /** Looks up whether a reminder was already recorded for (todo, kind, dueKey). */
  todoReminder(workspace: string, todo: string, kind: StoredTodoReminder["kind"], dueKey: string): Promise<StoredTodoReminder | undefined>;
  /** Finds the to-do reminder associated with a posted message id (for check-mark completion, AGH-234). */
  todoReminderByMessage(workspace: string, message: string): Promise<StoredTodoReminder | undefined>;
  /** Batch lookup of to-do reminders for a set of message ids (for rendering reminder cards). */
  todoRemindersByMessages(workspace: string, messages: string[]): Promise<StoredTodoReminder[]>;
  /** Finds reminders posted in a thread (for answering a reminder with "done", AGH-234). */
  todoRemindersInThread(workspace: string, conversation: string, thread: string): Promise<StoredTodoReminder[]>;
  /** A member's reminder preference for a space (AGH-232). */
  todoPreference(workspace: string, conversation: string, user: string): Promise<StoredTodoPreference | undefined>;
  putTodoPreference(entry: StoredTodoPreference): Promise<void>;
  /** Records a weekly open-items check/post once per space and period: answers false if already recorded (AGH-233). */
  putTodoWeekly(entry: StoredTodoWeekly): Promise<boolean>;
  /** Weekly records of a space, newest first. */
  todoWeeklies(workspace: string, conversation: string, limit: number): Promise<StoredTodoWeekly[]>;
  /** A meeting proposed or arranged from a space thread (CA6). */
  spaceMeeting(workspace: string, id: string): Promise<StoredSpaceMeeting | undefined>;
  /** The scheduled space meeting linked to a Meet meeting id, for posting minutes back (AGH-253). */
  spaceMeetingByMeet(workspace: string, meetId: string): Promise<StoredSpaceMeeting | undefined>;
  /** Space meetings whose poll message is among these message ids. */
  spaceMeetingsByMessages(workspace: string, messages: string[]): Promise<StoredSpaceMeeting[]>;
  /** Meetings proposed or arranged in a space (optionally one thread), newest first. */
  spaceMeetings(workspace: string, conversation: string, thread?: string, limit?: number): Promise<StoredSpaceMeeting[]>;
  putSpaceMeeting(entry: StoredSpaceMeeting): Promise<void>;
  /** Atomically updates a space meeting only if its stored version still equals `expectedVersion` (CAS). */
  swapSpaceMeeting(entry: StoredSpaceMeeting, expectedVersion: number): Promise<boolean>;
  // Polls (CA7; AGH-260).
  poll(workspace: string, id: string): Promise<StoredPoll | undefined>;
  pollsByMessages(workspace: string, messages: string[]): Promise<StoredPoll[]>;
  polls(workspace: string, conversation: string, limit?: number): Promise<StoredPoll[]>;
  putPoll(entry: StoredPoll): Promise<void>;
  swapPoll(entry: StoredPoll, expectedVersion: number): Promise<boolean>;
  /** Named poll votes only. */
  pollVotes(workspace: string, poll: string): Promise<StoredPollVote[]>;
  pollVotesByPolls(workspace: string, polls: string[]): Promise<StoredPollVote[]>;
  /** Replaces one user's votes in a NAMED poll. */
  replacePollVotes(workspace: string, poll: string, user: string, optionIndices: number[], votedAt: number): Promise<void>;
  /** Anonymous poll duplicate-prevention receipt (no timestamp, no option): returns false if already voted. */
  putPollReceipt(workspace: string, poll: string, user: string): Promise<boolean>;
  hasPollReceipt(workspace: string, poll: string, user: string): Promise<boolean>;
  pollReceiptUsers(workspace: string, poll: string): Promise<string[]>;
  pollReceiptCount(workspace: string, poll: string): Promise<number>;
  pollReceiptsForUser(workspace: string, polls: string[], user: string): Promise<string[]>;
  /** Anonymous poll unlinked votes (no user id, no timestamp). */
  addPollAnonVotes(workspace: string, entries: StoredPollAnonVote[]): Promise<void>;
  pollAnonVotes(workspace: string, poll: string): Promise<StoredPollAnonVote[]>;
  pollAnonVotesByPolls(workspace: string, polls: string[]): Promise<StoredPollAnonVote[]>;
  // Short surveys (CA7; AGH-261).
  survey(workspace: string, id: string): Promise<StoredSurvey | undefined>;
  surveysByMessages(workspace: string, messages: string[]): Promise<StoredSurvey[]>;
  surveys(workspace: string, conversation: string, limit?: number): Promise<StoredSurvey[]>;
  putSurvey(entry: StoredSurvey): Promise<void>;
  swapSurvey(entry: StoredSurvey, expectedVersion: number): Promise<boolean>;
  /** Duplicate-prevention receipt (no timestamp, no response link): returns false if already submitted. */
  putSurveyReceipt(workspace: string, survey: string, user: string): Promise<boolean>;
  hasSurveyReceipt(workspace: string, survey: string, user: string): Promise<boolean>;
  surveyReceiptCount(workspace: string, survey: string): Promise<number>;
  surveyReceiptsForUser(workspace: string, surveys: string[], user: string): Promise<string[]>;
  /** Stores one survey response (respondent and submittedAt MUST be omitted for anonymous surveys). */
  addSurveyResponse(entry: StoredSurveyResponse): Promise<void>;
  /** Ordered by random UUID `id` so insertion order never leaks respondent identity. */
  surveyResponses(workspace: string, survey: string): Promise<StoredSurveyResponse[]>;
  surveyResponseCounts(workspace: string, surveys: string[]): Promise<Map<string, number>>;
  // Daily stand-ups (CA7; AGH-262).
  standupConfig(workspace: string, conversation: string): Promise<StoredStandupConfig | undefined>;
  putStandupConfig(entry: StoredStandupConfig): Promise<void>;
  standupRound(workspace: string, id: string): Promise<StoredStandupRound | undefined>;
  standupRoundByDate(workspace: string, conversation: string, date: string): Promise<StoredStandupRound | undefined>;
  standupRounds(workspace: string, conversation: string, limit?: number): Promise<StoredStandupRound[]>;
  /** Inserts a round once per (workspace, conversation, date); returns false if one already exists. */
  putStandupRound(entry: StoredStandupRound): Promise<boolean>;
  swapStandupRound(entry: StoredStandupRound, expectedVersion: number): Promise<boolean>;
  standupPrompts(workspace: string, round: string): Promise<StoredStandupPrompt[]>;
  standupPrompt(workspace: string, round: string, user: string): Promise<StoredStandupPrompt | undefined>;
  putStandupPrompt(entry: StoredStandupPrompt): Promise<void>;
  /** Atomically marks a prompt reminded once; returns false if already reminded or already submitted. */
  markStandupReminded(workspace: string, round: string, user: string, at: number): Promise<boolean>;
  resolutions(workspace: string, threads: string[]): Promise<ThreadResolution[]>;
  resolution(workspace: string, thread: string): Promise<ThreadResolution | undefined>;
  putResolution(entry: ThreadResolution): Promise<void>;
  /** The frequent questions of a space, in the order they were proposed. */
  faqs(workspace: string, conversation: string): Promise<StoredFaq[]>;
  faq(workspace: string, id: string): Promise<StoredFaq | undefined>;
  /** Inside `atomically`. */
  putFaq(entry: StoredFaq): Promise<void>;
  removeFaq(workspace: string, id: string): Promise<void>;
  /** What was said of these messages, by everyone. */
  feedback(workspace: string, messages: string[]): Promise<AnswerFeedback[]>;
  /** One verdict per person and message: a later one replaces theirs. */
  putFeedback(entry: AnswerFeedback): Promise<void>;
  /**
   * Forgets what was kept of these messages of a conversation, or of all of it: a thread's resolution and frequent
   * questions with its root, a frequent question with the reply its answer was copied from, what was said of an answer
   * with the answer. Answers the frequent questions it removed.
   */
  forgetAnswerRecords(workspace: string, conversation: string, messages?: readonly string[]): Promise<string[]>;
  /** What the space keeps about its agent, whether one is appointed now or not. */
  spaceAgent(workspace: string, conversation: string): Promise<StoredSpaceAgent | undefined>;
  /** The same for several conversations at once, for a list of them; those that keep nothing are left out. */
  spaceAgents(workspace: string, conversations: string[]): Promise<StoredSpaceAgent[]>;
  /** The space whose appointment in force is this delegation. */
  spaceAgentByDelegation(workspace: string, delegation: string): Promise<StoredSpaceAgent | undefined>;
  /** The appointments in force a person made, across spaces: what ends when they leave (AGH-004). */
  spaceAgentsAppointedBy(workspace: string, user: string): Promise<StoredSpaceAgent[]>;
  /** Inside `atomically`. */
  putSpaceAgent(entry: StoredSpaceAgent): Promise<void>;
  /** Records an unprompted message once, by its id. */
  putUnprompted(entry: UnpromptedMessage): Promise<void>;
  /** The unprompted messages of the agent in a space since a time, oldest first. */
  unprompted(workspace: string, conversation: string, since: number): Promise<UnpromptedMessage[]>;
  /** Forgets the unprompted messages before a time: the limits look back a day at most. Answers how many. */
  forgetUnprompted(workspace: string, before: number): Promise<number>;
  /** Gives back the place a wake reserved for this asked message, where its run posted nothing. */
  releaseUnprompted(workspace: string, message: string): Promise<void>;

  incomingRule(workspace: string, address: PrivateChannelAddress): Promise<StoredForwardRule | undefined>;
  forwardingRule(workspace: string, id: string): Promise<StoredForwardRule | undefined>;
  forwardingSources(workspace: string, conversations: string[]): Promise<string[]>;
  forwardingRules(workspace: string, source: string | undefined, after: string, limit: number): Promise<StoredForwardRule[]>;
  /** Read and write under the same organization's atomically fence. */
  putForwardingRule(entry: StoredForwardRule): Promise<void>;
  /** Binds a caller's operation once and returns the fingerprint the first writer claimed. */
  bindForward(workspace: string, user: string, operation: string, fingerprint: string): Promise<string>;
  forwardDeliveries(workspace: string, user: string, operation: string): Promise<ForwardDelivery[]>;
  recordForward(workspace: string, user: string, operation: string, delivery: ForwardDelivery): Promise<void>;
  forwardOrigins(workspace: string, messages: string[]): Promise<{ message: string; origin: ForwardOrigin }[]>;
  /**
   * One transaction of the organizations it names, usually one. On PostgreSQL Chat's transactions take turns by
   * organization, and take those locks when they begin, so a statement that reaches an organization it did not name is
   * refused (decision 0068).
   */
  atomically<T>(organization: string | readonly string[], change: (store: ChatRepository) => Promise<T>): Promise<T>;
  /** Commit independent plain posts in position order. Undefined requests a normal scoped write. */
  orderedPost?(workspace: string, scope: PostScope, candidateLimit: number, prepare: (snapshot: PostSnapshot) => Promise<PreparedPost | undefined>,
    publish: PublishPosts): Promise<{ message?: StoredMessage } | undefined>;
  /** Optional narrower transaction. Only plain projections, read acknowledgements and stream operations qualify. */
  scoped?<T>(workspace: string, scope: ChatWriteScope, change: (store: ChatRepository) => Promise<T>): Promise<T>;

  conversation(workspace: string, id: string): Promise<StoredConversation | undefined>;
  /** Active non-deleted conversations a user belongs to, in one joined read (used by authorization subjects). */
  activeConversations(workspace: string, user: string): Promise<StoredConversation[]>;
  /** The conversation a provider's room carries. */
  conversationByRoom(workspace: string, room: string): Promise<StoredConversation | undefined>;
  /** The direct message of two people, by its key. */
  direct(workspace: string, key: string): Promise<StoredConversation | undefined>;
  spaceGroups(workspace: string, conversation?: string): Promise<StoredSpaceGroups[]>;
  putSpaceGroups(entry: StoredSpaceGroups): Promise<void>;
  putConversation(entry: StoredConversation): Promise<void>;
  setOwner(workspace: string, conversation: string, ownerId: string | null): Promise<void>;
  setDepartment(workspace: string, conversation: string, department: string | null): Promise<void>;
  setHuddle(workspace: string, conversation: string, call: string | null): Promise<void>;
  /** Spaces the organization's members may find and join (CHAT-006). */
  discoverable(workspace: string): Promise<StoredConversation[]>;
  /** Every conversation that is not deleted, by id, for Admin. */
  allConversations(workspace: string, limit: number, after?: string): Promise<StoredConversation[]>;
  /** The organizations that have conversations: whose provider events are read and whose retention is kept. */
  workspaces(): Promise<string[]>;

  member(workspace: string, conversation: string, user: string): Promise<StoredMember | undefined>;
  /** The conversation and its member from the same read. A store may include the requested message from that room.
   * The caller must still check membership, the history floor and expiry before reading the body. */
  conversationMembership(workspace: string, conversation: string, user: string, message?: string): Promise<{
    conversation: StoredConversation; member: StoredMember; message?: StoredMessage;
    /** Only set when the id is unused across this workspace, including other rooms. */
    messageMissing?: true;
  } | undefined>;
  /** Active shared rooms only, ordered by descending activity and ascending id. */
  commonConversations(workspace: string, user: string, other: string, guest: boolean, after: { lastActivityAt: number; id: string } | undefined, limit: number): Promise<Pick<StoredConversation, "id" | "name" | "avatarKey" | "lastActivityAt">[]>;
  /** Bounded slices in join order for the default avatars on one page of rooms. */
  avatarMemberIds(workspace: string, ids: readonly string[], offset: number, limit: number): Promise<Map<string, string[]>>;
  /** The caller's active memberships in undeleted conversations, optionally limited to a page of conversation IDs. */
  activeConversationMemberships(workspace: string, user: string, ids?: readonly string[]): Promise<{ conversation: StoredConversation; member: StoredMember }[]>;
  /** Everyone who was ever in the conversation, whatever their state now. */
  members(workspace: string, conversation: string): Promise<StoredMember[]>;
  /** Active member IDs. Conversation previews request join order, with ties broken by user ID. */
  activeMemberIds(workspace: string, conversation: string, inJoinOrder?: boolean, limit?: number): Promise<string[]>;
  /** Current roles of just the active readers in a live delivery. */
  readerRoles(workspace: string, conversation: string, users: string[]): Promise<Map<string, ConversationRole>>;
  /** Notification preferences for active members. With a selection, include those users and unmuted All subscribers. */
  projectionMembers(workspace: string, conversation: string, selected?: string[]): Promise<Pick<StoredMember, "user" | "notify" | "muted" | "conversationPausedUntil">[]>;
  /** A person's memberships, whatever their state. */
  memberships(workspace: string, user: string): Promise<StoredMember[]>;
  putMember(entry: StoredMember): Promise<void>;

  /** The next position in the organization's order of messages. Inside `atomically`. */
  nextPosition(workspace: string): Promise<number>;
  message(workspace: string, id: string): Promise<StoredMessage | undefined>;
  messageByEvent(workspace: string, eventId: string): Promise<StoredMessage | undefined>;
  /** A provider event or its logical message ID has already been projected in this workspace. */
  hasMessage(workspace: string, id: string, eventId: string): Promise<boolean>;
  /** These messages of the organization that exist, by id, in one read: for a check of many at once. */
  messagesById(workspace: string, ids: string[]): Promise<StoredMessage[]>;
  /** The messages these events wrote or last edited. */
  messagesByEvents(workspace: string, eventIds: string[], source?: "builtin"): Promise<StoredMessage[]>;
  messageDetails(workspace: string, user: string, ids: string[]): Promise<MessageDetails>;
  editState(workspace: string, id: string): Promise<EditState | undefined>;
  putEditState(workspace: string, id: string, state: EditState): Promise<void>;
  /** Allocate and return the position while writing a plain post, activity and the author's read mark inside the transaction. */
  appendPlainMessage(entry: Omit<StoredMessage, "position">, at: number): Promise<number>;
  /** Combine a plain post and its bounded set of alert candidates under the same counter lock. */
  appendWithNotifications?(entry: Omit<StoredMessage, "position">, at: number,
    alerts: Pick<StoredNotification, "id" | "user" | "reason" | "at">[]): Promise<{ position: number; added: StoredNotification[] }>;
  /** Adds or replaces a message, with its mentions and files. */
  putMessage(entry: StoredMessage): Promise<void>;
  /** Forgets messages for good, with their reactions, mentions, files and notifications: retention's work. */
  deleteMessages(workspace: string, ids: string[]): Promise<StoredMessage[]>;
  /**
   * The messages of the main timeline (`thread` "") or of a thread, from `from` on, before or after a position,
   * newest first or oldest first. When `now` is provided, messages whose `expiresAt <= now` are excluded.
   */
  timeline(workspace: string, conversation: string, query: { thread: string; from: number; before?: number; after?: number; author?: string; limit: number; order: "asc" | "desc"; now?: number }): Promise<StoredMessage[]>;
  /** A primary can rule out empty lookups for one visible page in a single snapshot. */
  pageFeatures?(workspace: string, conversation: string, user: string, messages: string[]): Promise<{
    replies: boolean; resolutions: boolean; follows: boolean; reactions: boolean; stars: boolean; meetings: boolean; forwards: boolean; polls: boolean; surveys: boolean;
  }>;
  /** Visible roots ordered by their latest reply, after applying this reader's filters. */
  threadRoots(workspace: string, user: string, conversation: string, from: number, now: number, options: ThreadListInput, limit: number): Promise<(StoredMessage & { latestReply?: StoredMessage })[]>;
  /** What each of these roots' threads holds from `from` on, not counting removed or expired replies. */
  threads(workspace: string, conversation: string, roots: string[], from: number, now?: number): Promise<ThreadStats[]>;
  /** Search page roots are unique within the workspace. Each keeps its conversation's readable floor. */
  threadDetails(workspace: string, user: string, roots: { conversation: string; root: string; from: number }[], now: number): Promise<{
    threads: ThreadStats[]; unread: ThreadUnread[]; follows: Follow[]; resolutions: ThreadResolution[];
  }>;

  /**
   * For each conversation the person is an active member of: unread messages of the main timeline, unread messages
   * that mention them anywhere, and followed threads with unread replies (CHAT-031). Removed messages, expired
   * messages (when `now` is given), notices, messages at or before personal clear floor, and their own messages are not unread.
   */
  unread(workspace: string, user: string, now?: number, ids?: readonly string[]): Promise<UnreadCounts[]>;
  /** Read the marker, preview and exact unread counts together on a primary that supports grouped reads. */
  activitySnapshot?(workspace: string, user: string, ids: readonly string[], at: number): Promise<{ details: Map<string, ConversationDetails>; unread: UnreadCounts[] }>;
  /** Main read marks, ordered members and the first non-notice among the last three visible rows. */
  conversationDetails(workspace: string, user: string, ids: readonly string[], now: number, includeMembers?: boolean): Promise<Map<string, ConversationDetails>>;
  /** A Home row's unread timeline messages and followed thread replies in their original order. */
  unreadMessages(workspace: string, user: string, conversation: string, from: number, limit: number, now?: number): Promise<StoredMessage[]>;
  threadUnread(workspace: string, user: string, conversation: string, roots: string[], from: number, now?: number): Promise<ThreadUnread[]>;
  reads(workspace: string, user: string, conversation: string): Promise<ReadPosition[]>;
  /** Moves a read position forward. Answers whether it moved. */
  putRead(entry: ReadPosition, share?: ReceiptShare): Promise<boolean>;
  /** Commit independent read positions and their private publications together. */
  orderedRead?(read: PendingRead, publish: PublishPosts): Promise<boolean>;
  /** Clear notifications through this position on its timeline only if the cursor advanced. */
  acknowledgeRead(entry: ReadPosition, share?: ReceiptShare): Promise<boolean>;
  receiptPreference(workspace: string, user: string): Promise<{ enabled: boolean; revision: number }>;
  setReceiptPreference(workspace: string, user: string, enabled: boolean): Promise<void>;
  /** Only shared ranges intersecting the requested page. Never return private positions. */
  sharedReads(workspace: string, conversation: string, thread: string, policy: string, from: number, through: number, after: string, limit: number): Promise<{ user: string; from: number; through: number }[]>;
  /** Sets a read position explicitly (allowing moving backward when marking as unread; CHAT-141). Answers whether it changed. */
  setRead(entry: ReadPosition): Promise<boolean>;

  /** Private per-person starred messages (CHAT-142). */
  starMessage(entry: StoredStarredMessage): Promise<boolean>;
  unstarMessage(workspace: string, personId: string, messageId: string): Promise<boolean>;
  starredMessageIds(workspace: string, personId: string, messageIds: readonly string[]): Promise<string[]>;
  starredMessages(workspace: string, personId: string, query: { beforeAt?: number; beforeId?: string; limit: number }): Promise<StoredStarredMessage[]>;

  follows(workspace: string, user: string, conversation: string): Promise<Follow[]>;
  followers(workspace: string, conversation: string, thread: string): Promise<Follow[]>;
  putFollow(entry: Follow): Promise<void>;
  /** The threads a person follows, across conversations, most recent reply first. */
  followed(workspace: string, user: string, limit: number): Promise<Follow[]>;

  /** Newest addressed message with no later personal reply, once per accessible conversation/thread. */
  awaitingReply(workspace: string, user: string, conversation: string | undefined, limit: number, now?: number): Promise<{ conversation: string; root: string; source: string }[]>;
  /** Messages that mention the person by id, newest first, across their conversations, not removed or expired. */
  mentioning(workspace: string, user: string, query: { before?: number; limit: number; now?: number }): Promise<StoredMessage[]>;
  /** Messages with files in a conversation, newest first (CHAT-045). */
  withFiles(workspace: string, conversation: string, query: { before?: number; from: number; limit: number; now?: number }): Promise<StoredMessage[]>;

  emojis(workspace: string, viewer: string, admin: boolean): Promise<StoredEmoji[]>;
  emoji(workspace: string, name: string): Promise<StoredEmoji | undefined>;
  addEmoji(workspace: string, emoji: StoredEmoji): Promise<boolean>;
  reviewEmoji(workspace: string, id: string, action: "approve" | "reject" | "remove"): Promise<StoredEmoji | undefined>;
  reactions(workspace: string, messages: string[]): Promise<StoredReaction[]>;
  reactionByEvent(workspace: string, eventId: string): Promise<StoredReaction | undefined>;
  putReaction(entry: StoredReaction): Promise<void>;
  removeReaction(workspace: string, eventId: string): Promise<void>;

  /**
   * Holds back what marks a message as a mention for these people, the mention count and the Mentions view, until the
   * organization's delay has ended (MN1; the owner, 2026-12-10). The message itself is unread for them at once.
   */
  holdMentionMarks(workspace: string, conversation: string, message: string, users: string[], at: number): Promise<void>;
  /** Shows the message as a mention for one person from now on; answers whether it was held back for them. */
  liftMentionMark(workspace: string, message: string, user: string): Promise<boolean>;
  /** Whether what marks the message as a mention for this person is still held back. */
  mentionMarkHeld(workspace: string, message: string, user: string): Promise<boolean>;
  /** Insert new alerts for people who have not paused them and return those alerts in input order. */
  addNotifications(workspace: string, entries: StoredNotification[]): Promise<StoredNotification[]>;
  putNotification(entry: StoredNotification): Promise<void>;
  notification(workspace: string, id: string): Promise<StoredNotification | undefined>;
  notifications(workspace: string, user: string, query: { before?: number; limit: number }): Promise<StoredNotification[]>;
  /** Marks read a person's notifications of a conversation's timeline or thread up to a position. */
  readNotifications(workspace: string, user: string, conversation: string, thread: string, upTo: number, at: number): Promise<void>;

  pausedUntil(workspace: string, user: string): Promise<number | undefined>;
  putPause(workspace: string, user: string, until: number | undefined): Promise<void>;

  /** How far the provider's events have been read for an organization. */
  stream(workspace: string): Promise<string | undefined>;
  putStream(workspace: string, since: string, at: number): Promise<void>;


  /**
   * Messages in the organization's order after a position, of every conversation or of one: what the content index
   * reads when it starts and when a conversation goes. Removed messages and notices are included; the reader decides.
   */
  messagesAfter(workspace: string, position: number, limit: number, conversation?: string): Promise<StoredMessage[]>;
  /** Messages of direct and group conversations, or of spaces, written before a time: what retention removes. */
  expired(workspace: string, kinds: ConversationKind[], before: number, limit: number, afterPosition?: number): Promise<StoredMessage[]>;
  /** Chat invitations for a user when `chat.autoAcceptInvitations` is off (CHT-BP-004). */
  invitationsForUser(workspace: string, user: string, state?: ChatInvitationState): Promise<StoredChatInvitation[]>;
  /** Chat invitations for a conversation (CHT-BP-004). */
  invitationsForConversation(workspace: string, conversation: string, state?: ChatInvitationState): Promise<StoredChatInvitation[]>;
  invitation(workspace: string, id: string): Promise<StoredChatInvitation | undefined>;
  putInvitation(entry: StoredChatInvitation): Promise<void>;
  stats(workspace: string): Promise<{ conversations: number; messages: number }>;

  /** Built-in stateless Chat provider store (SQLite + PostgreSQL). */
  nextProviderSeq(workspace: string): Promise<number>;
  /** Inside the organization's transaction, assign a sequence once or return the previous send. */
  /** Standalone provider append. Concurrent retries return the original committed event. */
  orderedProviderMessage?: ChatRepository["appendProviderMessage"];
  appendProviderMessage(entry: Omit<StoredProviderEvent, "seq" | "type"> & { txKey: string }): Promise<StoredProviderEvent>;
  latestProviderSeq(workspace: string): Promise<number>;
  providerSearchHeads(): Promise<{ workspace: string; seq: number }[]>;
  providerSearchChanges(workspace: string, after: number, limit: number): Promise<{
    room: string; eventId: string; seq: number; searchText?: string; remove?: string;
  }[]>;
  providerEvent(workspace: string, eventId: string): Promise<StoredProviderEvent | undefined>;
  providerEventByTx(workspace: string, txKey: string): Promise<StoredProviderEvent | undefined>;
  putProviderEvent(entry: StoredProviderEvent): Promise<void>;
  redactProviderEvent(workspace: string, room: string, eventId: string, at: number): Promise<void>;
  providerPreviews(workspace: string, events: ReadonlyMap<string, string>): Promise<StoredProviderEvent[]>;
  providerEventsByIds(workspace: string, room: string | string[], eventIds: string[]): Promise<StoredProviderEvent[]>;
  providerEdits(workspace: string, room: string, target: string): Promise<string[]>;
  providerEventsAfter(workspace: string, afterSeq: number, limit: number): Promise<StoredProviderEvent[]>;
  searchProviderEvents(workspace: string, rooms: string[], tokens: string[], beforeSeq: number | undefined, limit: number): Promise<{ room: string; eventId: string; seq: number }[]>;
  putProviderMedia(entry: StoredProviderMedia): Promise<void>;
  providerMedia(workspace: string, id: string): Promise<StoredProviderMedia | undefined>;

  /** Lifecycle, conversation controls, type-filtered search and ephemeral helpers (CL1; migration 800). */
  setHidden(workspace: string, conversation: string, user: string, through: number | null, at: number): Promise<void>;
  setBlockedPeer(workspace: string, conversation: string, user: string, peer: string | null, at: number): Promise<void>;
  directBlocks(workspace: string, user: string): Promise<{ user: string; peer: string }[]>;
  setPin(workspace: string, conversation: string, user: string, pinnedAt: number | null, at: number): Promise<void>;
  clearHistory(workspace: string, conversation: string, user: string, position: number, at: number): Promise<number>;
  dueForExpiry(workspace: string, now: number, limit: number): Promise<StoredMessage[]>;
  triggerEphemeralRead(workspace: string, conversation: string, messageIds: string[], now: number, readSeconds: number): Promise<{ id: string; expiresAt: number; readTriggeredAt: number }[]>;
  updateEphemeralTimer(workspace: string, conversation: string, config: StoredEphemeralConfig, at: number): Promise<void>;
  endEphemeral(workspace: string, conversation: string, endedBy: string, endedAt: number): Promise<void>;
  searchByType(workspace: string, filter: { conversations: string[]; floors: Record<string, number>; type: SearchMessageType; sender?: string; after?: number; before?: number; beforePosition?: number; now: number; limit: number }): Promise<StoredMessage[]>;
  unclassifiedMessages(workspace: string, limit: number): Promise<StoredMessage[]>;
  setMessageClassifications(workspace: string, updates: { id: string; hasImage: boolean; hasVideo: boolean; hasLink: boolean; hasFile: boolean; classifiedAt: number }[]): Promise<void>;

  /** Per-organization outside link preview cache and blob reference counting (migration 776; CHAT-131 to CHAT-133). */
  linkPreviewCache(workspace: string, urlHash: string): Promise<StoredLinkPreviewCache | undefined>;
  putLinkPreviewCache(entry: StoredLinkPreviewCache): Promise<void>;
  deleteLinkPreviewCacheByImage(workspace: string, imageKey: string): Promise<void>;
  linkPreviewImageReferences(workspace: string, imageKey: string): Promise<number>;

  /** Personal custom sidebar sections and conversation assignments (migration 828). */
  sections(workspace: string, user: string): Promise<StoredChatSection[]>;
  section(workspace: string, user: string, id: string): Promise<StoredChatSection | undefined>;
  putSection(entry: StoredChatSection): Promise<void>;
  deleteSection(workspace: string, user: string, id: string): Promise<boolean>;
  reorderSections(workspace: string, user: string, orderedIds: string[], changedAt: number): Promise<void>;
  sectionItems(workspace: string, user: string): Promise<StoredChatSectionItem[]>;
  setSectionItem(workspace: string, user: string, conversation: string, section: string | null, assignedAt: number): Promise<void>;
}

/** The database layer answers it, and the server entry binds it. */
export const CHAT_REPOSITORY = token<ChatRepository>("chat.repository", "where Chat keeps its conversations, members and the index of messages");
