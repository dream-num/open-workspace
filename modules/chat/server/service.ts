import { createHash, createHmac, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import {
  imageEmojiUrl, isTaskMention, TODO_REMINDER_MESSAGE_PREFIX, VIDEO_MESSAGE_SECONDS, type MessageClip,
  CHAT_COLLAGE_MAX_MEMBERS, CHAT_SECTION_MAX_COUNT, CHAT_SECTION_MAX_NAME, CHAT_VOICE_MESSAGE_USE, chatConversationAvatarUrl, chatRoute, chosenHistory, conversationKinds, CONVERSATION, CONVERSATION_SUBJECT, DEFAULT_QUICK_REACTIONS, normalizeQuickReactions, defaultSpaceSettings, describeHistory, extractFirstOutsideUrl, INBOX, MESSAGE,
  quoteOf, validateEphemeralTimers, type MessageQuote, type AnswerKept, type AgentAnswerState, type BridgeRecallWarning, type ChatApprovalCard, type ChatAuthor, type ChatConnector, type ChatInvitationView, type ChatSectionView, type ConversationAgent, type ChatMessage, type ChatNotification, type ChatPerson, type CommonConversations, type ConversationKind, type ConversationRole, type ConversationView,
  type EphemeralConversationView, type FileCard, type HistoryGrant, type MeetingCard, type Mention, type MessageEditDeletePolicy, type MessageTakeBackMode, type Notice, type NotifyLevel, type OutsideLinkPreview, type Permission, type RecalledText, type RemovalKind, type RemoveMessageResult, type RetentionSweepResult, type SharedRole, type SpaceSettings, type StarredMessageView, type TakeBackPolicy, type ThreadListInput, type ThreadState, type TodoReminderCard,
} from "@open-workspace/chat-contracts";
import { MESSAGE_LIMIT, snippet } from "@open-workspace/chat-contracts/text";
import type { Role } from "@open-workspace/core/access";
import type { ResolvedCard, StoredResourceLink } from "@open-workspace/core/resource-links";
import type { ChatPollView, ChatSurveyView } from "@open-workspace/core/space-async";
import type { Availability } from "@open-workspace/core/capability";
import { groupSpaces } from "./group-spaces.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { administers, domainOf, type WorkspaceRole } from "@open-workspace/core/organization";
import type { DirectoryMemberState } from "@open-workspace/core/people";
import { grantedAdminPrivilege, stripAdminPrivilege, type AdminPrivilegeService } from "@open-workspace/server-core/admin-roles";
import { agentCall } from "@open-workspace/server-core/agents";
import { noteAudit } from "@open-workspace/server-core/audit";
import type { Authorization } from "@open-workspace/server-core/authorization";
import { callerOf, type Documents } from "@open-workspace/server-core/documents";
import { confirmedActOf, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ChatPostTarget } from "@open-workspace/server-core/chat-posts";
import { placesOf, type ConfigurationService } from "@open-workspace/server-core/config/service";
import type { InboxForward } from "@open-workspace/server-core/inbox-forward";
import type { SpaceTodos } from "@open-workspace/server-core/space-todos";
import type { Mentionable } from "@open-workspace/server-core/mentionable";
import { displayMentions, draftMentions, offersApps, offersGoals, personWriting, referenceNames as directoryNames } from "./mentions.ts";
import type { Events } from "@open-workspace/server-core/events";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { MemberDisplayInfo, Memberships } from "@open-workspace/server-core/memberships";
import type { RetentionPort } from "@open-workspace/server-core/retention";
import type { TrustedDomains } from "@open-workspace/server-core/trusted-domains";
import type { ServiceAccounts } from "@open-workspace/server-core/service-accounts";
import { firstFace, type AgentFace, type AgentOwnerBadge } from "@open-workspace/core/agent-face";
import type { ModelService } from "@open-workspace/server-core/models";
import type { AiDisclosurePort } from "@open-workspace/server-core/ai-disclosure";
import type { ResourceLinkResolveItem, ResourceLinks } from "@open-workspace/server-core/resource-links";
import type { StorageQuotaPort } from "@open-workspace/server-core/storage-quota";
import { createEmojiService } from "./emoji.ts";
import { createConversationAvatarStore, type ConversationAvatarStore } from "./avatar.ts";
import type { LinkPreviewService } from "./link-preview.ts";
import { cardKindFromFileKind, formatCardPreview, isDriveFileCardType, messageResourceCards, normalizeMessageLinks, resolveResourceCards } from "./resource-cards.ts";
import { mentionedPeople, readProviderRooms, type ChatProvider, type ProviderEvent, type ProviderMember, type ProviderMessage, type ProviderVoice, type RedactionDecision } from "./provider.ts";
import { meetingViewOf } from "./meetings.ts";
import { classifyMessageContent, resolveFileMeta } from "./classification.ts";
import { MAX_LIVE_MEMBERS, project, rolesBefore, systemContext, type ProjectionDeps, type Removal } from "./projection.ts";
import { originalForwardReceipts } from "./forward-origins.ts";
import { spaceReaderDelegation } from "./space-reader.ts";
import { canReadMessage, isDueForRemoval, isMessageExpired, readableFloor } from "./lifecycle.ts";
import { scopedWrite, type PreparedPost, type AnswerFeedback, type ChatRepository, type StoredChatInvitation, type StoredConversation, type StoredMember, type StoredMessage, type StoredPoll, type StoredSurvey } from "./repository.ts";
import { admitsGuests, directKey, permissionsOf, policyFor, selfKey, type GuestRules, type PolicyRules } from "./rules.ts";
import type { ChatSettings } from "./settings.ts";
import { readRecording, recordingName, type Recording, type RecordingInput } from "./voice.ts";

/*
 * The Chat service: one implementation for the page and for programs (AGENTS.md). Every call names who is asking in
 * its context, and every answer is what that person may see now: a conversation they are an active member of, what
 * was written from the first message they were given, files as Drive resolves them for them (CHAT-002, CHAT-004,
 * CHAT-040). What changes is carried to the provider first and recorded in the workspace's database after, in one
 * transaction with its events; the provider's own stream brings anything that fell between the two (projection.ts).
 */

export interface ChatDeps {
  batchReads?: boolean;
  bus?: import("@open-workspace/server-core/bus").Bus;
  emojiBlobs?: BlobStorage;
  /** How long the organization holds a mention before its person is told, in seconds; absent or 0, mentions alert at once (MN1). */
  mentionDelay?(workspace: string): Promise<number>;
  repository: ChatRepository;
  provider: ChatProvider;
  settings: ChatSettings;
  memberships?: Memberships;
  adminPrivileges?: AdminPrivilegeService;
  trustedDomains?: TrustedDomains;
  retention?: RetentionPort;
  serviceAccounts?: ServiceAccounts;
  documents?: Documents;
  authorization?: Authorization;
  events?: Events;
  registry?: CapabilityRegistry;
  /** Available only when a task handler is installed. */
  connectors?: Mentionable;
  organizationGoals?(workspace: string, conversation: string): Promise<{ id: string; name: string }[]>;
  /** Whether calls are installed, so that a conversation says whether one can be started from it. */
  calls?: boolean;
  /** Whether calls can be started for the context's organization now (the calls port's `available`): turned off, they are refused with the reason. */
  callsAvailable?(context: ExecutionContext): Promise<Availability>;
  /** The models, where they are installed: what makes a voice message's transcript (VOI-033). Without them there is none. */
  models?: ModelService;
  aiDisclosure?: AiDisclosurePort;
  resourceLinks?: ResourceLinks;
  localization?(workspace: string, user?: string): Promise<{ uiLocale: string }>;
  storageQuota?: StorageQuotaPort;
  /** Told when work that goes on after an answer fails, a transcript among it. */
  log?(error: unknown): void;
  /**
   * The agents of spaces (CA1, space-agent.ts), which is built on this service and so handed in by a holder: which
   * agent each of these conversations shows, whether one can be appointed in the organization at all, and the name
   * a mention of a space's agent is drawn with.
   */
  spaceAgents?: {
    shown(context: ExecutionContext, conversations: StoredConversation[]): Promise<Map<string, ConversationAgent>>;
    currentReader(workspace: string, conversation: string, delegation: string): Promise<boolean>;
    availability(context: ExecutionContext): Promise<false | Availability>;
    named(context: ExecutionContext, conversation: string): Promise<{ id: string; name: string } | undefined>;
    /** The names of the agents among these ids that the space has had, its agent now and the organization's after it stopped, for mentions already written. */
    mentionNames(context: ExecutionContext, conversation: string, ids: string[]): Promise<Map<string, string>>;
  };
  /** Live reminder cards attached to space agent to-do reminder messages (CA4, AGH-234). */
  todoReminders?(context: ExecutionContext, messages: readonly string[]): Promise<Map<string, TodoReminderCard>>;
  /** Live poll cards attached to poll messages (CA7, AGH-260). */
  pollCards?(context: ExecutionContext, polls: readonly StoredPoll[]): Promise<Map<string, ChatPollView>>;
  /** Live survey cards attached to short survey messages (CA7, AGH-261). */
  surveyCards?(context: ExecutionContext, surveys: readonly StoredSurvey[]): Promise<Map<string, ChatSurveyView>>;
  /** Live interactive approval cards attached to approval messages (BP55, B.2). */
  approvalCards?(context: ExecutionContext, conversationId: string, messages: readonly string[]): Promise<Map<string, ChatApprovalCard>>;
  /** Attempts immediate outbound recall on active paired bridge rules and returns any platform refusal warnings (CHAT-115). */
  onRecallBridged?(workspace: string, conversation: string, message: string): Promise<BridgeRecallWarning[]>;
  /** Outside https link preview service (LK4; CHAT-131 to CHAT-133). */
  linkPreviews?: () => LinkPreviewService | undefined;
  /** Custom conversation cover avatar blob store for group conversations and spaces. */
  avatars?: () => ConversationAvatarStore | undefined;
  /** Configuration service for reading/updating personal Chat preferences (`chat.linkPreviews.personal`, `chat.quickReactions`). */
  configuration?: ConfigurationService;
  /** Deployment public URL, used to distinguish workspace links from outside URLs on edit. */
  publicUrl?: string;
  /** Optional Mail port for delivering a forwarded message into the caller's own workspace mailbox (CHAT-144). */
  inboxForward?: () => InboxForward | undefined;
  /** Optional Tasks port for adding a message as a personal task (CHAT-145). */
  spaceTodos?: () => SpaceTodos | undefined;
  /** Public origin of the workspace page for message & file links in forwarded mail / tasks. */
  origin?: () => string;
  now?: () => number;
}

const notFound = () => new WorkspaceError("not_found", "There is no such conversation, or you are not in it.");
const messageNotFound = () => new WorkspaceError("not_found", "There is no such message, or it is not one you may read.");

function formatRecallWindowError(minutes: number): string {
  if (minutes >= 2880 && minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `Messages can be recalled within ${days} days of sending.`;
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `Messages can be recalled within ${hours} ${hours === 1 ? "hour" : "hours"} of sending.`;
  }
  return `Messages can be recalled within ${minutes} ${minutes === 1 ? "minute" : "minutes"} of sending.`;
}

function formatMessageWindowError(action: "edited" | "deleted", minutes: number): string {
  if (minutes >= 2880 && minutes % 1440 === 0) {
    const days = minutes / 1440;
    return `Messages can be ${action} within ${days} days of sending.`;
  }
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60;
    return `Messages can be ${action} within ${hours} ${hours === 1 ? "hour" : "hours"} of sending.`;
  }
  return `Messages can be ${action} within ${minutes} ${minutes === 1 ? "minute" : "minutes"} of sending.`;
}
const PAGE = 50;
// Only timings cross this boundary. Never include message text, identities or conversation ids.
const sendTimings = channel("open-workspace.chat.send");

interface TimelineSync {
  known: Set<string>;
  versions: Map<string, string>;
  plain: boolean;
}

// Keep only opaque per-row hashes. Entries are disposable, including on a restart or a different API node.
function timelineWindows() {
  const windows = new Map<string, { through: number; versions: string[] }>();
  return {
    find(token: string, first: number) {
      const previous = windows.get(token);
      return previous && previous.through >= first ? previous.versions : [];
    },
    describe(previous: string[], versions: string[], through: number) {
      const retained = versions.filter(Boolean);
      if (!retained.length) return {};
      // Each version already includes the reader, room and history grant. Preserve order in the key.
      const windowToken = createHash("sha256").update(retained.join(",")).digest("base64url");
      windows.delete(windowToken);
      windows.set(windowToken, { through, versions: retained });
      // Bound this process cache like the Matrix event cache, regardless of organization count.
      if (windows.size > 5000) windows.delete(windows.keys().next().value!);
      const reuse = versions.map(version => version ? previous.indexOf(version) : -2);
      return reuse.every(index => index === -1) ? { windowToken } : { windowToken, reuse };
    },
  };
}

// Provider events are immutable. Bind the body to the current history grant and to the mutable
// information drawn beside it. Deferred file and link slots carry counts only, never access to a file.
function messageVersion(member: StoredMember, row: StoredMessage, sender: ChatPerson, reactions: Map<string, string[]> | undefined, starred: boolean) {
  if (row.app || row.thread || row.historyEnabled === false || row.expiresAt !== undefined || row.mentions.length ||
      row.voice || row.clip || row.meeting || row.linkPreview || row.id.startsWith("approval-card:")) return "";
  return createHash("sha256").update(JSON.stringify([
    member.workspace, member.user, member.conversation, member.addedAt, readableFloor(member),
    row.id, row.position, row.eventId, row.editEvent, row.sentAt, row.editedAt, row.removedAt, row.removedBy,
    row.removedKind, row.removedMode, row.notice, row.everyone, row.files.length, row.links?.length,
    sender, reactions && [...reactions], starred,
  ])).digest().subarray(0, 16).toString("base64url");
}

/** Bind a plain page to the exact provider events and the reader's current grant, including personal history clears. */
function timelineRevision(conversation: StoredConversation, member: StoredMember, rows: StoredMessage[], older: boolean) {
  if (conversation.kind === "ephemeral" || conversation.encrypted || conversation.historyEnabled === false || !rows.length ||
      rows.some(row => row.app || row.thread || row.expiresAt !== undefined || row.historyEnabled === false ||
        row.files.length || row.links?.length || row.voice || row.clip || row.meeting || row.linkPreview || row.mentions.length)) return;
  return createHash("sha256").update(JSON.stringify([
    member.workspace, member.user, member.conversation, member.addedAt, readableFloor(member), older,
    rows.map(row => [row.id, row.position, row.eventId, row.editEvent, row.removedAt, row.notice]),
  ])).digest("base64url");
}

const MAX_PEOPLE = 50;
/** The most a transcript keeps: what one event of the provider holds beside its own fields (Matrix: 65 536 bytes). */
const TRANSCRIPT_LIMIT = 16_000;
/** How many of a conversation's people are named to the speech model as words likely to be said. */
const HINTS = 50;

export type Chat = ReturnType<typeof createChat>;

/**
 * Whether an answer of the space's agent is disputed: a member marked it wrong after the last time a manager marked it
 * corrected (AGH-215). And what this reader said of it.
 */
export function answerState(said: readonly AnswerFeedback[], reader: string): AgentAnswerState {
  const corrected = Math.max(0, ...said.filter((entry) => entry.verdict === "corrected").map((entry) => entry.at));
  const disputed = said.some((entry) => entry.verdict === "wrong" && entry.at > corrected);
  const mine = said.find((entry) => entry.user === reader)?.verdict;
  return { ...(disputed ? { disputed: true as const } : {}), ...(mine ? { mine } : {}) };
}

/**
 * The members a post its person confirmed was approved for (`posting` in capabilities.ts binds them), carried with the
 * message so that whoever projects it gives it to those and to nobody added meanwhile (AGP-031, issue #479).
 */
function confirmedAudience(context: ExecutionContext): { audience?: string[] } {
  const members = confirmedActOf(context)?.bound?.members;
  return Array.isArray(members) ? { audience: members.filter((user): user is string => typeof user === "string") } : {};
}

// Each member contributes one inclusive interval on this timeline. Mark its edges
// in the sorted outgoing posts, then sum once, even for a room of 10,000 readers.
function receiptCounts(messages: StoredMessage[]) {
  const ordered = [...messages].sort((a, b) => a.position - b.position);
  const edges = new Int32Array(ordered.length + 1);
  function lowerBound(position: number) {
    let low = 0, high = ordered.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (ordered[mid].position < position) low = mid + 1;
      else high = mid;
    }
    return low;
  }
  return {
    add(from: number, through: number) {
      if (from > through) return;
      // Most readers cover the entire visible window. Skip both searches in that case.
      edges[from <= ordered[0].position ? 0 : lowerBound(from)]++;
      if (through < ordered[ordered.length - 1].position) edges[lowerBound(through + 1)]--;
    },
    result() {
      let count = 0;
      return ordered.map((message, index) => {
        count += edges[index];
        return { message: message.id, count };
      });
    },
  };
}

export function createChat(deps: ChatDeps) {
  const { repository, provider, settings, memberships, documents, authorization, events, models } = deps;
  const windows = timelineWindows();
  const now = deps.now ?? Date.now;
  const emojiService = createEmojiService(repository, settings, deps.emojiBlobs, events);
  /** Transcripts being made: work that goes on after the message was sent, and that closing waits for. */
  const transcribing = new Set<Promise<void>>();
  /** Messages sent in the last minute, by person: the rate limit of CHAT-015. */
  const recent = new Map<string, number[]>();

  async function getQuickReactions(context: ExecutionContext): Promise<string[]> {
    if (!deps.configuration || context.actor.kind !== "person") return [...DEFAULT_QUICK_REACTIONS];
    const value = await deps.configuration.value<string[]>("chat.quickReactions", placesOf(context.workspace, context.actor.id)).catch(() => undefined);
    const recent = normalizeQuickReactions(value);
    // A saved shortcut can outlive its approval. Only check the three visible slots.
    if (!recent.some(token => token.startsWith(":org_"))) return recent;
    const available = await Promise.all(recent.map(token => !token.startsWith(":org_") || emojiService.available(context.workspace, token)));
    return normalizeQuickReactions(recent.filter((_, index) => available[index]));
  }

  async function saveQuickReactions(context: ExecutionContext, emojis: string[]): Promise<void> {
    if (!deps.configuration || context.actor.kind !== "person") return;
    const place = placesOf(context.workspace, context.actor.id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const current = await deps.configuration.stored("chat.quickReactions", "user", place).catch(() => undefined);
      try {
        await deps.configuration.change("chat.quickReactions", "user", place, {
          value: emojis,
          expectedVersion: current?.version ?? 0,
          actor: context.actor.id,
        }, context);
        return;
      } catch (error) {
        if (attempt === 0 && error instanceof WorkspaceError && error.code === "conflict") continue;
        return;
      }
    }
  }

  async function recordQuickReaction(context: ExecutionContext, emoji: string): Promise<void> {
    const current = await getQuickReactions(context);
    const next = normalizeQuickReactions([emoji, ...current.filter((item) => item !== emoji)]);
    if (next.length === current.length && next.every((item, idx) => item === current[idx])) return;
    await saveQuickReactions(context, next);
  }

  async function conversationTitleOf(context: ExecutionContext, conversation: StoredConversation): Promise<string> {
    if (conversation.name.trim()) return conversation.name.trim();
    if (conversation.kind === "self") return `${context.actor.name || context.actor.id} (you)`;
    const members = (await repository.members(context.workspace, conversation.id))
      .filter((entry) => entry.state === "active")
      .map((entry) => entry.user);
    const others = members.filter((id) => id !== context.actor.id);
    const namesMap = await peopleOf(context.workspace, others.length ? others : members);
    const list = (others.length ? others : members).map((id) => personOf(namesMap, id).name).filter(Boolean);
    return list.join(", ") || "Direct message";
  }

  async function quotedEvent(context: ExecutionContext, conversation: StoredConversation, member: StoredMember, id: string, thread?: string) {
    const source = await oneMessage(context, conversation, member, id);
    if (source.removedAt || source.notice || (source.thread !== (thread ?? "") && source.id !== thread)) throw messageNotFound();
    return source.eventId;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // People and who belongs.

  async function guestRules(workspace: string): Promise<GuestRules & { domains: string[]; fileRole: Role }> {
    return settings.guests(workspace);
  }
  /** The organization roles of these people who are active members now; guests too unless guests are off for Chat. */
  async function rolesOf(workspace: string, users: string[]): Promise<Map<string, WorkspaceRole>> {
    if (!users.length) return new Map();
    const found = memberships?.roles ? await memberships.roles(workspace, users) : new Map(users.map((user) => [user, "member" as WorkspaceRole]));
    if ([...found.values()].includes("guest") && !(await settings.guestsAllowed(workspace))) {
      for (const [user, role] of found) if (role === "guest") found.delete(user);
    }
    return found;
  }
  /** The active recipients for one check. A queued response or a later delivery must read the roster again. */
  async function appAudience(workspace: string, conversation: StoredConversation) {
    const members = (await repository.members(workspace, conversation.id)).filter(member => member.state === "active");
    const users = members.map(member => member.user);
    const roles = await rolesOf(workspace, users);
    return {
      within(audience: "organization" | string[]) {
        return users.every(user => audience === "organization" ? roles.has(user) && roles.get(user) !== "guest" : audience.includes(user));
      },
      readsMessage(position: number) {
        return members.length > 0 && members.every(member => roles.has(member.user) && member.firstPosition <= position);
      },
      async readable(file: string) {
        for (const user of users) {
          const role = roles.get(user);
          if (!role || !documents) return false;
          const theirs: ExecutionContext = { workspace, role, actor: { id: user, name: user, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() };
          if (!await documents.allowed(callerOf(theirs), file, "read")) return false;
        }
        return true;
      },
    };
  }
  async function peopleOf(workspace: string, users: string[], activeRoles?: ReadonlyMap<string, WorkspaceRole>): Promise<Map<string, ChatPerson>> {
    const ids = [...new Set(users.filter(Boolean))];
    if (!ids.length) return new Map();
    // The organization port applies departure and erasure policy before any
    // caller gets a label. Smaller hosts can still provide the original ports.
    const labels = await memberships?.memberLabels?.(workspace, ids);
    const [people, roles, displays] = labels ? [[], activeRoles ?? labels.roles, labels.displays] as const : await Promise.all([
      memberships?.people(workspace, ids) ?? [],
      activeRoles ?? memberships?.roles?.(workspace, ids) ?? new Map<string, WorkspaceRole>(),
      memberships?.memberDisplay ? memberships.memberDisplay(workspace, ids).catch(() => new Map<string, MemberDisplayInfo>()) : Promise.resolve(new Map<string, MemberDisplayInfo>()),
    ]);
    const found = new Map<string, ChatPerson>();
    const profiles = new Map(people.map(person => [person.id, person]));
    for (const id of ids) {
      const display = displays.get(id);
      if (display && (display.state === "departed" || display.state === "erased")) {
        found.set(id, {
          id,
          name: display.state === "erased" ? "" : (display.name || "Former member"),
          ...(display.state === "departed" && display.email ? { email: display.email } : {}),
          ...(display.state === "departed" && display.picture ? { picture: display.picture } : {}),
          state: display.state,
        });
        continue;
      }
      const person = profiles.get(id);
      found.set(id, {
        id,
        name: person?.name ?? display?.name ?? (memberships ? "Former member" : id),
        ...(person?.email ?? display?.email ? { email: person?.email ?? display?.email } : {}),
        ...(person?.picture ?? display?.picture ? { picture: person?.picture ?? display?.picture } : {}),
        ...(roles.get(id) === "guest" ? { external: true } : {}),
        ...(display?.state && display.state !== "active" ? { state: display.state } : {}),
      });
    }
    return found;
  }
  const personOf = (people: Map<string, ChatPerson>, id: string): ChatPerson => people.get(id) ?? { id, name: id };

  async function ownerDisplaysOf(workspace: string, users: string[]): Promise<Map<string, MemberDisplayInfo>> {
    const ids = [...new Set(users.filter(Boolean))];
    if (!ids.length) return new Map();
    // Chat needs the current state and the privacy-filtered label, never a department path.
    if (memberships?.memberLabels) return (await memberships.memberLabels(workspace, ids)).displays;
    if (!memberships?.memberDisplay) return new Map();
    return memberships.memberDisplay(workspace, ids).catch(() => new Map<string, MemberDisplayInfo>());
  }
  async function organizationAuthors(workspace: string, messages: (StoredMessage | undefined)[]) {
    const authors = new Map<string, { name: string; face: AgentFace }>();
    for (const id of new Set(messages.flatMap(message => message?.app?.organizationAgent ? [message.sender] : []))) {
      const account = await deps.serviceAccounts?.of(id);
      if (account?.workspace === workspace) authors.set(id, { name: account.name, face: account.agentProfile?.face ?? firstFace(id) });
    }
    return authors;
  }
  function ownerBadgeFor(people: Map<string, ChatPerson>, message: StoredMessage, displays?: Map<string, MemberDisplayInfo>): AgentOwnerBadge | undefined {
    if (!message.app) return undefined;
    if (message.app.spaceAgent) return undefined;
    if (message.app.organizationAgent) return { kind: "organization" };
    if (!message.app.personalFace) return undefined;
    const requester = message.app.requester;
    if (!requester) return undefined;
    const display = displays?.get(requester);
    if (display) {
      return {
        kind: "person",
        id: requester,
        ...(display.name ? { name: display.name } : {}),
        ...(display.picture ? { picture: display.picture } : {}),
        ...(display.state !== "active" ? { state: display.state } : {}),
      };
    }
    const person = people.get(requester);
    if (person) {
      return {
        kind: "person",
        id: requester,
        ...(person.name ? { name: person.name } : {}),
        ...(person.picture ? { picture: person.picture } : {}),
      };
    }
    return { kind: "person", id: requester };
  }
  function authorOf(people: Map<string, ChatPerson>, message: StoredMessage, organizations: Map<string, { name: string; face: AgentFace }>, displays?: Map<string, MemberDisplayInfo>): ChatAuthor {
    // A person's agent says whose it is wherever it writes (WSA-031): its person is the one it posted for.
    if (!message.app) return { kind: "person", ...personOf(people, message.sender) };
    const owner = ownerBadgeFor(people, message, displays);
    const display = message.app.personalFace ? displays?.get(message.app.requester) : undefined;
    const ofName = message.app.personalFace
      ? (display ? (display.state === "erased" ? undefined : display.name) : people.get(message.app.requester)?.name)
      : undefined;
    return {
      kind: "app",
      id: message.sender,
      name: message.app.name,
      ...(message.app.personalFace && { personalAgent: true as const, face: message.app.personalFace, ...(ofName ? { of: ofName } : {}) }),
      ...(message.app.spaceAgent && { spaceAgent: true as const, face: message.app.spaceFace ?? firstFace(message.sender) }),
      ...(message.app.organizationAgent && { organizationAgent: true, ...organizations.get(message.sender) }),
      ...(owner ? { owner } : {}),
      ...(message.app.platform && { platform: message.app.platform }),
    };
  }

  /**
   * The names mentions are drawn with: the directory's and the connectors', and the space's own agent's (CA1), now
   * or one it had, so that a mention of the organization's agent keeps its name after the agent stopped there.
   */
  async function referenceNames(context: ExecutionContext, mentions: Mention[], registry: CapabilityRegistry | undefined, connectors: Mentionable | undefined, conversation: StoredConversation) {
    const agents = [...new Set(mentions.flatMap(({ ref }) => ref.kind === "agent" ? [ref.id] : []))];
    const known = new Map<string, string>();
    if (agents.length && deps.spaceAgents) for (const [id, name] of await deps.spaceAgents.mentionNames(context, conversation.id, agents)) known.set(`agent:${id}`, name);
    return directoryNames(context, mentions, registry, connectors, false, known);
  }

  /** The reader's current organization role, including while a provider response is outstanding. */
  async function currentReader(context: ExecutionContext) {
    if (context.actor.kind !== "person" || !memberships) return context;
    const role = memberships.roles ? (await memberships.roles(context.workspace, [context.actor.id])).get(context.actor.id)
      : (await memberships.of(context.actor.id)).find(org => org.id === context.workspace)?.role;
    // A delegated app can act as a member even when its owner administers the workspace.
    if (context.delegation && context.role === "member" && administers(role)) return context;
    return role && { ...context, role };
  }

  /** The caller's role in the organization, from the context; a guest needs Chat's guests to be on. */
  async function callerRole(context: ExecutionContext) {
    const role = context.role;
    if (role === "guest" && !(await settings.guestsAllowed(context.workspace))) {
      throw new WorkspaceError("forbidden", "Your organization doesn't let guests use Chat.");
    }
    return role;
  }

  async function receiptPolicy(workspace: string) {
    const stored = await deps.configuration?.stored("chat.readReceipts", "organization", { organization: workspace });
    // The deployment layer is immutable. Resolve below the organization so a concurrent
    // policy change cannot pair a new mode with the version we just read.
    const mode = stored && deps.configuration
      ? stored.value ?? (await deps.configuration.resolve("chat.readReceipts", { organization: workspace }, "organization")).value
      : await settings.value<string>(workspace, "chat.readReceipts");
    // A later return to personal choice must not expose reads made under a mandate.
    return { mode, key: `${mode}:${stored?.version ?? 0}` };
  }

  // A space reader has the intersection of current history grants. It never joins the roster or borrows a manager's access.
  async function sharedEntry(workspace: string, id: string, user: string, delegation: string) {
    const record = await repository.spaceAgent(workspace, id);
    if (!record?.agent || record.agent.kind === "personal" || record.agent.id !== user || record.delegation !== delegation ||
        !await deps.spaceAgents?.currentReader(workspace, id, delegation)) throw notFound();
    const conversation = await repository.conversation(workspace, id);
    if (!conversation || conversation.deletedAt || conversation.kind !== "space" || conversation.encrypted) throw notFound();
    const active = (await repository.members(workspace, id)).filter(entry => entry.state === "active");
    if (!active.length) throw notFound();
    const firstPosition = active.reduce((floor, entry) => Math.max(floor, readableFloor(entry)), 0);
    const member: StoredMember = {
      workspace, conversation: id, user, role: "member", state: "active", firstPosition, history: { mode: "all" },
      addedBy: user, addedAt: record.appointedAt!, notify: "none", muted: true, starred: false, changedAt: record.changedAt,
    };
    return { conversation, member };
  }

  /** The conversation and the caller's membership, or not found: someone not in it learns nothing of it. */
  async function within(context: ExecutionContext, id: string, requested?: string) {
    const role = await callerRole(context);
    const delegation = spaceReaderDelegation(context, id);
    const entry: Awaited<ReturnType<ChatRepository["conversationMembership"]>> = delegation
      ? await sharedEntry(context.workspace, id, context.actor.id, delegation)
      : await repository.conversationMembership(context.workspace, id, context.actor.id, requested);
    if (!entry || entry.conversation.deletedAt || entry.member.state !== "active") throw notFound();
    const { conversation, member } = entry;
    if (role === "guest" && !admitsGuests(conversation)) throw notFound();
    return { conversation, member, role, ...(entry.messageMissing && { messageMissing: entry.messageMissing }), ...(entry.message && { prefetched: entry.message }) };
  }
  function must(permission: Permission) {
    if (!permission.allowed) throw new WorkspaceError("forbidden", permission.reason);
  }
  /** Whether a call can be started here: not installed, installed, or what the calls port says of the organization now. */
  async function callsFor(context: ExecutionContext): Promise<boolean | Availability> {
    if (!deps.calls) return false;
    return await deps.callsAvailable?.(context) ?? true;
  }
  async function hasExternalMember(workspace: string, conversationId: string): Promise<boolean> {
    const activeIds = await repository.activeMemberIds(workspace, conversationId);
    if (!activeIds.length) return false;
    const roles = await rolesOf(workspace, activeIds);
    return activeIds.some((user) => roles.get(user) === "guest");
  }
  async function ephemeralPreservationConflict(
    ctx: ExecutionContext,
    input: { resourceId: string; containerId?: string; userIds: string[]; createdAt: number; asOf: number },
  ): Promise<{ blockedBy: "hold" | "rule"; holdId?: string; ruleId?: string; reason: string } | undefined> {
    if (!deps.retention) return undefined;
    const decision = await deps.retention.canDeleteByPolicy(ctx, {
      app: "chat",
      resourceId: input.resourceId,
      ...(input.containerId ? { containerId: input.containerId } : {}),
      userIds: input.userIds,
      createdAt: input.createdAt,
      asOf: input.asOf,
    });
    if (decision.allowed) return undefined;
    if (decision.blockedBy === "hold") {
      return { blockedBy: "hold", holdId: decision.holdId, reason: decision.reason ?? "Blocked by an active legal hold." };
    }
    if (decision.blockedBy === "rule") {
      const rule = decision.ruleId ? await deps.retention.getRule?.(ctx, decision.ruleId)?.catch(() => undefined) : undefined;
      if (!rule || rule.action === "keep") {
        return { blockedBy: "rule", ruleId: decision.ruleId, reason: decision.reason ?? "Blocked by an active retention keep rule." };
      }
    }
    return undefined;
  }

  // Only the caller's own choices are returned to the client. Either direction stops a direct exchange.
  async function blocksFor(workspace: string, user: string) {
    const mine = new Set<string>();
    const unavailable = new Set<string>();
    for (const block of await repository.directBlocks(workspace, user)) {
      if (block.user === user) mine.add(block.peer);
      unavailable.add(block.user === user ? block.peer : block.user);
    }
    return { mine, unavailable };
  }
  async function exchangeBlocked(context: ExecutionContext, conversation: StoredConversation) {
    if (conversation.kind !== "direct" && conversation.kind !== "ephemeral") return false;
    const { unavailable } = await blocksFor(context.workspace, context.actor.id);
    if (!unavailable.size) return false;
    return (await repository.activeMemberIds(context.workspace, conversation.id)).some(id => unavailable.has(id));
  }

  async function directPeerState(workspace: string, conversation: StoredConversation, actorId: string): Promise<DirectoryMemberState | undefined> {
    if (conversation.kind !== "direct" && conversation.kind !== "ephemeral") return undefined;
    const activeIds = await repository.activeMemberIds(workspace, conversation.id);
    const other = activeIds.find((user) => user !== actorId);
    if (!other) return undefined;
    const info = (await ownerDisplaysOf(workspace, [other])).get(other);
    if (info) return info.state;
    if (memberships?.membership) {
      const found = await memberships.membership(workspace, other).catch(() => undefined);
      if (found) return found.erasedAt !== undefined ? "erased" : found.state;
    }
    return undefined;
  }

  async function checkPostPermission(context: ExecutionContext, conversation: StoredConversation): Promise<void> {
    const { kind } = conversation;
    if (kind === "space" || kind === "self") return;
    if (kind === "ephemeral") {
      if (conversation.ephemeralEndedAt !== undefined) {
        throw new WorkspaceError("forbidden", "This ephemeral conversation has ended.");
      }
      const enabled = await settings.value<boolean>(context.workspace, "chat.ephemeral.enabled");
      if (!enabled) {
        throw new WorkspaceError("forbidden", "Your organization has turned off ephemeral conversations.");
      }
    }
    if (kind === "direct" || kind === "ephemeral") {
      const [blocked, peerState] = await Promise.all([
        exchangeBlocked(context, conversation), directPeerState(context.workspace, conversation, context.actor.id),
      ]);
      if (blocked) throw new WorkspaceError("forbidden", "Direct messaging is unavailable.");
      if (peerState === "departed" || peerState === "erased") {
        throw new WorkspaceError("forbidden", "Cannot send messages to a departed member.");
      }
    }
    const externalMessaging = await settings.value<string>(context.workspace, "chat.externalMessaging");
    if (externalMessaging === "off" && await hasExternalMember(context.workspace, conversation.id)) {
      throw new WorkspaceError("forbidden", "Your organization does not allow direct or group messages with external people.");
    }
  }
  const fallbackAvatarStore = createConversationAvatarStore();
  const avatarStore = () => deps.avatars?.() ?? fallbackAvatarStore;

  async function permissions(context: ExecutionContext, conversation: StoredConversation, member: StoredMember, knownExternal?: boolean) {
    const policies = await settings.permissionPolicies(context.workspace);
    const needsExternalCheck = knownExternal === undefined && (
      ((conversation.kind === "direct" || conversation.kind === "group" || conversation.kind === "ephemeral") && policies.externalMessaging === "off")
      || (!conversation.allowsGuests && (policies.fileSharing === "internal_only" || !policies.externalFileSharing))
    );
    const [guests, calls, voice, agentsAvailable, hasExternal, peerState, directBlocked] = await Promise.all([
      guestRules(context.workspace),
      callsFor(context),
      settings.voice(context.workspace),
      conversation.kind === "space" ? (await deps.spaceAgents?.availability(context)) ?? (false as const) : (false as const),
      knownExternal !== undefined ? Promise.resolve(knownExternal)
        : needsExternalCheck ? hasExternalMember(context.workspace, conversation.id)
        : Promise.resolve(false),
      conversation.kind === "direct" ? directPeerState(context.workspace, conversation, context.actor.id) : Promise.resolve(undefined),
      exchangeBlocked(context, conversation),
    ]);
    const policy: PolicyRules = {
      externalMessaging: policies.externalMessaging,
      externalSpaces: policies.externalSpaces,
      fileSharing: policies.fileSharing,
      externalFileSharing: policies.externalFileSharing,
      thirdPartyApps: policies.thirdPartyApps,
      historyDefaultLocked: policies.historyDefaultLocked,
      historyToggleAllowedBy: policies.historyToggleAllowedBy,
      isAdmin: administers(context.role) || context.scopes.includes("admin"),
      hasExternal,
      ephemeralEnabled: policies.ephemeralEnabled,
      peerDeparted: peerState === "departed" || peerState === "erased",
      directBlocked,
    };
    return permissionsOf(conversation, member, context.role, guests, calls, voice.messages, agentsAvailable, policy);
  }
  async function checkThirdPartyApp(workspace: string, connectorId: string): Promise<void> {
    const policies = await settings.policies(workspace);
    if (policies.thirdPartyApps === "off") {
      throw new WorkspaceError("forbidden", "Your organization has turned off third-party Chat applications.");
    }
    if (policies.thirdPartyApps === "trusted_only" || policies.identityAppAccess === "trusted") {
      if (!policies.thirdPartyAppsAllowlist.includes(connectorId)) {
        throw new WorkspaceError("forbidden", "Only administrator-trusted third-party Chat applications are allowed by your organization.");
      }
    }
  }
  async function filterMentionableConnectors(workspace: string, list: ChatConnector[]): Promise<ChatConnector[]> {
    const policies = await settings.policies(workspace);
    if (policies.thirdPartyApps === "off") return [];
    if (policies.thirdPartyApps === "trusted_only" || policies.identityAppAccess === "trusted") {
      return list.filter((entry) => policies.thirdPartyAppsAllowlist.includes(entry.id));
    }
    return list;
  }
  const room = (conversation: StoredConversation) => {
    if (!conversation.room) throw new WorkspaceError("unavailable", "This conversation is not ready on the message server yet. Try again in a moment.");
    return conversation.room;
  };

  /** The active members as the provider carries them over. */
  async function providerMembers(workspace: string, members: StoredMember[]): Promise<ProviderMember[]> {
    const active = members.filter((member) => member.state === "active");
    const people = await peopleOf(workspace, active.map((member) => member.user));
    return active.map((member) => ({ user: member.user, name: personOf(people, member.user).name, role: member.role }));
  }

  async function publish(context: ExecutionContext, type: string, data: Record<string, unknown>, subject: string) {
    await events?.publish(context, type, data, { subject });
  }
  async function notice(store: ChatRepository, context: ExecutionContext, conversation: StoredConversation, value: Notice) {
    const position = await store.nextPosition(context.workspace);
    const id = randomUUID();
    await store.putMessage({
      workspace: context.workspace, conversation: conversation.id, id, eventId: `notice:${id}`, position, thread: "", sender: context.actor.id,
      sentAt: now(), mentions: [], everyone: false, files: [], notice: value,
    });
    return position;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Views.

  async function visibleMemberships(context: ExecutionContext, ids?: readonly string[]) {
    const role = await callerRole(context);
    const rows = await repository.activeConversationMemberships(context.workspace, context.actor.id, ids);
    return rows.filter(({ conversation, member }) => (member.hiddenThrough === undefined || conversation.lastPosition > member.hiddenThrough)
      && (conversation.kind !== "self" || conversation.lastPosition > 0)
      && (role !== "guest" || admitsGuests(conversation)));
  }

  function orderConversations(rows: Awaited<ReturnType<typeof visibleMemberships>>) {
    // Keep the self and pin ordering identical for the first page and subsequent updates.
    rows.sort((a, b) => Number(b.conversation.kind === "self") - Number(a.conversation.kind === "self")
      || (b.member.pinnedAt ?? 0) - (a.member.pinnedAt ?? 0)
      || b.conversation.lastActivityAt - a.conversation.lastActivityAt
      || (a.conversation.id < b.conversation.id ? -1 : 1));
  }

  async function activitySnapshot(workspace: string, user: string, ids: string[], at: number) {
    if (repository.activitySnapshot) return repository.activitySnapshot(workspace, user, ids, at);
    const [details, unread] = await Promise.all([
      repository.conversationDetails(workspace, user, ids, at, false),
      repository.unread(workspace, user, at, ids),
    ]);
    return { details, unread };
  }

  async function conversationViews(context: ExecutionContext, rows: { conversation: StoredConversation; member: StoredMember }[], omitPreview = false): Promise<ConversationView[]> {
    if (!rows.length) return [];
    const { workspace } = context;
    const at = now();
    const ids = rows.map(row => row.conversation.id);
    const [blocks, unread, details, guests, history, voice, calls, policies, capture] = await Promise.all([
      blocksFor(workspace, context.actor.id),
      repository.unread(workspace, context.actor.id, at, ids.length <= 500 ? ids : undefined),
      repository.conversationDetails(workspace, context.actor.id, ids, at),
      guestRules(workspace),
      settings.history(workspace),
      settings.voice(workspace),
      callsFor(context),
      settings.policies(workspace),
      settings.capture(workspace, context.actor.id),
    ]);
    const takeBack: TakeBackPolicy = {
      mode: policies.messageTakeBack,
      windowMinutes: policies.recallWindowMinutes,
      reedit: policies.recallReedit,
      reeditMinutes: policies.recallReeditMinutes,
    };
    const messageWindows: MessageEditDeletePolicy = {
      editEnabled: policies.messageEditEnabled ?? true,
      editWindowMinutes: policies.messageEditWindowMinutes ?? 0,
      deleteEnabled: policies.messageDeleteEnabled ?? true,
      deleteWindowMinutes: policies.messageDeleteWindowMinutes ?? 0,
    };
    // A space shows its agent in its header and its list (AGH-203); other conversations have none.
    const spaces = rows.filter(({ conversation }) => conversation.kind === "space").map(({ conversation }) => conversation);
    const [agents, agentsAvailable] = spaces.length && deps.spaceAgents
      ? await Promise.all([deps.spaceAgents.shown(context, spaces), deps.spaceAgents.availability(context)]) : [new Map<string, ConversationAgent>(), false as const];
    const byConversation = new Map(unread.map(counts => [counts.conversation, counts]));
    const memberLists = rows.map(({ conversation }) => details.get(conversation.id)?.members ?? []);
    // Only a direct conversation may keep an inactive peer in its member list.
    const peers = rows.map(({ conversation, member }, index) => conversation.kind === "direct"
      ? memberLists[index]!.find(user => user !== member.user) : undefined);
    const everyone = new Set(memberLists.flat());
    const [roles, memberDisplays] = await Promise.all([
      rolesOf(workspace, [...everyone]),
      ownerDisplaysOf(workspace, peers.filter((peer): peer is string => !!peer)),
    ]);
    const previews = [];
    const profileIds = new Set<string>();
    for (const [index, { conversation, member }] of rows.entries()) {
      const peerId = peers[index];
      const peerState = peerId ? memberDisplays.get(peerId)?.state : undefined;
      const peerDeparted = peerState === "departed" || peerState === "erased";
      const members = memberLists[index]!.filter(user => roles.has(user) || user === context.actor.id || (peerDeparted && user === peerId));
      const shown = [member.user, ...members.filter(user => user !== member.user)].slice(0, MAX_PEOPLE);
      for (const user of shown) profileIds.add(user);
      // The open timeline already reads its last message. Resolving a list preview here would block on Drive again.
      const latest = omitPreview ? undefined : details.get(conversation.id)?.last;
      const last = conversation.lastPosition && latest && latest.position >= readableFloor(member)
        && (conversation.kind === "direct" || !blocks.mine.has(latest.sender)) ? latest : undefined;
      previews.push({ conversation, member, members, shown, avatarPeople: [] as ChatPerson[], last, peerState, peerDeparted });
    }
    const { people, latest } = await previewViews(context, previews, profileIds, memberDisplays);
    // One of the visible profile slots is reserved for the reader.
    const groups = previews.filter(({ conversation }) => conversation.kind === "group" || conversation.kind === "space");
    await fillCollages(workspace, groups, people, MAX_PEOPLE - 1);
    const views: ConversationView[] = [];
    for (const { conversation, member, members, shown, avatarPeople, peerState, peerDeparted } of previews) {
      const counts = byConversation.get(conversation.id);
      const isEphemeral = conversation.kind === "ephemeral";
      const ephemeralEnded = isEphemeral && conversation.ephemeralEndedAt !== undefined;
      const lastView = latest.get(conversation.id);
      const external = members.some(user => roles.get(user) === "guest");
      const blockedSenders = conversation.kind === "space" || conversation.kind === "group"
        ? members.filter(user => blocks.mine.has(user)).concat(details.get(conversation.id)?.formerBlocked ?? []) : [];
      const directBlocked = (conversation.kind === "direct" || isEphemeral) && members.some(user => blocks.unavailable.has(user));
      const policy: PolicyRules = {
        externalMessaging: policies.externalMessaging,
        externalSpaces: policies.externalSpaces,
        fileSharing: policies.fileSharing,
        externalFileSharing: policies.externalFileSharing,
        thirdPartyApps: policies.thirdPartyApps,
        historyDefaultLocked: policies.historyDefaultLocked,
        historyToggleAllowedBy: policies.historyToggleAllowedBy,
        isAdmin: administers(context.role) || context.scopes.includes("admin"),
        hasExternal: external,
        ephemeralEnabled: Boolean(policies.ephemeral?.enabled),
        peerDeparted, directBlocked,
      };
      const ephemeralView: EphemeralConversationView | undefined = isEphemeral && conversation.ephemeralConfig ? {
        initiator: conversation.ephemeralConfig.initiator,
        readSeconds: conversation.ephemeralConfig.readSeconds,
        unreadSeconds: conversation.ephemeralConfig.unreadSeconds,
        canEnd: "both",
        ...(conversation.ephemeralEndedAt !== undefined ? { endedAt: conversation.ephemeralEndedAt } : {}),
        ...(conversation.ephemeralEndedBy !== undefined ? { endedBy: conversation.ephemeralEndedBy } : {}),
      } : undefined;
      const mainRead = details.get(conversation.id)?.read;
      views.push({
        id: conversation.id, kind: conversation.kind, name: conversation.name, ...(conversation.description ? { description: conversation.description } : {}),
        ...(conversation.avatarKey ? { avatarUrl: chatConversationAvatarUrl(conversation.id, conversation.avatarKey) } : {}),
        ...(avatarPeople.length ? { avatarPeople } : {}),
        people: shown.map((user) => personOf(people, user)), mentionableConnectors: [], memberCount: members.length, role: member.role,
        ...(conversation.encrypted ? { encrypted: true } : {}),
        external, allowsGuests: conversation.allowsGuests, discoverable: conversation.discoverable,
        historyEnabled: isEphemeral ? false : (conversation.historyEnabled ?? true),
        historyLocked: isEphemeral ? true : policies.historyDefaultLocked,
        ...(!isEphemeral && policies.historyOffExpiryHours !== undefined ? { historyOffExpiryHours: policies.historyOffExpiryHours } : {}),
        settings: conversation.settings, starred: member.starred,
        pinned: Boolean(member.pinnedAt),
        ...(member.pinnedAt !== undefined ? { pinnedAt: member.pinnedAt } : {}),
        ...(member.clearedBeforePosition ? { clearedBeforePosition: member.clearedBeforePosition } : {}),
        muted: member.muted, notify: member.notify,
        ...((member.conversationPausedUntil ?? 0) > now() ? { conversationPausedUntil: member.conversationPausedUntil } : {}),
        unread: ephemeralEnded ? 0 : (counts?.unread ?? 0),
        ...(details.get(conversation.id)?.hasThreads && { hasThreads: true }),
        ...(conversation.huddle && { huddle: conversation.huddle }),
        threadUnread: ephemeralEnded ? 0 : (counts?.threadUnread ?? 0),
        mentions: ephemeralEnded ? 0 : (counts?.mentions ?? 0),
        readPosition: mainRead?.position ?? 0, ...(mainRead?.markedUnread ? { markedUnread: true } : {}), createdAt: conversation.createdAt, lastActivityAt: conversation.lastActivityAt,
        ...(lastView ? { last: lastView } : {}), may: permissionsOf(conversation, member, context.role, guests, calls, voice.messages, agentsAvailable, policy), history,
        ...(agents.has(conversation.id) ? { agent: agents.get(conversation.id)! } : {}),
        voiceMessageSeconds: voice.maxSeconds,
        // An ephemeral conversation takes plain text alone (CHAT-161): nothing is captured into it.
        capture: conversation.kind === "ephemeral" ? { ...capture, screenshots: false, screenRecording: false } : capture,
        receiptsAvailable: policies.readReceipts !== "off",
        takeBack,
        messageWindows,
        ...(ephemeralView ? { ephemeral: ephemeralView } : {}),
        ...(peerDeparted ? { peerDeparted: true, peerState } : {}),
        ...(member.blockedPeer && { blockedByMe: true }),
        ...(blockedSenders.length && { blockedSenders }),
      });
    }
    return views;
  }

  async function fillCollages(workspace: string, previews: { members: string[]; avatarPeople: ChatPerson[] }[],
    people: Map<string, ChatPerson>, page = CHAT_COLLAGE_MAX_MEMBERS) {
    // Reuse profiles already shown in the list or picker. Batch missing tiles across rooms,
    // paging past erased accounts without changing the join order.
    let pending = previews;
    for (let start = 0; pending.length; start += page) {
      const missing = pending.flatMap(({ members }) => members.slice(start, start + page).filter(id => !people.has(id)));
      if (missing.length) {
        for (const [id, person] of await peopleOf(workspace, missing)) people.set(id, person);
      }
      pending = pending.filter(({ members, avatarPeople }) => {
        for (const id of members.slice(start, start + page)) {
          const person = people.get(id);
          if (person && person.state !== "erased" && person.state !== "departed") avatarPeople.push(person);
          if (avatarPeople.length === CHAT_COLLAGE_MAX_MEMBERS) return false;
        }
        return members.length > start + page;
      });
    }
  }

  async function previewViews(context: ExecutionContext, previews: { conversation: StoredConversation; last: StoredMessage | undefined }[],
    profileIds: Set<string>, memberDisplays: Map<string, MemberDisplayInfo>) {
    const { workspace } = context;
    for (const { last } of previews) {
      if (last && !last.app) profileIds.add(last.sender);
      if (last?.app?.personalFace && last.app.requester) profileIds.add(last.app.requester);
    }
    const extraRequesters = previews.flatMap(entry => entry.last?.app?.personalFace && !memberDisplays.has(entry.last.app.requester) ? [entry.last.app.requester] : []);
    const [people, extraDisplays, organizations] = await Promise.all([
      peopleOf(workspace, [...profileIds]),
      extraRequesters.length ? ownerDisplaysOf(workspace, extraRequesters) : Promise.resolve(new Map<string, MemberDisplayInfo>()),
      organizationAuthors(workspace, previews.map(entry => entry.last)),
    ]);
    const ownerDisplays = extraDisplays.size ? new Map([...memberDisplays, ...extraDisplays]) : memberDisplays;
    // Batch-resolve first file/link card of each conversation's latest message for per-reader CHAT-138 previews.
    const cardTargets: { conversationId: string; item: ResourceLinkResolveItem; fileId?: string }[] = [];
    for (const { conversation, last } of previews) {
      if (!last || last.removedAt || conversation.kind === "ephemeral") continue;
      if (last.files.length > 0) {
        const fileId = last.files[0]!;
        cardTargets.push({ conversationId: conversation.id, item: { ref: { workspace, type: "drive.file", id: fileId } }, fileId });
      } else if (last.links && last.links.length > 0) {
        const first = last.links[0]!;
        cardTargets.push({ conversationId: conversation.id, item: { ref: first.ref, ...(first.target ? { target: first.target } : {}), url: first.url } });
      }
    }
    const cardPreviewByConv = new Map<string, ReturnType<typeof formatCardPreview>>();
    if (cardTargets.length > 0) {
      const readerLocale = (await deps.localization?.(workspace, context.actor.id).catch(() => undefined))?.uiLocale ?? "en-US";
      if (deps.resourceLinks) {
        const resolved = await deps.resourceLinks.resolve(context, cardTargets.map((entry) => entry.item));
        cardTargets.forEach((entry, idx) => {
          cardPreviewByConv.set(entry.conversationId, formatCardPreview(resolved[idx], readerLocale));
        });
      } else {
        const fileIds = cardTargets.map((entry) => entry.fileId).filter((id): id is string => Boolean(id));
        const fallbackCards = fileIds.length ? await cardsFor(context, fileIds) : new Map<string, FileCard>();
        for (const entry of cardTargets) {
          const fc = entry.fileId ? fallbackCards.get(entry.fileId) : undefined;
          const synthetic: ResolvedCard | undefined = fc?.state === "ok" && fc.name
            ? {
              ref: entry.item.ref, state: "ok", kind: cardKindFromFileKind(fc.kind), name: fc.name,
              owner: { id: "", name: "", isCaller: false }, activity: { savedAt: 0 },
              reader: { role: "viewer", canShare: Boolean(fc.canShare), canManage: false }, summarize: false,
            }
            : undefined;
          cardPreviewByConv.set(entry.conversationId, formatCardPreview(synthetic, readerLocale));
        }
      }
    }
    const sources = new Map<string, string>();
    for (const { conversation, last } of previews) {
      if (last && !last.removedAt && conversation.room && conversation.kind !== "ephemeral") {
        sources.set(last.editEvent ?? last.eventId, conversation.room);
      }
    }
    const events = sources.size && provider.readPreviews
      ? await provider.readPreviews(workspace, sources).catch(() => new Map<string, ProviderEvent>())
      : undefined;
    const latest = new Map<string, ConversationView["last"]>();
    for (const { conversation, last } of previews) {
      const isEphemeral = conversation.kind === "ephemeral";
      const ephemeralEnded = isEphemeral && conversation.ephemeralEndedAt !== undefined;
      let lastView: ConversationView["last"];
      if (last && !ephemeralEnded) {
        if (isEphemeral) {
          // Never leak ephemeral message text or card previews into conversation list previews (CHAT-161).
          lastView = last.removedAt ? undefined : { id: last.id, sender: authorOf(people, last, organizations, ownerDisplays), sentAt: last.sentAt, snippet: "" };
        } else {
          const cardPreview = cardPreviewByConv.get(conversation.id);
          if (cardPreview) {
            lastView = {
              id: last.id, sender: authorOf(people, last, organizations, ownerDisplays), sentAt: last.sentAt,
              snippet: cardPreview.snippet, card: cardPreview.card,
              ...(last.voice && !last.removedAt ? { voice: true } : {}),
            };
          } else {
            const text = last.removedAt ? "" : await textOf(context, conversation, last, events).catch(() => "");
            lastView = { id: last.id, sender: authorOf(people, last, organizations, ownerDisplays), sentAt: last.sentAt, snippet: last.removedAt ? "" : snippet(text), ...(last.voice && !last.removedAt ? { voice: true } : {}) };
          }
        }
      }
      if (lastView && last?.expiresAt !== undefined) lastView.expiresAt = last.expiresAt;
      latest.set(conversation.id, lastView);
    }
    return { people, latest };
  }

  /** What a provider's event holds of a message's content: the message, an edit of it, or a voice message's transcript. */
  const contentOf = (event: ProviderEvent | undefined) => event && (event.type === "message" || event.type === "edit" || event.type === "transcript") ? event.message : undefined;

  /** The text a message has now: the edit in effect, a voice message's transcript, or what was first written. */
  async function textOf(context: ExecutionContext, conversation: StoredConversation, message: StoredMessage, events?: Map<string, ProviderEvent>) {
    const event = message.editEvent ?? message.eventId;
    const source = (events ?? await provider.read(conversation.workspace, room(conversation), [event])).get(event);
    const record = contentOf(source?.room === conversation.room ? source : undefined);
    if (!record?.mentions.length) return record?.text ?? "";
    const mentions = visibleMentions(message, record);
    const names = await referenceNames(context, mentions, deps.registry, offersApps(context, conversation) ? deps.connectors : undefined, conversation);
    return displayMentions(record.text, mentions, await peopleOf(context.workspace, message.mentions), names).text;
  }

  /** Drive's answer for one reader (CHAT-040, AUTH-13): a file they may open, one they may not, one in Trash or gone. */
  async function cardsFor(context: ExecutionContext, files: string[]): Promise<Map<string, FileCard>> {
    const cards = new Map<string, FileCard>();
    const uniqueIds = [...new Set(files)];
    const disclosures = deps.aiDisclosure && uniqueIds.length
      ? await deps.aiDisclosure.summariesFor(context.workspace, "drive.file", uniqueIds).catch(() => new Map())
      : new Map();
    if (documents?.attachmentMetadata && uniqueIds.length) {
      const batch = await documents.attachmentMetadata(callerOf(context), uniqueIds);
      for (const id of uniqueIds) {
        const item = batch.get(id);
        const aiDisclosure = disclosures.get(id);
        if (!item) cards.set(id, { id, state: "restricted" });
        else if (item.state === "ok" && aiDisclosure?.containsAiGenerated) cards.set(id, { ...item, aiDisclosure });
        else cards.set(id, item);
      }
      return cards;
    }
    for (const id of uniqueIds) {
      if (!documents) { cards.set(id, { id, state: "restricted" }); continue; }
      const caller = callerOf(context);
      const can = await documents.capabilities(caller, id).catch(() => undefined);
      const entry = await documents.entry(context.workspace, id);
      if (!entry) { cards.set(id, { id, state: "deleted" }); continue; }
      if (!can?.canRead) { cards.set(id, { id, state: "restricted" }); continue; }
      const visible = await documents.find(caller, id);
      if (!visible) { cards.set(id, { id, state: "trashed" }); continue; }
      const aiDisclosure = disclosures.get(id);
      const preview = visible.preview?.startsWith("data:image/") ? visible.preview : undefined;
      cards.set(id, {
        id, state: "ok", name: entry.name, kind: entry.kind, ...(entry.mediaType ? { mediaType: entry.mediaType } : {}),
        ...(entry.size !== undefined ? { size: entry.size } : {}), canShare: Boolean(can.canShare),
        ...(aiDisclosure?.containsAiGenerated ? { aiDisclosure } : {}),
        ...(preview ? { preview } : {}),
      });
    }
    return cards;
  }

  const visibleMentions = (message: StoredMessage, record?: ProviderMessage) =>
    record?.mentions.filter(({ ref }) => ref.kind !== "person" || message.mentions.includes(ref.id)) ?? [];

  // Resolve quoted event ids in a batch. Their content comes from the current source, including edits and transcripts.
  async function messageQuotes(context: ExecutionContext, conversation: StoredConversation, member: StoredMember, eventIds: string[]) {
    const quotes = new Map<string, MessageQuote>();
    if (!eventIds.length || !conversation.room) return quotes;
    const at = now();
    let sources = (await repository.messagesByEvents(context.workspace, eventIds)).filter(source =>
      source.conversation === conversation.id && canReadMessage(member, source, at) && !source.notice);
    if (agentCall(context) || context.flowStep) {
      // A grant on one message alone must not open the message it happens to quote.
      const checks = await Promise.all(sources.map(source => deps.registry?.check("chat.message.get", { conversation: conversation.id, message: source.id }, context)));
      sources = sources.filter((_, index) => checks[index] && !checks[index].refusal);
    }
    if (!sources.length) return quotes;
    const events = await provider.read(context.workspace, conversation.room, sources.map(source => source.editEvent ?? source.eventId)).catch(() => new Map<string, ProviderEvent>());
    const mentions = sources.flatMap(source => visibleMentions(source, contentOf(events.get(source.editEvent ?? source.eventId))));
    const [people, ownerDisplays, names, organizations] = await Promise.all([
      peopleOf(context.workspace, sources.flatMap(source => [source.sender, ...source.mentions, ...(source.app?.personalFace ? [source.app.requester] : [])])),
      ownerDisplaysOf(context.workspace, sources.flatMap(source => source.app?.personalFace ? [source.app.requester] : [])),
      referenceNames(context, mentions, deps.registry, offersApps(context, conversation) ? deps.connectors : undefined, conversation),
      organizationAuthors(context.workspace, sources),
    ]);
    for (const source of sources) {
      const record = contentOf(events.get(source.editEvent ?? source.eventId));
      if (!record) continue;
      const { text } = displayMentions(record.text, visibleMentions(source, record), people, names);
      quotes.set(source.eventId, quoteOf({ ...source, text, sender: authorOf(people, source, organizations, ownerDisplays) }));
    }
    return quotes;
  }

  // Both the full page and the deferred batch apply the same file and link permissions.
  async function attachmentViews(context: ExecutionContext, pages: { conversation: StoredConversation; readable: StoredMessage[] }[]) {
    const [cards, { files: resolvedFiles, links: resolvedLinkCards }] = await Promise.all([
      cardsFor(context, pages.flatMap(page => page.readable.flatMap(message => message.files))),
      messageResourceCards(context, deps.resourceLinks,
        pages.filter(page => page.conversation.kind !== "ephemeral").map(page => ({ conversation: page.conversation.id, messages: page.readable })),
        { repository, authorization, documents, rolesOf }),
    ]);
    return (message: StoredMessage) => ({
      files: message.files.map((id) => {
        const base = cards.get(id) ?? { id, state: "restricted" as const };
        const resolved = resolvedFiles.get(message.conversation)?.get(id);
        // These two reads may straddle a revocation. Neither may restore metadata withheld by the other.
        if (resolved && (base.state === "deleted" || resolved.state === "deleted")) {
          return { id, state: "deleted" as const, card: { ref: resolved.ref, state: "deleted" as const } };
        }
        if (resolved && (base.state === "restricted" || resolved.state === "restricted")) {
          const card = resolved.state === "restricted" ? resolved : { ref: resolved.ref, state: "restricted" as const };
          return { id, state: "restricted" as const, card };
        }
        if (resolved && (base.state === "trashed" || resolved.state !== "ok")) {
          return { id, state: "trashed" as const, card: resolved.state === "ok" ? undefined : resolved };
        }
        // What its posting gave the conversation is said on the card, to whoever may open the file (the owner's answer of 2026-12-04, item 10).
        return {
          ...(base.state === "ok" && message.shared?.[id] ? { ...base, shared: message.shared[id] } : base),
          ...(resolved ? { card: resolved } : {}),
        };
      }),
      ...((resolvedLinkCards.get(message.id)?.length ?? 0) > 0 ? { links: resolvedLinkCards.get(message.id)! } : {}),
    });
  }

  function deferredAttachments(message: StoredMessage) {
    const files = message.files.length;
    const links = message.links?.length ?? 0;
    return { files: [], ...(files + links > 0 && { pendingCards: { files, links } }) };
  }

  function messageViews(context: ExecutionContext, conversation: StoredConversation, member: StoredMember, messages: StoredMessage[], deferCards = false, sync?: TimelineSync) {
    return messageViewsAcross(context, [{ conversation, member, messages }], deferCards, sync);
  }

  /** Message IDs are workspace-wide. Provider bodies, history floors and sharing information stay scoped to their room. */
  async function messageViewsAcross(context: ExecutionContext, groups: { conversation: StoredConversation; member: StoredMember; messages: StoredMessage[] }[], deferCards = false, sync?: TimelineSync): Promise<ChatMessage[]> {
    const { workspace } = context;
    const at = now();
    const pages = groups.flatMap(({ conversation, member, messages }) => {
      if (conversation.kind === "ephemeral" && conversation.ephemeralEndedAt !== undefined) return [];
      const stored = messages.filter(message => {
        if (message.conversation !== conversation.id || message.workspace !== workspace) return false;
        if (message.notice) return true;
        if (message.removedAt !== undefined && conversation.kind === "ephemeral" && message.removedBy === "expiry") return false;
        return !isMessageExpired(message, at);
      });
      const readable = stored.filter(message => !message.removedAt && !message.notice);
      return stored.length ? [{ conversation, member, stored, readable }] : [];
    });
    if (!pages.length) return [];
    const stored = pages.flatMap(page => page.stored);
    const readable = pages.flatMap(page => page.readable);
    const reused = new Set<string>();
    function readBodies() {
      const rooms = new Map<string, string[]>();
      for (const { conversation, readable } of pages) {
        if (!conversation.room) continue;
        const events = (reused.size ? readable.filter(row => !reused.has(row.id)) : readable)
          .flatMap(message => message.editEvent ? [message.eventId, message.editEvent] : [message.eventId]);
        if (events.length) rooms.set(conversation.room, events);
      }
      return readProviderRooms(provider, workspace, rooms);
    }
    const roots = pages.flatMap(({ conversation, member, stored }) => stored
      .filter(message => !message.thread && !message.notice)
      .map(message => ({ root: message.id, conversation: conversation.id, from: readableFloor(member) })));
    const spaceMessages = pages.flatMap(page => page.conversation.kind === "space" ? page.stored : []);
    // Only real agent answers carry feedback. The other replies from the same app have no answer state.
    const agentMessages = spaceMessages.filter(message => !message.removedAt && (message.app?.personalFace || message.app?.organizationAgent || message.app?.spaceAgent));
    const answers = agentMessages.filter(message => message.id.startsWith("agent-answer-")).map(message => message.id);
    const reminderIds = agentMessages.filter(message => message.id.startsWith(TODO_REMINDER_MESSAGE_PREFIX)).map(message => message.id);
    const messageIds = stored.map(message => message.id);
    // A single undecorated page is the common live refresh. Cross-room search
    // still needs the batched lookups and the distinct history floor per room.
    const [initialBodies, features] = await Promise.all([
      sync?.known.size ? undefined : readBodies(),
      pages.length === 1 ? repository.pageFeatures?.(workspace, pages[0].conversation.id, context.actor.id, messageIds) : undefined,
    ]);
    const noThreads = features && !features.replies && !features.follows && !features.resolutions;
    const noCards = features && !features.meetings && !features.polls && !features.surveys
      && !features.reactions && !features.stars && !features.forwards;
    const [feedback, details, reminderCards, pageDetails] = await Promise.all([
      answers.length ? repository.feedback(workspace, answers) : [],
      noThreads ? { threads: [], unread: [], follows: [], resolutions: [] } : repository.threadDetails(workspace, context.actor.id, roots, at),
      reminderIds.length && deps.todoReminders ? deps.todoReminders(context, reminderIds).catch(() => new Map<string, TodoReminderCard>()) : new Map<string, TodoReminderCard>(),
      noCards ? { reactions: [], starredIds: [], proposals: [], polls: [], surveys: [], forwards: [] }
        : repository.messageDetails(workspace, context.actor.id, messageIds),
    ]);
    const { reactions, starredIds, proposals, polls, surveys, forwards } = pageDetails;
    const { threads, unread, follows, resolutions } = details;
    const threadByRoot = new Map(threads.map(entry => [entry.root, entry]));
    const unreadByRoot = new Map(unread.map(entry => [entry.root, entry]));
    const followByRoot = new Map(follows.map(entry => [entry.thread, entry]));
    const resolutionByRoot = new Map(resolutions.map(entry => [entry.thread, entry]));
    const reactionsByMessage = new Map<string, Map<string, string[]>>();
    for (const { message, emoji, user } of reactions) {
      const grouped = reactionsByMessage.get(message) ?? new Map<string, string[]>();
      const users = grouped.get(emoji) ?? [];
      users.push(user);
      grouped.set(emoji, users);
      reactionsByMessage.set(message, grouped);
    }
    const spaceIds = new Set(spaceMessages.map(message => message.id));
    const proposalByMessage = new Map(proposals.filter(entry => entry.pollMessageId && spaceIds.has(entry.pollMessageId)).map(entry => [entry.pollMessageId!, meetingViewOf(entry)]));
    const starredSet = new Set(starredIds);
    const readableIds = new Set(readable.map(message => message.id));
    const [people, ownerDisplays, attachments, organizations, pollCards, surveyCards, origins] = await Promise.all([
      peopleOf(workspace, [
        ...stored.filter((message) => !message.app).map((message) => message.sender), ...readable.flatMap((message) => message.mentions), ...threads.flatMap((thread) => thread.repliers),
        ...stored.flatMap((message) => message.app?.personalFace ? [message.app.requester] : []),
        ...stored.flatMap((message) => message.notice && "people" in message.notice ? message.notice.people : []),
      ]),
      ownerDisplaysOf(workspace, stored.flatMap((message) => message.app?.personalFace ? [message.app.requester] : [])),
      deferCards ? deferredAttachments : attachmentViews(context, pages),
      organizationAuthors(workspace, stored),
      polls.length && deps.pollCards ? deps.pollCards(context, polls).catch(() => new Map<string, ChatPollView>()) : new Map<string, ChatPollView>(),
      surveys.length && deps.surveyCards ? deps.surveyCards(context, surveys).catch(() => new Map<string, ChatSurveyView>()) : new Map<string, ChatSurveyView>(),
      originalForwardReceipts(repository, workspace, [...readableIds], forwards.filter(receipt => readableIds.has(receipt.message))),
    ]);
    // Only the latest main timeline opts in. Read reactions, stars and thread changes before
    // deciding which bodies to ask the provider for. Cold reads stay parallel with those lookups.
    if (sync) {
      const dynamic = new Set([
        ...threadByRoot.keys(), ...followByRoot.keys(), ...resolutionByRoot.keys(), ...proposalByMessage.keys(),
        ...polls.map(item => item.messageId), ...surveys.map(item => item.messageId), ...forwards.map(item => item.message),
      ]);
      sync.plain = !dynamic.size && !reactionsByMessage.size && !starredSet.size;
      for (const row of stored) {
        const version = dynamic.has(row.id) ? "" : messageVersion(pages[0].member, row, personOf(people, row.sender),
          reactionsByMessage.get(row.id), starredSet.has(row.id));
        sync.versions.set(row.id, version);
        if (version && sync.known.has(version)) reused.add(row.id);
      }
      if (reused.size === stored.length) return [];
    }
    const byRoom = initialBodies ?? await readBodies();
    const roomViews = new Map<string, {
      conversation: StoredConversation; contents: Map<string, ProviderEvent>; quotes: Map<string, MessageQuote>;
      names: Map<string, string>; approvalCards: Map<string, ChatApprovalCard>;
    }>();
    for (const { conversation, member, readable, stored } of pages) {
      const contents = (conversation.room && byRoom.get(conversation.room)) || new Map<string, ProviderEvent>();
      const quoteIds = readable.flatMap(message => contentOf(contents.get(message.eventId))?.quote ?? []);
      const quotes = await messageQuotes(context, conversation, member, [...new Set(quoteIds)]);
      const mentions = readable.flatMap(message => visibleMentions(message, contentOf(contents.get(message.editEvent ?? message.eventId))));
      const names = await referenceNames(context, mentions, deps.registry, offersApps(context, conversation) ? deps.connectors : undefined, conversation);
      const approvalCards = deps.approvalCards
        ? await deps.approvalCards(context, conversation.id, stored.map(message => message.id)).catch(() => new Map<string, ChatApprovalCard>())
        : new Map<string, ChatApprovalCard>();
      roomViews.set(conversation.id, { conversation, contents, quotes, names, approvalCards });
    }
    const forwardSources = new Map(await Promise.all(origins.map(async ({ message, origin }) => {
      const { conversationName, authorName, sentAt } = origin;
      const attribution = { conversationName, authorName, sentAt, ...(origin.platform && { platform: origin.platform }) };
      try {
        const { conversation, member } = await within(context, origin.conversation);
        const original = await oneMessage(context, conversation, member, origin.message);
        if (!original.removedAt && original.removedBy !== "expiry") {
          const source = { conversation: conversation.id, message: original.id, ...(original.thread && { thread: original.thread }) };
          return [message, { ...attribution, source }] as const;
        }
      } catch (error) {
        if (!(error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden"))) throw error;
      }
      return [message, attribution] as const;
    })));
    const changed = reused.size ? stored.filter(row => !reused.has(row.id)) : stored;
    return changed.map((message): ChatMessage => {
      const { conversation, contents, quotes, names, approvalCards } = roomViews.get(message.conversation)!;
      const record = contentOf(contents.get(message.editEvent ?? message.eventId));
      const quoted = contentOf(contents.get(message.eventId))?.quote;
      const preview = quoted && quotes.get(quoted);
      const quote: MessageQuote | undefined = !quoted ? undefined : preview && preview.state === "available" &&
        ((preview.thread ?? "") === message.thread || preview.message === message.thread) ? preview : { state: "unavailable" };
      const thread = threadByRoot.get(message.id);
      const own = unreadByRoot.get(message.id);
      const following = followByRoot.get(message.id);
      const resolution = resolutionByRoot.get(message.id);
      const replies: ThreadState | undefined = message.thread || message.notice ? undefined : {
        replies: thread?.replies ?? 0, unread: own?.unread ?? 0, mentions: own?.mentions ?? 0,
        repliers: (thread?.repliers ?? []).map((user) => personOf(people, user)), ...(thread ? { lastAt: thread.lastAt, lastPosition: thread.lastPosition } : {}),
        following: Boolean(following?.following),
        ...(resolution && { resolved: { at: resolution.at, by: resolution.by } }),
      };
      const agentAnswer = answers.includes(message.id)
        ? answerState(feedback.filter(entry => entry.message === message.id), context.actor.id) : undefined;
      const grouped = reactionsByMessage.get(message.id);
      const removed = message.removedAt ? {
        at: message.removedAt,
        by: message.removedBy ?? "author",
        ...(message.removedKind ? { kind: message.removedKind } : {}),
        ...(message.removedMode ? { mode: message.removedMode } : {}),
      } : undefined;
      return {
        id: message.id, conversation: message.conversation, ...(message.thread ? { thread: message.thread } : {}), position: message.position,
        sender: authorOf(people, message, organizations, ownerDisplays), sentAt: message.sentAt,
        ...(!removed && quote && { quote }),
        ...(!removed && forwardSources.has(message.id) && { forwarded: forwardSources.get(message.id) }),
        ...(removed || !record ? { text: "", mentions: [] } : displayMentions(record.text, visibleMentions(message, record), people, names)),
        ...(!removed && message.app?.task && message.app.state ? { task: {
          task: message.app.task, state: message.app.state, requester: message.app.requester, ...(message.app.kept && { kept: message.app.kept }),
          canCancel: personWriting(context) && context.actor.id === message.app.requester && ["queued", "running", "waiting_for_input"].includes(message.app.state),
        } } : {}),
        everyone: !removed && message.everyone, ...(removed ? { files: [] } : attachments(message)),
        ...(!removed && (record?.meeting ?? message.meeting) ? { meeting: record?.meeting ?? message.meeting } : {}),
        ...(!removed && message.linkPreview ? { linkPreview: message.linkPreview } : {}),
        ...(message.editedAt && !removed ? { edited: message.editedAt } : {}), ...(removed ? { removed } : {}),
        ...(!removed && message.expiresAt !== undefined ? { expiresAt: message.expiresAt } : {}),
        ...(!removed && message.readTriggeredAt !== undefined ? { readTriggeredAt: message.readTriggeredAt } : {}),
        ...(!removed && conversation.kind === "ephemeral" && message.expiresAt !== undefined && message.unreadExpiresAt !== undefined ? {
          ephemeral: {
            readSeconds: conversation.ephemeralConfig?.readSeconds ?? Math.max(1, Math.round((message.expiresAt - (message.readTriggeredAt ?? message.sentAt)) / 1000)),
            unreadSeconds: Math.max(1, Math.round((message.unreadExpiresAt - message.sentAt) / 1000)),
            unreadExpiresAt: message.unreadExpiresAt,
            ...(message.readTriggeredAt !== undefined ? { readTriggeredAt: message.readTriggeredAt } : {}),
            expiresAt: message.expiresAt,
          },
        } : {}),
        reactions: removed || !grouped ? [] : [...grouped].map(([emoji, users]) => ({ emoji, count: users.length, mine: users.includes(context.actor.id), people: users })),
        // Where the provider keeps the recording is the server's; a reader is given the bytes by chat.voice.get.
        ...(message.voice && !removed ? { voice: (({ media: _media, ...clip }) => clip)(message.voice) } : {}),
        ...(message.clip && !removed ? { clip: message.clip } : {}),
        ...(replies ? { replies } : {}), ...(message.notice ? { notice: message.notice } : {}),
        ...(!removed && !message.notice && !record ? { unavailable: true } : {}),
        ...(agentAnswer ? { agentAnswer } : {}),
        ...(reminderCards.has(message.id) ? { todoReminder: reminderCards.get(message.id) } : {}),
        ...(!removed && proposalByMessage.has(message.id) ? { meetingProposal: proposalByMessage.get(message.id) } : {}),
        ...(!removed && pollCards.has(message.id) ? { poll: pollCards.get(message.id) } : {}),
        ...(!removed && surveyCards.has(message.id) ? { survey: surveyCards.get(message.id) } : {}),
        ...(!removed && approvalCards.has(message.id) ? { approvalCard: approvalCards.get(message.id) } : {}),
        ...(!removed && Boolean(message.app?.personalFace || message.app?.organizationAgent || message.app?.spaceAgent || message.app?.task) ? { aiGenerated: true } : {}),
        ...(!removed && starredSet.has(message.id) ? { starred: true } : {}),
      };
    });
  }

  async function oneMessage(context: ExecutionContext, conversation: StoredConversation, member: StoredMember, id: string, prefetched?: StoredMessage) {
    if (conversation.kind === "ephemeral" && conversation.ephemeralEndedAt !== undefined) throw messageNotFound();
    const message = prefetched ?? await repository.message(context.workspace, id);
    if (!message || message.id !== id || message.workspace !== context.workspace || message.conversation !== conversation.id
      || message.position < readableFloor(member) || isMessageExpired(message, now())) throw messageNotFound();
    if (conversation.kind === "ephemeral" && message.removedBy === "expiry") throw messageNotFound();
    return message;
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Membership changes, carried to the provider before they are recorded.

  async function carryMembers(conversation: StoredConversation, members: StoredMember[]) {
    if (conversation.room) await provider.setMembers(conversation.workspace, conversation.room, await providerMembers(conversation.workspace, members));
  }

  async function repairMembers(workspace: string, id: string) {
    const room = await repository.conversation(workspace, id);
    if (room?.room && !room.deletedAt) await carryMembers(room, await repository.members(workspace, id));
  }

  async function restoreMembers(context: ExecutionContext, conversation: StoredConversation) {
    if (!conversation.room) return;
    try {
      await repairMembers(context.workspace, conversation.id);
    } catch {
      await publish(context, "chat.conversation.changed", { conversation: conversation.id, fields: ["membershipRepair"] }, conversation.id);
    }
  }

  // Matrix is external to the membership transaction. A concurrent withdrawal can invalidate an
  // invitation or group revision while the provider is updating, so restore the committed roster.
  async function commitMembers(context: ExecutionContext, conversation: StoredConversation, next: StoredMember[],
    change: (store: ChatRepository) => Promise<void>) {
    try {
      await carryMembers(conversation, next);
      await repository.atomically(context.workspace, change);
    } catch (cause) {
      await restoreMembers(context, conversation);
      throw cause;
    }
  }

  /** The first position a person added now may read, by what they were given (CHAT-004). */
  async function firstPositionFor(store: ChatRepository, conversation: StoredConversation, grant: HistoryGrant) {
    if (grant.mode === "all") return 0;
    if (grant.mode === "none") return (await store.nextPosition(conversation.workspace)) + 1;
    // The last N messages of the main timeline, not counting the conversation's notices.
    const wanted = grant.count ?? 1;
    let counted = 0;
    let before: number | undefined;
    const at = now();
    for (;;) {
      const page = await store.timeline(conversation.workspace, conversation.id, { thread: "", from: 0, limit: 200, order: "desc", now: at, ...(before !== undefined ? { before } : {}) });
      for (const message of page) {
        if (message.notice) continue;
        if (++counted === wanted) return message.position;
      }
      if (page.length < 200) return counted ? 0 : (await store.nextPosition(conversation.workspace)) + 1;
      before = page[page.length - 1].position;
    }
  }

  async function checkExternalGuest(workspace: string, user: string, kind: "direct" | "group" | "space") {
    const [policies, rules] = await Promise.all([settings.policies(workspace), guestRules(workspace)]);
    if (!rules.allowed) throw new WorkspaceError("forbidden", "Your organization doesn't let guests use Chat.");
    const mode = kind === "space" ? policies.externalSpaces : policies.externalMessaging;
    if (mode === "off") {
      throw new WorkspaceError("forbidden", kind === "space"
        ? "Your organization does not allow spaces with external members."
        : "Your organization does not allow direct or group messages with external people.");
    }
    if (mode === "trusted_domains") {
      if (deps.trustedDomains) {
        await deps.trustedDomains.checkUser(workspace, user, "message", { requireTrusted: true });
      } else if (!rules.domains.length) {
        throw new WorkspaceError("forbidden", "Your organization limits external Chat to trusted partner domains.");
      }
    } else {
      await deps.trustedDomains?.checkUser(workspace, user, "message");
    }
    if (!rules.domains.length) return;
    const [person] = await memberships?.people(workspace, [user]) ?? [];
    const domain = domainOf(person?.email);
    if (!domain || !rules.domains.includes(domain)) throw new WorkspaceError("forbidden", `Guests can be added only from ${rules.domains.join(", ")}.`);
  }

  // In a managed department, being first on the roster is never an appointment.
  async function mayAssignFirstMember(room: StoredConversation) {
    return room.kind === "space" && !room.ownerId && !(await memberships?.departmentSpaceIds?.(room.workspace))?.has(room.id);
  }

  async function addPeople(context: ExecutionContext, conversation: StoredConversation, people: string[], asked: HistoryGrant | undefined, role: ConversationRole = "member", forceActive = false, syncRevision?: number) {
    const { workspace } = context;
    const exclusive = conversation.kind === "space" && await linkedGroups.checkAdmission(workspace, conversation.id, people, repository, syncRevision);
    const [roles, history, policies, existing] = await Promise.all([
      rolesOf(workspace, people),
      settings.history(workspace),
      settings.policies(workspace),
      repository.members(workspace, conversation.id),
    ]);
    const candidates: { user: string; grant: HistoryGrant }[] = [];
    for (const user of [...new Set(people)]) {
      const theirs = roles.get(user);
      if (!theirs) throw new WorkspaceError("invalid_input", "That person is not in this organization. Invite them to the organization first.");
      if (existing.some((member) => member.user === user && member.state === "active")) continue;
      if (theirs === "guest") {
        if (!admitsGuests(conversation) || (conversation.kind !== "space" && conversation.kind !== "group")) {
          throw new WorkspaceError("forbidden", "Only a space or external group conversation that allows guests can have guests (CHAT-062).");
        }
        await checkExternalGuest(workspace, user, conversation.kind === "space" ? "space" : "group");
      }
      // Direct and new conversations give everything; a member added later gets what the one adding chose.
      const policy = policyFor(history, theirs);
      const chosen = conversation.lastPosition === 0 && !existing.length ? { mode: "all" as const } : chosenHistory(policy, asked);
      if (typeof chosen === "string") throw new WorkspaceError("forbidden", chosen);
      candidates.push({ user, grant: chosen });
    }
    if (!candidates.length) return { added: [] as { user: string; grant: HistoryGrant }[], invited: [] as StoredChatInvitation[] };
    const at = now();
    const shouldInvite = !forceActive && !policies.autoAcceptInvitations;
    const toJoin = shouldInvite ? candidates.filter(({ user }) => user === context.actor.id) : candidates;
    const toInvite = shouldInvite ? candidates.filter(({ user }) => user !== context.actor.id) : [];

    async function activeUsers(store: ChatRepository) {
      const members = await store.members(workspace, conversation.id);
      return new Set(members.filter(member => member.state === "active").map(member => member.user));
    }

    const createdInvites: StoredChatInvitation[] = [];
    if (toInvite.length) {
      await repository.atomically(workspace, async (store) => {
        if (conversation.kind === "space") await linkedGroups.checkAdmission(workspace, conversation.id, people, store, syncRevision);
        const active = await activeUsers(store);
        const pending = await store.invitationsForConversation(workspace, conversation.id, "pending");
        const byUser = new Map(pending.map(entry => [entry.user, entry]));
        for (const { user, grant } of toInvite) {
          if (active.has(user)) continue;
          const already = byUser.get(user);
          if (already) {
            createdInvites.push(already);
            continue;
          }
          const invitation: StoredChatInvitation = {
            workspace, id: randomUUID(), conversation: conversation.id, user, invitedBy: context.actor.id,
            role, history: grant, state: "pending", createdAt: at,
          };
          await store.putInvitation(invitation);
          await publish(context, "chat.invitation.created", {
            invitation: invitation.id, conversation: conversation.id, user, invitedBy: context.actor.id,
          }, user);
          createdInvites.push(invitation);
        }
      });
    }

    if (!toJoin.length) return { added: [], invited: createdInvites };
    const next: StoredMember[] = [...existing.filter((member) => !toJoin.some((entry) => entry.user === member.user)), ...toJoin.map(({ user, grant }): StoredMember => ({
      workspace, conversation: conversation.id, user, role, state: "active", firstPosition: 0, history: grant, addedBy: context.actor.id, addedAt: at,
      notify: "default", muted: false, starred: false, changedAt: at,
    }))];
    // A strict group may repopulate an empty room after its last manager left.
    if ((exclusive || await mayAssignFirstMember(conversation)) && !next.some(entry => entry.state === "active" && entry.role === "manager")) {
      const manager = next.find(entry => entry.state === "active" && roles.has(entry.user) && roles.get(entry.user) !== "guest");
      if (manager) manager.role = "manager";
    }
    const firstOwner = conversation.kind === "group" && !conversation.ownerId
      ? toJoin.map(entry => entry.user).filter(user => roles.get(user) !== "guest").sort()[0] : undefined;
    const added: typeof toJoin = [];
    await commitMembers(context, conversation, next, async (store) => {
      // The API and a worker can deliver the same revision. Preserve the first grant and
      // history boundary even if the other process finished while Matrix was updating.
      let present: Set<string> | undefined;
      if (conversation.kind === "space") {
        await linkedGroups.checkAdmission(workspace, conversation.id, people, store, syncRevision);
        present = await activeUsers(store);
        if (syncRevision !== undefined) {
          for (const invite of await store.invitationsForConversation(workspace, conversation.id, "pending")) present.add(invite.user);
        }
      }
      for (const { user, grant } of toJoin) {
        if (present?.has(user)) continue;
        added.push({ user, grant });
        // The first message they may read is found in the transaction that makes them a member: a message is then
        // either before both or after both, which a confirmed message's audience relies on (projection.ts).
        const member = { ...next.find((entry) => entry.user === user)!, firstPosition: await firstPositionFor(store, conversation, grant) };
        await store.putMember(member);
        if (user === firstOwner || !conversation.ownerId && conversation.kind === "space" && member.role === "manager") {
          await assignInitialOwner(store, context, conversation, user);
        }
        await publish(context, "chat.member.added", { conversation: conversation.id, user, role: member.role, history: grant.mode, count: grant.count ?? null }, conversation.id);
        await publish(context, "chat.membership.changed", { conversation: conversation.id, member: true }, user);
      }
      // One notice for the people added together with one grant: "Mei was added and can see the last 50 messages".
      const groups = new Map<string, { grant: HistoryGrant; people: string[] }>();
      for (const { user, grant } of added) {
        const key = JSON.stringify(grant);
        groups.set(key, { grant, people: [...groups.get(key)?.people ?? [], user] });
      }
      if (conversation.lastPosition || existing.length) {
        for (const { grant, people: users } of groups.values()) await notice(store, context, conversation, { kind: "added", by: context.actor.id, people: users, history: grant });
      }
    });
    if (added.length !== toJoin.length) await restoreMembers(context, conversation);
    return { added, invited: createdInvites };
  }

  async function checkRoomControl(store: ChatRepository, room: StoredConversation) {
    const current = await store.conversation(room.workspace, room.id);
    if (!current || current.deletedAt || current.ownerId !== room.ownerId) {
      throw new WorkspaceError("conflict", "Ownership changed. Refresh and try again.");
    }
  }

  /** Two invitations can be accepted together. Only the first internal join fills the vacancy. */
  async function assignInitialOwner(store: ChatRepository, context: ExecutionContext, room: StoredConversation, user: string) {
    const current = await store.conversation(room.workspace, room.id);
    if (current && !current.deletedAt && !current.ownerId) await changeOwner(store, context, current, user);
  }

  async function changeOwner(store: ChatRepository, context: ExecutionContext, room: StoredConversation, ownerId: string | null) {
    await store.setOwner(room.workspace, room.id, ownerId);
    await publish(context, "chat.conversation.changed", { conversation: room.id, fields: ["owner"] }, room.id);
  }

  async function retireMember(context: ExecutionContext, conversation: StoredConversation, user: string,
    reason: "left" | "removed" | "membership" | "guests_off" | "guest", syncRevision?: number, checkManager = false) {
    const { workspace } = context;
    const members = await repository.members(workspace, conversation.id);
    const target = members.find(member => member.user === user && member.state === "active");
    if (!target || reason === "guest" && target.role !== "manager" && conversation.ownerId !== user) return;
    // Conversion to guest ends appointments. Ordinary membership still follows the room's guest policy.
    const replacement: StoredMember = reason === "guest"
      ? { ...target, role: "member", changedAt: now() }
      : { ...target, state: reason === "left" ? "left" : "removed", changedAt: now() };
    let next = members.map(member => member === target ? replacement : member);
    const needsOwner = (conversation.kind === "space" || conversation.kind === "group")
      && (!conversation.ownerId || conversation.ownerId === user);
    let successor: StoredMember | undefined;
    let promoted: StoredMember | undefined;
    if (needsOwner) {
      const roles = await rolesOf(workspace, next.filter(member => member.state === "active").map(member => member.user));
      const eligible = next.filter(member => member.user !== user && member.state === "active" && roles.has(member.user) && roles.get(member.user) !== "guest");
      eligible.sort((left, right) => left.addedAt - right.addedAt || (left.user < right.user ? -1 : 1));
      successor = eligible.find(member => member.role === "manager");
      if (!successor && eligible.length) {
        const managed = conversation.kind === "space" && (await memberships?.departmentSpaceIds?.(workspace))?.has(conversation.id);
        if (!managed) successor = eligible[0];
      }
      if (successor && successor.role !== "manager" && conversation.kind === "space") {
        promoted = { ...successor, role: "manager", changedAt: now() };
        next = next.map(member => member.user === promoted!.user ? promoted! : member);
      }
    }
    await commitMembers(context, conversation, next, async (store) => {
      if (syncRevision !== undefined) {
        await linkedGroups.checkRevision(store, workspace, conversation.id, syncRevision);
        if ((await store.member(workspace, conversation.id, user))?.state !== "active") return;
      }
      await checkRoomControl(store, conversation);
      if (checkManager) {
        const actor = await store.member(workspace, conversation.id, context.actor.id);
        const current = await store.member(workspace, conversation.id, user);
        if (actor?.state !== "active" || current?.state !== "active" || current.role !== target.role ||
          (actor.user !== conversation.ownerId && actor.role !== "manager" && conversation.ownerId)) {
          throw new WorkspaceError("conflict", "Membership changed. Refresh and try again.");
        }
      }
      if (needsOwner) {
        if (successor && (await store.member(workspace, conversation.id, successor.user))?.state !== "active") {
          throw new WorkspaceError("conflict", "The successor has left the conversation.");
        }
        await changeOwner(store, context, conversation, successor?.user ?? null);
      }
      await store.putMember(replacement);
      if (reason === "guest") {
        await publish(context, "chat.member.changed", { conversation: conversation.id, user, role: "member" }, conversation.id);
      } else {
        if (conversation.kind === "space" && reason !== "membership") await linkedGroups.forgetManaged(store, workspace, conversation.id, [user]);
        await publish(context, "chat.member.removed", { conversation: conversation.id, user, reason }, conversation.id);
        await publish(context, "chat.membership.changed", { conversation: conversation.id, member: false }, user);
      }
      if (promoted) {
        await store.putMember(promoted);
        await publish(context, "chat.member.changed", { conversation: conversation.id, user: promoted.user, role: "manager" }, conversation.id);
      }
      if (reason !== "guest") await notice(store, context, conversation, reason === "left" ? { kind: "left", people: [user] } : { kind: "removed", by: context.actor.id, people: [user] });
    });
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Sending, and what the provider gives back.

  async function projectSent(context: ExecutionContext, conversation: StoredConversation, event: ProviderEvent, removal?: Removal, kind?: RemovalKind, mode?: MessageTakeBackMode) {
    const { workspace } = conversation;
    const fileMeta = (event.type === "message" || event.type === "edit") && event.message.files.length > 0 && documents
      ? await resolveFileMeta(documents, workspace, event.message.files)
      : undefined;
    // Ordinary sends with history on incur zero extra settings reads; only history-off sends read the expiry hours.
    const historyOffExpiryHours = event.type === "message"
      && conversation.kind !== "self"
      && conversation.kind !== "ephemeral"
      && conversation.historyEnabled === false
      ? await settings.historyOffExpiryHours(workspace)
      : undefined;
    // Only a message that names someone asks how long the organization holds a mention (MN1).
    const mentionDelaySeconds = event.type === "message" && (event.message.mentions.length > 0 || event.message.everyone) && deps.mentionDelay
      ? await deps.mentionDelay(workspace)
      : undefined;
    const apply = async (roles: ProjectionDeps["roles"]) => {
      const write = async (store: ChatRepository) => {
        const fresh = (await store.conversation(workspace, conversation.id)) ?? conversation;
        return project(store, {
          events, roles, now,
          ...(fileMeta ? { fileMeta } : {}),
          ...(mentionDelaySeconds ? { mentionDelaySeconds } : {}),
          ...(historyOffExpiryHours !== undefined ? { historyOffExpiryHours } : {}),
        }, fresh, event, context, removal, kind, mode);
      };
      if (event.type === "message" && ["direct", "group", "space"].includes(conversation.kind)
        && event.sender && !event.message.app && !event.message.root && !event.message.audience
        && !event.message.everyone && !event.message.mentions.length && !event.message.files.length) {
        const scope = { kind: "post" as const, conversation: conversation.id, message: event.message.id, event: event.eventId, sender: event.sender };
        if (repository.orderedPost && events?.publishOrdered) {
          const committed = await repository.orderedPost(workspace, scope, MAX_LIVE_MEMBERS, async snapshot => {
            let prepared: PreparedPost | undefined;
            await project(repository, {
              events, roles, now, historyOffExpiryHours,
              stage: { snapshot, accept(post) { prepared = post; } },
            }, snapshot.conversation, event, context);
            return prepared;
          }, events.publishOrdered);
          if (committed) return committed.message;
        }
        return scopedWrite(repository, workspace, scope, write);
      }
      return repository.atomically(workspace, write);
    };
    if (event.type === "message" && conversation.kind === "space" && !event.message.root && !event.message.everyone) {
      // Most space messages notify mentions and people who opted into All. Check just their organization roles before
      // entering the writer. The projection reads the current recipients again under the lock.
      const before = await repository.projectionMembers(workspace, conversation.id, mentionedPeople(event.message.mentions));
      const checked = new Set(before.map(member => member.user));
      const roles = await rolesOf(workspace, [...checked]);
      const expanded = new Error("Chat notification recipients changed before projection.");
      try {
        return await apply(async (_workspace, users) => {
          if (users.some(user => !checked.has(user))) throw expanded;
          return roles;
        });
      } catch (error) {
        if (error !== expanded) throw error;
        // A member joined or changed preferences while roles were being read. Retry the normal full snapshot.
      }
    }
    const roles = await rolesBefore(repository, rolesOf, workspace, event.type === "message" ? [conversation.id] : []);
    return apply(roles);
  }

  /**
   * Checks that a post may share its files with the conversation before sending (CHAT-041; the owner's answer of
   * 2026-12-04, item 10): whoever shares must be able to share each file, read as `sharer`. No Drive grant is written
   * here so a rejected `authorize()` or failed provider send leaves no committed grant behind.
   */
  async function checkShare(sharer: ExecutionContext, files: string[], role: SharedRole) {
    if (!files.length) throw new WorkspaceError("invalid_input", "Name the files to share with the conversation.");
    if (!["viewer", "editor"].includes(role)) throw new WorkspaceError("invalid_input", "Share as viewer or editor.");
    if (!authorization || !documents) throw new WorkspaceError("unsupported", "Sharing needs Drive and the authorization service, which this server does not run.");
    const cards = await cardsFor(sharer, files);
    for (const file of files) {
      const card = cards.get(file);
      if (card?.state !== "ok" || !card.canShare) throw new WorkspaceError("forbidden", "You cannot share one of these files. Send it without sharing, or ask its owner.");
    }
  }

  /**
   * Sends a message that shares its files with the conversation (CHAT-041; the owner's answer of 2026-12-04, item 10):
   * `authorize()` runs first inside the provider's send, then the Drive grants are written immediately before the room
   * takes the message so cards open for everyone at once; if granting or sending fails, every grant this call changed
   * is rolled back so a failed send or revoked appointment never leaves a committed Drive grant behind.
   */
  async function sendWithShare<T>(
    context: ExecutionContext,
    conversation: StoredConversation,
    files: string[],
    share: SharedRole | undefined,
    authorize: (() => Promise<void>) | undefined,
    send: (check?: () => Promise<void>) => Promise<T>,
  ): Promise<{ sent: T; shared?: Record<string, SharedRole> }> {
    if (!share) return { sent: await send(authorize) };
    const subject = { kind: CONVERSATION_SUBJECT, id: conversation.id } as never;
    const prior = new Map<string, Role | undefined>();
    const granted: string[] = [];
    let shared: Record<string, SharedRole> | undefined;
    const grantOnce = async () => {
      await authorize?.();
      if (shared) return;
      // Record any existing direct grant on each file so a failed send only rolls back what this call changed.
      for (const file of files) {
        const existing = await authorization!.access?.(context, { workspace: context.workspace, type: "drive.file", id: file }).catch(() => undefined);
        const direct = existing?.grants.find((entry) => !entry.inherited && entry.subject.kind === CONVERSATION_SUBJECT && entry.subject.id === conversation.id);
        prior.set(file, direct?.role);
      }
      for (const file of files) {
        await authorization!.grant(context, { workspace: context.workspace, type: "drive.file", id: file }, subject, share);
        granted.push(file);
      }
      shared = Object.fromEntries(files.map((file) => [file, share])) as Record<string, SharedRole>;
    };
    const rollback = async () => {
      for (const file of [...granted].reverse()) {
        const before = prior.get(file);
        const resource = { workspace: context.workspace, type: "drive.file", id: file };
        if (before) await authorization!.grant(context, resource, subject, before).catch((failure: unknown) => deps.log?.(failure));
        else await authorization!.revoke?.(context, resource, subject).catch((failure: unknown) => deps.log?.(failure));
      }
    };
    try {
      const sent = await send(grantOnce);
      return { sent, shared };
    } catch (error) {
      await rollback();
      throw error;
    }
  }
  /** Keeps on a message what its posting gave the conversation, once it is in the store. */
  async function markShared(workspace: string, id: string, shared: Record<string, SharedRole> | undefined) {
    if (!shared) return;
    await repository.atomically(workspace, async (store) => {
      const stored = await store.message(workspace, id);
      if (stored && !stored.shared) await store.putMessage({ ...stored, shared });
    });
  }

  async function projectOwn(context: ExecutionContext, conversation: StoredConversation, sent: Extract<ProviderEvent, { type: "message" }>) {
    const stored = await projectSent(context, conversation, sent) ?? await repository.message(context.workspace, sent.message.id);
    if (stored?.eventId === sent.eventId && !stored.app && stored.sender === context.actor.id && stored.conversation === conversation.id) return;
    if (stored?.eventId !== sent.eventId) await provider.redact(context.workspace, room(conversation), sent.eventId, "The message id was already in use.");
    throw new WorkspaceError("conflict", "That message id is taken.");
  }

  async function limitRate(context: ExecutionContext, perMinute: number) {
    if (deps.bus?.shared) {
      const key = JSON.stringify(["chat.send", context.workspace, context.actor.id]);
      if (await deps.bus.admit(key, perMinute, 60_000)) return;
      throw new WorkspaceError("rate_limited", `You can send up to ${perMinute} messages a minute. Wait a moment and send again.`);
    }
    const key = `${context.workspace}\u0000${context.actor.id}`;
    const at = now();
    const kept = (recent.get(key) ?? []).filter((time) => time > at - 60_000);
    if (kept.length >= perMinute) throw new WorkspaceError("rate_limited", `You can send up to ${perMinute} messages a minute. Wait a moment and send again.`);
    kept.push(at);
    recent.set(key, kept);
  }

  /** What a conversation is called in its sender's Drive and on a file it was sent in: a space's name, oneself, or the others' names. */
  async function placeName(context: ExecutionContext, conversation: StoredConversation) {
    if (conversation.kind === "space") return conversation.name;
    if (conversation.kind === "self") return context.actor.name;
    const people = await peopleOf(context.workspace, (await repository.members(context.workspace, conversation.id))
      .filter((member) => member.state === "active" && member.user !== context.actor.id).map((member) => member.user));
    return [...people.values()].map((person: ChatPerson) => person.name).join(", ") || "Conversation";
  }

  /** The Drive files a message's text links to: what one pastes or types is sent as much as what one attaches. */
  function linkedFiles(context: ExecutionContext, text: string): string[] {
    const links = deps.resourceLinks?.extract(text, { workspace: context.workspace, limit: 20 }) ?? [];
    return [...new Set(links.filter(({ ref }) => isDriveFileCardType(ref.type)).map(({ ref }) => ref.id))];
  }

  /** The files linked in a message as it stands: its text is the provider's, the links kept with its entry are the first of them. */
  async function filesLinkedIn(context: ExecutionContext, conversation: StoredConversation, stored: StoredMessage): Promise<string[]> {
    const kept = (stored.links ?? []).filter(({ ref }) => isDriveFileCardType(ref.type)).map(({ ref }) => ref.id);
    const event = stored.editEvent ?? stored.eventId;
    const read = (await provider.read(context.workspace, room(conversation), [event]).catch(() => undefined))?.get(event);
    const text = read && contentOf(read)?.text;
    return text ? [...kept, ...linkedFiles(context, text)] : kept;
  }

  /**
   * Records on the files a message carried that they were sent in this conversation (OD3, decision 0093, point 7). The
   * message is sent already: a record Drive cannot write is not a reason to say it was not.
   */
  async function recordSent(context: ExecutionContext, conversation: StoredConversation, files: readonly string[]) {
    if (!files.length || !documents?.sent) return;
    try {
      await documents.sent(callerOf(context), files, { app: "chat", place: conversation.id, resource: CONVERSATION, name: (await placeName(context, conversation)).slice(0, 200) });
    } catch (error) {
      deps.log?.(error);
    }
  }

  interface Draft { text: string; mentions?: Mention[]; everyone?: boolean; files?: string[]; meeting?: MeetingCard }
  async function checkDraft(context: ExecutionContext, conversation: StoredConversation, member: StoredMember, id: string, draft: Draft, options?: { checkFiles?: boolean }) {
    const text = draft.text ?? "";
    const files = [...new Set(draft.files ?? [])];
    if (!text.trim() && !files.length && !draft.meeting) throw new WorkspaceError("invalid_input", "A message needs text, a file or a meeting.");
    if (text.length > MESSAGE_LIMIT) throw new WorkspaceError("invalid_input", `A message has at most ${MESSAGE_LIMIT} characters.`);
    if (files.length > 20) throw new WorkspaceError("invalid_input", "A message carries at most 20 files.");
    const mentions = await draftMentions(context, conversation, id, text, draft.mentions ?? [], deps.registry, deps.connectors, () => deps.organizationGoals?.(context.workspace, conversation.id) ?? Promise.resolve([]),
      () => deps.spaceAgents?.named(context, conversation.id) ?? Promise.resolve(undefined));
    for (const mention of mentions) {
      if (mention.ref.kind === "connector") await checkThirdPartyApp(context.workspace, mention.ref.id);
    }
    const checkFiles = options?.checkFiles !== false;
    const may = (draft.everyone || (checkFiles && files.length)) ? await permissions(context, conversation, member) : undefined;
    if (draft.everyone) must(may!.mentionEveryone);
    if (checkFiles && files.length) must(may!.shareFiles);
    // A file goes into a message only from someone who may open it; reading the message gives nobody access (CHAT-040).
    for (const file of files) {
      if (!documents || !await documents.allowed(callerOf(context), file, "read")) throw new WorkspaceError("forbidden", "You can only send files you can open.");
    }
    if (draft.meeting?.link && !/^(https:\/\/|#\/)/.test(draft.meeting.link)) throw new WorkspaceError("invalid_input", "A meeting's link is an https address or one of the workspace's.");
    return { text, mentions, everyone: Boolean(draft.everyone), files, ...(draft.meeting ? { meeting: draft.meeting } : {}) };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // Voice messages (V3; VOI-033). The recording is kept by the provider with its message; the transcript is made after
  // the message was sent, as the sender, through the models module, and written beside the message by the provider.

  /** Where a transcript ends when there is none to read: the index says so, and the pages hear of it. */
  async function settleTranscript(context: ExecutionContext, conversation: StoredConversation, id: string, state: "none" | "failed") {
    await repository.atomically(conversation.workspace, async (store) => {
      const fresh = await store.message(conversation.workspace, id);
      if (!fresh?.voice || fresh.removedAt || fresh.voice.transcript !== "pending") return;
      await store.putMessage({ ...fresh, voice: { ...fresh.voice, transcript: state } });
      await publish(context, "chat.message.transcribed", { conversation: conversation.id, message: id, thread: fresh.thread || null, state }, conversation.id);
    });
  }

  async function transcribe(context: ExecutionContext, conversation: StoredConversation, id: string, recording: Recording) {
    try {
      const names = [...(await peopleOf(conversation.workspace, (await repository.activeMemberIds(conversation.workspace, conversation.id)).slice(0, HINTS))).values()].map((person) => person.name.slice(0, 100));
      const heard = await models!.transcribe({
        use: CHAT_VOICE_MESSAGE_USE, audio: { bytes: recording.bytes, mediaType: recording.mediaType }, priority: "batch",
        ...(recording.language ? { language: recording.language } : {}), ...(names.length ? { hints: names } : {}),
      }, context);
      const text = heard.text.trim().slice(0, TRANSCRIPT_LIMIT);
      if (!text) return await settleTranscript(context, conversation, id, "none");
      const stored = await repository.message(conversation.workspace, id);
      // Removed while it was being heard: nothing of it is written anywhere.
      if (!stored?.voice || stored.removedAt) return;
      const language = recording.language ?? heard.language;
      const written = await provider.transcript(conversation.workspace, room(conversation), stored.eventId, { id, text, ...(language ? { language } : {}) }, `transcript-${id}`);
      const projected = await projectSent(context, conversation, {
        room: room(conversation), eventId: written.eventId, at: written.at, type: "transcript", target: stored.eventId, ...(language ? { language } : {}),
        message: { id, text, mentions: [], everyone: false, files: [] },
      });
      // Removed between the two: the words do not stay with the provider either.
      if (!projected && (await repository.message(conversation.workspace, id))?.editEvent !== written.eventId) {
        await provider.redact(conversation.workspace, room(conversation), written.eventId, "The voice message was removed.");
      }
    } catch (error) {
      // A recording the speech model cannot read has no transcript; anything else failed and says so.
      const unreadable = error instanceof WorkspaceError && (error.code === "invalid_input" || error.code === "unsupported");
      if (!unreadable) deps.log?.(error);
      await settleTranscript(context, conversation, id, unreadable ? "none" : "failed").catch((failure: unknown) => deps.log?.(failure));
    }
  }

  /** The id a person's conversation with themselves is first made at: see `self`. */
  async function selfId(workspace: string, user: string) {
    const key = (await settings.matrix(workspace))?.jwtKey;
    return `self:${key ? createHmac("sha256", key).update(`chat.self\u0000${workspace}\u0000${user}`).digest("base64url").slice(0, 32) : randomUUID()}`;
  }

  /**
   * Batched due-time expiry sweep for messages with an explicit `expiresAt` deadline (history-off / ephemeral;
   * CHAT-157, CHAT-162). Checks `RETENTION_PORT.canDeleteByPolicy` before any destructive provider redaction,
   * runs provider calls outside DB transactions, tombstones the row with `removedBy: "expiry"` so replay/retry
   * can never resurrect removed content, emits `chat.message.removed`, and records audited policy deletion.
   */
  async function runExpireDue(
    workspace: string,
    limit = 100,
    options?: { dryRun?: boolean; context?: ExecutionContext; asOf?: number },
  ): Promise<{ result: RetentionSweepResult; evaluated: Set<string> }> {
    const ctx = options?.context ?? systemContext(workspace);
    const asOf = options?.asOf ?? now();
    const dryRun = Boolean(options?.dryRun);
    const evaluated = new Set<string>();
    const due = await repository.dueForExpiry(workspace, asOf, Math.max(0, limit));
    let checked = 0;
    let removed = 0;
    let preservedByHold = 0;
    let preservedByRule = 0;
    const convCache = new Map<string, StoredConversation | undefined>();
    const membersCache = new Map<string, string[]>();
    for (const message of due) {
      if (message.notice || !isDueForRemoval(message, asOf)) continue;
      evaluated.add(message.id);
      let ruleId: string | undefined;
      let deletionReason: string | undefined;
      if (deps.retention) {
        if (!membersCache.has(message.conversation)) {
          membersCache.set(message.conversation, await repository.activeMemberIds(workspace, message.conversation));
        }
        const participants = [...new Set([message.sender, ...(membersCache.get(message.conversation) ?? [])])];
        const decision = await deps.retention.canDeleteByPolicy(ctx, {
          app: "chat",
          resourceId: message.id,
          containerId: message.conversation,
          userIds: participants,
          createdAt: message.sentAt,
          asOf,
        });
        if (!decision.allowed) {
          if (decision.blockedBy === "hold") {
            checked++;
            preservedByHold++;
            continue;
          }
          const rule = decision.ruleId ? await deps.retention.getRule?.(ctx, decision.ruleId)?.catch(() => undefined) : undefined;
          if (!rule || rule.action === "keep") {
            checked++;
            preservedByRule++;
            continue;
          }
        } else {
          ruleId = decision.ruleId;
          deletionReason = decision.reason;
        }
      }
      checked++;
      if (dryRun) {
        removed++;
        continue;
      }
      if (!convCache.has(message.conversation)) {
        convCache.set(message.conversation, await repository.conversation(workspace, message.conversation));
      }
      const conversation = convCache.get(message.conversation);
      const state = await repository.atomically(workspace, async (store) => {
        const fresh = await store.message(workspace, message.id);
        if (!fresh || fresh.removedAt !== undefined) return undefined;
        const edit = await store.editState(workspace, message.id);
        if (edit && !edit.retaining) await store.putEditState(workspace, message.id, { ...edit, retaining: true });
        return edit;
      });
      if (!state) continue;
      if (conversation?.room) {
        const roomId = conversation.room;
        const edits = new Set<string>();
        for (const transaction of state.pending) {
          edits.add(await provider.settleEdit(workspace, roomId, message.sender, message.eventId, transaction));
        }
        for (const event of await provider.edits(workspace, roomId, message.eventId)) edits.add(event);
        if (message.editEvent) edits.add(message.editEvent);
        for (const event of [...edits, message.eventId]) {
          await provider.redact(workspace, roomId, event, "Removed by conversation expiry timer.");
        }
      }
      const marked = await repository.atomically(workspace, async (store) => {
        const fresh = await store.message(workspace, message.id);
        if (!fresh || fresh.removedAt !== undefined) return false;
        const { shared: _shared, meeting: _meeting, voice: _voice, links: _links, linkPreview: _linkPreview, ...rest } = fresh;
        const tombstone: StoredMessage = {
          ...rest,
          removedAt: asOf,
          removedBy: "expiry",
          removedKind: "remove",
          removedMode: "remove",
          mentions: [],
          everyone: false,
          files: [],
          hasImage: false,
          hasVideo: false,
          hasLink: false,
          hasFile: false,
        };
        await store.putMessage(tombstone);
        await store.putEditState(workspace, fresh.id, { retaining: false, pending: [] });
        if (!fresh.notice) {
          await events?.publish(
            ctx,
            "chat.message.removed",
            { conversation: fresh.conversation, message: fresh.id, thread: fresh.thread || null, by: "expiry", kind: "remove" },
            { subject: fresh.conversation },
          );
        }
        return true;
      });
      if (marked) {
        removed++;
        if (message.linkPreview) {
          await deps.linkPreviews?.()?.cleanupUnreferenced(workspace, message.linkPreview).catch(() => undefined);
        }
        if (message.voice && message.voice.size > 0) {
          await deps.storageQuota?.addUsageDelta(workspace, "chat", "user", message.sender, -message.voice.size, -1).catch(() => undefined);
        }
        if (!message.notice && deps.retention) {
          await deps.retention.recordPolicyDeletion(ctx, {
            app: "chat",
            resourceType: "chat.message",
            resourceId: message.id,
            ...(ruleId ? { ruleId } : {}),
            count: 1,
            reason: deletionReason || "Removed by Chat history-off / expiry deadline.",
          });
        }
      }
    }
    return {
      result: { dryRun, checked, removed, preservedByHold, preservedByRule, asOf },
      evaluated,
    };
  }

  // ---------------------------------------------------------------------------------------------------------------
  // What the capabilities call.

  /** Check the index without reading 50 message bodies from the provider. Rich pages always go through messageViews. */
  async function checkTimeline(conversation: StoredConversation, member: StoredMember) {
    if (conversation.kind === "ephemeral" || conversation.encrypted || conversation.historyEnabled === false) return;
    const { workspace, user } = member;
    const from = readableFloor(member);
    const at = now();
    const found = await repository.timeline(workspace, conversation.id, { thread: "", from, now: at, limit: PAGE + 1, order: "desc" });
    const rows = found.slice(0, PAGE).reverse();
    const revision = timelineRevision(conversation, member, rows, found.length > PAGE);
    if (!revision) return;
    const ids = rows.map(row => row.id);
    if (repository.pageFeatures) {
      const flags = await repository.pageFeatures(workspace, conversation.id, user, ids);
      if (Object.values(flags).some(Boolean)) return;
    } else {
      const [details, threads] = await Promise.all([
        repository.messageDetails(workspace, user, ids),
        repository.threadDetails(workspace, user, ids.map(root => ({ conversation: conversation.id, root, from })), at),
      ]);
      if (threads.threads.length || threads.follows.length || threads.resolutions.length || Object.values(details).some(entries => entries.length)) return;
    }
    return revision;
  }

  const linkedGroups: ReturnType<typeof groupSpaces> = groupSpaces({
    repository, directory: memberships, now,
    create: async (context, name): Promise<string> => (await service.create(context, { kind: "space", name, people: [] })).id,
    add: async (context, space, users, revision) => { await addPeople(context, space, users, undefined, "member", false, revision); },
    remove: (context, space, user, revision) => retireMember(context, space, user, "membership", revision),
    async checkGuests(context, space, users) {
      const { member } = await within(context, space.id);
      must((await permissions(context, space, member)).addGuests);
      for (const user of users) await checkExternalGuest(context.workspace, user, "space");
    },
    async guestAllowed(workspace, user) {
      if ((await guestRules(workspace)).whoMayAdd === "none") return false;
      try {
        await checkExternalGuest(workspace, user, "space");
        return true;
      } catch (error) {
        if (error instanceof WorkspaceError && error.code === "forbidden") return false;
        throw error;
      }
    },
    invite: async workspace => !(await settings.policies(workspace)).autoAcceptInvitations,
    changed: (context, conversation) => publish(context, "chat.conversation.changed", { conversation, fields: ["groupLinks"] }, conversation),
  });

  const service = {
    linkedGroups,
    repairMembers,
    emoji: emojiService,
    repository,
    rolesOf,
    fillCollages,
    people: peopleOf,

    async permitsDepartment(workspace: string, id: string, allowed: string[]) {
      if (!allowed.length) return false;
      const room = await repository.conversation(workspace, id);
      return Boolean(room && !room.deletedAt && room.department && allowed.includes(room.department)
        && await memberships?.groupExists?.(workspace, room.department));
    },

    async setDepartment(context: ExecutionContext, id: string, department: string | null, expected: string | null) {
      const workspace = context.workspace;
      return repository.atomically(workspace, async store => {
        const check = async () => {
          let allowed = context.scopes.includes("admin");
          if (!allowed) {
            const role = (await memberships?.roles?.(workspace, [context.actor.id]))?.get(context.actor.id);
            allowed = administers(role);
          }
          if (!allowed) {
            if (deps.adminPrivileges) {
              const privScope = await deps.adminPrivileges.scopeForPrivileges({ ...stripAdminPrivilege(context), role: "member" }, ["chat.spaces.manage"]);
              allowed = privScope?.mode === "organization";
            } else {
              allowed = grantedAdminPrivilege(context)?.mode === "organization";
            }
          }
          if (!allowed) throw new WorkspaceError("forbidden", "Only an organization administrator can bind a conversation to a department.");
          if (department && !await memberships?.groupExists?.(workspace, department)) {
            throw new WorkspaceError("not_found", "This department is unavailable.");
          }
        };
        if (memberships?.withTransactionReads) await memberships.withTransactionReads(check);
        else await check();
        const room = await store.conversation(workspace, id);
        if (!room || room.deletedAt) throw notFound();
        if (room.kind !== "group" && room.kind !== "space") throw new WorkspaceError("invalid_input", "Only a group conversation or a space can represent a department.");
        if ((room.department ?? null) !== expected) throw new WorkspaceError("conflict", "The department changed. Reload the conversation before changing it.");
        if (expected !== department) {
          await store.setDepartment(workspace, id, department);
          await publish(context, "chat.conversation.changed", { conversation: id, fields: ["department"] }, id);
        }
        return { conversation: id, department };
      });
    },

    /**
     * The conversations the caller reads now, as the index keeps them, most recent first: no message is read, so the
     * recipient picker may ask at every key it is typed (chat.recipient.search).
     */
    async places(context: ExecutionContext) {
      const role = await callerRole(context);
      const rows = (await repository.activeConversations(context.workspace, context.actor.id))
        .filter(conversation => role !== "guest" || admitsGuests(conversation));
      return rows.sort((left, right) => right.lastActivityAt - left.lastActivityAt || (left.id < right.id ? -1 : 1));
    },

    /** Search needs the reader's history floor and provider room without rendering a conversation preview. */
    async searchConversations(context: ExecutionContext, ids?: readonly string[]) {
      const role = await callerRole(context);
      const rows = await repository.activeConversationMemberships(context.workspace, context.actor.id, ids);
      return rows.filter(({ conversation }) => conversation.kind !== "ephemeral"
        && (conversation.kind !== "self" || conversation.lastPosition > 0)
        && (role !== "guest" || admitsGuests(conversation)));
    },

    /** A live activity update only needs preview content and counters. Never enumerate the room's audience here. */
    async activity(context: ExecutionContext, ids: string[]) {
      const rows = await visibleMemberships(context, ids);
      if (!rows.length) return [];
      const at = now();
      const visible = rows.map(row => row.conversation.id);
      const [{ details, unread }, blocks] = await Promise.all([
        activitySnapshot(context.workspace, context.actor.id, visible, at), blocksFor(context.workspace, context.actor.id),
      ]);
      const counts = new Map(unread.map(entry => [entry.conversation, entry]));
      const previews = rows.map(({ conversation, member }) => {
        const message = details.get(conversation.id)?.last;
        const last = conversation.lastPosition && message && message.position >= readableFloor(member)
          && (conversation.kind === "direct" || !blocks.mine.has(message.sender)) ? message : undefined;
        return { conversation, last };
      });
      const { latest } = await previewViews(context, previews, new Set(), new Map());
      // A provider or a card resolver can be slow. A membership, history
      // grant or preview that changed during that wait must not be reused.
      const reader = await currentReader(context);
      if (!reader) return [];
      const messages = previews.flatMap(item => item.last ? [item.last.id] : []);
      const [memberships, current] = await Promise.all([
        visibleMemberships(reader, visible),
        messages.length ? repository.messagesById(context.workspace, messages) : [],
      ]);
      const members = new Map(memberships.map(item => [item.conversation.id, item]));
      const byId = new Map(current.map(item => [item.id, item]));
      return rows.filter(({ conversation, member }) => {
        const found = members.get(conversation.id);
        return found && found.member.addedAt === member.addedAt && readableFloor(found.member) === readableFloor(member)
          && found.conversation.ephemeralEndedAt === conversation.ephemeralEndedAt;
      }).map(({ conversation, member }) => {
        const id = conversation.id;
        const read = details.get(id)?.read;
        const last = details.get(id)?.last;
        const fresh = last && byId.get(last.id);
        if (last && (!fresh || fresh.conversation !== id || fresh.eventId !== last.eventId || fresh.editEvent !== last.editEvent ||
            fresh.position !== last.position || fresh.removedAt !== last.removedAt ||
            fresh.position < readableFloor(member) || isMessageExpired(fresh, now()))) latest.delete(id);
        const count = conversation.kind === "ephemeral" && conversation.ephemeralEndedAt !== undefined ? undefined : counts.get(id);
        return {
          id, activity: true, ...(conversation.huddle && { huddle: conversation.huddle }), lastActivityAt: conversation.lastActivityAt, hasThreads: Boolean(details.get(id)?.hasThreads),
          unread: count?.unread ?? 0, mentions: count?.mentions ?? 0, threadUnread: count?.threadUnread ?? 0,
          readPosition: read?.position ?? 0, markedUnread: Boolean(read?.markedUnread), last: latest.get(id),
        };
      });
    },

    async conversationIds(context: ExecutionContext) {
      const rows = await visibleMemberships(context);
      orderConversations(rows);
      return rows.map(row => row.conversation.id);
    },

    async commonConversations(context: ExecutionContext, user: string, after?: CommonConversations["next"]): Promise<CommonConversations> {
      const role = await callerRole(context);
      if (context.actor.id === user) return { items: [] };
      const other = (await rolesOf(context.workspace, [user])).get(user);
      if (!other) return { items: [] };
      const limit = 10;
      const rows = await repository.commonConversations(context.workspace, context.actor.id, user, role === "guest" || other === "guest", after, limit + 1);
      const page = rows.slice(0, limit);
      const last = page.at(-1);
      const items: CommonConversations["items"] = page.map(({ id, name, avatarKey }) => ({
        id, name, ...(avatarKey ? { avatarUrl: chatConversationAvatarUrl(id, avatarKey) } : {}),
      }));
      // Resolve only the tiles on this page. A cover needs no profiles unless the group has no title.
      let pending = items.filter(item => !item.avatarUrl || !item.name);
      const size = CHAT_COLLAGE_MAX_MEMBERS;
      for (let offset = 0; pending.length; offset += size) {
        const byRoom = await repository.avatarMemberIds(context.workspace, pending.map(item => item.id), offset, size);
        const ids = [...new Set([...byRoom.values()].flat())];
        if (pending.some(item => !item.name)) ids.push(user);
        const roles = await rolesOf(context.workspace, ids);
        const people = await peopleOf(context.workspace, [...roles.keys()], roles);
        pending = pending.filter(item => {
          const members = byRoom.get(item.id) ?? [];
          const eligible = members.flatMap(id => {
            const person = people.get(id);
            return person && person.state !== "erased" && person.state !== "departed" ? [person] : [];
          });
          if (!item.name) {
            const peer = eligible.find(person => person.id !== user && person.id !== context.actor.id);
            item.name = [people.get(user)?.name, peer?.name].filter(Boolean).join(", ");
          }
          if (item.avatarUrl) return false;
          const tiles = item.avatarPeople ??= [];
          for (const { id, name, picture } of eligible) {
            tiles.push({ id, name, ...(picture ? { picture } : {}) });
            if (tiles.length === size) return false;
          }
          return members.length === size;
        });
      }
      return {
        items,
        ...(rows.length > limit && last ? { next: { lastActivityAt: last.lastActivityAt, id: last.id } } : {}),
      };
    },

    async conversations(context: ExecutionContext, filter: { kind?: ConversationKind; unread?: boolean; starred?: boolean; ids?: string[]; limit?: number } = {}) {
      const rows = (await visibleMemberships(context, filter.ids)).filter(({ conversation, member }) =>
        (!filter.kind || conversation.kind === filter.kind) && (!filter.starred || member.starred));
      orderConversations(rows);
      const views = await conversationViews(context, filter.unread ? rows : rows.slice(0, filter.limit));
      if (!filter.unread) return views;
      return views.filter(view => view.unread > 0 || view.threadUnread > 0 || view.mentions > 0).slice(0, filter.limit);
    },

    async conversation(context: ExecutionContext, id: string, options: { checkTimeline?: boolean; omitPreview?: boolean } = {}) {
      const { conversation, member } = await within(context, id);
      const [[view], revision] = await Promise.all([
        conversationViews(context, [{ conversation, member }], options.omitPreview),
        options.checkTimeline ? checkTimeline(conversation, member) : undefined,
      ]);
      if (revision) view.timelineRevision = revision;
      if (deps.connectors && offersApps(context, conversation)) {
        view.mentionableConnectors = await filterMentionableConnectors(context.workspace, await deps.connectors.list(context.workspace, context.actor.id, "chat"));
      }
      if (deps.organizationGoals && offersGoals(context, conversation)) view.mentionableOrganizationAgents = await deps.organizationGoals(context.workspace, id);
      return view;
    },

    /** Read-only lookup of an existing 1-on-1 DM with `user` (active, departed, or erased); never creates a room (OFF2). */
    async findDirect(context: ExecutionContext, user: string): Promise<{ conversation?: string }> {
      await callerRole(context);
      const other = user.trim();
      if (!other || other === context.actor.id) return {};
      const existing = await repository.direct(context.workspace, directKey(context.actor.id, other));
      if (!existing || existing.deletedAt || existing.kind !== "direct") return {};
      const mine = await repository.member(context.workspace, existing.id, context.actor.id);
      if (!mine || mine.state !== "active") return {};
      return { conversation: existing.id };
    },

    async create(context: ExecutionContext, input: { kind: ConversationKind; people: string[]; name?: string; description?: string; allowsGuests?: boolean; allowExternal?: boolean; discoverable?: boolean; historyEnabled?: boolean; id?: string }) {
      const { workspace } = context;
      const role = await callerRole(context);
      if (!conversationKinds.includes(input.kind)) throw new WorkspaceError("invalid_input", "A conversation is direct, group or space.");
      if (input.kind === "self") throw new WorkspaceError("invalid_input", "Your conversation with yourself is opened with chat.conversation.self, not made.");
      if (input.kind === "ephemeral") throw new WorkspaceError("invalid_input", "An ephemeral conversation is created with chat.ephemeral.create, not chat.conversation.create.");
      const others = [...new Set(input.people.filter((user) => user !== context.actor.id))];
      const roles = await rolesOf(workspace, others);
      const missing = others.filter((user) => !roles.has(user));
      if (missing.length) {
        const missingDisplays = await ownerDisplaysOf(workspace, missing);
        const departedTargets = missing.filter((user) => {
          const state = missingDisplays.get(user)?.state;
          return state === "departed" || state === "erased";
        });
        if (departedTargets.length > 0) {
          if (input.kind === "direct" && others.length === 1 && departedTargets[0] === others[0]) {
            const existing = await repository.direct(workspace, directKey(context.actor.id, others[0]));
            if (existing && !existing.deletedAt) {
              const mine = await repository.member(workspace, existing.id, context.actor.id);
              if (mine?.state === "active") return service.conversation(context, existing.id);
            }
          }
          throw new WorkspaceError("forbidden", "Cannot start a conversation with a departed member.");
        }
        throw new WorkspaceError("invalid_input", "Everyone in a conversation must be in this organization.");
      }
      const [guests, policies] = await Promise.all([guestRules(workspace), settings.policies(workspace)]);
      const guestsAmong = others.filter((user) => roles.get(user) === "guest");
      const allowExternal = Boolean(input.allowsGuests || input.allowExternal);
      if (input.kind === "direct") {
        if (others.length !== 1) throw new WorkspaceError("invalid_input", "A direct message is between you and one other person.");
        if (role === "guest" && (!guests.directMessages || guestsAmong.length)) throw new WorkspaceError("forbidden", "Guests can't start direct messages here.");
        if (role === "guest") await checkExternalGuest(workspace, context.actor.id, "direct");
        for (const guest of guestsAmong) await checkExternalGuest(workspace, guest, "direct");
        const existing = await repository.direct(workspace, directKey(context.actor.id, others[0]));
        if (existing && !existing.deletedAt) {
          const existingMembers = await repository.members(workspace, existing.id);
          const mine = existingMembers.find((entry) => entry.user === context.actor.id);
          const convInvites = await repository.invitationsForConversation(workspace, existing.id);
          if (mine?.state !== "active") {
            const myPending = convInvites.find((inv) => inv.user === context.actor.id && inv.state === "pending");
            if (myPending) {
              await service.respondInvitation(context, { invitation: myPending.id, accept: true });
              return service.conversation(context, existing.id);
            }
            const at = now();
            const joined: StoredMember = {
              workspace, conversation: existing.id, user: context.actor.id, role: "member", state: "active",
              firstPosition: mine?.firstPosition ?? 0, history: mine?.history ?? { mode: "all" },
              addedBy: context.actor.id, addedAt: at, notify: mine?.notify ?? "default",
              muted: mine?.muted ?? false, starred: mine?.starred ?? false,
              ...(mine?.pinnedAt !== undefined ? { pinnedAt: mine.pinnedAt } : {}),
              clearedBeforePosition: mine?.clearedBeforePosition ?? 0,
              changedAt: at,
            };
            const otherUser = others[0];
            const otherMember = existingMembers.find((entry) => entry.user === otherUser);
            const otherPending = convInvites.some((inv) => inv.user === otherUser && inv.state === "pending");
            const addOtherNow = otherMember?.state !== "active" && !otherPending && policies.autoAcceptInvitations;
            const inviteOtherNow = otherMember?.state !== "active" && !otherPending && !policies.autoAcceptInvitations;
            const addedMembers: StoredMember[] = [joined];
            if (addOtherNow) {
              addedMembers.push({
                workspace, conversation: existing.id, user: otherUser, role: "member", state: "active",
                firstPosition: otherMember?.firstPosition ?? 0, history: otherMember?.history ?? { mode: "all" },
                addedBy: context.actor.id, addedAt: at, notify: otherMember?.notify ?? "default",
                muted: otherMember?.muted ?? false, starred: otherMember?.starred ?? false,
                ...(otherMember?.pinnedAt !== undefined ? { pinnedAt: otherMember.pinnedAt } : {}),
                clearedBeforePosition: otherMember?.clearedBeforePosition ?? 0,
                changedAt: at,
              });
            }
            const nextMembers = [
              ...existingMembers.filter((entry) => !addedMembers.some((added) => added.user === entry.user)),
              ...addedMembers,
            ];
            await carryMembers(existing, nextMembers);
            await repository.atomically(workspace, async (store) => {
              for (const added of addedMembers) {
                await store.putMember(added);
                await publish(context, "chat.member.added", { conversation: existing.id, user: added.user, role: "member", history: "all", count: null }, existing.id);
                await publish(context, "chat.membership.changed", { conversation: existing.id, member: true }, added.user);
              }
              if (inviteOtherNow) {
                const invitation: StoredChatInvitation = {
                  workspace, id: randomUUID(), conversation: existing.id, user: otherUser, invitedBy: context.actor.id,
                  role: "member", history: { mode: "all" }, state: "pending", createdAt: at,
                };
                await store.putInvitation(invitation);
                await publish(context, "chat.invitation.created", {
                  invitation: invitation.id, conversation: existing.id, user: otherUser, invitedBy: context.actor.id,
                }, otherUser);
              }
            });
            return service.conversation(context, existing.id);
          }
          if (mine.hiddenThrough !== undefined && existing.lastPosition <= mine.hiddenThrough) {
            await service.preference(context, { conversation: existing.id, hidden: false });
          }
          // Caller is already active on this DM; if the other person previously declined and is neither active nor pending, re-add or re-invite them cleanly.
          const otherUser = others[0];
          const otherMember = existingMembers.find((entry) => entry.user === otherUser);
          const otherPending = convInvites.some((inv) => inv.user === otherUser && inv.state === "pending");
          if (otherMember?.state !== "active" && !otherPending) {
            const at = now();
            if (policies.autoAcceptInvitations) {
              const rejoined: StoredMember = {
                workspace, conversation: existing.id, user: otherUser, role: "member", state: "active",
                firstPosition: otherMember?.firstPosition ?? 0, history: otherMember?.history ?? { mode: "all" },
                addedBy: context.actor.id, addedAt: at, notify: otherMember?.notify ?? "default",
                muted: otherMember?.muted ?? false, starred: otherMember?.starred ?? false,
                ...(otherMember?.pinnedAt !== undefined ? { pinnedAt: otherMember.pinnedAt } : {}),
                clearedBeforePosition: otherMember?.clearedBeforePosition ?? 0,
                changedAt: at,
              };
              const nextMembers = [...existingMembers.filter((entry) => entry.user !== otherUser), rejoined];
              await carryMembers(existing, nextMembers);
              await repository.atomically(workspace, async (store) => {
                await store.putMember(rejoined);
                await publish(context, "chat.member.added", { conversation: existing.id, user: otherUser, role: "member", history: "all", count: null }, existing.id);
                await publish(context, "chat.membership.changed", { conversation: existing.id, member: true }, otherUser);
              });
            } else {
              await repository.atomically(workspace, async (store) => {
                const invitation: StoredChatInvitation = {
                  workspace, id: randomUUID(), conversation: existing.id, user: otherUser, invitedBy: context.actor.id,
                  role: "member", history: { mode: "all" }, state: "pending", createdAt: at,
                };
                await store.putInvitation(invitation);
                await publish(context, "chat.invitation.created", {
                  invitation: invitation.id, conversation: existing.id, user: otherUser, invitedBy: context.actor.id,
                }, otherUser);
              });
            }
          }
          return service.conversation(context, existing.id);
        }
      }
      if (input.kind === "group") {
        if (others.length < 2) throw new WorkspaceError("invalid_input", "A group conversation has at least three people. For two, send a direct message.");
        if (role === "guest" || guestsAmong.length) {
          if (!allowExternal) throw new WorkspaceError("forbidden", "A group conversation has no guests unless external members are allowed (CHAT-062).");
          if (role === "guest") await checkExternalGuest(workspace, context.actor.id, "group");
          for (const guest of guestsAmong) await checkExternalGuest(workspace, guest, "group");
        } else if (allowExternal && policies.externalMessaging === "off") {
          throw new WorkspaceError("forbidden", "Your organization does not allow direct or group messages with external people.");
        }
      }
      const name = (input.name ?? "").trim();
      if (input.kind === "space") {
        if (!name) throw new WorkspaceError("invalid_input", "A space needs a name.");
        if (name.length > 128) throw new WorkspaceError("invalid_input", "A space's name has at most 128 characters.");
        if (role === "guest" && !guests.createSpaces) throw new WorkspaceError("forbidden", "Guests can't make spaces in this organization.");
        if (role === "guest" && !allowExternal) throw new WorkspaceError("forbidden", "Guests can only make spaces that allow external members.");
        if (guestsAmong.length && !allowExternal) throw new WorkspaceError("forbidden", "To add guests, make a space that allows guests.");
        if (allowExternal && !guests.allowed) throw new WorkspaceError("forbidden", "Your organization doesn't let guests use Chat.");
        if (allowExternal && policies.externalSpaces === "off") throw new WorkspaceError("forbidden", "Your organization does not allow spaces with external members.");
        if (role === "guest") await checkExternalGuest(workspace, context.actor.id, "space");
        for (const guest of guestsAmong) await checkExternalGuest(workspace, guest, "space");
      }
      const defaultHistory = policies.historyDefault === "on";
      if (input.historyEnabled !== undefined && input.historyEnabled !== defaultHistory) {
        if (role === "guest") throw new WorkspaceError("forbidden", "Guests can't change conversation history.");
        if (policies.historyDefaultLocked) throw new WorkspaceError("forbidden", "Your organization has locked conversation history.");
        const isAdmin = administers(role) || context.scopes.includes("admin");
        if (policies.historyToggleAllowedBy === "admins" && !isAdmin) {
          throw new WorkspaceError("forbidden", "Only organization administrators can change conversation history.");
        }
        if (policies.historyToggleAllowedBy === "managers" && !isAdmin && input.kind !== "space") {
          throw new WorkspaceError("forbidden", "Only space managers or organization administrators can change conversation history.");
        }
      }
      const historyEnabled = input.historyEnabled ?? defaultHistory;
      const at = now();
      const id = input.id && /^[A-Za-z0-9_-]{8,64}$/.test(input.id) ? input.id : randomUUID();
      if (await repository.conversation(workspace, id)) return service.conversation(context, id);
      const conversation: StoredConversation = {
        workspace, id, kind: input.kind, name: input.kind === "space" ? name : "", ...(input.kind === "space" && input.description?.trim() ? { description: input.description.trim() } : {}),
        allowsGuests: (input.kind === "space" || input.kind === "group") && allowExternal,
        discoverable: input.kind === "space" && Boolean(input.discoverable) && !allowExternal,
        historyEnabled,
        settings: defaultSpaceSettings, ...(input.kind === "direct" ? { directKey: directKey(context.actor.id, others[0]) } : {}),
        ...((input.kind === "space" || input.kind === "group") && role !== "guest" ? { ownerId: context.actor.id } : {}),
        createdBy: context.actor.id, createdAt: at, changedAt: at, lastPosition: 0, lastActivityAt: at, version: 1,
      };
      const immediateUsers = policies.autoAcceptInvitations ? [context.actor.id, ...others] : [context.actor.id];
      if (input.kind === "group" && !conversation.ownerId) {
        const first = immediateUsers.filter(user => roles.has(user) && roles.get(user) !== "guest").sort()[0];
        if (first) conversation.ownerId = first;
      }
      const invitedUsers = policies.autoAcceptInvitations ? [] : others;
      const members: StoredMember[] = immediateUsers.map((user) => ({
        workspace, conversation: id, user, role: input.kind === "space" && user === context.actor.id ? "manager" : "member", state: "active", firstPosition: 0,
        history: { mode: "all" }, addedBy: context.actor.id, addedAt: at, notify: "default", muted: false, starred: false, changedAt: at,
      }));
      conversation.room = await provider.createRoom(workspace, { id, kind: input.kind, name: conversation.name, ...(conversation.description ? { description: conversation.description } : {}) },
        await providerMembers(workspace, members));
      await repository.atomically(workspace, async (store) => {
        await store.putConversation(conversation);
        for (const member of members) await store.putMember(member);
        // A burst of join events can fill unrelated subscribers' queues before
        // they reach the read check. This transaction knows the entire initial
        // membership. Never truncate it or include invitees awaiting acceptance.
        const liveCandidates = immediateUsers.length <= MAX_LIVE_MEMBERS ? immediateUsers : undefined;
        const audience = { subject: id, liveCandidates };
        await events?.publish(context, "chat.conversation.created", { conversation: id, kind: input.kind }, audience);
        for (const member of members) {
          await events?.publish(context, "chat.member.added", { conversation: id, user: member.user, role: member.role, history: "all", count: null }, audience);
          await publish(context, "chat.membership.changed", { conversation: id, member: true }, member.user);
        }
        for (const user of invitedUsers) {
          const invitation: StoredChatInvitation = {
            workspace, id: randomUUID(), conversation: id, user, invitedBy: context.actor.id,
            role: "member", history: { mode: "all" }, state: "pending", createdAt: at,
          };
          await store.putInvitation(invitation);
          await publish(context, "chat.invitation.created", {
            invitation: invitation.id, conversation: id, user, invitedBy: context.actor.id,
          }, user);
        }
        if (input.kind !== "direct") await notice(store, context, conversation, { kind: "created", by: context.actor.id });
      });
      return service.conversation(context, id);
    },

    /** Toggles per-conversation history on or off, honoring the organization's lock (CHT-BP-002). */
    async setHistory(context: ExecutionContext, input: { conversation: string; historyEnabled: boolean }) {
      const { conversation, member } = await within(context, input.conversation);
      must((await permissions(context, conversation, member)).toggleHistory);
      const current = conversation.historyEnabled ?? true;
      if (current === input.historyEnabled) return service.conversation(context, conversation.id);
      const next: StoredConversation = { ...conversation, historyEnabled: input.historyEnabled, changedAt: now(), version: conversation.version + 1 };
      await repository.atomically(context.workspace, async (store) => {
        await store.putConversation(next);
        await publish(context, "chat.conversation.history.changed", {
          conversation: conversation.id, historyEnabled: input.historyEnabled, changedBy: context.actor.id,
        }, conversation.id);
        await publish(context, "chat.conversation.changed", { conversation: conversation.id, fields: ["historyEnabled"] }, conversation.id);
        await notice(store, context, next, { kind: "history", by: context.actor.id, enabled: input.historyEnabled });
      });
      return service.conversation(context, conversation.id);
    },

    /** Lists the caller's pending Chat invitations when `chat.autoAcceptInvitations` is off (CHT-BP-004). */
    async invitations(context: ExecutionContext): Promise<ChatInvitationView[]> {
      await callerRole(context);
      const pending = await repository.invitationsForUser(context.workspace, context.actor.id, "pending");
      if (!pending.length) return [];
      const inviterIds = pending.map((entry) => entry.invitedBy);
      const people = await peopleOf(context.workspace, inviterIds);
      const out: ChatInvitationView[] = [];
      for (const entry of pending) {
        const conv = await repository.conversation(context.workspace, entry.conversation);
        if (!conv || conv.deletedAt) continue;
        const external = conv.allowsGuests || await hasExternalMember(context.workspace, conv.id);
        out.push({
          id: entry.id,
          conversation: conv.id,
          conversationKind: conv.kind,
          conversationName: conv.name,
          external,
          invitedBy: personOf(people, entry.invitedBy),
          role: entry.role,
          state: entry.state,
          createdAt: entry.createdAt,
          ...(entry.respondedAt !== undefined ? { respondedAt: entry.respondedAt } : {}),
        });
      }
      return out;
    },

    /** Accepts or declines a pending Chat invitation (CHT-BP-004). */
    async respondInvitation(context: ExecutionContext, input: { invitation: string; accept: boolean }) {
      const role = await callerRole(context);
      const entry = await repository.invitation(context.workspace, input.invitation);
      if (!entry || entry.user !== context.actor.id) throw new WorkspaceError("not_found", "There is no such invitation.");
      if (entry.state !== "pending") throw new WorkspaceError("conflict", "That invitation has already been answered.");
      const conv = await repository.conversation(context.workspace, entry.conversation);
      if (!conv || conv.deletedAt) throw notFound();
      const at = now();
      const checkPending = async (store: ChatRepository) => {
        if ((await store.invitation(context.workspace, entry.id))?.state !== "pending") {
          throw new WorkspaceError("conflict", "This invitation is no longer pending.");
        }
        if (conv.kind === "space" && input.accept) await linkedGroups.checkAdmission(context.workspace, conv.id, [entry.user], store);
      };
      if (!input.accept) {
        await repository.atomically(context.workspace, async (store) => {
          await checkPending(store);
          await store.putInvitation({ ...entry, state: "declined", respondedAt: at });
          if (conv.kind === "space") await linkedGroups.forgetManaged(store, context.workspace, conv.id, [entry.user]);
          await publish(context, "chat.invitation.responded", {
            invitation: entry.id, conversation: conv.id, user: context.actor.id, accepted: false,
          }, context.actor.id);
        });
        return { invitation: entry.id, conversation: conv.id, accepted: false };
      }
      const exclusive = conv.kind === "space" && await linkedGroups.checkAdmission(context.workspace, conv.id, [entry.user]);
      const existing = await repository.members(context.workspace, conv.id);
      if (role === "guest") {
        if (!admitsGuests(conv)) throw new WorkspaceError("forbidden", "This conversation does not allow guests.");
        await checkExternalGuest(context.workspace, context.actor.id, conv.kind === "space" ? "space" : conv.kind === "group" ? "group" : "direct");
      }
      if (conv.kind === "direct" || conv.kind === "group") {
        const activeIds = existing.filter((member) => member.state === "active").map((member) => member.user);
        if (activeIds.length) {
          const memberRoles = await rolesOf(context.workspace, activeIds);
          for (const memberId of activeIds) {
            if (memberRoles.get(memberId) === "guest") {
              await checkExternalGuest(context.workspace, memberId, conv.kind);
            }
          }
        }
      }
      const alreadyActive = existing.some((member) => member.user === context.actor.id && member.state === "active");
      if (!alreadyActive) {
        const joined: StoredMember = {
          workspace: context.workspace, conversation: conv.id, user: context.actor.id, role: entry.role, state: "active",
          firstPosition: 0, history: entry.history, addedBy: entry.invitedBy, addedAt: at, notify: "default", muted: false, starred: false, changedAt: at,
        };
        if ((exclusive || await mayAssignFirstMember(conv)) && role !== "guest" && !existing.some(member => member.state === "active" && member.role === "manager")) {
          joined.role = "manager";
        }
        const nextMembers = [...existing.filter((member) => member.user !== context.actor.id), joined];
        await commitMembers(context, conv, nextMembers, async (store) => {
          await checkPending(store);
          const member = { ...joined, firstPosition: await firstPositionFor(store, conv, entry.history) };
          await store.putMember(member);
          if (!conv.ownerId && role !== "guest" && (conv.kind === "group" || conv.kind === "space" && member.role === "manager")) {
            await assignInitialOwner(store, context, conv, member.user);
          }
          await store.putInvitation({ ...entry, state: "accepted", respondedAt: at });
          await publish(context, "chat.member.added", {
            conversation: conv.id, user: context.actor.id, role: member.role, history: entry.history.mode, count: entry.history.count ?? null,
          }, conv.id);
          await publish(context, "chat.membership.changed", { conversation: conv.id, member: true }, context.actor.id);
          await publish(context, "chat.invitation.responded", {
            invitation: entry.id, conversation: conv.id, user: context.actor.id, accepted: true,
          }, context.actor.id);
        });
      } else {
        await repository.atomically(context.workspace, async (store) => {
          await checkPending(store);
          await store.putInvitation({ ...entry, state: "accepted", respondedAt: at });
          await publish(context, "chat.invitation.responded", {
            invitation: entry.id, conversation: conv.id, user: context.actor.id, accepted: true,
          }, context.actor.id);
        });
      }
      return { invitation: entry.id, conversation: conv.id, accepted: true };
    },

    /**
     * The caller's conversation with themselves (BRG-012), made the first time it is used. It is found by its key
     * (selfKey), which no other conversation can have, and only a conversation of kind `self` with that key is ever
     * handed out. Its id is an HMAC of the organization and the person under the organization's message server key,
     * in a form chat.conversation.create refuses (a colon), so nobody can make a conversation at it beforehand, nor
     * learn by trying whether someone has one. Two first uses at once make one: the loser takes its person out of
     * the room it made and answers the winner's.
     */
    async self(context: ExecutionContext): Promise<ConversationView> {
      const { workspace } = context;
      await callerRole(context);
      const user = context.actor.id;
      const key = selfKey(user);
      const found = await repository.direct(workspace, key);
      if (found && (found.kind !== "self" || found.directKey !== key || found.createdBy !== user)) {
        throw new WorkspaceError("unavailable", "Your conversation with yourself can't be opened. Ask an administrator to check Chat.");
      }
      const existing = found && !found.deletedAt ? found : undefined;
      if (existing && (await repository.member(workspace, existing.id, user))?.state === "active") return service.conversation(context, existing.id);
      let id = existing?.id ?? await selfId(workspace, user);
      if (!existing && await repository.conversation(workspace, id)) id = `self:${randomUUID()}`;
      const at = now();
      const conversation: StoredConversation = {
        workspace, id, kind: "self", name: "", allowsGuests: false, discoverable: false, settings: defaultSpaceSettings, directKey: key,
        createdBy: user, createdAt: existing?.createdAt ?? at, changedAt: at, lastPosition: existing?.lastPosition ?? 0, lastActivityAt: existing?.lastActivityAt ?? at, version: (existing?.version ?? 0) + 1,
      };
      const member: StoredMember = {
        workspace, conversation: id, user, role: "member", state: "active", firstPosition: 0, history: { mode: "all" }, addedBy: user, addedAt: at,
        notify: "default", muted: false, starred: false, changedAt: at,
      };
      const room = existing?.room ?? await provider.createRoom(workspace, { id, kind: "self", name: "" }, await providerMembers(workspace, [member]));
      if (existing?.room) await provider.setMembers(workspace, room, await providerMembers(workspace, [member]));
      const kept = await repository.atomically(workspace, async (store) => {
        if (!existing && (await store.direct(workspace, key) || await store.conversation(workspace, id))) return false;
        await store.putConversation({ ...conversation, room });
        await store.putMember(member);
        // Made again after its person came back: it was made once, and only their membership is new.
        if (!existing) await publish(context, "chat.conversation.created", { conversation: id, kind: "self" }, id);
        await publish(context, "chat.member.added", { conversation: id, user, role: "member", history: "all", count: null }, id);
        await publish(context, "chat.membership.changed", { conversation: id, member: true }, user);
        return true;
      });
      if (kept) return service.conversation(context, id);
      // Another first use won: the room made here keeps nobody, as a deleted space's does, and the winner is answered.
      await provider.setMembers(workspace, room, []).catch((error: unknown) => deps.log?.(error));
      return service.self(context);
    },

    async update(context: ExecutionContext, input: { conversation: string; name?: string; description?: string; settings?: Partial<SpaceSettings>; discoverable?: boolean; allowsGuests?: boolean; space?: boolean }) {
      const { conversation, member, role } = await within(context, input.conversation);
      const may = await permissions(context, conversation, member);
      let next: StoredConversation = { ...conversation };
      const fields: string[] = [];
      let notices: Notice[] = [];
      if (input.space) {
        if (conversation.kind !== "group") throw new WorkspaceError("invalid_input", "Only a group conversation can be made a space.");
        must(may.manageRoles);
        const name = (input.name ?? "").trim();
        if (!name) throw new WorkspaceError("invalid_input", "A space needs a name.");
        const [policies, guests, activeIds] = await Promise.all([
          settings.policies(context.workspace),
          guestRules(context.workspace),
          repository.activeMemberIds(context.workspace, conversation.id),
        ]);
        const memberRoles = activeIds.length ? await rolesOf(context.workspace, activeIds) : new Map();
        const activeGuests = activeIds.filter((user) => memberRoles.get(user) === "guest");
        if (conversation.allowsGuests || activeGuests.length > 0) {
          if (!guests.allowed) throw new WorkspaceError("forbidden", "Your organization doesn't let guests use Chat.");
          if (policies.externalSpaces === "off") {
            throw new WorkspaceError("forbidden", "Your organization does not allow spaces with external members.");
          }
          for (const guestId of activeGuests) {
            await checkExternalGuest(context.workspace, guestId, "space");
          }
        }
        next = { ...next, kind: "space", name };
        fields.push("kind", "name");
        notices = [{ kind: "space", by: context.actor.id, name }];
      } else if (input.name !== undefined) {
        must(may.rename);
        const name = input.name.trim();
        if (!name || name.length > 128) throw new WorkspaceError("invalid_input", "A space's name has 1 to 128 characters.");
        if (name !== conversation.name) {
          next.name = name;
          fields.push("name");
          notices = [{ kind: "renamed", by: context.actor.id, name }];
        }
      }
      if (input.description !== undefined) {
        must(may.changeSettings);
        next.description = input.description.trim() || undefined;
        fields.push("description");
      }
      if (input.settings) {
        must(may.changeSettings);
        if (input.settings.knowledgeTopics && (conversation.allowsGuests || conversation.encrypted)) throw new WorkspaceError("forbidden", "Knowledge extraction requires an internal space.");
        next.settings = { ...conversation.settings, ...input.settings };
        if (Boolean(next.settings.knowledgeTopics) !== Boolean(conversation.settings.knowledgeTopics)) fields.push("knowledgeTopics");
        fields.push("settings");
      }
      if (input.discoverable !== undefined) {
        must(may.changeSettings);
        if (input.discoverable && next.allowsGuests) throw new WorkspaceError("forbidden", "A space that allows guests cannot be found by browsing (CHAT-006).");
        next.discoverable = input.discoverable;
        fields.push("discoverable");
      }
      if (input.allowsGuests !== undefined && input.allowsGuests !== conversation.allowsGuests) {
        must(may.changeSettings);
        if (input.allowsGuests) throw new WorkspaceError("forbidden", "Whether a space allows guests is chosen when it is made, and can only be turned off (CHAT-062).");
        const members = (await repository.members(context.workspace, conversation.id)).filter((entry) => entry.state === "active");
        const roles = await rolesOf(context.workspace, members.map((entry) => entry.user));
        if (members.some((entry) => roles.get(entry.user) === "guest")) throw new WorkspaceError("conflict", "Remove the space's guests before turning guests off.");
        next.allowsGuests = false;
        fields.push("allowsGuests");
      }
      if (!fields.length) return service.conversation(context, conversation.id);
      next = { ...next, changedAt: now(), version: conversation.version + 1 };
      if (next.room && (fields.includes("name") || fields.includes("description"))) {
        await provider.setRoom(context.workspace, next.room, { ...(fields.includes("name") ? { name: next.name } : {}), ...(fields.includes("description") ? { description: next.description ?? "" } : {}) });
      }
      // A group made a space gives the one who made it its management (CHAT-003).
      const promoted = input.space ? { ...member, role: "manager" as const, changedAt: now() } : undefined;
      if (promoted) await carryMembers(next, (await repository.members(context.workspace, conversation.id)).map((entry) => entry.user === promoted.user ? promoted : entry));
      await repository.atomically(context.workspace, async (store) => {
        await checkRoomControl(store, conversation);
        await store.putConversation(next);
        if (promoted) {
          await store.putMember(promoted);
          if (!conversation.ownerId) await changeOwner(store, context, conversation, promoted.user);
        }
        await publish(context, "chat.conversation.changed", { conversation: conversation.id, fields }, conversation.id);
        for (const value of notices) await notice(store, context, next, value);
      });
      return service.conversation(context, conversation.id);
    },

    async setAvatar(context: ExecutionContext, input: { conversation: string; content: string }) {
      const { conversation, member } = await within(context, input.conversation);
      const perms = await permissions(context, conversation, member);
      must(perms.changeAvatar ?? { allowed: false, why: "managers", reason: "Only managers may change this cover." });
      const { avatarKey } = await avatarStore().put(context.workspace, conversation.id, input.content);
      const previousKey = conversation.avatarKey;
      const next: StoredConversation = { ...conversation, avatarKey, changedAt: now(), version: conversation.version + 1 };
      await repository.atomically(context.workspace, async (store) => {
        await store.putConversation(next);
        await publish(context, "chat.conversation.changed", { conversation: conversation.id, fields: ["avatar"] }, conversation.id);
        await notice(store, context, next, { kind: "avatar", by: context.actor.id, action: "set" });
      });
      if (previousKey && previousKey !== avatarKey) {
        await avatarStore().remove(context.workspace, conversation.id, previousKey);
      }
      return service.conversation(context, conversation.id);
    },

    async clearAvatar(context: ExecutionContext, id: string) {
      const { conversation, member } = await within(context, id);
      const perms = await permissions(context, conversation, member);
      must(perms.changeAvatar ?? { allowed: false, why: "managers", reason: "Only managers may change this cover." });
      if (!conversation.avatarKey) return service.conversation(context, conversation.id);
      const previousKey = conversation.avatarKey;
      const { avatarKey: _removed, ...rest } = conversation;
      const next: StoredConversation = { ...rest, changedAt: now(), version: conversation.version + 1 };
      await repository.atomically(context.workspace, async (store) => {
        await store.putConversation(next);
        await publish(context, "chat.conversation.changed", { conversation: conversation.id, fields: ["avatar"] }, conversation.id);
        await notice(store, context, next, { kind: "avatar", by: context.actor.id, action: "clear" });
      });
      await avatarStore().remove(context.workspace, conversation.id, previousKey);
      return service.conversation(context, conversation.id);
    },

    async canReadAvatar(workspace: string, userId: string, conversationId: string, avatarKey: string): Promise<boolean> {
      const conversation = await repository.conversation(workspace, conversationId);
      if (!conversation || conversation.deletedAt || conversation.avatarKey !== avatarKey) return false;
      const member = await repository.member(workspace, conversationId, userId);
      if (member?.state === "active") return true;
      if (conversation.kind === "space" && conversation.discoverable && !conversation.allowsGuests) {
        const roles = await rolesOf(workspace, [userId]);
        const userRole = roles.get(userId);
        return Boolean(userRole && userRole !== "guest");
      }
      return false;
    },

    async remove(context: ExecutionContext, id: string, asAdministrator = false) {
      const conversation = await repository.conversation(context.workspace, id);
      if (!conversation || conversation.deletedAt) throw notFound();
      if (!asAdministrator) {
        const { member } = await within(context, id);
        must((await permissions(context, conversation, member)).deleteSpace);
      } else if (conversation.kind !== "space") throw new WorkspaceError("invalid_input", "Administrators delete spaces; direct and group conversations stay with their people.");
      const members = (await repository.members(context.workspace, id)).filter((member) => member.state === "active");
      if (conversation.room) await provider.setMembers(context.workspace, conversation.room, []).catch(() => undefined);
      const deletedPreviews: OutsideLinkPreview[] = [];
      for (let position = 0;;) {
        const batch = await repository.messagesAfter(context.workspace, position, 200, id);
        if (!batch.length) break;
        position = batch[batch.length - 1].position;
        for (const msg of batch) {
          if (msg.linkPreview) deletedPreviews.push(msg.linkPreview);
        }
        if (batch.length < 200) break;
      }
      await repository.atomically(context.workspace, async (store) => {
        await checkRoomControl(store, conversation);
        await store.putConversation({ ...conversation, deletedAt: now(), changedAt: now(), version: conversation.version + 1 });
        for (const member of members) {
          await store.putMember({ ...member, state: "removed", changedAt: now() });
          await publish(context, "chat.membership.changed", { conversation: id, member: false }, member.user);
        }
        if (deletedPreviews.length) {
          for (let position = 0;;) {
            const batch = await store.messagesAfter(context.workspace, position, 200, id);
            if (!batch.length) break;
            position = batch[batch.length - 1].position;
            for (const msg of batch) {
              if (!msg.linkPreview) continue;
              const { linkPreview: _lp, ...rest } = msg;
              await store.putMessage(rest);
            }
            if (batch.length < 200) break;
          }
        }
        await publish(context, "chat.conversation.deleted", { conversation: id }, id);
      });
      const previewSvc = deps.linkPreviews?.();
      if (previewSvc) {
        for (const preview of deletedPreviews) {
          await previewSvc.cleanupUnreferenced(context.workspace, preview).catch(() => undefined);
        }
      }
      if (conversation.avatarKey) {
        await avatarStore().remove(context.workspace, id, conversation.avatarKey);
      }
      return { conversation: id, deleted: true };
    },

    async browse(context: ExecutionContext) {
      const role = await callerRole(context);
      if (role === "guest") throw new WorkspaceError("forbidden", "Guests can't browse spaces (CHAT-064).");
      const spaces = await repository.discoverable(context.workspace);
      const mine = new Set((await repository.memberships(context.workspace, context.actor.id)).filter((member) => member.state === "active").map((member) => member.conversation));
      const memberLists = await Promise.all(spaces.map((space) => repository.activeMemberIds(context.workspace, space.id, true)));
      const allIds = [...new Set(memberLists.flat())];
      const [roles, displays] = await Promise.all([rolesOf(context.workspace, allIds), ownerDisplaysOf(context.workspace, allIds)]);
      const avatarIdLists = memberLists.map((ids) =>
        ids.filter((user) => roles.has(user) && displays.get(user)?.state !== "erased").slice(0, CHAT_COLLAGE_MAX_MEMBERS),
      );
      const people = await peopleOf(context.workspace, [...new Set(avatarIdLists.flat())]);
      return spaces.map((space, index) => {
        const activeCount = memberLists[index]!.filter((user) => roles.has(user)).length;
        const avatarPeople = avatarIdLists[index]!.map((user) => personOf(people, user));
        return {
          id: space.id,
          name: space.name,
          ...(space.description ? { description: space.description } : {}),
          ...(space.avatarKey ? { avatarUrl: chatConversationAvatarUrl(space.id, space.avatarKey) } : {}),
          ...(avatarPeople.length ? { avatarPeople } : {}),
          joined: mine.has(space.id),
          joinApproval: Boolean(space.settings.joinApproval),
          memberCount: activeCount,
        };
      });
    },

    async join(context: ExecutionContext, id: string) {
      const role = await callerRole(context);
      if (role === "guest") throw new WorkspaceError("forbidden", "Guests can't join spaces by browsing (CHAT-064).");
      const conversation = await repository.conversation(context.workspace, id);
      if (!conversation || conversation.deletedAt || conversation.kind !== "space" || !conversation.discoverable) throw notFound();
      if (conversation.settings.joinApproval) {
        throw new WorkspaceError("forbidden", "Joining this space requires a manager's approval. Request to join instead.", {
          hint: "Call chat.join.request for this space.", hintCapabilities: ["chat.join.request"],
        });
      }
      await addPeople(context, conversation, [context.actor.id], undefined, "member", true);
      return service.conversation(context, id);
    },

    /** Admits a member into a space once their join request is approved by a manager or matching admission rule (AGH-221). */
    async admitJoin(context: ExecutionContext, id: string, user: string) {
      const conversation = await repository.conversation(context.workspace, id);
      if (!conversation || conversation.deletedAt || conversation.kind !== "space") throw notFound();
      const role = (await rolesOf(context.workspace, [user])).get(user);
      if (!role || role === "guest") throw new WorkspaceError("forbidden", "Only active non-guest members of the organization can be admitted on a join request.");
      const existing = await repository.member(context.workspace, id, user);
      if (existing?.state === "active") return { conversation: id, user, admitted: true };
      await addPeople(context, conversation, [user], undefined, "member", true);
      return { conversation: id, user, admitted: true };
    },

    async leave(context: ExecutionContext, id: string) {
      const { conversation, member } = await within(context, id);
      must((await permissions(context, conversation, member)).leave);
      await retireMember(context, conversation, context.actor.id, "left");
      return { conversation: id, member: false };
    },

    /**
     * Whom a post in the conversation reaches now, by user id, sorted: its active members, the very rows the projection
     * gives a message to (projection.ts), for a confirmation to show and bind (AGP-031).
     */
    async audience(context: ExecutionContext, id: string) {
      const { conversation } = await within(context, id);
      return (await repository.members(context.workspace, conversation.id)).filter((member) => member.state === "active").map((member) => member.user).sort();
    },

    async sendPersonalReport(context: ExecutionContext, input: { recipient: string; id: string; text: string; face: AgentFace }, authorize: () => Promise<void>) {
      const agent = context.actor.agent;
      if (!agent || context.actor.kind !== "person" || input.recipient === context.actor.id || !/^daily-report-[a-f0-9]{48}$/.test(input.id))
        throw new WorkspaceError("forbidden", "A personal report must come from the employee's secretary.");
      await authorize();
      const direct = await service.create(context, { kind: "direct", people: [input.recipient] });
      const { conversation } = await within(context, direct.id);
      const audience = [context.actor.id, input.recipient];
      const check = async () => {
        await authorize();
        await checkPostPermission(context, conversation);
        const members = await service.members(context, direct.id);
        if (conversation.kind !== "direct" || conversation.encrypted || members.length !== 2 || !audience.every(id => members.some(member => member.id === id && !member.external)))
          throw new WorkspaceError("forbidden", "The report must reach only its confirmed internal direct conversation.");
      };
      await check();
      const previous = await repository.message(context.workspace, input.id);
      if (previous && (previous.conversation !== direct.id || previous.sender !== agent.id)) throw new WorkspaceError("conflict", "This report was already delivered.");
      if (!previous) {
        const message: ProviderMessage = { id: input.id, text: input.text, mentions: [], everyone: false, files: [], audience,
          app: { connector: agent.id, requester: context.actor.id, name: agent.name, personalFace: input.face } };
        const sent = await provider.send(context.workspace, room(conversation), context.actor.id, message, input.id, check);
        if (sent.message.id !== input.id || sent.message.app?.connector !== agent.id || sent.message.app.requester !== context.actor.id)
          throw new WorkspaceError("conflict", "This report id belongs to another delivery.");
        await projectSent(context, conversation, sent);
      }
      return { id: input.id, conversation: direct.id };
    },

    async members(context: ExecutionContext, id: string) {
      const { conversation } = await within(context, id);
      const members = (await repository.members(context.workspace, conversation.id)).filter((member) => member.state === "active");
      const roles = await rolesOf(context.workspace, members.map((member) => member.user));
      const people = await peopleOf(context.workspace, members.map((member) => member.user));
      const source = conversation.kind === "space" ? await linkedGroups.sources(context, conversation.id) : undefined;
      return members.filter((member) => {
        if (roles.has(member.user)) return true;
        const state = people.get(member.user)?.state;
        return conversation.kind === "direct" && (state === "departed" || state === "erased");
      }).map((member) => ({
        ...personOf(people, member.user), role: member.role, addedAt: member.addedAt, history: member.history,
        ...(conversation.ownerId === member.user ? { isOwner: true } : {}),
        ...(source && { sources: source(member.user) }),
      }));
    },

    async addMembers(context: ExecutionContext, input: { conversation: string; people: string[]; history?: HistoryGrant }) {
      const { conversation, member } = await within(context, input.conversation);
      const may = await permissions(context, conversation, member);
      const roles = await rolesOf(context.workspace, input.people);
      if (input.people.some((user) => roles.get(user) === "guest")) must(may.addGuests);
      if (input.people.some((user) => roles.get(user) !== "guest")) must(may.addMembers);
      const { added, invited } = await addPeople(context, conversation, input.people, input.history);
      if (conversation.kind === "space" && member.role === "manager") {
        await repository.atomically(context.workspace, store => linkedGroups.forgetManaged(store, context.workspace, conversation.id, input.people));
      }
      return {
        conversation: conversation.id,
        added: added.map(({ user, grant }) => ({ user, history: grant, describes: describeHistory(grant) })),
        ...(invited.length ? { invited: invited.map((entry) => ({ id: entry.id, user: entry.user, history: entry.history, describes: describeHistory(entry.history) })) } : {}),
      };
    },

    async removeMember(context: ExecutionContext, input: { conversation: string; user: string }, asAdministrator = false) {
      let conversation: StoredConversation;
      if (asAdministrator) {
        const found = await repository.conversation(context.workspace, input.conversation);
        if (!found || found.deletedAt) throw notFound();
        conversation = found;
      } else {
        const found = await within(context, input.conversation);
        conversation = found.conversation;
        if (input.user === context.actor.id) return service.leave(context, input.conversation);
        must((await permissions(context, conversation, found.member)).removeMembers);
      }
      // A person's conversation with themselves stays theirs, whoever asks (BRG-012).
      if (conversation.kind === "self") throw new WorkspaceError("forbidden", "Nobody is removed from a person's conversation with themselves.");
      const target = await repository.member(context.workspace, conversation.id, input.user);
      if (!target || target.state !== "active") throw new WorkspaceError("not_found", "That person is not in this conversation.");
      if (!asAdministrator && (conversation.ownerId === target.user || target.role === "manager" && conversation.ownerId !== context.actor.id)) {
        throw new WorkspaceError("forbidden", "Managers cannot remove the owner or another manager.");
      }
      await retireMember(context, conversation, input.user, "removed", undefined, !asAdministrator);
      return { conversation: conversation.id, user: input.user, member: false };
    },

    async setRole(context: ExecutionContext, input: { conversation: string; user: string; role: ConversationRole | "owner" }, asAdministrator = false) {
      const workspace = context.workspace;
      const conversation = await repository.conversation(workspace, input.conversation);
      if (!conversation || conversation.deletedAt) throw notFound();
      if (!asAdministrator) {
        const { member } = await within(context, input.conversation);
        must((await permissions(context, conversation, member)).manageRoles);
      } else if (conversation.kind !== "space") throw new WorkspaceError("invalid_input", "Administrators manage spaces only.");
      const members = await repository.members(workspace, conversation.id);
      const target = members.find(member => member.user === input.user && member.state === "active");
      if (!target) throw new WorkspaceError("not_found", "That person is not in this conversation.");
      const targetRole = (await rolesOf(workspace, [target.user])).get(target.user);
      if (!targetRole || targetRole === "guest") throw new WorkspaceError("forbidden", "Choose an active internal member.");
      const transfer = input.role === "owner";
      if (target.user === conversation.ownerId && input.role === "member") {
        throw new WorkspaceError("conflict", "Transfer ownership before removing the owner's manager role.");
      }
      const role: ConversationRole = input.role === "member" ? "member" : "manager";
      if (target.role === role && (!transfer || target.user === conversation.ownerId)) {
        return { conversation: conversation.id, user: target.user, role: input.role };
      }
      if (role === "member" && conversation.kind === "space" && !members.some(member =>
        member.state === "active" && member.role === "manager" && member.user !== target.user)) {
        throw new WorkspaceError("conflict", "A space must keep at least one manager.");
      }
      const changes = members.filter(member => member.state === "active" &&
        (member.user === target.user || transfer && member.user === conversation.ownerId && member.role !== "manager"));
      const next = members.map(member => changes.includes(member) ? { ...member, role, changedAt: now() } : member);
      await commitMembers(context, conversation, next, async store => {
        await checkRoomControl(store, conversation);
        const acting = await store.member(workspace, conversation.id, context.actor.id);
        if (!asAdministrator && acting?.state !== "active") throw notFound();
        for (const member of changes) {
          const current = await store.member(workspace, conversation.id, member.user);
          if (current?.state !== "active" || current.role !== member.role) throw new WorkspaceError("conflict", "Membership changed. Refresh and try again.");
          if (current.role === role) continue;
          await store.putMember({ ...current, role, changedAt: now() });
          await publish(context, "chat.member.changed", { conversation: conversation.id, user: current.user, role }, conversation.id);
        }
        if (transfer) await changeOwner(store, context, conversation, target.user);
      });
      return { conversation: conversation.id, user: target.user, role: input.role };
    },

    async preference(context: ExecutionContext, input: { conversation?: string; starred?: boolean; pinned?: boolean; hidden?: boolean; blocked?: boolean; muted?: boolean; notify?: NotifyLevel; conversationPausedUntil?: number | null; pausedUntil?: number | null; readReceipts?: boolean; outsideLinkPreviews?: boolean; quickReactions?: string[] }) {
      await callerRole(context);
      const at = now();
      const directChange = input.hidden !== undefined || input.blocked !== undefined;
      const conversation = input.conversation ? (await within(context, input.conversation)).conversation : undefined;
      if (directChange && conversation?.kind !== "direct") throw new WorkspaceError("invalid_input", "Choose a direct conversation.");
      if (input.conversationPausedUntil !== undefined && !input.conversation) throw new WorkspaceError("invalid_input", "Choose a conversation to pause or resume.");
      if (input.pausedUntil !== undefined) {
        await repository.atomically(context.workspace, async (store) => {
          await store.putPause(context.workspace, context.actor.id, input.pausedUntil && input.pausedUntil > at ? input.pausedUntil : undefined);
          await publish(context, "chat.preference.changed", { conversation: null, thread: null }, context.actor.id);
        });
      }
      const policy = await receiptPolicy(context.workspace);
      const enabled = input.readReceipts;
      if (enabled !== undefined) {
        if (policy.mode !== "personal" || context.actor.kind !== "person") {
          throw new WorkspaceError("forbidden", "Read receipts are managed by your organization.");
        }
        await repository.atomically(context.workspace, async store => {
          await store.setReceiptPreference(context.workspace, context.actor.id, enabled);
          await publish(context, "chat.preference.changed", { conversation: null, thread: null }, context.actor.id);
        });
      }
      if (input.outsideLinkPreviews !== undefined && deps.configuration) {
        const place = { organization: context.workspace, user: context.actor.id };
        const current = await deps.configuration.stored("chat.linkPreviews.personal", "user", place);
        await deps.configuration.change("chat.linkPreviews.personal", "user", place, {
          value: input.outsideLinkPreviews,
          expectedVersion: current.version,
          actor: context.actor.id,
        }, context);
      }
      if (input.quickReactions !== undefined && deps.configuration && context.actor.kind === "person") {
        const next = normalizeQuickReactions(input.quickReactions);
        await saveQuickReactions(context, next);
        await publish(context, "chat.preference.changed", { conversation: null, thread: null }, context.actor.id);
      }
      if (conversation) {
        const hasMemberFields = input.starred !== undefined || input.muted !== undefined || input.notify !== undefined || input.conversationPausedUntil !== undefined;
        await repository.atomically(context.workspace, async (store) => {
          const member = await store.member(context.workspace, conversation.id, context.actor.id);
          if (member?.state !== "active") throw notFound();
          if (hasMemberFields) {
            const changed: StoredMember = {
              ...member,
              ...(input.starred !== undefined ? { starred: input.starred } : {}),
              ...(input.muted !== undefined ? { muted: input.muted } : {}),
              ...(input.notify !== undefined ? { notify: input.notify } : {}),
              ...(input.conversationPausedUntil !== undefined ? { conversationPausedUntil: input.conversationPausedUntil && input.conversationPausedUntil > at ? input.conversationPausedUntil : undefined } : {}),
              changedAt: at,
            };
            await store.putMember(changed);
          }
          if (input.pinned !== undefined) {
            const pinnedAt = input.pinned ? (member.pinnedAt ?? at) : null;
            await store.setPin(context.workspace, member.conversation, context.actor.id, pinnedAt, at);
          }
          if (input.blocked !== undefined) {
            const peer = input.blocked ? (await store.activeMemberIds(context.workspace, conversation.id)).find(user => user !== member.user) : null;
            if (peer === undefined) throw new WorkspaceError("invalid_input", "Choose an active direct conversation.");
            await store.setBlockedPeer(context.workspace, conversation.id, member.user, peer, at);
          }
          if (input.hidden !== undefined) {
            await store.setHidden(context.workspace, conversation.id, member.user, input.hidden ? conversation.lastPosition : null, at);
          }
          if (directChange || hasMemberFields || input.pinned !== undefined) {
            await publish(context, "chat.preference.changed", { conversation: member.conversation, thread: null }, context.actor.id);
          }
        });
      }
      const [receipt, pausedUntil, linkPref, quickReactions] = await Promise.all([
        repository.receiptPreference(context.workspace, context.actor.id),
        repository.pausedUntil(context.workspace, context.actor.id),
        settings.linkPreviews(context.workspace, context.actor.id).then((v) => v.personal),
        getQuickReactions(context),
      ]);
      return { pausedUntil: pausedUntil && pausedUntil > now() ? pausedUntil : null, outsideLinkPreviews: linkPref, quickReactions,
        receiptPolicy: policy.mode, readReceipts: policy.mode === "personal" ? receipt.enabled : policy.mode === "on" };
    },

    /** Lists the caller's personal custom sidebar sections in display order, filtering to active accessible conversations. */
    async sections(context: ExecutionContext): Promise<ChatSectionView[]> {
      const role = await callerRole(context);
      const [sections, items, active] = await Promise.all([
        repository.sections(context.workspace, context.actor.id),
        repository.sectionItems(context.workspace, context.actor.id),
        repository.activeConversations(context.workspace, context.actor.id),
      ]);
      const activeIds = new Set(
        active
          .filter((entry) => (role !== "guest" || admitsGuests(entry)) && (entry.kind !== "self" || entry.lastPosition > 0))
          .map((entry) => entry.id),
      );
      const bySection = new Map<string, string[]>();
      for (const item of items) {
        if (!activeIds.has(item.conversation)) continue;
        const list = bySection.get(item.section) ?? [];
        list.push(item.conversation);
        bySection.set(item.section, list);
      }
      return sections.map((entry) => ({
        id: entry.id,
        name: entry.name,
        position: entry.position,
        collapsed: entry.collapsed,
        conversations: bySection.get(entry.id) ?? [],
        createdAt: entry.createdAt,
        changedAt: entry.changedAt,
      }));
    },

    /** Creates a personal custom sidebar section for the caller (Google Chat / Slack style). */
    async createSection(context: ExecutionContext, input: { name: string }): Promise<ChatSectionView> {
      await callerRole(context);
      const name = (input.name ?? "").trim();
      if (!name || name.length > CHAT_SECTION_MAX_NAME) {
        throw new WorkspaceError("invalid_input", `Section name must be between 1 and ${CHAT_SECTION_MAX_NAME} characters.`);
      }
      const at = now();
      const created = await repository.atomically(context.workspace, async (store) => {
        const existing = await store.sections(context.workspace, context.actor.id);
        if (existing.length >= CHAT_SECTION_MAX_COUNT) {
          throw new WorkspaceError("invalid_input", `You can create at most ${CHAT_SECTION_MAX_COUNT} custom sections.`);
        }
        const lower = name.toLowerCase();
        if (existing.some((entry) => entry.name.toLowerCase() === lower)) {
          throw new WorkspaceError("conflict", `A section named "${name}" already exists.`);
        }
        const position = existing.length ? Math.max(...existing.map((entry) => entry.position)) + 1 : 0;
        const entry = {
          workspace: context.workspace,
          id: randomUUID(),
          user: context.actor.id,
          name,
          position,
          collapsed: false,
          createdAt: at,
          changedAt: at,
        };
        await store.putSection(entry);
        await publish(context, "chat.section.changed", { action: "created", section: entry.id, conversation: null }, context.actor.id);
        return entry;
      });
      return {
        id: created.id,
        name: created.name,
        position: created.position,
        collapsed: created.collapsed,
        conversations: [],
        createdAt: created.createdAt,
        changedAt: created.changedAt,
      };
    },

    /** Renames or collapses/expands one of the caller's personal custom sidebar sections. */
    async updateSection(context: ExecutionContext, input: { section: string; name?: string; collapsed?: boolean }): Promise<ChatSectionView> {
      await callerRole(context);
      if (input.name === undefined && input.collapsed === undefined) {
        throw new WorkspaceError("invalid_input", "Specify a new name or collapsed state.");
      }
      let nextName: string | undefined;
      if (input.name !== undefined) {
        nextName = input.name.trim();
        if (!nextName || nextName.length > CHAT_SECTION_MAX_NAME) {
          throw new WorkspaceError("invalid_input", `Section name must be between 1 and ${CHAT_SECTION_MAX_NAME} characters.`);
        }
      }
      const at = now();
      const updated = await repository.atomically(context.workspace, async (store) => {
        const existing = await store.section(context.workspace, context.actor.id, input.section);
        if (!existing) throw new WorkspaceError("not_found", "Section not found.");
        if (nextName !== undefined) {
          const all = await store.sections(context.workspace, context.actor.id);
          const lower = nextName.toLowerCase();
          if (all.some((entry) => entry.id !== existing.id && entry.name.toLowerCase() === lower)) {
            throw new WorkspaceError("conflict", `A section named "${nextName}" already exists.`);
          }
        }
        const next = {
          ...existing,
          ...(nextName !== undefined ? { name: nextName } : {}),
          ...(input.collapsed !== undefined ? { collapsed: Boolean(input.collapsed) } : {}),
          changedAt: at,
        };
        await store.putSection(next);
        await publish(context, "chat.section.changed", { action: "updated", section: next.id, conversation: null }, context.actor.id);
        return next;
      });
      const list = await this.sections(context);
      return list.find((entry) => entry.id === updated.id) ?? {
        id: updated.id, name: updated.name, position: updated.position, collapsed: updated.collapsed,
        conversations: [], createdAt: updated.createdAt, changedAt: updated.changedAt,
      };
    },

    /** Deletes a personal custom sidebar section; any assigned conversations return to their default section. */
    async deleteSection(context: ExecutionContext, input: { section: string }): Promise<{ section: string; deleted: boolean }> {
      await callerRole(context);
      const at = now();
      await repository.atomically(context.workspace, async (store) => {
        const deleted = await store.deleteSection(context.workspace, context.actor.id, input.section);
        if (!deleted) throw new WorkspaceError("not_found", "Section not found.");
        const remaining = await store.sections(context.workspace, context.actor.id);
        if (remaining.length) {
          await store.reorderSections(context.workspace, context.actor.id, remaining.map((entry) => entry.id), at);
        }
        await publish(context, "chat.section.changed", { action: "deleted", section: input.section, conversation: null }, context.actor.id);
      });
      return { section: input.section, deleted: true };
    },

    /** Reorders the caller's personal custom sidebar sections. */
    async reorderSections(context: ExecutionContext, input: { sections: string[] }): Promise<ChatSectionView[]> {
      await callerRole(context);
      const at = now();
      await repository.atomically(context.workspace, async (store) => {
        const existing = await store.sections(context.workspace, context.actor.id);
        const byId = new Set(existing.map((entry) => entry.id));
        const seen = new Set<string>();
        const ordered: string[] = [];
        for (const sectionId of input.sections) {
          if (!byId.has(sectionId)) throw new WorkspaceError("not_found", "Section not found.");
          if (!seen.has(sectionId)) {
            seen.add(sectionId);
            ordered.push(sectionId);
          }
        }
        for (const entry of existing) {
          if (!seen.has(entry.id)) ordered.push(entry.id);
        }
        await store.reorderSections(context.workspace, context.actor.id, ordered, at);
        await publish(context, "chat.section.changed", { action: "reordered", section: null, conversation: null }, context.actor.id);
      });
      return this.sections(context);
    },

    /** Assigns an active conversation to a personal custom section, or moves it back to its default section (`null`). */
    async assignSection(context: ExecutionContext, input: { conversation: string; section: string | null }): Promise<{ conversation: string; section: string | null }> {
      const { conversation } = await within(context, input.conversation);
      const at = now();
      await repository.atomically(context.workspace, async (store) => {
        if (input.section !== null) {
          const target = await store.section(context.workspace, context.actor.id, input.section);
          if (!target) throw new WorkspaceError("not_found", "Section not found.");
        }
        await store.setSectionItem(context.workspace, context.actor.id, conversation.id, input.section, at);
        await publish(context, "chat.section.changed", { action: "assigned", section: input.section, conversation: conversation.id }, context.actor.id);
      });
      return { conversation: conversation.id, section: input.section };
    },

    /** Server-side personal history clear for the caller alone (CHAT-155): monotonic position floor + live inbox sync. */
    async clearHistory(context: ExecutionContext, conversationId: string, hide = false) {
      const { conversation } = await within(context, conversationId);
      if (hide && conversation.kind !== "direct") throw new WorkspaceError("invalid_input", "Choose a direct conversation.");
      const at = now();
      const clearedBeforePosition = await repository.atomically(context.workspace, async (store) => {
        // Capture the highest position across both the main timeline and any thread replies.
        let latest = conversation.lastPosition;
        for (;;) {
          const after = await store.messagesAfter(context.workspace, latest, 500, conversation.id);
          if (!after.length) break;
          latest = after[after.length - 1].position;
          if (after.length < 500) break;
        }
        const floor = await store.clearHistory(context.workspace, conversation.id, context.actor.id, latest, at);
        if (hide) await store.setHidden(context.workspace, conversation.id, context.actor.id, floor, at);
        // Mark the caller's pending notifications at or before the cleared floor as read across timeline and threads.
        const threads = new Set<string>([""]);
        const pending = await store.notifications(context.workspace, context.actor.id, { limit: 500 });
        for (const entry of pending) {
          if (entry.conversation === conversation.id && entry.position <= floor && !entry.readAt) {
            threads.add(entry.thread);
          }
        }
        for (const thread of threads) {
          await store.readNotifications(context.workspace, context.actor.id, conversation.id, thread, floor, at);
        }
        await publish(context, "chat.conversation.cleared", { conversation: conversation.id, clearedBeforePosition: floor }, context.actor.id);
        return floor;
      });
      return { conversation: conversation.id, clearedBeforePosition };
    },

    // A bounded page for one focused device. A cold timeline, rich
    // messages or a longer gap keep the normal HTTP recovery path.
    async liveArrival(context: ExecutionContext, id: string, message: string, after: number) {
      if (context.channel !== "page" || context.actor.kind !== "person" || context.actor.agent) return;
      const { conversation, member } = await within(context, id);
      if (conversation.encrypted || conversation.kind === "ephemeral" || !conversation.lastPosition || conversation.lastPosition <= after) return;
      const limit = after > 0 ? 16 : 1;
      const rows = await repository.timeline(context.workspace, id, {
        thread: "", from: readableFloor(member), after, now: now(), limit: limit + 1, order: "asc",
      });
      const last = rows.at(-1);
      if (!last || rows.length > limit || last.id !== message || last.position !== conversation.lastPosition ||
          rows.some(row => row.app || row.removedAt !== undefined || row.editedAt !== undefined || row.expiresAt !== undefined ||
            row.hasFile || row.hasImage || row.hasVideo || row.hasLink || row.historyEnabled === false ||
            row.voice || row.clip || row.notice || row.meeting || row.files.length || row.links?.length || row.linkPreview ||
            row.mentions.length || row.everyone || row.editEvent || row.unreadExpiresAt !== undefined)) return;
      const at = now();
      const [bodies, { details, unread: [counts] }, blocks] = await Promise.all([
        messageViews(context, conversation, member, rows),
        activitySnapshot(context.workspace, context.actor.id, [id], at),
        conversation.kind === "direct" ? undefined : blocksFor(context.workspace, context.actor.id),
      ]);
      const detail = details.get(id);
      const body = bodies.at(-1);
      if (!body || bodies.length !== rows.length || detail?.last?.id !== message ||
          bodies.some((item, i) => item.id !== rows[i].id || !item.text || item.files.length || item.quote || item.forwarded ||
            item.links?.length || item.meeting || item.linkPreview || item.mentions.length || item.everyone)) return;
      // The room and each message can change independently during hydration.
      const [current, latest] = await Promise.all([
        within(context, id), repository.messagesById(context.workspace, rows.map(row => row.id)),
      ]);
      if (current.conversation.encrypted || current.conversation.kind === "ephemeral" || current.conversation.lastPosition !== last.position ||
          current.member.addedAt !== member.addedAt || readableFloor(current.member) !== readableFloor(member) ||
          latest.length !== rows.length || latest.some((item, i) => item.conversation !== id || item.id !== rows[i].id ||
            item.position !== rows[i].position || item.eventId !== rows[i].eventId || item.editEvent !== rows[i].editEvent ||
            !canReadMessage(current.member, item, now()))) return;
      const activity = {
        id, activity: true, ...(current.conversation.huddle && { huddle: current.conversation.huddle }), lastActivityAt: current.conversation.lastActivityAt, hasThreads: Boolean(detail.hasThreads),
        unread: counts?.unread ?? 0, mentions: counts?.mentions ?? 0, threadUnread: counts?.threadUnread ?? 0,
        readPosition: detail.read?.position ?? 0, markedUnread: Boolean(detail.read?.markedUnread),
        last: blocks?.mine.has(body.sender.id) ? undefined : { id: body.id, sender: body.sender, sentAt: body.sentAt, snippet: snippet(body.text) },
      };
      // Older clients only accept one item at their exact cursor. Name
      // the immediate predecessor so those clients fetch the missing page.
      const previous = rows.at(-2);
      if (previous) return { after: previous.position, message: body, activity, catchUp: { after, messages: bodies.slice(0, -1) } };
      return { after, message: body, activity };
    },

    async messages(context: ExecutionContext, input: { conversation: string; deferCards?: boolean; knownVersions?: string[]; windowToken?: string; forAssistant?: boolean; unreadOnly?: boolean; thread?: string; before?: number; after?: number; around?: string; limit?: number }) {
      const { conversation, member } = await within(context, input.conversation);
      if ((input.forAssistant || context.actor.agent || context.channel === "automation") && (conversation.encrypted || conversation.kind === "ephemeral")) {
        throw new WorkspaceError("forbidden", conversation.kind === "ephemeral"
          ? "An ephemeral conversation cannot be read by an assistant or automated flow."
          : "An end-to-end encrypted conversation cannot be read by an assistant.");
      }
      const at = now();
      const floor = readableFloor(member);
      if (conversation.kind === "ephemeral" && conversation.ephemeralEndedAt !== undefined) {
        return { messages: [], older: false, newer: false, firstPosition: floor };
      }
      const limit = Math.min(Math.max(input.limit ?? PAGE, 1), 200);
      if (input.unreadOnly) {
        if (input.thread !== undefined || input.around !== undefined || input.before !== undefined || input.after !== undefined)
          throw new WorkspaceError("invalid_input", "Read unread messages from the conversation without a thread or page position.");
        const scan = () => repository.unreadMessages(context.workspace, context.actor.id, conversation.id, floor, limit + 1, at);
        const rows = await scan();
        const messages = await messageViews(context, conversation, member, rows.slice(0, limit));
        const current = await within(context, input.conversation);
        if (readableFloor(current.member) !== floor || (input.forAssistant || context.actor.agent || context.channel === "automation") && (current.conversation.encrypted || current.conversation.kind === "ephemeral"))
          throw new WorkspaceError("forbidden", "The selected unread history is no longer available.");
        const latest = await scan();
        if (rows.some((row, index) => latest[index]?.id !== row.id || latest[index]?.editEvent !== row.editEvent))
          throw new WorkspaceError("conflict", "The unread messages changed. Select the conversation again.");
        return { messages, older: false, newer: rows.length > limit, firstPosition: floor };
      }
      const thread = input.thread ?? "";
      let root: ChatMessage | undefined;
      if (thread) {
        const stored = await repository.message(context.workspace, thread);
        if (!stored || stored.conversation !== conversation.id || stored.thread) throw new WorkspaceError("not_found", "There is no such thread.");
        // A root from before what the reader was given or already expired is not shown; its later replies are (CHAT-004, CHAT-150).
        if (stored.position >= floor && !isMessageExpired(stored, at)) [root] = await messageViews(context, conversation, member, [stored]);
      }
      let stored: StoredMessage[];
      let older = false;
      let newer = false;
      const page = (query: { before?: number; after?: number; limit: number; order: "asc" | "desc" }) =>
        repository.timeline(context.workspace, conversation.id, { thread, from: floor, now: at, ...query });
      if (input.around) {
        const target = await oneMessage(context, conversation, member, input.around);
        if (target.thread !== thread) throw messageNotFound();
        const before = await page({ before: target.position, limit: Math.floor(limit / 2) + 1, order: "desc" });
        const after = await page({ after: target.position, limit: Math.ceil(limit / 2) + 1, order: "asc" });
        older = before.length > Math.floor(limit / 2);
        newer = after.length >= Math.ceil(limit / 2);
        stored = [...before.slice(0, Math.floor(limit / 2)).reverse(), target, ...after.slice(0, Math.ceil(limit / 2) - 1)];
      } else if (input.after !== undefined) {
        const found = await page({ after: input.after, limit: limit + 1, order: "asc" });
        newer = found.length > limit;
        stored = found.slice(0, limit);
        older = true;
      } else {
        const found = await page({ ...(input.before !== undefined ? { before: input.before } : {}), limit: limit + 1, order: "desc" });
        older = found.length > limit;
        stored = found.slice(0, limit).reverse();
        newer = input.before !== undefined;
      }
      const defer = input.deferCards && !thread && !conversation.encrypted && conversation.kind !== "ephemeral";
      const latest = !thread && !input.around && input.after === undefined && input.before === undefined && limit === PAGE;
      // Compare real window boundaries. Position gaps alone can be traffic in other conversations.
      const previous = input.windowToken !== undefined && stored.length
        ? windows.find(input.windowToken, stored[0].position) : undefined;
      const known = previous ?? input.knownVersions;
      const sync: TimelineSync | undefined = latest && defer && conversation.historyEnabled !== false && known
        ? { known: new Set(known), versions: new Map(), plain: false } : undefined;
      const messages = await messageViews(context, conversation, member, stored, defer, sync);
      if (sync) {
        // References and quotes can change independently of the event that mentions them.
        for (const item of messages) {
          if (item.unavailable || item.quote || item.mentions.length || item.forwarded || item.approvalCard || item.meeting) {
            sync.versions.set(item.id, "");
          }
        }
      }
      const versions = sync && [...sync.versions.values()];
      // A successful plain delta can use the single header check again on the next visit.
      const plain = sync ? sync.plain && versions?.length === stored.length && versions.every(Boolean)
        : latest && messages.length === stored.length && messages.every(item => !item.unavailable && !item.quote && !item.forwarded &&
          !item.starred && !item.reactions.length && !item.replies?.replies && !item.replies?.following && !item.replies?.resolved &&
          !item.poll && !item.survey && !item.meetingProposal && !item.approvalCard && !item.meeting);
      const revision = plain ? timelineRevision(conversation, member, stored, older) : undefined;
      const delta = versions && previous ? windows.describe(previous, versions, stored.at(-1)!.position) : versions && { versions };
      return { messages, older, newer, ...(root ? { root } : {}), firstPosition: floor, ...(revision && { timelineRevision: revision }), ...delta };
    },

    async messageCards(context: ExecutionContext, input: { conversation: string; messages: string[] }) {
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.encrypted || conversation.kind === "ephemeral") throw messageNotFound();
      const ids = [...new Set(input.messages)];
      if (!ids.length || ids.length > PAGE) throw new WorkspaceError("invalid_input", "Choose up to 50 timeline messages.");
      const visible = async (reader: StoredMember) => {
        const rows = await repository.messagesById(context.workspace, ids);
        const at = now();
        return rows.filter(row => row.conversation === conversation.id && !row.thread && !row.notice && canReadMessage(reader, row, at));
      };
      const readable = await visible(member);
      if (!readable.length) return [];
      const attachments = await attachmentViews(context, [{ conversation, readable }]);
      // A clear, edit or removal can happen while Drive resolves the batch.
      const current = await within(context, conversation.id);
      const latest = new Map((await visible(current.member)).map(row => [row.id, row]));
      return readable.filter(row => latest.get(row.id)?.eventId === row.eventId && latest.get(row.id)?.editEvent === row.editEvent)
        .map(row => ({ id: row.id, ...attachments(row) }));
    },

    async message(context: ExecutionContext, input: { conversation: string; message: string; forAssistant?: boolean }) {
      const { conversation, member, prefetched } = await within(context, input.conversation, input.message);
      const recheck = input.forAssistant || context.actor.agent || context.channel === "automation";
      if (recheck && (conversation.encrypted || conversation.kind === "ephemeral")) throw messageNotFound();
      const stored = await oneMessage(context, conversation, member, input.message, prefetched);
      const [view] = await messageViews(context, conversation, member, [stored]);
      if (!view) throw messageNotFound();
      if (recheck) {
        // Matrix can answer after the source or the reader's standing changed. Check the local index before releasing its text.
        const reader = await currentReader(context);
        if (!reader || context.actor.kind === "person" && !memberships) throw notFound();
        const current = await within(reader, input.conversation);
        if (current.conversation.encrypted || current.conversation.kind === "ephemeral" || current.conversation.room !== conversation.room) throw messageNotFound();
        const latest = await oneMessage(reader, current.conversation, current.member, input.message);
        if (latest.removedAt !== stored.removedAt) throw messageNotFound();
        if ((latest.editEvent ?? latest.eventId) !== (stored.editEvent ?? stored.eventId))
          throw new WorkspaceError("unavailable", "The message changed while Chat was reading it. Read it again.", { retryable: true });
        if (input.forAssistant && !latest.removedAt && !latest.app && !latest.notice && latest.sender !== reader.actor.id && !current.member.muted && current.member.notify !== "none") {
          const root = latest.thread || latest.id;
          const follows = latest.thread && (await repository.follows(reader.workspace, reader.actor.id, conversation.id)).some(follow => follow.thread === root && follow.following);
          // A mention whose marks are still held is no mention for them yet (MN1).
          const named = current.conversation.kind !== "direct" && latest.mentions.includes(reader.actor.id) && !await repository.mentionMarkHeld(reader.workspace, latest.id, reader.actor.id);
          const kind = current.conversation.kind === "direct" ? "direct" : named ? "mention" : follows ? "thread" : undefined;
          if (kind) {
            const replied = async (thread: string) => (await repository.timeline(reader.workspace, conversation.id, {
              thread, from: readableFloor(current.member), after: latest.position, author: reader.actor.id, limit: 1, order: "desc", now: now(),
            })).length > 0;
            const answered = await replied(root) || kind === "direct" && !latest.thread && await replied("");
            view.assistantRelation = { kind, answered };
          }
        }
      }
      return view;
    },

    /** Where a link leads now (CHAT-013, CHAT-044): the conversation, the thread and the message, each still there or not. */
    async locate(context: ExecutionContext, input: { conversation: string; thread?: string; message?: string }) {
      try {
        await within(context, input.conversation);
      } catch (error) {
        if (error instanceof WorkspaceError && (error.code === "not_found" || error.code === "forbidden")) {
          return { conversation: "unavailable" as const, thread: "unknown" as const, message: "unknown" as const, reason: "You no longer have access to this conversation, or it was deleted." };
        }
        throw error;
      }
      const { conversation, member } = await within(context, input.conversation);
      const at = now();
      const floor = readableFloor(member);
      if (conversation.kind === "ephemeral" && conversation.ephemeralEndedAt !== undefined) {
        return {
          conversation: "ok" as const,
          thread: input.thread ? "missing" as const : "none" as const,
          message: input.message ? "missing" as const : "none" as const,
          ...(input.thread || input.message ? { reason: "This ephemeral conversation has ended." } : {}),
        };
      }
      const inspect = async (id?: string) => {
        if (!id) return { state: "none" as const };
        const found = await repository.message(context.workspace, id);
        if (!found || found.conversation !== input.conversation || found.position < floor || isMessageExpired(found, at) || found.removedBy === "expiry") return { state: "missing" as const };
        return { state: found.removedAt ? "removed" as const : "ok" as const, found };
      };
      const threadInfo = await inspect(input.thread);
      let thread = threadInfo.state;
      // A removed root leaves a readable thread as long as a reply survives within this member's history.
      if (thread === "removed" && input.thread) {
        const replies = await repository.threads(context.workspace, input.conversation, [input.thread], floor, at);
        if (replies.length) thread = "ok";
      }
      const messageInfo = await inspect(input.message);
      const message = messageInfo.state;
      const reason = thread === "missing" ? "That thread is no longer in the conversation."
        : thread === "removed" && message !== "ok"
          ? (threadInfo.found?.removedKind === "recall" ? "the source location is unavailable: recalled by its author" : "The message that started the thread was removed.")
        : message === "removed"
          ? (messageInfo.found?.removedKind === "recall" ? "the source location is unavailable: recalled by its author" : "That message was removed.")
        : message === "missing" ? "That message is no longer in the conversation." : undefined;
      return { conversation: "ok" as const, thread, message, ...(reason ? { reason } : {}) };
    },

    async conversationGuestCheck(context: ExecutionContext, conversationId: string): Promise<{ conversation: StoredConversation; hasGuests: boolean }> {
      const { conversation } = await within(context, conversationId);
      const activeIds = await repository.activeMemberIds(context.workspace, conversation.id);
      const roles = await rolesOf(context.workspace, activeIds);
      const hasGuests = [...roles.values()].some((role) => role === "guest");
      return { conversation, hasGuests };
    },

    async send(context: ExecutionContext, input: { conversation: string; text?: string; thread?: string; quote?: string; mentions?: Mention[]; everyone?: boolean; files?: string[]; links?: StoredResourceLink[]; meeting?: MeetingCard; linkPreview?: OutsideLinkPreview | null; id?: string; share?: SharedRole; clip?: MessageClip }, forwardedAudience?: string[], authorize?: () => Promise<void>) {
      const measuring = sendTimings.hasSubscribers;
      const started = measuring ? performance.now() : 0;
      // Every active member admitted by within() may post unless organization policy blocks external messaging.
      const id = input.id && /^[A-Za-z0-9_-]{8,64}$/.test(input.id) ? input.id : randomUUID();
      const { conversation, member, prefetched, messageMissing } = await within(context, input.conversation, id);
      const admitted = measuring ? performance.now() : 0;
      await emojiService.check(context.workspace, input.text, input.mentions, input.everyone);
      if (conversation.kind === "ephemeral") {
        if (conversation.ephemeralEndedAt !== undefined) {
          throw new WorkspaceError("precondition_failed", "This ephemeral conversation has ended.");
        }
        const ephemeralPolicy = await settings.ephemeral(context.workspace);
        if (!ephemeralPolicy.enabled) {
          throw new WorkspaceError("not_enabled", "Ephemeral conversations are turned off by your organization.");
        }
        if (input.files?.length) throw new WorkspaceError("forbidden", "Files and attachments aren't allowed in ephemeral conversations.");
        if (input.links?.length) throw new WorkspaceError("forbidden", "Resource cards aren't allowed in ephemeral conversations.");
        if (input.linkPreview) throw new WorkspaceError("forbidden", "Link previews aren't allowed in ephemeral conversations.");
        if (input.meeting) throw new WorkspaceError("forbidden", "Meetings aren't allowed in ephemeral conversations.");
        if (input.thread) throw new WorkspaceError("forbidden", "Threads aren't allowed in ephemeral conversations.");
        if (input.quote) throw new WorkspaceError("forbidden", "Quoted replies aren't allowed in ephemeral conversations.");
        if (input.everyone) throw new WorkspaceError("forbidden", "Mentioning everyone isn't allowed in ephemeral conversations.");
        if (input.share) throw new WorkspaceError("forbidden", "File sharing isn't allowed in ephemeral conversations.");
        if (input.mentions?.some((entry) => entry.ref.kind !== "person")) {
          throw new WorkspaceError("forbidden", "Apps, connectors, groups, and agents can't be mentioned in ephemeral conversations.");
        }
        if (!(input.text ?? "").trim()) throw new WorkspaceError("invalid_input", "Ephemeral messages require plain text.");
        const participants = [...new Set([context.actor.id, ...(await repository.activeMemberIds(context.workspace, conversation.id))])];
        const at = now();
        const conflict = await ephemeralPreservationConflict(context, {
          resourceId: input.id ?? "ephemeral-send",
          containerId: conversation.id,
          userIds: participants,
          createdAt: at,
          asOf: at,
        });
        if (conflict) {
          throw new WorkspaceError("precondition_failed", conflict.reason, {
            detail: { reason: "legal_hold_conflict", blockedBy: conflict.blockedBy },
          });
        }
      }
      await checkPostPermission(context, conversation);
      // Sent before, perhaps while offline (CAT-04): the same message, not a second one.
      if (id.startsWith("daily-report-")) throw new WorkspaceError("invalid_input", "That message id is reserved for a confirmed personal report.");
      if (id.startsWith("announcement-")) throw new WorkspaceError("invalid_input", "That message id is reserved for reviewed organization announcements.");
      if (id.startsWith("bridge-")) throw new WorkspaceError("invalid_input", "That message id is reserved for incoming private channels.");
      if (id.startsWith("rule-flow-") && (!context.flowStep || !authorize)) throw new WorkspaceError("invalid_input", "That message id is reserved for a customized forwarding rule.");
      if (id.startsWith("fwd-") && !forwardedAudience) throw new WorkspaceError("invalid_input", "That message id is reserved for forwarding.");
      // The primary can check the workspace-wide id in the membership
      // snapshot. Ambiguous misses (including other rooms) still look it up.
      const existing = messageMissing ? undefined : prefetched ?? await repository.message(context.workspace, id);
      if (existing) {
        if (existing.app || existing.conversation !== conversation.id || existing.sender !== context.actor.id) throw new WorkspaceError("conflict", "That message id is taken.");
        if (existing.removedAt !== undefined || isMessageExpired(existing, now())) {
          throw new WorkspaceError("not_found", "That message has already expired or been removed.");
        }
        return service.message(context, { conversation: conversation.id, message: id });
      }
      // Independent reads of the same organization can share a configuration
      // lookup. A retry above consumes no rate limit or extra policy reads.
      const [perMinute, workspaceCards] = await Promise.all([
        settings.perMinute(context.workspace),
        conversation.kind !== "ephemeral" && settings.linkCardsWorkspace(context.workspace),
      ]);
      await limitRate(context, perMinute);
      const checked = measuring ? performance.now() : 0;
      const draft = await checkDraft(context, conversation, member, id, { text: input.text ?? "", mentions: input.mentions, everyone: input.everyone, files: input.files, meeting: input.meeting });
      // A video message (CHAT-166): where the organization lets this person record one, no longer than it says, its one file.
      let clip: MessageClip | undefined;
      if (input.clip) {
        const offer = await settings.capture(context.workspace, context.actor.id);
        if (offer.videoMessage === false) throw new WorkspaceError("forbidden", "Video messages are turned off for you.");
        const longest = offer.videoMessageSeconds ?? VIDEO_MESSAGE_SECONDS;
        // A recorder stops at the limit and its file may run a moment past it.
        if (!(input.clip.seconds > 0) || input.clip.seconds > longest + 1) throw new WorkspaceError("invalid_input", `A video message is at most ${longest} seconds.`);
        if (draft.files.length !== 1) throw new WorkspaceError("invalid_input", "A video message carries its one recording as its file.");
        // Labelled a video message, the file must play as one in every reader's bubble: an uploaded video, not any file.
        const recording = await documents?.entry(context.workspace, draft.files[0]);
        if (!recording || recording.kind !== "upload" || !/^video\//i.test(recording.mediaType ?? "")) {
          throw new WorkspaceError("invalid_input", "A video message's file is an uploaded video recording.");
        }
        clip = { kind: "video", seconds: Math.round(input.clip.seconds * 10) / 10, width: Math.max(0, Math.floor(input.clip.width)), height: Math.max(0, Math.floor(input.clip.height)) };
      }
      const links = conversation.kind === "ephemeral"
        ? []
        : normalizeMessageLinks(deps.resourceLinks, context.workspace, draft.text, input.links, workspaceCards);
      // A board action must never turn into a bare mention when workspace cards are disabled.
      if (!links.length && isTaskMention(draft, input.links)) throw new WorkspaceError("not_enabled", "Task cards are unavailable.");
      let linkPreview: OutsideLinkPreview | undefined;
      if (conversation.kind !== "ephemeral" && input.linkPreview && deps.linkPreviews) {
        const previewSvc = deps.linkPreviews();
        if (previewSvc) {
          const activeIds = await repository.activeMemberIds(context.workspace, conversation.id);
          const memberRoles = await rolesOf(context.workspace, activeIds);
          const hasGuests = [...memberRoles.values()].some((role) => role === "guest");
          linkPreview = await previewSvc.validateForMessage(context, conversation, hasGuests, input.linkPreview);
        }
      }
      let root: StoredMessage | undefined;
      if (input.thread) {
        root = await oneMessage(context, conversation, member, input.thread);
        if (root.thread || root.notice) throw new WorkspaceError("invalid_input", "Reply to a message of the main timeline.");
      }
      const quote = input.quote && await quotedEvent(context, conversation, member, input.quote, input.thread);
      const plannedShared = input.share && draft.files.length ? Object.fromEntries(draft.files.map((file) => [file, input.share])) as Record<string, SharedRole> : undefined;
      const message: ProviderMessage = { id, ...draft, ...(clip ? { clip } : {}), ...(links.length ? { links } : {}), ...(linkPreview ? { linkPreview } : {}), ...(plannedShared ? { shared: plannedShared } : {}), ...(quote && { quote }), ...(draft.mentions.length && personWriting(context) ? { picked: true } : {}), ...(root ? { root: root.eventId } : {}), ...confirmedAudience(context), ...(forwardedAudience && { audience: forwardedAudience }) };
      if (input.share) await checkShare(context, draft.files, input.share);
      const prepared = measuring ? performance.now() : 0;
      const { sent, shared } = await sendWithShare(context, conversation, draft.files, input.share, authorize, async (check) => {
        const written = await provider.send(context.workspace, room(conversation), context.actor.id, message, id, check);
        if (written.message.id !== id || written.message.app || written.sender !== context.actor.id) throw new WorkspaceError("conflict", "That message id is taken.");
        return written;
      });
      const sentAt = measuring ? performance.now() : 0;
      await projectOwn(context, conversation, shared ? { ...sent, message: { ...sent.message, shared } } : sent);
      const projected = measuring ? performance.now() : 0;
      // Where the room's stream projected it first, the sharing is kept now.
      await markShared(context.workspace, id, shared);
      await recordSent(context, conversation, conversation.kind === "ephemeral" ? draft.files : [...new Set([...draft.files, ...linkedFiles(context, draft.text)])]);
      const recorded = measuring ? performance.now() : 0;
      const result = await service.message(context, { conversation: conversation.id, message: id });
      if (measuring) {
        const finished = performance.now();
        sendTimings.publish({
          membership: admitted - started, checks: checked - admitted, draft: prepared - checked,
          provider: sentAt - prepared, projection: projected - sentAt, record: recorded - projected,
          response: finished - recorded, total: finished - started,
        });
      }
      return result;
    },

    /**
     * Posts as the agent appointed to a space (CA1; AGH-210, WSA-031): a message of the agent's own, labeled with its
     * name and whose it is, never one of its person's. Called for `chat.message.send` in the appointment's own run,
     * once the delegations said the call is under it (space-agent.ts). `reader` is the member the agent reads the
     * space as: its person, or for the organization's agent the manager who appointed it. `authorize` reads the
     * appointment again right before the provider takes the message, so a stop that lands meanwhile posts nothing
     * (AGH-004). The agent mentions people only, and never everyone.
     */
    async sendAsAgent(context: ExecutionContext, input: { conversation: string; text?: string; thread?: string; mentions?: Mention[]; files?: string[]; meeting?: MeetingCard; id?: string; share?: SharedRole },
      agent: { id: string; name: string; reader: string; face?: AgentFace; organization?: true; space?: string; cardsAsReader?: true }, authorize: () => Promise<void>, sharer?: ExecutionContext) {
      const entry = agent.space ? await sharedEntry(context.workspace, input.conversation, agent.reader, agent.space)
        : await repository.conversationMembership(context.workspace, input.conversation, agent.reader);
      if (!entry || entry.conversation.deletedAt || entry.member.state !== "active" || entry.conversation.kind !== "space" || entry.conversation.encrypted) throw notFound();
      const { conversation, member } = entry;
      const id = input.id && /^[A-Za-z0-9_-]{8,64}$/.test(input.id) ? input.id : randomUUID();
      if (/^(daily-report-|announcement-|bridge-|rule-flow-|fwd-)/.test(id)) throw new WorkspaceError("invalid_input", "That message id is reserved.");
      const view = async (stored: StoredMessage) => (await messageViews(context, conversation, member, [stored]))[0]!;
      const existing = await repository.message(context.workspace, id);
      if (existing) {
        if (!existing.app || existing.conversation !== conversation.id || existing.sender !== agent.id) throw new WorkspaceError("conflict", "That message id is taken.");
        return view(existing);
      }
      const text = input.text ?? "";
      const files = [...new Set(input.files ?? [])];
      if (!text.trim() && !files.length && !input.meeting) throw new WorkspaceError("invalid_input", "A message needs text, a file or a meeting.");
      if (text.length > MESSAGE_LIMIT) throw new WorkspaceError("invalid_input", `A message has at most ${MESSAGE_LIMIT} characters.`);
      if (files.length > 20) throw new WorkspaceError("invalid_input", "A message carries at most 20 files.");
      if (files.length) must((await permissions(context, conversation, member)).shareFiles);
      if (input.meeting?.link && !/^(https:\/\/|#\/)/.test(input.meeting.link)) throw new WorkspaceError("invalid_input", "A meeting's link is an https address or one of the workspace's.");
      const mentions = await draftMentions(context, conversation, id, text, (input.mentions ?? []).filter(({ ref }) => ref.kind === "person"));
      // A file goes as a card only where the agent may open it, as the run's own context (AGH-001). A public answer
      // (`chat.agent.answer`) is Chat's own act from sources every member may read, chosen as the member the agent
      // reads the space as (AGH-204): its cards are checked as that member, since the run reaches Drive only through
      // what its person granted it.
      const role = agent.cardsAsReader ? (await rolesOf(context.workspace, [agent.reader])).get(agent.reader) : undefined;
      const cards: ExecutionContext | undefined = sharer ?? (!agent.cardsAsReader ? context
        : role && { workspace: context.workspace, role, actor: { id: agent.reader, name: agent.reader, kind: "person" }, scopes: ["read"], channel: "automation", requestId: randomUUID() });
      const sharedAudience = agent.space && agent.cardsAsReader && !input.share && files.length ? await appAudience(context.workspace, conversation) : undefined;
      for (const file of files) {
        if (sharedAudience && await sharedAudience.readable(file)) continue;
        if (!cards || !documents || !await documents.allowed(callerOf(cards), file, "read")) throw new WorkspaceError("forbidden", "The agent can only send files it can open.");
      }
      let root: StoredMessage | undefined;
      if (input.thread) {
        root = await oneMessage(context, conversation, member, input.thread);
        if (root.thread || root.notice) throw new WorkspaceError("invalid_input", "Reply to a message of the main timeline.");
      }
      const plannedShared = input.share && files.length ? Object.fromEntries(files.map((file) => [file, input.share])) as Record<string, SharedRole> : undefined;
      const agentLinks = normalizeMessageLinks(deps.resourceLinks, context.workspace, text, undefined, await settings.linkCardsWorkspace(context.workspace));
      const message: ProviderMessage = {
        id, text, mentions, everyone: false, files, ...(agentLinks.length ? { links: agentLinks } : {}), ...(plannedShared ? { shared: plannedShared } : {}), ...(input.meeting ? { meeting: input.meeting } : {}), ...(root ? { root: root.eventId } : {}),
        app: { connector: agent.id, name: agent.name, requester: agent.reader, ...(agent.space && !agent.organization ? { spaceAgent: true as const, ...(agent.face && { spaceFace: agent.face }) } : agent.organization ? { organizationAgent: true as const } : { personalFace: agent.face ?? firstFace(agent.id) }) },
      };
      // The agent grants a file to the conversation only by posting its card (the owner's answer of 2026-12-04, items 10
      // and 12): checked as the run's own context (or the organizer's when sharing minutes), granted only after
      // authorize() passes and rolled back if the provider's send fails so a revoked appointment leaves no grant behind.
      const shareContext = sharer ?? context;
      if (input.share) await checkShare(shareContext, files, input.share);
      const { sent, shared } = await sendWithShare(shareContext, conversation, files, input.share, authorize, async (check) => {
        const written = await provider.send(context.workspace, room(conversation), agent.id, message, "agent-post-" + id, check);
        if (written.message.id !== id || written.message.app?.connector !== agent.id || written.message.app.requester !== agent.reader) throw new WorkspaceError("conflict", "That message id is taken.");
        return written;
      });
      const stored = await projectSent(context, conversation, shared ? { ...sent, message: { ...sent.message, shared } } : sent) ?? await repository.message(context.workspace, id);
      if (!stored || stored.eventId !== sent.eventId || stored.sender !== agent.id) {
        if (stored?.eventId !== sent.eventId) await provider.redact(context.workspace, room(conversation), sent.eventId, "The message id was already in use.");
        throw new WorkspaceError("conflict", "That message id is taken.");
      }
      if (shared) {
        await markShared(context.workspace, id, shared);
        return view({ ...stored, shared });
      }
      return view(stored);
    },

    /**
     * Sends a voice message (VOI-033): the recording goes to the provider's media store, the message to the timeline
     * or a thread like any other, and its transcript follows in the background where a speech model serves the use.
     */
    async sendVoice(context: ExecutionContext, input: RecordingInput & { conversation: string; thread?: string; quote?: string; id?: string }) {
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.kind === "ephemeral") {
        throw new WorkspaceError("forbidden", "Voice messages aren't available in ephemeral conversations.");
      }
      const id = input.id && /^[A-Za-z0-9_-]{8,64}$/.test(input.id) ? input.id : randomUUID();
      const existing = await repository.message(context.workspace, id);
      if (existing) {
        if (existing.app || existing.conversation !== conversation.id || existing.sender !== context.actor.id) throw new WorkspaceError("conflict", "That message id is taken.");
        return service.message(context, { conversation: conversation.id, message: id });
      }
      const may = await permissions(context, conversation, member);
      must(may.post);
      must(may.voiceMessage);
      await limitRate(context, await settings.perMinute(context.workspace));
      const recording = readRecording(input, (await settings.voice(context.workspace)).maxSeconds);
      let root: StoredMessage | undefined;
      if (input.thread) {
        root = await oneMessage(context, conversation, member, input.thread);
        if (root.thread || root.notice) throw new WorkspaceError("invalid_input", "Reply to a message of the main timeline.");
      }
      const quote = input.quote && await quotedEvent(context, conversation, member, input.quote, input.thread);
      // Asked before anything is kept, so that the message says from the start whether a transcript is coming.
      const heard = models ? (await models.available(CHAT_VOICE_MESSAGE_USE, context).catch(() => undefined))?.state === "ready" : false;
      const media = await provider.putMedia(context.workspace, context.actor.id, { bytes: recording.bytes, mediaType: recording.mediaType, name: recordingName(recording.mediaType) });
      const voice: ProviderVoice = {
        media, mediaType: recording.mediaType, size: recording.bytes.byteLength, seconds: recording.seconds, waveform: recording.waveform,
        ...(recording.language ? { language: recording.language } : {}), transcript: heard ? "pending" : "none",
      };
      const message: ProviderMessage = { id, text: "", mentions: [], everyone: false, files: [], voice, ...(quote && { quote }), ...(root ? { root: root.eventId } : {}), ...confirmedAudience(context) };
      const sent = await provider.send(context.workspace, room(conversation), context.actor.id, message, id);
      await projectOwn(context, conversation, sent);
      await deps.storageQuota?.addUsageDelta(context.workspace, "chat", "user", context.actor.id, recording.bytes.byteLength, 1).catch(() => undefined);
      if (heard && sent.message.voice?.media === media) {
        const work = transcribe(context, conversation, id, recording);
        transcribing.add(work);
        void work.finally(() => transcribing.delete(work));
      }
      return service.message(context, { conversation: conversation.id, message: id });
    },

    /** A voice message's recording, for someone who reads the message: the bytes the provider keeps (VOI-033). */
    async voice(context: ExecutionContext, input: { conversation: string; message: string }) {
      const { conversation, member } = await within(context, input.conversation);
      const stored = await oneMessage(context, conversation, member, input.message);
      if (!stored.voice || stored.removedAt) throw new WorkspaceError("not_found", "There is no such voice message, or it was removed.");
      const kept = await provider.media(context.workspace, stored.voice.media);
      if (!kept) throw new WorkspaceError("not_found", "The recording of this voice message is no longer kept.");
      return {
        conversation: conversation.id, message: stored.id, mediaType: stored.voice.mediaType, size: kept.bytes.byteLength, seconds: stored.voice.seconds,
        audio: Buffer.from(kept.bytes.buffer, kept.bytes.byteOffset, kept.bytes.byteLength).toString("base64"),
      };
    },

    /** Waits for the transcripts being made: what closing the server, and a test, asks. */
    async settled() {
      while (transcribing.size) await Promise.allSettled([...transcribing]);
    },

    async edit(context: ExecutionContext, input: { conversation: string; message: string; text: string; mentions?: Mention[]; everyone?: boolean; links?: StoredResourceLink[]; linkPreview?: OutsideLinkPreview | null }) {
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.kind === "ephemeral") {
        throw new WorkspaceError("forbidden", "Messages in an ephemeral conversation cannot be edited.");
      }
      const stored = await oneMessage(context, conversation, member, input.message);
      if (stored.app || stored.sender !== context.actor.id || stored.notice) throw new WorkspaceError("forbidden", "Only its author edits a message.");
      if (stored.removedAt) throw new WorkspaceError("conflict", "That message was removed.");
      await emojiService.check(context.workspace, input.text, input.mentions, input.everyone);
      if (stored.voice) throw new WorkspaceError("invalid_input", "A voice message's text is its transcript and cannot be edited. Remove it and record again.");
      await checkPostPermission(context, conversation);
      // CHAT-156: enforce independent admin edit switch and age window on authors' own ordinary messages.
      const windows = await settings.messageWindows(context.workspace);
      if (!windows.editEnabled) {
        throw new WorkspaceError("forbidden", "Your organization does not allow editing sent messages.", {
          detail: { reason: "edit_disabled" },
          retryable: false,
        });
      }
      if (windows.editWindowMinutes > 0 && now() - stored.sentAt > windows.editWindowMinutes * 60_000) {
        throw new WorkspaceError("precondition_failed", formatMessageWindowError("edited", windows.editWindowMinutes), {
          detail: { reason: "edit_window_passed", windowMinutes: windows.editWindowMinutes },
          retryable: false,
        });
      }
      const draft = await checkDraft(context, conversation, member, stored.id, { text: input.text, mentions: input.mentions, everyone: input.everyone, files: stored.files, ...(stored.meeting ? { meeting: stored.meeting } : {}) }, { checkFiles: false });
      const links = normalizeMessageLinks(deps.resourceLinks, context.workspace, draft.text, input.links, await settings.linkCardsWorkspace(context.workspace));
      const previousPreview = stored.linkPreview;
      let nextPreview: OutsideLinkPreview | undefined;
      const previewSvc = deps.linkPreviews?.();
      if (input.linkPreview === null) {
        nextPreview = undefined;
      } else if (input.linkPreview !== undefined) {
        if (previewSvc) {
          const activeIds = await repository.activeMemberIds(context.workspace, conversation.id);
          const memberRoles = await rolesOf(context.workspace, activeIds);
          const hasGuests = [...memberRoles.values()].some((role) => role === "guest");
          nextPreview = await previewSvc.validateForMessage(context, conversation, hasGuests, input.linkPreview);
        }
      } else if (previousPreview) {
        const nextUrl = extractFirstOutsideUrl(draft.text, deps.publicUrl);
        if (!nextUrl) {
          nextPreview = undefined;
        } else if (nextUrl === previousPreview.url) {
          // Link unchanged: keep existing stored preview without refetching.
          nextPreview = previousPreview;
        } else if (previewSvc) {
          nextPreview = (await previewSvc.preview(context, { url: nextUrl, conversation: conversation.id }).catch(() => ({ preview: null }))).preview ?? undefined;
        }
      }
      const message: ProviderMessage = { id: stored.id, ...draft, ...(links.length ? { links } : {}), ...(nextPreview ? { linkPreview: nextPreview } : {}) };
      const linked = linkedFiles(context, draft.text);
      const linkedBefore = linked.length ? [...stored.files, ...await filesLinkedIn(context, conversation, stored)] : [];
      const transaction = `edit-${randomUUID()}`;
      await repository.atomically(context.workspace, async (store) => {
        const state = await store.editState(context.workspace, stored.id);
        if (!state || state.retaining) throw messageNotFound();
        await store.putEditState(context.workspace, stored.id, { ...state, pending: [...state.pending, transaction] });
      });
      const sent = await provider.edit(context.workspace, room(conversation), context.actor.id, stored.eventId, message, transaction);
      const [roles, fileMeta] = await Promise.all([
        rolesBefore(repository, rolesOf, context.workspace, [conversation.id]),
        message.files.length > 0 && documents ? resolveFileMeta(documents, context.workspace, message.files) : Promise.resolve(undefined),
      ]);
      await repository.atomically(context.workspace, async (store) => {
        const state = await store.editState(context.workspace, stored.id);
        if (!state || state.retaining) throw messageNotFound();
        await project(store, { events, roles, ...(fileMeta ? { fileMeta } : {}), now }, conversation, { room: room(conversation), eventId: sent.eventId, at: sent.at,
          sender: context.actor.id, type: "edit", target: stored.eventId, message }, context);
        await store.putEditState(context.workspace, stored.id, { ...state, pending: state.pending.filter((id) => id !== transaction) });
      });
      if (previewSvc && previousPreview && (previousPreview.imageKey !== nextPreview?.imageKey || previousPreview.faviconUrl !== nextPreview?.faviconUrl)) {
        await previewSvc.cleanupUnreferenced(context.workspace, previousPreview).catch(() => undefined);
      }
      // A link the edit put in is sent by it; those that were there were recorded when the message went.
      await recordSent(context, conversation, linked.filter((file) => !linkedBefore.includes(file)));
      return service.message(context, { conversation: conversation.id, message: stored.id });
    },

    async removeMessage(context: ExecutionContext, input: { conversation?: string; message: string }, asAdministrator = false): Promise<RemoveMessageResult> {
      let conversation: StoredConversation;
      let by: RedactionDecision["by"] | undefined;
      let stored: StoredMessage;
      let own = false;
      let isSpaceManager = false;
      const conversationId = input.conversation ?? (await repository.message(context.workspace, input.message))?.conversation;
      if (!conversationId) throw messageNotFound();
      const policy = await settings.takeBack(context.workspace);
      const isUndo = Boolean(context.correlationId?.startsWith("identity.undo:"));
      const isAgentCaller = Boolean(context.actor.agent || context.delegation);
      if (asAdministrator) {
        const found = await repository.conversation(context.workspace, conversationId);
        const message = found && await repository.message(context.workspace, input.message);
        if (!found || !message || message.conversation !== found.id) throw messageNotFound();
        conversation = found;
        stored = message;
        by = "administrator";
      } else {
        const isAdminPerson = context.actor.kind === "person" && !isAgentCaller && (context.role === "owner" || context.role === "admin");
        const direct = await repository.message(context.workspace, input.message);
        const directConv = direct && direct.conversation === conversationId ? await repository.conversation(context.workspace, conversationId) : undefined;
        if (!isUndo && !isAgentCaller && isAdminPerson && direct && directConv && !directConv.deletedAt && (direct.app?.personalFace || direct.app?.organizationAgent || direct.app?.spaceAgent)) {
          conversation = directConv;
          stored = direct;
          by = "administrator";
        } else {
          const found = await within(context, conversationId);
          conversation = found.conversation;
          stored = await oneMessage(context, conversation, found.member, input.message);
          const ownPerson = !stored.app && stored.sender === context.actor.id;
          const ownAgentPost = Boolean(
            stored.app
            && (stored.app.personalFace || stored.app.organizationAgent || stored.app.spaceAgent)
            && (context.actor.agent?.id === stored.sender || (isUndo && stored.app.requester === context.actor.id)),
          );
          own = ownPerson || ownAgentPost;
          isSpaceManager = !isUndo && !isAgentCaller && conversation.kind === "space" && found.member.role === "manager" && context.role !== "guest";
          // The author takes back their own; a space's managers remove anyone's (CHAT-003, CHAT-012, CHAT-113).
          if (!own && !isSpaceManager) {
            throw new WorkspaceError("forbidden", "Only its author, or a manager of the space, removes a message.");
          }
        }
      }
      if (stored.notice) throw new WorkspaceError("invalid_input", "A notice of the conversation is not a message.");
      const approvalCards = deps.approvalCards
        ? await deps.approvalCards(context, conversation.id, [stored.id]).catch(() => new Map())
        : undefined;
      if (approvalCards?.has(stored.id)) {
        throw new WorkspaceError("invalid_input", "An approval card cannot be removed or recalled.");
      }
      const meetingPolls = await repository.spaceMeetingsByMessages(context.workspace, [stored.id]);
      if (meetingPolls.some((entry) => entry.pollMessageId === stored.id)) {
        throw new WorkspaceError("invalid_input", "A meeting poll cannot be removed or recalled.");
      }
      if (stored.removedAt) {
        return {
          conversation: conversation.id,
          message: stored.id,
          removed: true,
          mode: stored.removedKind === "recall" ? "recall" : "remove",
        };
      }
      const isEphemeral = conversation.kind === "ephemeral";
      if (!by) {
        if (own) {
          if (isEphemeral) {
            by = "author";
          } else {
            // CHAT-156: enforce independent admin delete switch and age window on authors' own ordinary messages,
            // while preserving window-free moderation for space managers and organization administrators.
            const windows = await settings.messageWindows(context.workspace);
            if (!windows.deleteEnabled) {
              if (isSpaceManager && !isUndo && !isAgentCaller) {
                by = "manager";
              } else {
                throw new WorkspaceError("forbidden", "Your organization does not allow deleting sent messages.", {
                  detail: { reason: "delete_disabled" },
                  retryable: false,
                });
              }
            } else if (windows.deleteWindowMinutes > 0 && now() - stored.sentAt > windows.deleteWindowMinutes * 60_000) {
              if (isSpaceManager && !isUndo && !isAgentCaller) {
                by = "manager";
              } else {
                throw new WorkspaceError("precondition_failed", formatMessageWindowError("deleted", windows.deleteWindowMinutes), {
                  detail: { reason: "delete_window_passed", windowMinutes: windows.deleteWindowMinutes },
                  retryable: false,
                });
              }
            } else if (policy.mode === "recall") {
              const ageMs = now() - stored.sentAt;
              const windowMs = policy.windowMinutes * 60_000;
              if (ageMs > windowMs) {
                if (isSpaceManager && !isUndo && !isAgentCaller) {
                  by = "manager";
                } else {
                  throw new WorkspaceError("precondition_failed", formatRecallWindowError(policy.windowMinutes), {
                    detail: { reason: "recall_window_passed", windowMinutes: policy.windowMinutes },
                    retryable: false,
                  });
                }
              } else {
                by = "author";
              }
            } else {
              by = "author";
            }
          }
        } else {
          by = "manager";
        }
      }
      const kind: RemovalKind = !isEphemeral && policy.mode === "recall" && by === "author" ? "recall" : "remove";
      const mode: MessageTakeBackMode = isEphemeral ? "remove" : policy.mode;
      let recalledText: RecalledText | undefined;
      if (!isEphemeral && kind === "recall" && by === "author" && policy.reedit && !stored.voice && !stored.app) {
        const eventId = stored.editEvent ?? stored.eventId;
        const fetched = await provider.read(context.workspace, room(conversation), [eventId]).catch(() => new Map<string, ProviderEvent>());
        const record = contentOf(fetched.get(eventId));
        if (record) {
          const visible = visibleMentions(stored, record);
          const [people, names] = await Promise.all([
            peopleOf(context.workspace, stored.mentions),
            referenceNames(context, visible, deps.registry, offersApps(context, conversation) ? deps.connectors : undefined, conversation),
          ]);
          const shown = displayMentions(record.text, visible, people, names);
          if (shown.text.length > 0) {
            // Strip the recalled message's anchor so re-editing and sending as a new message preserves structured mentions (CHAT-114).
            const mentions = shown.mentions.map(({ ref: { anchor: _anchor, ...ref }, ...rest }) => ({ ...rest, ref }));
            recalledText = { text: shown.text, mentions, everyone: stored.everyone };
          }
        }
      }
      const at = now();
      let preserveProviderRecord = false;
      if (isEphemeral) {
        const participants = [...new Set([stored.sender, ...(await repository.activeMemberIds(context.workspace, conversation.id))])];
        const conflict = await ephemeralPreservationConflict(context, {
          resourceId: stored.id,
          containerId: conversation.id,
          userIds: participants,
          createdAt: stored.sentAt,
          asOf: at,
        });
        preserveProviderRecord = Boolean(conflict);
      }
      if (!preserveProviderRecord) {
        await provider.redact(context.workspace, room(conversation), stored.eventId, by === "author" ? undefined : `Removed by ${by}.`, undefined, { by, kind, mode });
        // Any replacement event (edited text or a voice message's transcript) goes with the message.
        if (stored.editEvent) {
          await provider.redact(context.workspace, room(conversation), stored.editEvent, stored.voice ? "The voice message was removed." : by === "author" ? undefined : `Removed by ${by}.`);
        }
      }
      await projectSent(context, conversation, { room: room(conversation), eventId: `redaction:${stored.eventId}`, at, sender: context.actor.id, type: "redaction", target: stored.eventId }, by, kind, mode);
      if (stored.linkPreview) {
        await deps.linkPreviews?.()?.cleanupUnreferenced(context.workspace, stored.linkPreview).catch(() => undefined);
      }
      if (stored.voice && stored.voice.size > 0) {
        await deps.storageQuota?.addUsageDelta(context.workspace, "chat", "user", stored.sender, -stored.voice.size, -1).catch(() => undefined);
      }
      noteAudit(context, {
        service: "chat",
        parent: { workspace: context.workspace, type: CONVERSATION, id: conversation.id },
        resource: { workspace: context.workspace, type: MESSAGE, id: stored.id },
      });
      let bridgeWarnings: BridgeRecallWarning[] | undefined;
      if (kind === "recall" && deps.onRecallBridged) {
        const warnings = await deps.onRecallBridged(context.workspace, conversation.id, stored.id).catch(() => [] as BridgeRecallWarning[]);
        if (warnings.length) bridgeWarnings = warnings;
      }
      return {
        conversation: conversation.id,
        message: stored.id,
        removed: true,
        mode: kind,
        ...(recalledText ? { recalledText } : {}),
        ...(bridgeWarnings ? { bridgeWarnings } : {}),
      };
    },

    async react(context: ExecutionContext, input: { conversation: string; message: string; emoji: string; on: boolean }) {
      const { conversation, member } = await within(context, input.conversation);
      const stored = await oneMessage(context, conversation, member, input.message);
      if (stored.removedAt || stored.notice) throw new WorkspaceError("conflict", "That message was removed.");
      const emoji = input.emoji.trim();
      if (!emoji || ([...emoji].length > 8 && !imageEmojiUrl(emoji))) throw new WorkspaceError("invalid_input", "A reaction is one emoji.");
      const mine = (await repository.reactions(context.workspace, [stored.id])).find((entry) => entry.user === context.actor.id && entry.emoji === emoji);
      if (input.on && !mine) {
        if (conversation.kind === "direct") await checkPostPermission(context, conversation);
        await emojiService.check(context.workspace, emoji);
        const sent = await provider.react(context.workspace, room(conversation), context.actor.id, stored.eventId, emoji, `react-${stored.id}-${randomUUID()}`);
        await projectSent(context, conversation, { room: room(conversation), eventId: sent.eventId, at: sent.at, sender: context.actor.id, type: "reaction", target: stored.eventId, emoji });
      } else if (!input.on && mine) {
        await provider.redact(context.workspace, room(conversation), mine.eventId);
        await projectSent(context, conversation, { room: room(conversation), eventId: `redaction:${mine.eventId}`, at: now(), sender: context.actor.id, type: "redaction", target: mine.eventId });
      }
      if (input.on && context.actor.kind === "person" && deps.configuration) {
        await recordQuickReaction(context, emoji);
      }
      return service.message(context, { conversation: conversation.id, message: stored.id });
    },

    async receipts(context: ExecutionContext, input: { conversation: string; messages: string[]; after?: string; summary?: boolean }) {
      const { workspace } = context;
      const { conversation, member } = await within(context, input.conversation);
      const direct = conversation.kind === "direct";
      if (conversation.kind === "ephemeral" || conversation.kind === "self") throw messageNotFound();
      const ids = [...new Set(input.messages)];
      if (input.summary && (direct || input.after !== undefined)) throw new WorkspaceError("invalid_input", "A group receipt summary has no cursor.");
      if (!ids.length || ids.length > (direct || input.summary ? 100 : 1)) throw new WorkspaceError("invalid_input", "Choose one group message for a list or up to 100 outgoing messages for status.");
      const visibleMessages = async (current: StoredMember) => {
        const messages = await repository.messagesById(workspace, ids);
        const first = messages[0];
        const at = now();
        if (!first || messages.length !== ids.length || messages.some(message =>
          message.conversation !== conversation.id || message.thread !== first.thread || !canReadMessage(current, message, at)
          || message.notice || ((direct || input.summary) && (message.app || message.sender !== context.actor.id)))) throw messageNotFound();
        return messages;
      };
      const messages = await visibleMessages(member);
      const first = messages[0];
      const policy = await receiptPolicy(workspace);
      if (policy.mode === "off") return { disabled: true, readers: [], seen: [] };
      const positions = messages.map(message => message.position);
      const readers: { id: string; name: string; picture?: string }[] = [];
      const counts = input.summary ? receiptCounts(messages) : undefined;
      const seen = new Set<string>();
      const pageSize = 50;
      let next: string | undefined;
      let after = direct ? "" : input.after ?? "";
      // A full all-hands room fits in one range scan. Both SQL engines take
      // the role ids as one array parameter. Larger rooms continue by user id.
      const limit = counts ? 10_000 : pageSize + 2;
      // Filter departed users before issuing a cursor. Pages never disclose a hidden user's id.
      while (!next) {
        // Allow for the author and one lookahead. The last visible reader is the next page's cursor.
        const rows = await repository.sharedReads(workspace, conversation.id, first.thread, policy.key, Math.min(...positions), Math.max(...positions), after, limit);
        const candidates = rows.filter(row => first.app || row.user !== first.sender);
        const roles = await rolesOf(workspace, candidates.map(row => row.user));
        const active = candidates.filter(({ user }) => roles.has(user) && (roles.get(user) !== "guest" || admitsGuests(conversation)));
        if (direct) {
          for (const message of messages) {
            if (active.some(row => row.from <= message.position && row.through >= message.position)) seen.add(message.id);
          }
          break;
        }
        if (counts) {
          for (const row of active) counts.add(row.from, row.through);
          if (rows.length < limit) break;
          after = rows[rows.length - 1].user;
          continue;
        }
        const people = await peopleOf(workspace, active.map(row => row.user), roles);
        for (const row of active) {
          const person = people.get(row.user);
          if (!person || person.state && person.state !== "active") continue;
          if (readers.length === pageSize) {
            next = readers[pageSize - 1].id;
            break;
          }
          readers.push({ id: person.id, name: person.name, ...(person.picture ? { picture: person.picture } : {}) });
        }
        if (rows.length < pageSize + 2) break;
        after = rows[rows.length - 1].user;
      }
      if (readers.length || seen.size || counts) {
        // Access, retention and policy can change while the directory resolves names.
        const reader = await currentReader(context);
        if (!reader) throw notFound();
        const current = await within(reader, conversation.id);
        await visibleMessages(current.member);
        const latest = await receiptPolicy(workspace);
        if (latest.key !== policy.key) return { disabled: latest.mode === "off", readers: [], seen: [] };
      }
      return { disabled: false, readers, seen: [...seen], ...(counts ? { counts: counts.result() } : {}), ...(next ? { next } : {}) };
    },

    async read(context: ExecutionContext, input: { conversation: string; thread?: string; message?: string; all?: boolean }) {
      const { conversation, member } = await within(context, input.conversation);
      if (input.all && (input.thread !== undefined || input.message !== undefined)) {
        throw new WorkspaceError("invalid_input", "Mark all as read without specifying a thread or message.");
      }
      const thread = input.thread ?? "";
      let position: number;
      if (input.message) {
        const stored = await oneMessage(context, conversation, member, input.message);
        if (stored.thread !== thread) throw new WorkspaceError("invalid_input", thread ? "That message is not a reply in this thread." : "That message is in a thread: name the thread.");
        position = stored.position;
      } else {
        const [latest] = await repository.timeline(context.workspace, conversation.id, { thread, from: readableFloor(member), limit: 1, order: "desc", now: now() });
        position = latest?.position ?? 0;
      }
      const policy = input.message && context.actor.kind === "person" && conversation.kind !== "self" && conversation.kind !== "ephemeral"
        ? await receiptPolicy(context.workspace) : undefined;
      const user = context.actor.id;
      if (!input.all && deps.batchReads && repository.orderedRead && events?.publishOrdered) {
        const moved = await repository.orderedRead({
          entry: { workspace: context.workspace, conversation: conversation.id, user, thread, position, at: now() },
          receipt: policy && (policy.mode === "on" || policy.mode === "personal")
            ? { policy: policy.key, personal: policy.mode === "personal", joined: member.addedAt, floor: readableFloor(member) } : undefined,
          publication: { context, type: "chat.read.changed", subject: user, data: { conversation: conversation.id, thread: thread || null } },
        }, events.publishOrdered);
        return { conversation: conversation.id, thread: thread || null, position, moved };
      }
      // Resolve visible positions before taking the reader lock. The scoped writer only advances markers.
      const targets = [{ thread, position }];
      if (input.all) {
        const at = now();
        const limit = 100;
        let before: number | undefined;
        do {
          const roots = await repository.threadRoots(context.workspace, user, conversation.id, readableFloor(member), at,
            { unreadOnly: true, includeLatestReply: true, before }, limit);
          for (const root of roots) {
            if (root.latestReply) targets.push({ thread: root.id, position: root.latestReply.position });
          }
          if (roots.length < limit) break;
          before = roots.at(-1)?.latestReply?.position;
        } while (before !== undefined);
      }
      const moved = await scopedWrite(repository, context.workspace, { kind: "read", conversation: conversation.id, user }, async store => {
        // Revision -1 identifies a mandatory receipt, independent of the saved personal choice.
        const preference = policy?.mode === "personal" ? await store.receiptPreference(context.workspace, context.actor.id) : undefined;
        const share = policy && (policy.mode === "on" || preference?.enabled)
          ? { policy: policy.key, revision: preference?.revision ?? -1, joined: member.addedAt, floor: readableFloor(member) } : undefined;
        const at = now();
        let changed = false;
        for (const target of targets) {
          if (!await store.acknowledgeRead({ workspace: context.workspace, conversation: conversation.id, user, ...target, at }, share)) continue;
          changed = true;
          await publish(context, "chat.read.changed", { conversation: conversation.id, thread: target.thread || null }, user);
        }
        return changed;
      });
      return { conversation: conversation.id, thread: thread || null, position, moved };
    },

    /** Marks a conversation or thread unread starting from a specific message (CHAT-141). */
    async markUnread(context: ExecutionContext, input: { conversation: string; thread?: string; message: string }) {
      const { conversation, member } = await within(context, input.conversation);
      const stored = await oneMessage(context, conversation, member, input.message);
      if (stored.removedAt || stored.notice) throw new WorkspaceError("conflict", "That message was removed.");
      if (input.thread !== undefined && stored.thread !== input.thread) {
        throw new WorkspaceError("invalid_input", input.thread ? "That message is not a reply in this thread." : "That message is in a thread: name the thread.");
      }
      const thread = stored.thread;
      const position = Math.max(0, stored.position - 1);
      const moved = await repository.atomically(context.workspace, async (store) => {
        const changed = await store.setRead({
          workspace: context.workspace, conversation: conversation.id, user: context.actor.id, thread, position, at: now(), markedUnread: true,
        });
        if (changed) {
          await publish(context, "chat.read.changed", { conversation: conversation.id, thread: thread || null }, context.actor.id);
        }
        return changed;
      });
      return { conversation: conversation.id, thread: thread || null, position, moved };
    },

    /** Privately stars a message for the caller alone (CHAT-142). */
    async starMessage(context: ExecutionContext, input: { conversation: string; message: string }) {
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.kind === "ephemeral") throw new WorkspaceError("forbidden", "Messages in ephemeral conversations can't be starred.");
      const stored = await oneMessage(context, conversation, member, input.message);
      if (stored.removedAt || stored.notice) throw new WorkspaceError("conflict", "That message was removed.");
      const starredAt = now();
      await repository.atomically(context.workspace, async (store) => {
        const added = await store.starMessage({
          workspace: context.workspace, personId: context.actor.id, messageId: stored.id, conversationId: conversation.id, starredAt,
        });
        if (added) {
          await publish(context, "chat.message.starred", { conversation: conversation.id, message: stored.id, starred: true }, context.actor.id);
          await publish(context, "chat.preference.changed", { conversation: conversation.id, thread: stored.thread || null }, context.actor.id);
        }
      });
      return { conversation: conversation.id, message: stored.id, starred: true, starredAt };
    },

    /** Privately unstars a message for the caller alone (CHAT-142). */
    async unstarMessage(context: ExecutionContext, input: { conversation: string; message: string }) {
      await callerRole(context);
      await repository.atomically(context.workspace, async (store) => {
        const removed = await store.unstarMessage(context.workspace, context.actor.id, input.message);
        if (removed) {
          await publish(context, "chat.message.starred", { conversation: input.conversation, message: input.message, starred: false }, context.actor.id);
          await publish(context, "chat.preference.changed", { conversation: input.conversation, thread: null }, context.actor.id);
        }
      });
      return { conversation: input.conversation, message: input.message, starred: false };
    },

    /** Lists the caller's privately starred messages newest first, omitting any they can no longer read (CHAT-142). */
    async starredMessages(context: ExecutionContext, input: { limit?: number; cursor?: string } = {}): Promise<{ messages: StarredMessageView[]; cursor?: string }> {
      await callerRole(context);
      const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
      let beforeAt: number | undefined;
      let beforeId: string | undefined;
      if (input.cursor) {
        const sep = input.cursor.indexOf(":");
        if (sep > 0) {
          const parsedAt = Number(input.cursor.slice(0, sep));
          const parsedId = input.cursor.slice(sep + 1);
          if (Number.isFinite(parsedAt) && parsedId) {
            beforeAt = parsedAt;
            beforeId = parsedId;
          }
        }
      }
      const results: StarredMessageView[] = [];
      let nextCursor: string | undefined;
      const accessCache = new Map<string, { conversation: StoredConversation; member: StoredMember; title: string } | null>();
      const batchSize = Math.min(limit * 2, 100);
      for (let rounds = 0; rounds < 10 && results.length < limit; rounds++) {
        const rows = await repository.starredMessages(context.workspace, context.actor.id, {
          ...(beforeAt !== undefined ? { beforeAt, beforeId } : {}),
          limit: batchSize,
        });
        if (!rows.length) break;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          let access = accessCache.get(row.conversationId);
          if (access === undefined) {
            try {
              const found = await within(context, row.conversationId);
              const title = await conversationTitleOf(context, found.conversation);
              access = { ...found, title };
            } catch {
              access = null;
            }
            accessCache.set(row.conversationId, access);
          }
          if (!access) continue;
          const stored = await repository.message(context.workspace, row.messageId);
          if (!stored || stored.conversation !== access.conversation.id || !canReadMessage(access.member, stored, now()) || stored.removedAt || stored.notice) continue;
          const [view] = await messageViews(context, access.conversation, access.member, [stored]);
          if (!view || view.removed) continue;
          results.push({ conversation: access.conversation.id, conversationName: access.title, message: { ...view, starred: true }, starredAt: row.starredAt });
          if (results.length >= limit) {
            const hasMoreInBatch = i + 1 < rows.length;
            const hasMorePages = rows.length === batchSize;
            if (hasMoreInBatch || hasMorePages) nextCursor = `${row.starredAt}:${row.messageId}`;
            break;
          }
        }
        if (results.length >= limit || rows.length < batchSize) break;
        const last = rows[rows.length - 1];
        beforeAt = last.starredAt;
        beforeId = last.messageId;
      }
      return { messages: results, ...(nextCursor ? { cursor: nextCursor } : {}) };
    },

    /** Forwards a message into the caller's own workspace mailbox via INBOX_FORWARD (CHAT-144). */
    async forwardToInbox(context: ExecutionContext, input: { conversation: string; message: string }) {
      const inbox = deps.inboxForward?.();
      if (!inbox || !(await inbox.available(context))) {
        throw new WorkspaceError("not_configured", "Forward to inbox requires Mail with a workspace mailbox.");
      }
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.kind === "ephemeral") throw new WorkspaceError("forbidden", "Messages in ephemeral conversations can't be forwarded.");
      const stored = await oneMessage(context, conversation, member, input.message);
      if (stored.removedAt || stored.notice) throw new WorkspaceError("conflict", "That message was removed.");
      const [view] = await messageViews(context, conversation, member, [stored]);
      if (!view) throw messageNotFound();
      const baseOrigin = (deps.origin?.() ?? "").replace(/\/+$/, "");
      const link = `${baseOrigin}/#${chatRoute({ conversation: conversation.id, ...(view.thread ? { thread: view.thread } : {}), message: view.id })}`;
      const title = await conversationTitleOf(context, conversation);
      const sentIso = new Date(view.sentAt).toISOString();
      const fileLines = view.files
        .filter((card) => card.state === "ok")
        .map((card) => `- ${card.name ?? card.id}: ${baseOrigin}/#/file/${encodeURIComponent(card.id)}`);
      const bodyParts = [
        `From: ${view.sender.name}`,
        `Conversation: ${title}`,
        `Time: ${sentIso}`,
        "",
        view.text || "(No text)",
        ...(fileLines.length ? ["", "Files:", ...fileLines] : []),
        "",
        `Open in Chat: ${link}`,
      ];
      const subject = `Chat: ${view.sender.name} in ${title}`.slice(0, 200);
      const delivered = await inbox.deliver(context, { subject, text: bodyParts.join("\n"), link });
      return { conversation: conversation.id, message: view.id, delivered: true, ...(delivered.id ? { mailId: delivered.id } : {}) };
    },

    /** Creates a personal task in the caller's default Tasks list from a Chat message (CHAT-145). */
    async addToTask(context: ExecutionContext, input: { conversation: string; message: string }) {
      const todos = deps.spaceTodos?.();
      if (!todos?.createFromSource) {
        throw new WorkspaceError("not_enabled", "Tasks is not installed or enabled.");
      }
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.kind === "ephemeral") throw new WorkspaceError("forbidden", "Messages in ephemeral conversations can't be added to tasks.");
      const stored = await oneMessage(context, conversation, member, input.message);
      if (stored.removedAt || stored.notice) throw new WorkspaceError("conflict", "That message was removed.");
      const [view] = await messageViews(context, conversation, member, [stored]);
      if (!view) throw messageNotFound();
      const baseOrigin = (deps.origin?.() ?? "").replace(/\/+$/, "");
      const link = `${baseOrigin}/#${chatRoute({ conversation: conversation.id, ...(view.thread ? { thread: view.thread } : {}), message: view.id })}`;
      const cleanText = view.text.trim();
      const firstOkFile = view.files.find((card) => card.state === "ok");
      const rawTitle = cleanText || firstOkFile?.name || `Message from ${view.sender.name}`;
      const title = rawTitle.replace(/\s+/g, " ").slice(0, 120);
      const fileLines = view.files
        .filter((card) => card.state === "ok")
        .map((card) => `${card.name ?? card.id}: ${baseOrigin}/#/file/${encodeURIComponent(card.id)}`);
      const notes = [cleanText, ...fileLines, link].filter(Boolean).join("\n\n");
      const task = await todos.createFromSource(context, {
        title,
        notes,
        link,
        source: {
          workspace: context.workspace,
          type: CONVERSATION,
          id: conversation.id,
          source: { connection: view.thread ?? "", id: view.id },
        },
      });
      return { conversation: conversation.id, message: view.id, task };
    },

    async quickReactions(context: ExecutionContext): Promise<string[]> {
      return getQuickReactions(context);
    },

    async hasMailbox(context: ExecutionContext): Promise<boolean> {
      const inbox = deps.inboxForward?.();
      if (!inbox) return false;
      return inbox.available(context).catch(() => false);
    },

    async hasTasks(context: ExecutionContext): Promise<boolean> {
      const todos = deps.spaceTodos?.();
      if (!todos?.createFromSource) return false;
      if (!deps.registry) return true;
      const check = await deps.registry.check("todos.item.create", { title: "check" }, context).catch(() => undefined);
      if (check?.refusal?.code === "not_enabled" || check?.refusal?.code === "not_found") return false;
      return true;
    },

    async unread(context: ExecutionContext, includeMessages = false) {
      const [rows, counts] = await Promise.all([
        visibleMemberships(context),
        repository.unread(context.workspace, context.actor.id, now()),
      ]);
      const byConversation = new Map(counts.map(count => [count.conversation, count]));
      let conversations = 0;
      let messages = 0;
      let mentions = 0;
      let threads = 0;
      for (const { conversation, member } of rows) {
        if (conversation.kind === "ephemeral" && conversation.ephemeralEndedAt !== undefined) continue;
        const count = byConversation.get(conversation.id);
        if (!count) continue;
        if (!member.muted && (count.unread || count.threadUnread)) {
          conversations++;
          messages += count.unread;
        }
        mentions += count.mentions;
        threads += count.threadUnread;
      }
      return { conversations, mentions, threads, ...(includeMessages && { messages }) };
    },

    async follow(context: ExecutionContext, input: { conversation: string; thread: string; following: boolean }) {
      const { conversation, member } = await within(context, input.conversation);
      const root = await oneMessage(context, conversation, member, input.thread);
      if (root.thread) throw new WorkspaceError("invalid_input", "Follow a thread by its first message.");
      await repository.atomically(context.workspace, async (store) => {
        await store.putFollow({ workspace: context.workspace, conversation: conversation.id, thread: root.id, user: context.actor.id, following: input.following, at: now() });
        await publish(context, "chat.preference.changed", { conversation: conversation.id, thread: root.id }, context.actor.id);
      });
      return { conversation: conversation.id, thread: root.id, following: input.following };
    },

    async threads(context: ExecutionContext, input: ThreadListInput) {
      const filter = input.filter ?? "all";
      if (filter !== "all" && (input.resolution || input.followedOnly || input.unreadOnly || input.followedFirst || input.includeLatestReply || input.before !== undefined)) {
        throw new WorkspaceError("invalid_input", "Use thread filters on the conversation's all-threads list.");
      }
      const limit = Math.min(input.limit ?? 30, 100);
      const at = now();
      const roots: { conversation: string; root: string; source?: string }[] = [];
      if (filter === "awaitingReply") {
        roots.push(...await repository.awaitingReply(context.workspace, context.actor.id, input.conversation, limit, at));
      } else if (filter === "following") {
        for (const follow of await repository.followed(context.workspace, context.actor.id, 200)) {
          if (!input.conversation || follow.conversation === input.conversation) roots.push({ conversation: follow.conversation, root: follow.thread });
        }
      } else if (filter === "mentions") {
        for (const message of await repository.mentioning(context.workspace, context.actor.id, { limit: 200, now: at })) {
          if (message.thread && (!input.conversation || message.conversation === input.conversation)) roots.push({ conversation: message.conversation, root: message.thread });
        }
      } else {
        if (!input.conversation) throw new WorkspaceError("invalid_input", "Name the conversation, or filter by following or mentions.");
        const { conversation, member } = await within(context, input.conversation);
        if (input.followedFirst && input.before !== undefined) throw new WorkspaceError("invalid_input", "Use chronological order when paging through threads.");
        const page = await repository.threadRoots(context.workspace, context.actor.id, conversation.id, readableFloor(member), at, input, limit);
        if (!input.includeLatestReply) return messageViews(context, conversation, member, page);
        // Resolve both sides in the same reader-scoped provider batch. Home only needs snippets.
        const messages = await messageViews(context, conversation, member, page.flatMap(root =>
          root.latestReply ? [root, root.latestReply] : [root]), true);
        const previews = new Map(messages.filter(message => message.thread).map(reply => [reply.thread, reply]));
        return messages.filter(message => !message.thread).map(root => {
          const reply = previews.get(root.id);
          if (root.replies && reply && reply.position === root.replies.lastPosition) {
            const preview = quoteOf(reply);
            if (preview.state === "available" && reply.expiresAt !== undefined) preview.expiresAt = reply.expiresAt;
            root.replies.latestReply = preview;
          }
          return root;
        });
      }
      const seen = new Set<string>();
      const out: ChatMessage[] = [];
      for (const { conversation: id, root, source } of roots) {
        if (seen.has(`${id}/${root}`) || out.length >= limit) continue;
        seen.add(`${id}/${root}`);
        try {
          if (source) {
            const current = await service.message(context, { conversation: id, message: source, forAssistant: true });
            if (!current.assistantRelation || current.assistantRelation.answered || current.unavailable) continue;
            const shown = source === root ? current : await service.message(context, { conversation: id, message: root, forAssistant: true });
            if (!shown.removed && !shown.unavailable) out.push(shown);
            continue;
          }
          const { conversation, member } = await within(context, id);
          const stored = await repository.message(context.workspace, root);
          if (!stored || stored.position < readableFloor(member) || isMessageExpired(stored, at)) continue;
          out.push(...await messageViews(context, conversation, member, [stored]));
        } catch (error) {
          if (!(error instanceof WorkspaceError)) throw error;
        }
      }
      return out;
    },

    async mentions(context: ExecutionContext, input: { before?: number; limit?: number }) {
      const positions = new Map<string, Map<string, number>>();
      const found = await repository.mentioning(context.workspace, context.actor.id, { ...(input.before !== undefined ? { before: input.before } : {}), limit: Math.min(input.limit ?? 30, 100), now: now() });
      const out: ChatMessage[] = [];
      for (const message of found) {
        try {
          const { conversation, member } = await within(context, message.conversation);
          let reads = positions.get(conversation.id);
          if (!reads) {
            const rows = await repository.reads(context.workspace, context.actor.id, conversation.id);
            reads = new Map(rows.map(row => [row.thread, row.position]));
            positions.set(conversation.id, reads);
          }
          const unreadMention = message.position > (reads.get(message.thread || "") ?? 0);
          for (const view of await messageViews(context, conversation, member, [message])) out.push({ ...view, unreadMention });
        } catch (error) {
          if (!(error instanceof WorkspaceError)) throw error;
        }
      }
      return out;
    },

    async notifications(context: ExecutionContext, input: { before?: number; limit?: number }): Promise<ChatNotification[]> {
      await callerRole(context);
      const found = await repository.notifications(context.workspace, context.actor.id, { ...(input.before !== undefined ? { before: input.before } : {}), limit: Math.min(input.limit ?? 30, 100) });
      // A notification of a conversation the person no longer reads, or from before their personal clear floor, says nothing more (CHAT-034, CHAT-155).
      const kept: typeof found = [];
      const ephemeralConversations = new Set<string>();
      for (const entry of found) {
        const access = await within(context, entry.conversation).catch(() => undefined);
        if (!access || entry.position < readableFloor(access.member)) continue;
        if (access.conversation.kind === "ephemeral") ephemeralConversations.add(entry.conversation);
        kept.push(entry);
      }
      if (!kept.length) return [];
      const at = now();
      const msgs = await repository.messagesById(context.workspace, [...new Set(kept.map((entry) => entry.message))]);
      const msgById = new Map(msgs.map((msg) => [msg.id, msg]));
      const cardItems: { msgId: string; item: ResourceLinkResolveItem; fileId?: string }[] = [];
      for (const msg of msgs) {
        if (msg.removedAt || isMessageExpired(msg, at) || ephemeralConversations.has(msg.conversation)) continue;
        if (msg.files.length > 0) {
          cardItems.push({ msgId: msg.id, item: { ref: { workspace: context.workspace, type: "drive.file", id: msg.files[0]! } }, fileId: msg.files[0]! });
        } else if (msg.links && msg.links.length > 0) {
          const first = msg.links[0]!;
          cardItems.push({ msgId: msg.id, item: { ref: first.ref, ...(first.target ? { target: first.target } : {}), url: first.url } });
        }
      }
      const previewByMsg = new Map<string, ReturnType<typeof formatCardPreview>>();
      if (cardItems.length > 0) {
        const readerLocale = (await deps.localization?.(context.workspace, context.actor.id).catch(() => undefined))?.uiLocale ?? "en-US";
        if (deps.resourceLinks) {
          const resolved = await deps.resourceLinks.resolve(context, cardItems.map((entry) => entry.item));
          cardItems.forEach((entry, idx) => previewByMsg.set(entry.msgId, formatCardPreview(resolved[idx], readerLocale)));
        } else {
          const fileIds = cardItems.map((entry) => entry.fileId).filter((id): id is string => Boolean(id));
          const fallbackCards = fileIds.length ? await cardsFor(context, fileIds) : new Map<string, FileCard>();
          for (const entry of cardItems) {
            const fc = entry.fileId ? fallbackCards.get(entry.fileId) : undefined;
            const synthetic: ResolvedCard | undefined = fc?.state === "ok" && fc.name
              ? {
                ref: entry.item.ref, state: "ok", kind: cardKindFromFileKind(fc.kind), name: fc.name,
                owner: { id: "", name: "", isCaller: false }, activity: { savedAt: 0 },
                reader: { role: "viewer", canShare: Boolean(fc.canShare), canManage: false }, summarize: false,
              }
              : undefined;
            previewByMsg.set(entry.msgId, formatCardPreview(synthetic, readerLocale));
          }
        }
      }
      return kept.map((entry) => {
        const cardPreview = msgById.has(entry.message) ? previewByMsg.get(entry.message) : undefined;
        return {
          id: entry.id, conversation: entry.conversation, ...(entry.thread ? { thread: entry.thread } : {}), message: entry.message, reason: entry.reason, at: entry.at, read: Boolean(entry.readAt),
          ...(cardPreview ? { preview: cardPreview.snippet, card: cardPreview.card } : {}),
        };
      });
    },

    async notification(context: ExecutionContext, id: string): Promise<ChatNotification> {
      await callerRole(context);
      const entry = await repository.notification(context.workspace, id);
      if (!entry || entry.user !== context.actor.id) throw new WorkspaceError("not_found", "There is no such notification.");
      const access = await within(context, entry.conversation).catch(() => undefined);
      if (!access || entry.position < readableFloor(access.member)) throw new WorkspaceError("not_found", "This notification can no longer be opened.");
      const where = await service.locate(context, { conversation: entry.conversation, ...(entry.thread ? { thread: entry.thread } : {}), message: entry.message });
      if (where.conversation !== "ok") throw new WorkspaceError("not_found", "This notification can no longer be opened.");
      const msg = await repository.message(context.workspace, entry.message);
      let cardPreview: ReturnType<typeof formatCardPreview> | undefined;
      if (access.conversation.kind !== "ephemeral" && msg && !msg.removedAt && !isMessageExpired(msg, now()) && (msg.files.length > 0 || (msg.links?.length ?? 0) > 0)) {
        const readerLocale = (await deps.localization?.(context.workspace, context.actor.id).catch(() => undefined))?.uiLocale ?? "en-US";
        const item: ResourceLinkResolveItem = msg.files.length > 0
          ? { ref: { workspace: context.workspace, type: "drive.file", id: msg.files[0]! } }
          : { ref: msg.links![0]!.ref, ...(msg.links![0]!.target ? { target: msg.links![0]!.target } : {}), url: msg.links![0]!.url };
        if (deps.resourceLinks) {
          const [resolved] = await deps.resourceLinks.resolve(context, [item]);
          cardPreview = formatCardPreview(resolved, readerLocale);
        } else if (msg.files.length > 0) {
          const fc = (await cardsFor(context, [msg.files[0]!])).get(msg.files[0]!);
          const synthetic: ResolvedCard | undefined = fc?.state === "ok" && fc.name
            ? {
              ref: item.ref, state: "ok", kind: cardKindFromFileKind(fc.kind), name: fc.name,
              owner: { id: "", name: "", isCaller: false }, activity: { savedAt: 0 },
              reader: { role: "viewer", canShare: Boolean(fc.canShare), canManage: false }, summarize: false,
            }
            : undefined;
          cardPreview = formatCardPreview(synthetic, readerLocale);
        }
      }
      return {
        id: entry.id, conversation: entry.conversation, ...(entry.thread ? { thread: entry.thread } : {}), message: entry.message, reason: entry.reason, at: entry.at, read: Boolean(entry.readAt),
        ...(cardPreview ? { preview: cardPreview.snippet, card: cardPreview.card } : {}),
      };
    },

    async files(context: ExecutionContext, input: { conversation: string; before?: number; limit?: number }) {
      const { conversation, member } = await within(context, input.conversation);
      const found = await repository.withFiles(context.workspace, conversation.id, { from: readableFloor(member), ...(input.before !== undefined ? { before: input.before } : {}), limit: Math.min(input.limit ?? 30, 100), now: now() });
      const cards = await cardsFor(context, found.flatMap((message) => message.files));
      const people = await peopleOf(context.workspace, found.map((message) => message.sender));
      return found.flatMap((message) => message.files.map((file) => ({
        file: cards.get(file)!, message: message.id, ...(message.thread ? { thread: message.thread } : {}), sender: personOf(people, message.sender), sentAt: message.sentAt, position: message.position,
      })));
    },

    /** Before a card is sent (CHAT-041, CHAT-063): who in the conversation cannot open each file, and whether the sender may grant it. */
    async checkFiles(context: ExecutionContext, input: { conversation: string; files: string[] }) {
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.kind === "ephemeral") must((await permissions(context, conversation, member)).shareFiles);
      const members = (await repository.members(context.workspace, conversation.id)).filter((member) => member.state === "active" && member.user !== context.actor.id);
      const roles = await rolesOf(context.workspace, members.map((member) => member.user));
      const people = await peopleOf(context.workspace, members.map((member) => member.user));
      const cards = await cardsFor(context, input.files);
      const out = [];
      for (const file of [...new Set(input.files)]) {
        const cannot: ChatPerson[] = [];
        for (const member of members) {
          if (!roles.has(member.user) || !documents) continue;
          const theirs: ExecutionContext = { workspace: context.workspace, role: roles.get(member.user), actor: { id: member.user, name: personOf(people, member.user).name, kind: "person" }, scopes: ["read"], channel: context.channel, requestId: context.requestId };
          if (!await documents.allowed(callerOf(theirs), file, "read")) cannot.push(personOf(people, member.user));
        }
        const canShare = Boolean(cards.get(file)?.canShare);
        // The roles the sender may give, where Drive says: the dialog offers no other, and none above their own (OD3).
        const grantable = canShare ? await documents?.grantable?.(callerOf(context), file) : undefined;
        out.push({ file: cards.get(file)!, cannotOpen: cannot, canShare, ...(grantable ? { grantable } : {}) });
      }
      return { conversation: conversation.id, external: members.some((member) => roles.get(member.user) === "guest"), files: out };
    },

    /** Parses workspace resource URLs and resolves per-reader cards, optionally enriched for a conversation (CHAT-130, CHAT-134). */
    async resolveLinks(context: ExecutionContext, input: { urls: string[]; conversation?: string }): Promise<{ cards: ResolvedCard[] }> {
      await callerRole(context);
      if (input.conversation) await within(context, input.conversation);
      if (!deps.resourceLinks || !input.urls.length) return { cards: [] };
      const items: ResourceLinkResolveItem[] = [];
      const seen = new Set<string>();
      for (const raw of input.urls) {
        if (typeof raw !== "string") continue;
        const parsed = deps.resourceLinks.parse(raw, context.workspace);
        if (!parsed) continue;
        const dedupeKey = JSON.stringify([parsed.ref.type, parsed.ref.id, parsed.target ?? null]);
        if (seen.has(dedupeKey)) continue;
        seen.add(dedupeKey);
        items.push({ ref: parsed.ref, ...(parsed.target ? { target: parsed.target } : {}), url: parsed.url });
        if (items.length >= 20) break;
      }
      if (!items.length) return { cards: [] };
      const cards = await resolveResourceCards(context, deps.resourceLinks, items, input.conversation, {
        repository, authorization, documents, rolesOf,
      });
      return { cards };
    },

    /** Grants, updates, or removes Drive file access for a conversation or its members (CHAT-041, CHAT-136). */
    async grantFiles(context: ExecutionContext, input: { conversation: string; file?: string; files?: string[]; to?: "conversation" | "members"; scope?: "conversation" | "members"; role?: Role; remove?: boolean }) {
      const { conversation, member } = await within(context, input.conversation);
      if (!authorization) throw new WorkspaceError("unsupported", "Sharing needs the authorization service, which this server does not run.");
      const fileIds = [...new Set([...(input.files ?? []), ...(input.file ? [input.file] : [])])].filter(Boolean);
      if (!fileIds.length) throw new WorkspaceError("invalid_input", "Name at least one file.");
      const targetScope = input.scope ?? input.to ?? "conversation";

      if (input.remove) {
        if (targetScope !== "conversation") throw new WorkspaceError("invalid_input", "Only a conversation grant can be removed from Chat.");
        const caller = callerOf(context);
        const removed: { file: string; from: string }[] = [];
        for (const fileId of fileIds) {
          const caps = documents ? await documents.capabilities(caller, fileId).catch(() => undefined) : undefined;
          if (documents && !caps?.canManageAccess) {
            throw new WorkspaceError("forbidden", "Only the file's owner or a manager can remove the conversation's access.");
          }
          const resource = { workspace: context.workspace, type: "drive.file", id: fileId };
          await authorization.revoke(context, resource, { kind: CONVERSATION_SUBJECT, id: conversation.id } as never);
          removed.push({ file: fileId, from: `conversation:${conversation.id}` });
        }
        noteAudit(context, {
          resource: { workspace: context.workspace, type: "drive.file", id: fileIds[0]! },
          recipients: [`conversation:${conversation.id}`],
        });
        return { conversation: conversation.id, granted: [] as { file: string; to: string }[], removed };
      }

      must((await permissions(context, conversation, member)).shareFiles);
      if (!input.role || !["viewer", "commenter", "editor"].includes(input.role)) {
        throw new WorkspaceError("invalid_input", "Grant viewer, commenter or editor.");
      }
      const checked = await service.checkFiles(context, { conversation: conversation.id, files: fileIds });
      const caller = callerOf(context);
      const granted: { file: string; to: string }[] = [];
      for (const entry of checked.files) {
        const resource = { workspace: context.workspace, type: "drive.file", id: entry.file.id };
        if (targetScope === "conversation") {
          // Changing an existing conversation grant strictly requires owner/manager rights (canManageAccess; CHAT-136).
          const caps = documents ? await documents.capabilities(caller, entry.file.id).catch(() => undefined) : undefined;
          if (documents && !caps?.canManageAccess) {
            const existingAccess = await authorization.access(context, resource).catch(() => undefined)
              ?? await authorization.administer?.(systemContext(context.workspace), resource).catch(() => undefined);
            const hasConversationGrant = Boolean(existingAccess?.grants.some(
              (g) => !g.inherited && g.subject.kind === CONVERSATION_SUBJECT && g.subject.id === conversation.id,
            ));
            if (hasConversationGrant) {
              throw new WorkspaceError("forbidden", "Only the file's owner or a manager can change the conversation's access.");
            }
          }
          await authorization.grant(context, resource, { kind: CONVERSATION_SUBJECT, id: conversation.id } as never, input.role);
          granted.push({ file: entry.file.id, to: `conversation:${conversation.id}` });
        } else {
          for (const person of entry.cannotOpen) {
            await authorization.grant(context, resource, { kind: "user", id: person.id }, input.role);
            granted.push({ file: entry.file.id, to: `user:${person.id}` });
          }
        }
      }
      noteAudit(context, {
        resource: { workspace: context.workspace, type: "drive.file", id: fileIds[0]! },
        recipients: granted.map((entry) => entry.to),
      });
      return { conversation: conversation.id, granted };
    },

    /**
     * The folder of the caller's Drive a file uploaded to this conversation goes to (CHAT-042): `Chat/<conversation>`,
     * which Drive makes when first needed and finds again by the conversation (OD3, decision 0093). Folders Chat made
     * before are Drive's now, so they and their files stay where they were.
     */
    async uploadFolder(context: ExecutionContext, input: { conversation: string }) {
      const { conversation, member } = await within(context, input.conversation);
      must((await permissions(context, conversation, member)).shareFiles);
      if (!documents?.uploadFolder) throw new WorkspaceError("unsupported", "Uploading needs Drive, which this server does not run.");
      const made = await documents.uploadFolder(callerOf(context), { app: "chat", place: conversation.id, appName: "Chat", placeName: await placeName(context, conversation) });
      return { conversation: conversation.id, folder: made.folder };
    },

    /**
     * Expires up to `limit` messages whose explicit `expiresAt` deadline has arrived (CHAT-157, CHAT-162).
     * Honors active legal holds and keep rules via `RETENTION_PORT` before destructive provider redaction.
     */
    async expireDue(
      workspace: string,
      limitOrOptions: number | { dryRun?: boolean; context?: ExecutionContext; asOf?: number; limit?: number } = 100,
      maybeOptions?: { dryRun?: boolean; context?: ExecutionContext; asOf?: number },
    ): Promise<RetentionSweepResult> {
      const limit = typeof limitOrOptions === "number" ? limitOrOptions : (limitOrOptions.limit ?? 200);
      const options = typeof limitOrOptions === "number" ? maybeOptions : limitOrOptions;
      return (await runExpireDue(workspace, limit, options)).result;
    },

    /**
     * Applies due-time message expiry and the retention/message expiry settings of an organization
     * (CHAT-071, CHAT-157, CHT-BP-003): first consumer of BP21 `RETENTION_PORT`. Every candidate message is
     * checked via `RETENTION_PORT.canDeleteByPolicy` before redaction/deletion; active legal holds and keep
     * rules always preserve messages, and allowed deletions call `RETENTION_PORT.recordPolicyDeletion`.
     */
    async retain(workspace: string, options?: { dryRun?: boolean; context?: ExecutionContext; asOf?: number }): Promise<RetentionSweepResult> {
      const ctx = options?.context ?? systemContext(workspace);
      const asOf = options?.asOf ?? now();
      const dryRun = Boolean(options?.dryRun);
      const { result: dueResult, evaluated: handledByDue } = await runExpireDue(workspace, 200, { dryRun, context: ctx, asOf });
      const { directDays, spaceDays, messageExpiryDays } = await settings.retention(workspace);
      const DAY_MS = 24 * 60 * 60 * 1000;
      const expireRules: { id: string; scope?: string; retentionDays: number }[] = [];
      if (deps.retention) {
        const rules = await deps.retention.listRules(ctx, { enabled: true });
        for (const rule of rules) {
          if (rule.action === "expire" && (rule.app === "chat" || rule.app === "all") && rule.retentionDays > 0) {
            expireRules.push({ id: rule.id, scope: rule.scope, retentionDays: rule.retentionDays });
          }
        }
      }
      const chatSettingDays = (kindDays: number) => {
        const positive = [kindDays, messageExpiryDays].filter((days) => days > 0);
        return positive.length ? Math.min(...positive) : 0;
      };
      const fetchDays = (kindDays: number) => {
        const positive = [kindDays, messageExpiryDays, ...expireRules.map((rule) => rule.retentionDays)].filter((days) => days > 0);
        return positive.length ? Math.min(...positive) : 0;
      };
      const matchesAnyExpireRule = (message: StoredMessage) => expireRules.some((rule) =>
        (!rule.scope || rule.scope === message.conversation || rule.scope === message.id)
        && message.sentAt < asOf - rule.retentionDays * DAY_MS,
      );
      let checked = dueResult.checked;
      let removed = dueResult.removed;
      let preservedByHold = dueResult.preservedByHold;
      let preservedByRule = dueResult.preservedByRule;
      for (const [kinds, kindDays] of [
        [["direct", "group", "self"], directDays],
        [["space"], spaceDays],
      ] as const) {
        const settingDays = chatSettingDays(kindDays);
        const days = fetchDays(kindDays);
        // A sweep already started must finish even if the administrator subsequently extends the retention period.
        const before = days ? asOf - days * DAY_MS : 0;
        let afterPosition = 0;
        for (;;) {
          const expired = await repository.expired(workspace, [...kinds], before, 200, afterPosition);
          if (!expired.length) break;
          afterPosition = expired[expired.length - 1].position;
          for (const message of expired) {
            if (handledByDue.has(message.id)) continue;
            const expiredByChatSetting = settingDays > 0 && message.sentAt < asOf - settingDays * DAY_MS;
            const alreadyRetaining = !expiredByChatSetting && Boolean((await repository.editState(workspace, message.id))?.retaining);
            if (!expiredByChatSetting && !alreadyRetaining) {
              if (message.notice || !deps.retention || !matchesAnyExpireRule(message)) continue;
            }
            let ruleId: string | undefined;
            let deletionReason: string | undefined;
            if (!message.notice && deps.retention) {
              const decision = await deps.retention.canDeleteByPolicy(ctx, {
                app: "chat",
                resourceId: message.id,
                containerId: message.conversation,
                userIds: [message.sender],
                createdAt: message.sentAt,
                asOf,
              });
              if (!decision.allowed) {
                checked++;
                if (decision.blockedBy === "hold") preservedByHold++;
                else preservedByRule++;
                continue;
              }
              if (!expiredByChatSetting && !alreadyRetaining && decision.ruleId === undefined) {
                continue;
              }
              ruleId = decision.ruleId;
              deletionReason = decision.reason;
            }
            checked++;
            if (dryRun) {
              removed++;
              continue;
            }
            if (!message.notice) {
              const conversation = await repository.conversation(workspace, message.conversation);
              if (!conversation) throw notFound();
              const roomId = room(conversation);
              // The index only names the latest edit. Older edits, even of manually removed messages, can still hold text.
              const state = await repository.atomically(workspace, async (store) => {
                const fresh = await store.editState(workspace, message.id);
                if (fresh && !fresh.retaining) await store.putEditState(workspace, message.id, { ...fresh, retaining: true });
                return fresh;
              });
              if (!state) continue;
              const edits = new Set<string>();
              for (const transaction of state.pending) {
                edits.add(await provider.settleEdit(workspace, roomId, message.sender, message.eventId, transaction));
              }
              for (const event of await provider.edits(workspace, roomId, message.eventId)) edits.add(event);
              if (message.editEvent) edits.add(message.editEvent);
              for (const event of [...edits, message.eventId]) {
                await provider.redact(workspace, roomId, event, "Removed by the organization's retention policy.");
              }
            }
            // A failed provider request leaves the index for the next pass. Overlapping workers report only the rows they removed.
            const deletedEntries = await repository.atomically(workspace, async (store) => {
              const deleted = await store.deleteMessages(workspace, [message.id]);
              for (const entry of deleted) if (!entry.notice && !entry.removedAt) {
                await events?.publish(ctx, "chat.message.removed", { conversation: entry.conversation, message: entry.id, thread: entry.thread || null, by: "retention", kind: "remove" }, { subject: entry.conversation });
              }
              return deleted;
            });
            const deletedCount = deletedEntries.length;
            if (deletedCount > 0) {
              const previewSvc = deps.linkPreviews?.();
              if (previewSvc) {
                for (const entry of deletedEntries) {
                  if (entry.linkPreview) await previewSvc.cleanupUnreferenced(workspace, entry.linkPreview).catch(() => undefined);
                }
              }
              removed += deletedCount;
              if (!message.notice && deps.retention) {
                await deps.retention.recordPolicyDeletion(ctx, {
                  app: "chat",
                  resourceType: "chat.message",
                  resourceId: message.id,
                  ...(ruleId ? { ruleId } : {}),
                  count: deletedCount,
                  reason: deletionReason || "Removed by the organization's Chat message expiry policy.",
                });
              }
            }
          }
          if (expired.length < 200) break;
        }
      }
      return {
        dryRun,
        checked,
        removed,
        preservedByHold,
        preservedByRule,
        asOf,
      };
    },

    /** Starts a distinct 1:1 ephemeral plain-text conversation alongside the pair's ordinary DM (CHAT-158). */
    async createEphemeral(context: ExecutionContext, input: { person: string; readSeconds?: number; unreadSeconds?: number }): Promise<ConversationView> {
      const { workspace } = context;
      const role = await callerRole(context);
      const ephemeralPolicy = await settings.ephemeral(workspace);
      if (!ephemeralPolicy.enabled) {
        throw new WorkspaceError("not_enabled", "Ephemeral conversations are turned off by your organization.");
      }
      const person = input.person.trim();
      if (!person || person === context.actor.id) {
        throw new WorkspaceError("invalid_input", "Choose another person to start an ephemeral conversation with.");
      }
      if ((await blocksFor(workspace, context.actor.id)).unavailable.has(person)) {
        throw new WorkspaceError("forbidden", "Direct messaging is unavailable.");
      }
      const roles = await rolesOf(workspace, [person]);
      const otherRole = roles.get(person);
      if (!otherRole) {
        const display = (await ownerDisplaysOf(workspace, [person])).get(person);
        if (display?.state === "departed" || display?.state === "erased") {
          throw new WorkspaceError("forbidden", "Cannot start a conversation with a departed member.");
        }
        throw new WorkspaceError("invalid_input", "That person is not an active member of this organization.");
      }
      const guests = await guestRules(workspace);
      if (role === "guest" && (!guests.directMessages || otherRole === "guest")) {
        throw new WorkspaceError("forbidden", "Guests can't start ephemeral conversations here.");
      }
      if (role === "guest") await checkExternalGuest(workspace, context.actor.id, "direct");
      if (otherRole === "guest") await checkExternalGuest(workspace, person, "direct");

      const readSeconds = input.readSeconds ?? ephemeralPolicy.defaultReadSeconds;
      const unreadSeconds = input.unreadSeconds ?? ephemeralPolicy.defaultUnreadSeconds;
      const timerError = validateEphemeralTimers(ephemeralPolicy, readSeconds, unreadSeconds);
      if (timerError) throw new WorkspaceError("invalid_input", timerError);

      const at = now();
      const conflict = await ephemeralPreservationConflict(context, {
        resourceId: "ephemeral-create",
        userIds: [context.actor.id, person],
        createdAt: at,
        asOf: at,
      });
      if (conflict) {
        throw new WorkspaceError("precondition_failed", conflict.reason, {
          detail: { reason: "legal_hold_conflict", blockedBy: conflict.blockedBy },
        });
      }

      const id = randomUUID();
      const conversation: StoredConversation = {
        workspace,
        id,
        kind: "ephemeral",
        name: "",
        allowsGuests: false,
        discoverable: false,
        historyEnabled: false,
        ephemeralConfig: { initiator: context.actor.id, readSeconds, unreadSeconds },
        settings: defaultSpaceSettings,
        createdBy: context.actor.id,
        createdAt: at,
        changedAt: at,
        lastPosition: 0,
        lastActivityAt: at,
        version: 1,
      };
      const members: StoredMember[] = [context.actor.id, person].map((user) => ({
        workspace,
        conversation: id,
        user,
        role: "member",
        state: "active",
        firstPosition: 0,
        history: { mode: "all" },
        addedBy: context.actor.id,
        addedAt: at,
        notify: "default",
        muted: false,
        starred: false,
        changedAt: at,
      }));
      conversation.room = await provider.createRoom(workspace, { id, kind: "ephemeral", name: "" }, await providerMembers(workspace, members));
      await repository.atomically(workspace, async (store) => {
        await store.putConversation(conversation);
        for (const member of members) await store.putMember(member);
        await publish(context, "chat.conversation.created", { conversation: id, kind: "ephemeral" }, id);
        for (const member of members) {
          await publish(context, "chat.member.added", { conversation: id, user: member.user, role: member.role, history: "all", count: null }, id);
          await publish(context, "chat.membership.changed", { conversation: id, member: true }, member.user);
        }
      });
      noteAudit(context, { service: "chat", resource: { workspace, type: CONVERSATION, id } });
      return service.conversation(context, id);
    },

    /** Updates an ephemeral conversation's timers for future sends only; initiator only (CHAT-158). */
    async setEphemeralTimer(context: ExecutionContext, input: { conversation: string; readSeconds: number; unreadSeconds: number }): Promise<ConversationView> {
      const { workspace } = context;
      const { conversation } = await within(context, input.conversation);
      if (conversation.kind !== "ephemeral" || !conversation.ephemeralConfig) {
        throw new WorkspaceError("invalid_input", "Timers can only be changed in an ephemeral conversation.");
      }
      if (conversation.ephemeralEndedAt !== undefined) {
        throw new WorkspaceError("precondition_failed", "This ephemeral conversation has ended.");
      }
      if (conversation.ephemeralConfig.initiator !== context.actor.id) {
        throw new WorkspaceError("forbidden", "Only the person who started this ephemeral conversation can change its timers.");
      }
      const ephemeralPolicy = await settings.ephemeral(workspace);
      if (!ephemeralPolicy.enabled) {
        throw new WorkspaceError("not_enabled", "Ephemeral conversations are turned off by your organization.");
      }
      const timerError = validateEphemeralTimers(ephemeralPolicy, input.readSeconds, input.unreadSeconds);
      if (timerError) throw new WorkspaceError("invalid_input", timerError);

      const at = now();
      const nextConfig = {
        initiator: conversation.ephemeralConfig.initiator,
        readSeconds: input.readSeconds,
        unreadSeconds: input.unreadSeconds,
      };
      await repository.atomically(workspace, async (store) => {
        const fresh = await store.conversation(workspace, conversation.id);
        if (!fresh || fresh.deletedAt) throw notFound();
        if (fresh.ephemeralEndedAt !== undefined) throw new WorkspaceError("precondition_failed", "This ephemeral conversation has ended.");
        await store.updateEphemeralTimer(workspace, conversation.id, nextConfig, at);
        await publish(context, "chat.ephemeral.timer.changed", {
          conversation: conversation.id,
          readSeconds: nextConfig.readSeconds,
          unreadSeconds: nextConfig.unreadSeconds,
          changedBy: context.actor.id,
        }, conversation.id);
        await notice(store, context, fresh, {
          kind: "ephemeral_timer",
          by: context.actor.id,
          readSeconds: nextConfig.readSeconds,
          unreadSeconds: nextConfig.unreadSeconds,
        });
      });
      noteAudit(context, { service: "chat", resource: { workspace, type: CONVERSATION, id: conversation.id } });
      return service.conversation(context, conversation.id);
    },

    /**
     * Confirms first visible display of specific incoming ephemeral messages by the recipient (CHAT-159).
     * Atomically sets readTriggeredAt = now and expiresAt = min(unreadExpiresAt, now + readSeconds * 1000).
     * Sender views and repeat recipient displays never start or extend the countdown.
     */
    async displayEphemeral(context: ExecutionContext, input: { conversation: string; messages: string[] }): Promise<{ updated: { id: string; expiresAt: number; readTriggeredAt: number }[] }> {
      const { workspace } = context;
      const { conversation, member } = await within(context, input.conversation);
      if (conversation.kind !== "ephemeral" || !conversation.ephemeralConfig) {
        throw new WorkspaceError("invalid_input", "Display confirmation is only for ephemeral conversations.");
      }
      if (conversation.ephemeralEndedAt !== undefined) return { updated: [] };
      const uniqueIds = [...new Set(input.messages.filter((id): id is string => typeof id === "string" && id.length > 0))].slice(0, 200);
      if (!uniqueIds.length) return { updated: [] };

      const at = now();
      const floor = readableFloor(member);
      const found = await repository.messagesById(workspace, uniqueIds);
      const eligibleIds = found
        .filter((stored) =>
          stored.conversation === conversation.id
          && !stored.notice
          && !stored.app
          && stored.sender !== context.actor.id
          && stored.position >= floor
          && stored.removedAt === undefined
          && stored.readTriggeredAt === undefined
          && (stored.expiresAt === undefined || stored.expiresAt > at))
        .map((stored) => stored.id);
      if (!eligibleIds.length) return { updated: [] };

      const updated = await repository.atomically(workspace, async (store) => {
        const fresh = await store.conversation(workspace, conversation.id);
        if (!fresh || fresh.deletedAt || fresh.ephemeralEndedAt !== undefined || !fresh.ephemeralConfig) return [];
        const rows = await store.triggerEphemeralRead(workspace, conversation.id, eligibleIds, at, fresh.ephemeralConfig.readSeconds);
        for (const entry of rows) {
          await publish(context, "chat.ephemeral.displayed", {
            conversation: conversation.id,
            message: entry.id,
            expiresAt: entry.expiresAt,
          }, conversation.id);
        }
        return rows;
      });
      return { updated };
    },

    /**
     * Explicitly ends an ephemeral conversation for both participants (CHAT-160).
     * Allowed for either active participant even after an administrator turns ephemeral chat off.
     */
    async endEphemeral(context: ExecutionContext, input: { conversation: string }): Promise<{ conversation: string; endedAt: number; endedBy: string }> {
      const { workspace } = context;
      const { conversation } = await within(context, input.conversation);
      if (conversation.kind !== "ephemeral") {
        throw new WorkspaceError("invalid_input", "Only ephemeral conversations can be ended for both participants.");
      }
      const at = now();
      const ended = await repository.atomically(workspace, async (store) => {
        const fresh = await store.conversation(workspace, conversation.id);
        if (!fresh || fresh.deletedAt) throw notFound();
        if (fresh.ephemeralEndedAt !== undefined) {
          return { endedAt: fresh.ephemeralEndedAt, endedBy: fresh.ephemeralEndedBy ?? context.actor.id };
        }
        await store.endEphemeral(workspace, conversation.id, context.actor.id, at);
        await publish(context, "chat.ephemeral.ended", {
          conversation: conversation.id,
          endedBy: context.actor.id,
        }, conversation.id);
        return { endedAt: at, endedBy: context.actor.id };
      });
      const participants = await repository.activeMemberIds(workspace, conversation.id);
      const roomId = conversation.room;
      let position = 0;
      for (;;) {
        const batch = await repository.messagesAfter(workspace, position, 200, conversation.id);
        if (!batch.length) break;
        position = batch[batch.length - 1].position;
        for (const msg of batch) {
          if (msg.notice || msg.removedAt !== undefined) continue;
          const userIds = [...new Set([msg.sender, ...participants])];
          const conflict = await ephemeralPreservationConflict(context, {
            resourceId: msg.id,
            containerId: conversation.id,
            userIds,
            createdAt: msg.sentAt,
            asOf: at,
          });
          if (conflict) {
            await repository.atomically(workspace, async (store) => {
              const fresh = await store.message(workspace, msg.id);
              if (!fresh || fresh.removedAt !== undefined) return;
              const nextExpires = fresh.expiresAt !== undefined ? Math.min(fresh.expiresAt, at) : at;
              if (fresh.expiresAt !== nextExpires) await store.putMessage({ ...fresh, expiresAt: nextExpires });
            });
            continue;
          }
          if (roomId) {
            const edits = await provider.edits(workspace, roomId, msg.eventId).catch(() => [] as string[]);
            const toRedact = new Set<string>([msg.eventId, ...edits, ...(msg.editEvent ? [msg.editEvent] : [])]);
            for (const eventId of toRedact) {
              await provider.redact(workspace, roomId, eventId, "Ephemeral conversation ended.");
            }
          }
          await repository.atomically(workspace, async (store) => {
            const fresh = await store.message(workspace, msg.id);
            if (!fresh || fresh.removedAt !== undefined) return;
            const { shared: _shared, meeting: _meeting, voice: _voice, ...rest } = fresh;
            await store.putMessage({
              ...rest,
              expiresAt: fresh.expiresAt !== undefined ? Math.min(fresh.expiresAt, at) : at,
              removedAt: at,
              removedBy: "expiry",
              removedKind: "remove",
              removedMode: "remove",
              mentions: [],
              everyone: false,
              files: [],
            });
            await publish(context, "chat.message.removed", {
              conversation: conversation.id,
              message: fresh.id,
              thread: fresh.thread || null,
              by: "expiry",
              kind: "remove",
            }, conversation.id);
          });
        }
        if (batch.length < 200) break;
      }
      noteAudit(context, { service: "chat", resource: { workspace, type: CONVERSATION, id: conversation.id } });
      return { conversation: conversation.id, endedAt: ended.endedAt, endedBy: ended.endedBy };
    },

    /** Loss of membership removes participants. Conversion to guest only retires appointments. */
    async forget(workspace: string, user: string, reason: "membership" | "guests_off" | "guest") {
      const context = systemContext(workspace);
      for (const member of await repository.memberships(workspace, user)) {
        if (member.state !== "active") continue;
        const room = await repository.conversation(workspace, member.conversation);
        if (!room || room.deletedAt || (room.kind !== "space" && room.kind !== "group")) continue;
        if (reason === "guest" && member.role !== "manager" && room.ownerId !== user) continue;
        await retireMember(context, room, user, reason);
      }
      if (reason !== "guest") await provider.revoke(workspace, user);
    },

    /**
     * Why an app's post may not reach this conversation: a member outside the audience its reply item names, or a
     * member who cannot open a file it was made from (CHAT-103). Nothing when every active member may read it.
     */
    async appOutside(workspace: string, conversation: StoredConversation, reach: { audience?: "organization" | string[]; files?: string[] }): Promise<{ kept: AnswerKept; message: string } | undefined> {
      const audience = await appAudience(workspace, conversation);
      if (reach.audience !== undefined && !audience.within(reach.audience)) {
        return { kept: "audience", message: reach.audience === "organization" ? "A guest is in this conversation, and the app may reply only to the organization's people."
          : "Someone in this conversation is not among the people the app may reply to." };
      }
      for (const file of new Set(reach.files)) {
        if (!await audience.readable(file)) return { kept: "files", message: "Someone in this conversation cannot open a file the answer was made from." };
      }
    },
    async admitApp(input: ChatPostTarget) {
      if (!deps.connectors || !memberships?.roles) return;
      const { workspace, requester } = input;
      try { await checkThirdPartyApp(workspace, input.connector); } catch { return; }
      const role = (await memberships.roles(workspace, [requester])).get(requester);
      if (!role || role === "guest") return;
      const entry = await repository.conversationMembership(workspace, input.conversation, requester);
      if (!entry || entry.member.state !== "active" || entry.conversation.deletedAt || entry.conversation.encrypted || entry.conversation.kind === "ephemeral" || !entry.conversation.room) return;
      const root = await repository.message(workspace, input.thread);
      if (!root || root.conversation !== input.conversation || !canReadMessage(entry.member, root, now()) || root.thread || root.notice) return;
      const connector = await deps.connectors.get(workspace, requester, "chat", input.connector);
      if (connector) return { conversation: entry.conversation, root, connector };
    },
    async syncDepartmentSpaceMembers(
      context: ExecutionContext,
      input: { spaceId: string; name?: string; memberIds: string[]; ownerId?: string; managerIds?: string[] },
    ): Promise<{ added: string[]; removed: string[]; invited: string[] }> {
      const { workspace } = context;
      const conversation = await repository.conversation(workspace, input.spaceId);
      if (!conversation || conversation.deletedAt || conversation.kind !== "space") {
        return { added: [], removed: [], invited: [] };
      }
      const nextName = input.name?.trim();
      if (nextName && nextName !== conversation.name) {
        const updated = { ...conversation, name: nextName, changedAt: now() };
        await repository.atomically(workspace, async (store) => {
          await store.putConversation(updated);
          await publish(context, "chat.conversation.changed", { conversation: conversation.id, fields: ["name"] }, conversation.id);
        });
      }
      const desired = new Set(input.memberIds);
      const existing = await repository.members(workspace, conversation.id);
      const active = existing.filter((member) => member.state === "active");
      const activeSet = new Set(active.map((member) => member.user));
      const toAdd = [...desired].filter((user) => !activeSet.has(user));
      const { added, invited } = toAdd.length
        ? await addPeople(context, conversation, toAdd, undefined)
        : { added: [] as { user: string }[], invited: [] as StoredChatInvitation[] };

      // Only explicitly requested appointments accompany a roster sync.
      const freshAfterAdd = await repository.members(workspace, conversation.id);
      const freshActive = freshAfterAdd.filter((member) => member.state === "active");
      for (const managerId of input.managerIds ?? []) {
        const entry = freshActive.find((member) => member.user === managerId);
        if (entry && entry.role !== "manager") {
          await service.setRole(context, { conversation: conversation.id, user: managerId, role: "manager" }, true);
        }
      }

      if (input.ownerId && input.ownerId !== conversation.ownerId) {
        await service.setRole(context, { conversation: conversation.id, user: input.ownerId, role: "owner" }, true);
        // A department appointment conveys only the roles explicitly selected.
        if (conversation.ownerId && desired.has(conversation.ownerId) && !input.managerIds?.includes(conversation.ownerId)) {
          await service.setRole(context, { conversation: conversation.id, user: conversation.ownerId, role: "member" }, true);
        }
      }

      // Decline any pending invitations for people who left the department before accepting.
      const pendingInvites = await repository.invitationsForConversation(workspace, conversation.id, "pending");
      for (const inv of pendingInvites) {
        if (!desired.has(inv.user)) {
          await repository.putInvitation({ ...inv, state: "declined", respondedAt: now() });
        }
      }

      // Remove active members who are no longer in the department.
      // When auto-accept is off and only the creating admin is active while invitations are pending, keep the creator until others join.
      const otherActiveDesired = freshActive.some((member) => desired.has(member.user) && member.user !== context.actor.id);
      const toRemove = freshActive
        .map((member) => member.user)
        .filter((user) => {
          if (desired.has(user)) return false;
          if (user === context.actor.id && !otherActiveDesired && invited.length > 0) return false;
          return true;
        });
      const removed: string[] = [];
      for (const user of toRemove) {
        const current = await repository.conversation(workspace, conversation.id);
        if (!current || current.deletedAt) throw notFound();
        await retireMember(context, current, user, "removed");
        removed.push(user);
      }
      return {
        added: added.map((entry) => entry.user),
        removed,
        invited: invited.map((entry) => entry.user),
      };
    },

    async ensureDepartmentSpace(
      context: ExecutionContext,
      input: { departmentId: string; name: string; description?: string; existingSpaceId?: string; memberIds: string[]; ownerId?: string; managerIds?: string[] },
    ): Promise<{ spaceId: string; added: string[]; removed: string[]; invited: string[] }> {
      // Never bypass an invitation or reserve future management for an unconfirmed member.
      const appointments = [...(input.managerIds ?? []), ...(input.ownerId ? [input.ownerId] : [])];
      const requiresInvitation = !(await settings.policies(context.workspace)).autoAcceptInvitations;
      if (!input.existingSpaceId && input.memberIds.length && !input.ownerId && !requiresInvitation) {
        throw new WorkspaceError("invalid_input", "Choose an owner from the department before enabling its space.");
      }
      if (appointments.length) {
        const active = input.existingSpaceId
          ? await repository.activeMemberIds(context.workspace, input.existingSpaceId)
          : [context.actor.id];
        if (appointments.some(id => !input.memberIds.includes(id) || requiresInvitation && !active.includes(id))) {
          throw new WorkspaceError("precondition_failed", "Invite these members first, then assign roles once they join the department space.");
        }
      }
      if (input.existingSpaceId) {
        const existing = await repository.conversation(context.workspace, input.existingSpaceId);
        if (existing && !existing.deletedAt && existing.kind === "space") {
          const synced = await service.syncDepartmentSpaceMembers(context, {
            spaceId: existing.id, name: input.name, memberIds: input.memberIds, ownerId: input.ownerId, managerIds: input.managerIds,
          });
          return { spaceId: existing.id, ...synced };
        }
      }
      const created = await service.create(context, {
        kind: "space",
        name: input.name,
        ...(input.description ? { description: input.description } : {}),
        people: input.memberIds,
        allowsGuests: false,
      });
      const synced = await service.syncDepartmentSpaceMembers(context, {
        spaceId: created.id, memberIds: input.memberIds, ownerId: input.ownerId, managerIds: input.managerIds,
      });
      const active = (await repository.members(context.workspace, created.id))
        .filter((member) => member.state === "active")
        .map((member) => member.user);
      const pending = (await repository.invitationsForConversation(context.workspace, created.id, "pending"))
        .map((inv) => inv.user);
      return {
        spaceId: created.id,
        added: active,
        removed: synced.removed,
        invited: pending,
      };
    },

    /**
     * Bounded, resumable classification backfill for pre-existing messages whose `classified_at` is null (CHAT-153).
     * Never runs on the timeline read path; each invocation classifies at most `limit` rows in batch.
     */
    async backfillClassifications(workspace: string, limit = 100): Promise<{ processed: number; remaining: boolean }> {
      const batch = await repository.unclassifiedMessages(workspace, limit);
      if (!batch.length) return { processed: 0, remaining: false };
      const byConversation = new Map<string, StoredMessage[]>();
      for (const message of batch) {
        const list = byConversation.get(message.conversation) ?? [];
        list.push(message);
        byConversation.set(message.conversation, list);
      }
      const allFiles = batch.flatMap((message) => message.files);
      const fileMeta = allFiles.length > 0 ? await resolveFileMeta(documents, workspace, allFiles) : new Map();
      const contents = new Map<string, ProviderEvent>();
      const failedConversations = new Set<string>();
      const ephemeralConversations = new Set<string>();
      for (const [conversationId, messages] of byConversation) {
        const conversation = await repository.conversation(workspace, conversationId);
        if (conversation?.kind === "ephemeral") {
          ephemeralConversations.add(conversationId);
          continue;
        }
        if (!conversation?.room) continue;
        const eventIds = messages.map((message) => message.editEvent ?? message.eventId);
        try {
          const read = await provider.read(workspace, conversation.room, eventIds);
          for (const [eventId, event] of read) contents.set(eventId, event);
        } catch (error) {
          deps.log?.(error);
          failedConversations.add(conversationId);
        }
      }
      const at = now();
      const updates: { id: string; hasImage: boolean; hasVideo: boolean; hasLink: boolean; hasFile: boolean; classifiedAt: number }[] = [];
      for (const message of batch) {
        if (failedConversations.has(message.conversation)) continue;
        if (ephemeralConversations.has(message.conversation)) {
          updates.push({ id: message.id, hasImage: false, hasVideo: false, hasLink: false, hasFile: false, classifiedAt: at });
          continue;
        }
        const record = contentOf(contents.get(message.editEvent ?? message.eventId));
        const classified = classifyMessageContent(
          {
            text: record?.text ?? "",
            mentions: record?.mentions ?? [],
            everyone: record?.everyone ?? message.everyone,
            files: message.files,
          },
          fileMeta,
        );
        updates.push({ id: message.id, ...classified, classifiedAt: at });
      }
      if (updates.length) {
        await repository.atomically(workspace, async (store) => {
          await store.setMessageClassifications(workspace, updates);
        });
      }
      return { processed: updates.length, remaining: batch.length === limit };
    },

    projectSent,
    textOf,
    messageViews,
    messageViewsAcross,
    appAudience,
    currentReader,
    within,
    now,
  };
  return service;
}

/** The resource types Chat registers, for the authorization service and the live channel. */
export const chatResources = { conversation: CONVERSATION, inbox: INBOX };
export { administers };
