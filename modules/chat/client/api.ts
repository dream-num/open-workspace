import type {
  ChatEmoji, ChatEmojiList, MessageClip, ThreadFilters, ThreadListInput,
  CatchUp, ChatInvitationView, ChatPolicyView, ChatSectionView, ConversationSummary, DigestDelivery, DigestFrequency, DigestView, EphemeralPolicy,
  ExternalPolicy, FaqEntry, FileSharingPolicy, FlagView, HistoryDefault, HistoryToggleRole, InactiveMemberView, MessageTakeBackMode, PinView,
  RemoveMessageResult, RetentionSweepResult, SearchMessageType, SharedRole, SpaceTodoBoardItem, SpaceTodoBoardView, ThirdPartyAppsPolicy,
} from "@open-workspace/chat-contracts";
import type { SpaceAgentActRule, SpaceAgentContact, SpaceAgentDuty, SpaceAgentMode, SpaceAgentOffers, SpaceAgentView, SpaceAgentWelcome } from "@open-workspace/core/space-agent";
import type { RoleSkillSummary } from "@open-workspace/core/skills";
import type { SpaceMeetingActionItem, SpaceMeetingView } from "@open-workspace/core/space-meeting";
import type { Recipient } from "@open-workspace/core/recipient";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import type { ChatPollView, ChatSurveyView, SpaceStandupConfigView, SpaceStandupRoundView, StandupAnswerEntry } from "@open-workspace/core/space-async";
import type {
  ChatMessage, ChatNotification, ChatPerson, ConversationKind, ConversationRole, ConversationView, ForwardInput, ForwardPreview, ForwardReceipt, ForwardSend, FileCard, HistoryGrant, MeetingCard, Mention, NotifyLevel, OutsideLinkPreview, SpaceSettings, StarredMessageView,
} from "@open-workspace/chat-contracts";
import type { SendingRole } from "@open-workspace/core/file-sending";
import type { ResolvedCard, StoredResourceLink } from "@open-workspace/core/resource-links";
import type { KnowledgeAnswer, KnowledgeAnswerInput, KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import type { PlaceMemoryCategory, PlaceMemoryEntry } from "@open-workspace/core/place-memory";
import { mentionTaskCapabilities } from "@open-workspace/core/mention";
import type { MentionTaskAnswer, MentionTaskView } from "@open-workspace/core/mention-task";
import type { AutomaticTranslation, TranslatedMessage, TranslatedMessages, TranslationStatus } from "@open-workspace/core/translation";
import { callCapability, capabilityAvailability, CapabilityRefusal } from "@open-workspace/client-core/capabilities";
import type { AgentFace } from "@open-workspace/core/agent-face";

/*
 * Chat's capabilities as the page calls them: the same ones programs call over HTTP and MCP (AGENTS.md). Each answers
 * with its output or throws a `CapabilityRefusal` with its code and reason.
 */

export interface Page { timelineRevision?: string; windowToken?: string; reuse?: number[]; messages: ChatMessage[]; older: boolean; newer: boolean; root?: ChatMessage; firstPosition: number }
export interface Located { conversation: "ok" | "unavailable"; thread: "ok" | "removed" | "missing" | "none" | "unknown"; message: "ok" | "removed" | "missing" | "none" | "unknown"; reason?: string }

export interface Member extends ChatPerson { role: ConversationRole; addedAt: number; history: HistoryGrant }
export interface FileCheck { conversation: string; external: boolean; files: { file: FileCard; cannotOpen: ChatPerson[]; canShare: boolean; grantable?: SendingRole[] }[] }
/** A recording ready to be sent as a voice message: its bytes in base64, and what a player draws of it. */
export interface VoiceDraft { quote?: string; audio: string; mediaType: string; seconds: number; waveform: number[]; language?: string }
export interface Draft { quote?: string; text: string; mentions?: Mention[]; everyone?: boolean; files?: string[]; links?: StoredResourceLink[]; meeting?: MeetingCard; linkPreview?: OutsideLinkPreview | null; thread?: string; id?: string; clip?: MessageClip }

const capability = (id: string) => id;

/** A space's agent as chat.agent.get answers it, and the agents a manager who may appoint is offered (CA1). */
export interface SpaceAgentRead { agent?: SpaceAgentView; offers?: SpaceAgentOffers; availableSkills?: RoleSkillSummary[] }
export interface SpaceAgentSettings {
  displayName?: string;
  face?: import("@open-workspace/core/agent-face").AgentFace;
  duties?: SpaceAgentDuty[];
  sources?: { type: string; id: string }[];
  tone?: string;
  skill?: string;
  instructions?: string;
  contacts?: SpaceAgentContact[];
  rules?: string[];
  welcome?: SpaceAgentWelcome;
  relatedSpaces?: { conversation: string; topic: string }[];
  admitGroups?: string[];
  actRules?: SpaceAgentActRule[];
}

/** An organization agent the caller may ask in one of its spaces, as chat.agent.home answers it. */
export interface AgentHomeSpace { conversation: string; space: string; address: string; name: string; face: AgentFace }

export async function openRecipient(recipient: Recipient) {
  if (recipient.unavailable) return;
  if (recipient.kind === "me") return (await chatApi.self()).id;
  if (recipient.kind === "member" && recipient.id) return (await chatApi.create({ kind: "direct", people: [recipient.id] })).id;
  if (recipient.kind === "conversation") return recipient.id;
}

export const chatApi = {
  /** The organization agents the caller may ask, one entry per agent and space (the drawer's Agents section). */
  agentHome: () => callCapability<{ spaces: AgentHomeSpace[] }>("chat.agent.home"),
  /** The space's agent (CA1): which, whose, its mode, duties and sources, as this reader may see them. */
  spaceAgent: (conversation: string) => callCapability<SpaceAgentRead>("chat.agent.get", { conversation }),
  appointAgent: (conversation: string, input: SpaceAgentSettings & { agent?: string }) => callCapability<{ agent: SpaceAgentView }>("chat.agent.appoint", { conversation, ...input }),
  updateAgent: (conversation: string, revision: number, input: SpaceAgentSettings) => callCapability<{ agent: SpaceAgentView }>("chat.agent.update", { conversation, revision, ...input }),
  agentMode: (conversation: string, mode: SpaceAgentMode) => callCapability<{ agent: SpaceAgentView }>("chat.agent.mode.set", { conversation, mode }),
  stopAgent: (conversation: string) => callCapability("chat.agent.stop", { conversation }),
  /** A thread taken as done (AGH-242), the space's frequent questions (AGH-214) and what a member says of an answer (AGH-215). */
  resolveThread: (conversation: string, thread: string) => callCapability<{ resolved: { at: number; by: string } }>("chat.thread.resolve", { conversation, thread }),
  faqs: (conversation: string) => callCapability<{ entries: FaqEntry[] }>("chat.faq.list", { conversation }),
  changeFaq: (conversation: string, faq: string, version: number, action: "accept" | "edit" | "remove", change: { question?: string; answer?: string } = {}) =>
    callCapability<{ entry?: FaqEntry }>("chat.faq.update", { conversation, faq, version, action, ...change }),
  /** Shared space memory (AX3; AGH-015): strictly separate from any person's personal memory. */
  spaceMemories: (conversation: string) => callCapability<{ entries: PlaceMemoryEntry[] }>("copilot.place.memory.list", { placeKind: "space", placeId: conversation }),
  addSpaceMemory: (conversation: string, text: string, category: PlaceMemoryCategory = "note") =>
    callCapability<PlaceMemoryEntry>("copilot.place.memory.add", { placeKind: "space", placeId: conversation, text, category }),
  updateSpaceMemory: (conversation: string, id: string, expectedVersion: number, change: { text?: string; category?: PlaceMemoryCategory }) =>
    callCapability<PlaceMemoryEntry>("copilot.place.memory.update", { placeKind: "space", placeId: conversation, id, expectedVersion, ...change }),
  forgetSpaceMemory: (conversation: string, id: string) =>
    callCapability<{ removed: boolean }>("copilot.place.memory.forget", { placeKind: "space", placeId: conversation, id }),
  clearSpaceMemory: (conversation: string) =>
    callCapability<{ removed: number }>("copilot.place.memory.clear", { placeKind: "space", placeId: conversation }),
  answerFeedback: (conversation: string, message: string, verdict: "helpful" | "wrong" | "corrected") =>
    callCapability<{ message: string; disputed?: true; mine?: string }>("chat.agent.feedback", { conversation, message, verdict }),
  sharedSources: (conversation: string, address: string, question: string) =>
    callCapability<KnowledgeSearchPage>("chat.agent.sources", { conversation, address, question, limit: 8 }),
  askInSpace: (conversation: string, address: string, question: string, evidence?: KnowledgeAnswerInput["evidence"]) =>
    callCapability<KnowledgeAnswer>("chat.agent.ask", { conversation, address, question, ...(evidence ? { evidence, ranking: "keyword" } : {}) }),
  previewForward: (input: ForwardInput) => callCapability<ForwardPreview>("chat.forward.preview", input),
  forward: (input: ForwardSend) => callCapability<ForwardReceipt>("chat.message.forward", input),
  /** Whether a translator is offered, and the person's automatic translation (A5; CAT-46). Absent where translation is not installed. */
  translation: (conversation?: string) => callCapability<TranslationStatus>("translation.status.get", conversation ? { conversation } : {}),
  translate: (conversation: string, message: string, to: string) =>
    callCapability<TranslatedMessage>("translation.message.translate", { conversation, message, to }),
  /** The messages a page shows, for a reader who turned automatic translation on (CHAT-016). */
  translateShown: (conversation: string, messages: string[], to: string) =>
    callCapability<TranslatedMessages>("translation.message.translate", { conversation, messages, to }),
  setAutomatic: (value: boolean | null, expectedVersion: number) =>
    callCapability<AutomaticTranslation>("translation.automatic.set", { value, expectedVersion }),
  status: () => callCapability<{ configured: boolean; ready: boolean; reason?: string; notificationPauseMinutes?: number[]; ephemeral?: EphemeralPolicy; hasMailbox?: boolean; hasTasks?: boolean; quickReactions?: string[] }>("chat.status.get"),
  async conversationIds() {
    try {
      const ids = await callCapability<string[]>("chat.conversation.list", { idsOnly: true });
      return ids.every(id => typeof id === "string") ? ids : undefined;
    } catch (failure) {
      // A cluster can still route to an API from before idsOnly during an upgrade.
      if (failure instanceof CapabilityRefusal && failure.code === "invalid_input") return;
      throw failure;
    }
  },
  activity: (ids: string[]) => callCapability<import("./conversation-refresh").Activity[]>("chat.conversation.list", { ids, activityOnly: true }),
  conversations: (filter: { kind?: ConversationKind; unread?: boolean; starred?: boolean; ids?: string[]; limit?: number } = {}) => callCapability<ConversationView[]>("chat.conversation.list", filter),
  conversation: (conversation: string, options: { checkTimeline?: boolean; omitPreview?: boolean } = {}, signal?: AbortSignal) =>
    callCapability<ConversationView>("chat.conversation.get", { conversation, ...options }, { signal }),
  findDirect: (user: string) => callCapability<{ conversation?: string }>("chat.direct.find", { user }),
  /** The caller's conversation with themselves, made the first time it is opened (BRG-012). */
  self: () => callCapability<ConversationView>("chat.conversation.self"),
  /** Distinct 1:1 ephemeral plain-text conversations (CHAT-158 to CHAT-160). */
  createEphemeral: (input: { person: string; readSeconds?: number; unreadSeconds?: number }) =>
    callCapability<ConversationView>("chat.ephemeral.create", input),
  setEphemeralTimer: (conversation: string, readSeconds: number, unreadSeconds: number) =>
    callCapability<ConversationView>("chat.ephemeral.timer.set", { conversation, readSeconds, unreadSeconds }),
  displayEphemeral: (conversation: string, messages: string[]) =>
    callCapability<{ updated: { id: string; expiresAt: number; readTriggeredAt: number }[] }>("chat.ephemeral.display", { conversation, messages }),
  endEphemeral: (conversation: string) =>
    callCapability<{ conversation: string; endedAt: number; endedBy: string }>("chat.ephemeral.end", { conversation }),
  create: (input: { kind: ConversationKind; people: string[]; name?: string; description?: string; allowsGuests?: boolean; allowExternal?: boolean; discoverable?: boolean; historyEnabled?: boolean }) =>
    callCapability<ConversationView>("chat.conversation.create", input),
  setHistory: (conversation: string, historyEnabled: boolean) =>
    callCapability<ConversationView>("chat.conversation.history.set", { conversation, historyEnabled }),
  invitations: () => callCapability<ChatInvitationView[]>("chat.invitation.list", {}),
  respondInvitation: (invitation: string, accept: boolean) =>
    callCapability<{ invitation: string; conversation: string; accepted: boolean }>("chat.invitation.respond", { invitation, accept }),
  sections: () => callCapability<ChatSectionView[]>("chat.section.list", {}),
  createSection: (name: string) => callCapability<ChatSectionView>("chat.section.create", { name }),
  updateSection: (section: string, change: { name?: string; collapsed?: boolean }) =>
    callCapability<ChatSectionView>("chat.section.update", { section, ...change }),
  deleteSection: (section: string) => callCapability<{ section: string; deleted: boolean }>("chat.section.delete", { section }),
  reorderSections: (sections: string[]) => callCapability<ChatSectionView[]>("chat.section.reorder", { sections }),
  assignSection: (conversation: string, section: string | null) =>
    callCapability<{ conversation: string; section: string | null }>("chat.section.assign", { conversation, section }),
  emojis: () => callCapability<ChatEmojiList>("chat.emoji.list", {}),
  uploadEmoji: (name: string, content: string) => callCapability<ChatEmoji>("chat.emoji.upload", { name, content }),
  reviewEmoji: (id: string, action: "approve" | "reject" | "remove") => callCapability("chat.admin.emoji.review", { id, action }),
  policy: () => callCapability<ChatPolicyView>("chat.policy.get", {}),
  updatePolicy: (input: Partial<{
    historyDefault: HistoryDefault;
    historyDefaultLocked: boolean;
    historyToggleAllowedBy: HistoryToggleRole;
    historyOffExpiryHours: number;
    messageExpiryDays: number;
    emojiUploads: boolean;
    emojiReview: boolean;
    autoAcceptInvitations: boolean;
    externalMessaging: ExternalPolicy;
    externalSpaces: ExternalPolicy;
    fileSharing: FileSharingPolicy;
    externalFileSharing: boolean;
    thirdPartyApps: ThirdPartyAppsPolicy;
    thirdPartyAppsAllowlist: string[];
    messageTakeBack: MessageTakeBackMode;
    recallWindowMinutes: number;
    recallReedit: boolean;
    recallReeditMinutes: number;
    messageEditEnabled: boolean;
    messageEditWindowMinutes: number;
    messageDeleteEnabled: boolean;
    messageDeleteWindowMinutes: number;
    ephemeral: Partial<EphemeralPolicy>;
    linkCardsWorkspace: boolean;
    readReceipts: ChatPolicyView["readReceipts"];
    outsideLinkPreviews: boolean;
    outsideLinkPreviewsWithGuests: boolean;
    linkPreviewBlockedDomains: string[];
    linkPreviewAllowedDomains: string[];
    linkPreviewCacheMinutes: number;
  }>) => callCapability<ChatPolicyView>("chat.policy.update", input),
  retentionSweep: (dryRun = false) => callCapability<RetentionSweepResult>("chat.retention.sweep", { dryRun }),
  summarize: (conversation: string, options: { thread?: string; limit?: number; includeFiles?: boolean } = {}) =>
    callCapability<ConversationSummary>("chat.summary.create", { conversation, ...options }),
  summaryAvailability: () => chatApi.availabilityOf(capability("chat.summary.create")),
  update: (input: { conversation: string; name?: string; description?: string; settings?: Partial<SpaceSettings>; discoverable?: boolean; allowsGuests?: boolean; space?: boolean }) =>
    callCapability<ConversationView>("chat.conversation.update", input),
  setAvatar: (conversation: string, content: string) =>
    callCapability<ConversationView>("chat.conversation.avatar.set", { conversation, content }),
  clearAvatar: (conversation: string) =>
    callCapability<ConversationView>("chat.conversation.avatar.clear", { conversation }),
  remove: (conversation: string) => callCapability("chat.conversation.delete", { conversation }),
  browse: () => callCapability<{ id: string; name: string; description?: string; avatarUrl?: string; avatarPeople?: ChatPerson[]; joined: boolean; joinApproval?: boolean; memberCount: number }[]>("chat.conversation.browse"),
  join: (conversation: string) => callCapability<ConversationView>("chat.conversation.join", { conversation }),
  requestJoin: (conversation: string, message?: string) => callCapability<{ admitted: boolean; request?: WorkspaceRequest }>("chat.join.request", { conversation, ...(message ? { message } : {}) }),
  pins: (conversation: string) => callCapability<{ pins: PinView[] }>("chat.pin.list", { conversation }),
  pin: (conversation: string, message: string, note?: string) => callCapability<{ pin: PinView }>("chat.message.pin", { conversation, message, ...(note ? { note } : {}) }),
  unpin: (conversation: string, message: string) => callCapability<{ conversation: string; message: string; pinned: boolean }>("chat.message.unpin", { conversation, message }),
  flags: (conversation: string) => callCapability<{ flags: FlagView[] }>("chat.flag.list", { conversation }),
  resolveFlag: (conversation: string, flag: string, action: "acknowledge" | "dismiss") => callCapability<{ flag: FlagView }>("chat.flag.resolve", { conversation, flag, action }),
  inactive: (conversation: string) => callCapability<{ thresholdDays: number; proposals: InactiveMemberView[] }>("chat.inactive.list", { conversation }),
  scanInactive: (conversation: string) => callCapability<{ thresholdDays: number; proposed: number; proposals: InactiveMemberView[] }>("chat.inactive.scan", { conversation }),
  decideInactive: (conversation: string, proposal: string, decision: "remove" | "dismiss") => callCapability("chat.inactive.decide", { conversation, proposal, decision }),
  pendingRequests: () => callCapability<WorkspaceRequest[]>("workspace.request.list", { role: "decider", states: ["waiting"], limit: 50 }),
  decideRequest: (id: string, decision: "approve" | "decline", reason?: string) => callCapability<WorkspaceRequest>("workspace.request.decide", { id, decision, ...(reason ? { reason } : {}) }),
  leave: (conversation: string) => callCapability("chat.conversation.leave", { conversation }),
  clearHistory: (conversation: string) => callCapability<{ conversation: string; clearedBeforePosition: number }>("chat.conversation.clear", { conversation }),
  members: (conversation: string) => callCapability<Member[]>("chat.member.list", { conversation }),
  addMembers: (conversation: string, people: string[], history?: HistoryGrant) => callCapability("chat.member.add", { conversation, people, ...(history ? { history } : {}) }),
  removeMember: (conversation: string, user: string) => callCapability("chat.member.remove", { conversation, user }),
  setRole: (conversation: string, user: string, role: ConversationRole) => callCapability("chat.member.update", { conversation, user, role }),
  /** Starts a call from the conversation, or answers the one that runs there; the card is posted by the server. */
  startCall: (conversation: string, huddle = false) => callCapability<{ call: { id: string }; message: string }>("chat.call.start", { conversation, ...(huddle && { huddle }) }),
  createMeeting: (message: string) => callCapability<{ meeting: { code: string; link: string } }>("meet.meeting.create", {}, { idempotencyKey: `meeting-${message}` }),
  receipts: (conversation: string, messages: string[], options: { after?: string; summary?: boolean } = {}) =>
    callCapability<{ readers: Pick<ChatPerson, "id" | "name" | "picture">[]; next?: string; seen: string[]; disabled: boolean; counts?: { message: string; count: number }[] }>(
      "chat.receipt.list", { conversation, messages, ...options }),
  preference: (input: { conversation?: string; starred?: boolean; pinned?: boolean; muted?: boolean; notify?: NotifyLevel; conversationPausedUntil?: number | null; pausedUntil?: number | null; readReceipts?: boolean; outsideLinkPreviews?: boolean; quickReactions?: string[] }) =>
    callCapability<{ pausedUntil: number | null; readReceipts: boolean; receiptPolicy: ChatPolicyView["readReceipts"]; outsideLinkPreviews?: boolean; quickReactions?: string[] }>("chat.preference.update", input),
  previewLink: (url: string, conversation?: string) =>
    callCapability<{ preview: OutsideLinkPreview | null }>("chat.link.preview", { url, ...(conversation ? { conversation } : {}) }),
  messages: (input: { conversation: string; thread?: string; before?: number; after?: number; around?: string; limit?: number; deferCards?: boolean; windowToken?: string }, signal?: AbortSignal) =>
    callCapability<Page>("chat.message.list", input, { signal }),
  messageCards: (conversation: string, messages: string[], signal: AbortSignal) =>
    callCapability<Pick<ChatMessage, "id" | "files" | "links">[]>("chat.message.cards", { conversation, messages }, { signal }),
  message: (conversation: string, message: string) => callCapability<ChatMessage>("chat.message.get", { conversation, message }),
  locate: (input: { conversation: string; thread?: string; message?: string }) => callCapability<Located>("chat.message.locate", input),
  search: (input: ThreadFilters & { groupBy?: "thread"; limit?: number; query?: string; type?: SearchMessageType; conversation?: string; sender?: string; after?: number; before?: number; cursor?: string }) =>
    callCapability<{ results: ChatMessage[]; cursor?: string }>("chat.message.search", input),
  send: (conversation: string, draft: Draft, expectedWorkspace: string, expectedUser: string) =>
    callCapability<ChatMessage>("chat.message.send", { conversation, ...draft, expectedWorkspace, expectedUser }),
  sendVoice: (conversation: string, clip: VoiceDraft & { thread?: string; id: string }) => callCapability<ChatMessage>("chat.voice.send", { conversation, ...clip }),
  voice: (conversation: string, message: string) => callCapability<{ audio: string; mediaType: string; size: number; seconds: number }>("chat.voice.get", { conversation, message }),
  edit: (conversation: string, message: string, text: string, mentions: Mention[], everyone: boolean, links?: StoredResourceLink[], linkPreview?: OutsideLinkPreview | null) =>
    callCapability<ChatMessage>("chat.message.edit", { conversation, message, text, mentions, everyone, ...(links !== undefined ? { links } : {}), ...(linkPreview !== undefined ? { linkPreview } : {}) }),
  removeMessage: (conversation: string, message: string) => callCapability<RemoveMessageResult>("chat.message.remove", { conversation, message }),
  react: (conversation: string, message: string, emoji: string, on: boolean) =>
    on ? callCapability<ChatMessage>("chat.reaction.add", { conversation, message, emoji }) : callCapability<ChatMessage>("chat.reaction.remove", { conversation, message, emoji }),
  markUnread: (conversation: string, message: string, thread?: string) =>
    callCapability<{ conversation: string; thread: string | null; position: number; moved: boolean }>("chat.unread.mark", { conversation, message, ...(thread ? { thread } : {}) }),
  starMessage: (conversation: string, message: string) =>
    callCapability<{ conversation: string; message: string; starred: boolean; starredAt: number }>("chat.message.star", { conversation, message }),
  unstarMessage: (conversation: string, message: string) =>
    callCapability<{ conversation: string; message: string; starred: boolean }>("chat.message.unstar", { conversation, message }),
  starredMessages: (input: { limit?: number; cursor?: string } = {}) =>
    callCapability<{ messages: StarredMessageView[]; cursor?: string }>("chat.starred.list", input),
  toInbox: (conversation: string, message: string) =>
    callCapability<{ conversation: string; message: string; delivered: boolean; mailId?: string }>("chat.message.to.inbox", { conversation, message }),
  toTask: (conversation: string, message: string) =>
    callCapability<{ conversation: string; message: string; task: { id: string; list: string; title: string } }>("chat.message.to.task", { conversation, message }),
  task: (id: string) => callCapability<MentionTaskView>(mentionTaskCapabilities.get, { id }),
  answerTask: (reply: MentionTaskAnswer) => callCapability(mentionTaskCapabilities.answer, reply),
  cancelTask: (id: string) => callCapability(mentionTaskCapabilities.cancel, { id }),
  modelAvailability: () => capabilityAvailability(capability("copilot.run.start")),
  availabilityOf: capabilityAvailability,
  /** A private catch-up on the caller's unread messages in a space whose agent makes summaries (CA5). */
  catchUp: (conversation: string) => callCapability<CatchUp>("chat.agent.catchup", { conversation }),
  catchUpAvailability: () => chatApi.availabilityOf(capability("chat.agent.catchup")),
  /** The space's digest, whether the caller asked for it in private, and their own (CA5). */
  digest: (conversation: string) => callCapability<DigestView>("chat.digest.get", { conversation }),
  setDigest: (conversation: string, input: { frequency: DigestFrequency | "off"; delivery?: DigestDelivery }) => callCapability<DigestView>("chat.digest.set", { conversation, ...input }),
  subscribeDigest: (conversation: string, subscribed: boolean) => callCapability<DigestView>("chat.digest.subscribe", { conversation, subscribed }),
  /** Arranging meetings from a space (CA6): propose common slots, vote, confirm, and post minutes back. */
  proposeMeeting: (conversation: string, input: { thread?: string; title?: string; durationMinutes?: number; people?: string[]; from?: string; to?: string; agenda?: string }) =>
    callCapability<{ meeting: SpaceMeetingView; message: string }>("chat.meeting.propose", { conversation, ...input }),
  voteMeeting: (conversation: string, meeting: string, slot: number, vote = true) =>
    callCapability<{ meeting: SpaceMeetingView }>("chat.meeting.vote", { conversation, meeting, slot, vote }),
  confirmMeeting: (conversation: string, meeting: string, slot: number, input: { title?: string; agenda?: string; appointHostAgent?: boolean; minutesShare?: SharedRole; reviewMinutesFirst?: boolean } = {}) =>
    callCapability<{ meeting: SpaceMeetingView }>("chat.meeting.confirm", { conversation, meeting, slot, ...input }),
  getMeeting: (conversation: string, meeting: string) =>
    callCapability<{ meeting: SpaceMeetingView }>("chat.meeting.get", { conversation, meeting }),
  listMeetings: (conversation: string, thread?: string) =>
    callCapability<{ meetings: SpaceMeetingView[] }>("chat.meeting.list", { conversation, ...(thread ? { thread } : {}) }),
  postMeetingMinutes: (conversation: string, meeting: string, input: { file?: string; summary?: string; decisions?: string[]; actionItems?: SpaceMeetingActionItem[]; share?: SharedRole }) =>
    callCapability<{ meeting: SpaceMeetingView; message: string; file?: string }>("chat.meeting.minutes.post", { conversation, meeting, ...input }),
  /** Asynchronous work in Chat (CA7; AGH-260 to AGH-262): polls, anonymous surveys, and daily stand-ups. */
  createPoll: (conversation: string, input: { thread?: string; question: string; options: string[]; multiple?: boolean; anonymous?: boolean; closesAt?: string; closeInMinutes?: number }) =>
    callCapability<{ poll: ChatPollView; message: string }>("chat.poll.create", { conversation, ...input }),
  votePoll: (conversation: string, poll: string, options: number[]) =>
    callCapability<{ poll: ChatPollView }>("chat.poll.vote", { conversation, poll, options }),
  closePoll: (conversation: string, poll: string) =>
    callCapability<{ poll: ChatPollView; resultMessage?: string }>("chat.poll.close", { conversation, poll }),
  getPoll: (conversation: string, poll: string) =>
    callCapability<{ poll: ChatPollView }>("chat.poll.get", { conversation, poll }),
  listPolls: (conversation: string, state?: "open" | "closed") =>
    callCapability<{ polls: ChatPollView[] }>("chat.poll.list", { conversation, ...(state ? { state } : {}) }),
  remindPoll: (conversation: string, poll: string) =>
    callCapability<{ reminded: string[]; pendingCount: number; message?: string }>("chat.poll.remind", { conversation, poll }),
  createSurvey: (conversation: string, input: {
    thread?: string; title: string; description?: string; anonymous?: boolean;
    questions: { id?: string; prompt: string; kind: "choice" | "text"; options?: string[]; multiple?: boolean; required?: boolean }[];
    closesAt?: string; closeInMinutes?: number;
  }) => callCapability<{ survey: ChatSurveyView; message: string }>("chat.survey.create", { conversation, ...input }),
  answerSurvey: (conversation: string, survey: string, answers: { questionId: string; choiceIndices?: number[]; text?: string }[]) =>
    callCapability<{ survey: ChatSurveyView }>("chat.survey.answer", { conversation, survey, answers }),
  closeSurvey: (conversation: string, survey: string) =>
    callCapability<{ survey: ChatSurveyView; resultMessage?: string }>("chat.survey.close", { conversation, survey }),
  getSurvey: (conversation: string, survey: string) =>
    callCapability<{ survey: ChatSurveyView }>("chat.survey.get", { conversation, survey }),
  listSurveys: (conversation: string, state?: "open" | "closed") =>
    callCapability<{ surveys: ChatSurveyView[] }>("chat.survey.list", { conversation, ...(state ? { state } : {}) }),
  setStandup: (conversation: string, input: {
    enabled: boolean; time?: string; cutoffMinutes?: number; remindAfterMinutes?: number;
    questions?: string[]; participants?: string[]; businessCalendar?: string; timeZone?: string;
  }) => callCapability<{ standup: SpaceStandupConfigView }>("chat.standup.set", { conversation, ...input }),
  getStandup: (conversation: string) =>
    callCapability<{ standup?: SpaceStandupConfigView; activeRound?: SpaceStandupRoundView; recentRounds: SpaceStandupRoundView[] }>("chat.standup.get", { conversation }),
  submitStandup: (conversation: string, input: { round?: string; answers: StandupAnswerEntry[]; blockers?: string }) =>
    callCapability<{ round: SpaceStandupRoundView }>("chat.standup.submit", { conversation, ...input }),
  runStandup: (conversation: string, date?: string) =>
    callCapability<{ started: boolean; skipped?: boolean; reason?: string; round?: SpaceStandupRoundView }>("chat.standup.run", { conversation, ...(date ? { date } : {}) }),
  compileStandup: (conversation: string, round?: string) =>
    callCapability<{ round: SpaceStandupRoundView; message?: string }>("chat.standup.compile", { conversation, ...(round ? { round } : {}) }),
  digestAvailability: () => chatApi.availabilityOf(capability("chat.digest.set")),
  /** A space's shared task board, reminder preference, and direct to-do actions (CA4; AGH-230 to AGH-234). */
  spaceTodos: (conversation: string) => callCapability<SpaceTodoBoardView>("chat.todos.board", { conversation }),
  setSpaceTodoPreferences: (conversation: string, remindInPrivate: boolean) =>
    callCapability<{ conversation: string; remindInPrivate: boolean }>("chat.todos.preferences.set", { conversation, remindInPrivate }),
  createSpaceTodo: (input: { list: string; title: string; due?: string }) =>
    callCapability<SpaceTodoBoardItem>("todos.item.create", input),
  confirmTodo: (item: string, expectedVersion?: number) =>
    callCapability<SpaceTodoBoardItem>("todos.item.confirm", { item, ...(expectedVersion !== undefined ? { expectedVersion } : {}) }),
  dismissTodo: (item: string) => callCapability<SpaceTodoBoardItem>("todos.item.dismiss", { item }),
  completeTodo: (item: string) => callCapability<{ item: SpaceTodoBoardItem }>("todos.item.complete", { item }),
  decideApprovalCard: (conversation: string, message: string, decision: "approved" | "declined", comment?: string) =>
    callCapability<import("@open-workspace/chat-contracts").ChatApprovalCard>("chat.approval.card.decide", {
      conversation,
      message,
      decision,
      ...(comment ? { comment } : {}),
    }),
  reopenTodo: (item: string) => callCapability<SpaceTodoBoardItem>("todos.item.reopen", { item }),
  read: (conversation: string, thread?: string, message?: string) =>
    callCapability<{ moved: boolean }>("chat.read.mark", { conversation, ...(thread ? { thread } : {}), ...(message ? { message } : {}) }),
  unread: () => callCapability<{ conversations: number; mentions: number; threads: number }>("chat.unread.get"),
  follow: (conversation: string, thread: string, following: boolean) => callCapability("chat.thread.follow", { conversation, thread, following }),
  threads: (input: ThreadListInput) => callCapability<ChatMessage[]>("chat.thread.list", input),
  mentions: () => callCapability<ChatMessage[]>("chat.mention.list", {}),
  notifications: () => callCapability<ChatNotification[]>("chat.notification.list", {}),
  files: (conversation: string) => callCapability<{ file: FileCard; message: string; thread?: string; sender: ChatPerson; sentAt: number }[]>("chat.file.list", { conversation }),
  checkFiles: (conversation: string, files: string[]) => callCapability<FileCheck>("chat.file.check", { conversation, files }),
  grantFiles: (conversation: string, files: string[], to: "conversation" | "members", role: "viewer" | "commenter" | "editor") =>
    callCapability("chat.file.grant", { conversation, files, to, role }),
  setFileAccess: (conversation: string, file: string, role: "viewer" | "commenter" | "editor", scope: "conversation" | "members" = "conversation") =>
    callCapability<{ conversation: string; granted: { file: string; to: string }[] }>("chat.file.grant", { conversation, file, scope, role }),
  removeFileAccess: (conversation: string, file: string) =>
    callCapability<{ conversation: string; granted: { file: string; to: string }[]; removed?: { file: string; from: string }[] }>("chat.file.grant", { conversation, file, scope: "conversation", remove: true }),
  resolveLinks: (urls: string[], conversation?: string) =>
    callCapability<{ cards: ResolvedCard[] }>("chat.link.resolve", { urls, ...(conversation ? { conversation } : {}) }),
  uploadFolder: (conversation: string) => callCapability<{ folder: string }>("chat.upload.prepare", { conversation }),
};
