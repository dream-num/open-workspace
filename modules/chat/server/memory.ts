import { AsyncLocalStorage } from "node:async_hooks";
import { isMessageExpired, readableFloor } from "./lifecycle.ts";
import type {
  ChatRepository, ConversationDetails, ForwardDelivery, StoredForwardRule, EditState, Follow, ReadPosition, ReceiptShare, StoredConversation, StoredMember, StoredMessage, StoredNotification, StoredReaction, StoredEmoji,
  StoredSpaceAgent, UnpromptedMessage, ThreadResolution, StoredFaq, AnswerFeedback, DigestSubscriber, StoredDigest, StoredDecision,
  StoredTodoReminder, StoredTodoPreference, StoredTodoWeekly, StoredSpaceMeeting,
  StoredPin, PendingWelcome, StoredFlag, StoredInactiveProposal, MemberActivity,
  StoredPoll, StoredPollVote, StoredPollAnonVote, StoredSurvey, StoredSurveyResponse,
  StoredStandupConfig, StoredStandupRound, StoredStandupPrompt, StoredChatInvitation,
  StoredProviderEvent, StoredProviderMedia, StoredLinkPreviewCache, StoredStarredMessage,
  StoredChatSection, StoredChatSectionItem,
} from "./repository.ts";

/*
 * Chat's repository in memory, for the module's own tests: what the databases answer (platform/database), held to the
 * same contract (testing.ts). A transaction works on a copy and keeps it only when it ends well.
 */

interface Tables {
  rules: Map<string, StoredForwardRule>;
  forwardBindings: Map<string, string>;
  forwards: Map<string, ForwardDelivery>;
  spaceGroups: Map<string, import("./repository.ts").StoredSpaceGroups>;
  conversations: Map<string, StoredConversation>;
  members: Map<string, StoredMember>;
  messages: Map<string, StoredMessage>;
  emojis: Map<string, StoredEmoji & { workspace: string }>;
  reactions: Map<string, StoredReaction>;
  edits: Map<string, EditState>;
  reads: Map<string, ReadPosition>;
  receipts: Map<string, ReceiptShare & { through: number }>;
  receiptPreferences: Map<string, { enabled: boolean; revision: number }>;
  follows: Map<string, Follow>;
  notifications: Map<string, StoredNotification>;
  /** Organization, message and person: what marks the message as a mention for them is held back (MN1). */
  mentionHolds: Set<string>;
  pauses: Map<string, number>;
  streams: Map<string, string>;
  counters: Map<string, number>;
  spaceAgents: Map<string, StoredSpaceAgent>;
  unprompted: Map<string, UnpromptedMessage>;
  resolutions: Map<string, ThreadResolution>;
  faqs: Map<string, StoredFaq>;
  feedback: Map<string, AnswerFeedback>;
  subscribers: Map<string, DigestSubscriber>;
  digests: Map<string, StoredDigest>;
  decisions: Map<string, StoredDecision>;
  todoReminders: Map<string, StoredTodoReminder>;
  todoPrefs: Map<string, StoredTodoPreference>;
  todoWeeklies: Map<string, StoredTodoWeekly>;
  spaceMeetings: Map<string, StoredSpaceMeeting>;
  pins: Map<string, StoredPin>;
  welcomes: Map<string, PendingWelcome>;
  flags: Map<string, StoredFlag>;
  inactive: Map<string, StoredInactiveProposal>;
  polls: Map<string, StoredPoll>;
  pollVotes: Map<string, StoredPollVote>;
  pollReceipts: Set<string>;
  pollAnonVotes: Map<string, StoredPollAnonVote>;
  surveys: Map<string, StoredSurvey>;
  surveyReceipts: Set<string>;
  surveyResponses: Map<string, StoredSurveyResponse>;
  standupConfigs: Map<string, StoredStandupConfig>;
  standupRounds: Map<string, StoredStandupRound>;
  standupPrompts: Map<string, StoredStandupPrompt>;
  invitations: Map<string, StoredChatInvitation>;
  providerCounters: Map<string, number>;
  providerEvents: Map<string, StoredProviderEvent>;
  providerMedia: Map<string, StoredProviderMedia>;
  linkPreviews: Map<string, StoredLinkPreviewCache>;
  starredMessages: Map<string, StoredStarredMessage>;
  sections: Map<string, StoredChatSection>;
  sectionItems: Map<string, StoredChatSectionItem>;
}

const key = (...parts: string[]) => parts.join("\u0000");

/*
 * As in the databases (platform/database/src/sqlite/database.ts), inside a transaction only the repository it hands
 * over works: the one outside it refuses, and so do the stores of other modules, which the tests' stand-ins ask
 * `insideTransaction` about. What a transaction needs from elsewhere is read before it begins.
 */
const transacting = new AsyncLocalStorage<object>();
export const insideTransaction = () => transacting.getStore() !== undefined;
const refusal = () => new Error("Inside `atomically`, use the repository it hands over.");
const copy = <T>(value: T): T => structuredClone(value);

export function memoryChat(): ChatRepository {
  let tables: Tables = {
    rules: new Map(), forwardBindings: new Map(), forwards: new Map(),
    spaceGroups: new Map(), conversations: new Map(), members: new Map(), messages: new Map(), edits: new Map(), emojis: new Map(), reactions: new Map(), reads: new Map(), receipts: new Map(), receiptPreferences: new Map(), follows: new Map(),
    notifications: new Map(), mentionHolds: new Set(), pauses: new Map(), streams: new Map(), counters: new Map(), spaceAgents: new Map(), unprompted: new Map(), resolutions: new Map(), faqs: new Map(), feedback: new Map(),
    subscribers: new Map(), digests: new Map(), decisions: new Map(),
    todoReminders: new Map(), todoPrefs: new Map(), todoWeeklies: new Map(), spaceMeetings: new Map(),
    pins: new Map(), welcomes: new Map(), flags: new Map(), inactive: new Map(),
    polls: new Map(), pollVotes: new Map(), pollReceipts: new Set(), pollAnonVotes: new Map(),
    surveys: new Map(), surveyReceipts: new Set(), surveyResponses: new Map(),
    standupConfigs: new Map(), standupRounds: new Map(), standupPrompts: new Map(),
    invitations: new Map(),
    providerCounters: new Map(), providerEvents: new Map(), providerMedia: new Map(), linkPreviews: new Map(), starredMessages: new Map(),
    sections: new Map(), sectionItems: new Map(),
  };
  let busy: Promise<unknown> = Promise.resolve();

  function over(get: () => Tables): ChatRepository {
    const t = get;
    const messagesOf = (workspace: string) => [...t().messages.values()].filter((entry) => entry.workspace === workspace);
    const activeMember = (workspace: string, conversation: string, user: string) => {
      const member = t().members.get(key(workspace, conversation, user));
      return member?.state === "active" ? member : undefined;
    };
    const readEntryOf = (workspace: string, user: string, conversation: string, thread: string) => t().reads.get(key(workspace, conversation, user, thread));
    const readOf = (workspace: string, user: string, conversation: string, thread: string) => readEntryOf(workspace, user, conversation, thread)?.position ?? 0;
    const mentionsOf = (message: StoredMessage, user: string) => (message.mentions.includes(user) || message.everyone) && !t().mentionHolds.has(key(message.workspace, message.id, user));
    const unreadFor = (message: StoredMessage, user: string, read: number, markedUnread = false) =>
      message.position > read && (markedUnread || message.app !== undefined || message.sender !== user) && !message.removedAt && !message.notice;
    const agentsOf = (workspace: string) => [...t().spaceAgents.values()].filter((entry) => entry.workspace === workspace);
    const repository: ChatRepository = {
      atomically: async (_organization, change) => change(repository),
      pins: async (workspace, conversation) => copy([...t().pins.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => right.pinnedAt - left.pinnedAt || (left.message < right.message ? -1 : 1))),
      pin: async (workspace, conversation, message) => copy(t().pins.get(key(workspace, conversation, message))),
      async putPin(entry) { t().pins.set(key(entry.workspace, entry.conversation, entry.message), copy(entry)); },
      async removePin(workspace, conversation, message) { return t().pins.delete(key(workspace, conversation, message)); },
      pendingWelcomes: async (workspace, conversation, batchId) => copy([...t().welcomes.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation && (batchId === undefined || entry.batchId === batchId))
        .sort((left, right) => left.joinedAt - right.joinedAt || (left.user < right.user ? -1 : 1))),
      async putPendingWelcome(entry) { t().welcomes.set(key(entry.workspace, entry.conversation, entry.user), copy(entry)); },
      async clearPendingWelcomes(workspace, conversation, batchId) {
        const matched = [...t().welcomes.values()]
          .filter((entry) => entry.workspace === workspace && entry.conversation === conversation && entry.batchId === batchId)
          .sort((left, right) => left.joinedAt - right.joinedAt || (left.user < right.user ? -1 : 1));
        for (const entry of matched) t().welcomes.delete(key(entry.workspace, entry.conversation, entry.user));
        return copy(matched);
      },
      flags: async (workspace, conversation) => copy([...t().flags.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => right.flaggedAt - left.flaggedAt || (left.id < right.id ? -1 : 1))),
      flag: async (workspace, id) => copy(t().flags.get(key(workspace, id))),
      async putFlag(entry) {
        const exists = [...t().flags.values()].some((other) => other.workspace === entry.workspace && other.conversation === entry.conversation && other.message === entry.message && other.rule === entry.rule);
        if (exists) return false;
        t().flags.set(key(entry.workspace, entry.id), copy(entry));
        return true;
      },
      async updateFlag(entry) { t().flags.set(key(entry.workspace, entry.id), copy(entry)); },
      inactiveProposals: async (workspace, conversation) => copy([...t().inactive.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => right.proposedAt - left.proposedAt || (left.id < right.id ? -1 : 1))),
      inactiveProposal: async (workspace, id) => copy(t().inactive.get(key(workspace, id))),
      async putInactiveProposal(entry) {
        const exists = [...t().inactive.values()].some((other) => other.workspace === entry.workspace && other.conversation === entry.conversation && other.user === entry.user && other.state === "proposed");
        if (exists && entry.state === "proposed") return false;
        t().inactive.set(key(entry.workspace, entry.id), copy(entry));
        return true;
      },
      async updateInactiveProposal(entry) { t().inactive.set(key(entry.workspace, entry.id), copy(entry)); },
      async memberActivity(workspace, conversation) {
        const activity = new Map<string, MemberActivity>();
        const touch = (user: string) => activity.get(user) ?? activity.set(user, { user, lastMessageAt: 0, lastReadAt: 0 }).get(user)!;
        for (const msg of t().messages.values()) {
          if (msg.workspace === workspace && msg.conversation === conversation && !msg.removedAt && !msg.app && !msg.notice) {
            const slot = touch(msg.sender);
            if (msg.sentAt > slot.lastMessageAt) slot.lastMessageAt = msg.sentAt;
          }
        }
        for (const read of t().reads.values()) {
          if (read.workspace === workspace && read.conversation === conversation) {
            const slot = touch(read.user);
            if (read.at > slot.lastReadAt) slot.lastReadAt = read.at;
          }
        }
        return [...activity.values()].sort((left, right) => left.user < right.user ? -1 : 1);
      },
      async forgetManagementRecords(workspace, conversation, messages) {
        const match = (entry: { workspace: string; conversation: string }, message?: string) =>
          entry.workspace === workspace && entry.conversation === conversation && (!messages || (message !== undefined && messages.includes(message)));
        for (const [k, entry] of t().pins) if (match(entry, entry.message)) t().pins.delete(k);
        for (const [k, entry] of t().flags) if (match(entry, entry.message)) t().flags.delete(k);
        if (!messages) {
          for (const [k, entry] of t().welcomes) if (entry.workspace === workspace && entry.conversation === conversation) t().welcomes.delete(k);
          for (const [k, entry] of t().inactive) if (entry.workspace === workspace && entry.conversation === conversation) t().inactive.delete(k);
        }
      },
      resolutions: async (workspace, threads) => copy(threads.flatMap(thread => t().resolutions.get(key(workspace, thread)) ?? [])),
      resolution: async (workspace, thread) => copy(t().resolutions.get(key(workspace, thread))),
      async putResolution(entry) { t().resolutions.set(key(entry.workspace, entry.thread), copy(entry)); },
      faqs: async (workspace, conversation) => copy([...t().faqs.values()].filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => left.at - right.at || (left.id < right.id ? -1 : 1))),
      digestSubscribers: async (workspace, conversation) => copy([...t().subscribers.values()].filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => left.at - right.at || left.user.localeCompare(right.user))),
      async putDigestSubscriber(entry) { if (!t().subscribers.has(key(entry.workspace, entry.conversation, entry.user))) t().subscribers.set(key(entry.workspace, entry.conversation, entry.user), copy(entry)); },
      async removeDigestSubscriber(workspace, conversation, user) { t().subscribers.delete(key(workspace, conversation, user)); },
      async putDigest(entry) {
        const once = key(entry.workspace, entry.conversation, entry.reader, entry.period);
        if (t().digests.has(once)) return false;
        t().digests.set(once, copy(entry));
        return true;
      },
      async putDecision(entry) {
        const once = key(entry.workspace, entry.conversation, entry.thread);
        if (t().decisions.has(once)) return false;
        t().decisions.set(once, copy(entry));
        return true;
      },
      decisions: async (workspace, conversation) => copy([...t().decisions.values()].filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => left.at - right.at || left.thread.localeCompare(right.thread))),
      async putTodoReminder(entry) {
        const once = key(entry.workspace, entry.todo, entry.kind, entry.dueKey);
        if (t().todoReminders.has(once)) return false;
        t().todoReminders.set(once, copy(entry));
        return true;
      },
      todoReminder: async (workspace, todo, kind, dueKey) => copy(t().todoReminders.get(key(workspace, todo, kind, dueKey))),
      todoReminderByMessage: async (workspace, message) => copy([...t().todoReminders.values()]
        .find((entry) => entry.workspace === workspace && entry.message === message)),
      todoRemindersByMessages: async (workspace, messages) => {
        if (!messages.length) return [];
        const wanted = new Set(messages);
        return copy([...t().todoReminders.values()]
          .filter((entry) => entry.workspace === workspace && entry.message !== undefined && wanted.has(entry.message))
          .sort((left, right) => left.sentAt - right.sentAt || left.todo.localeCompare(right.todo)));
      },
      todoRemindersInThread: async (workspace, conversation, thread) => copy([...t().todoReminders.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation && entry.thread === thread)
        .sort((left, right) => left.sentAt - right.sentAt || left.todo.localeCompare(right.todo))),
      todoPreference: async (workspace, conversation, user) => copy(t().todoPrefs.get(key(workspace, conversation, user))),
      async putTodoPreference(entry) { t().todoPrefs.set(key(entry.workspace, entry.conversation, entry.user), copy(entry)); },
      async putTodoWeekly(entry) {
        const once = key(entry.workspace, entry.conversation, entry.period);
        if (t().todoWeeklies.has(once)) return false;
        t().todoWeeklies.set(once, copy(entry));
        return true;
      },
      todoWeeklies: async (workspace, conversation, limit) => copy([...t().todoWeeklies.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => right.sentAt - left.sentAt || right.period.localeCompare(left.period))
        .slice(0, limit)),
      spaceMeeting: async (workspace, id) => copy(t().spaceMeetings.get(key(workspace, id))),
      spaceMeetingByMeet: async (workspace, meetId) => copy([...t().spaceMeetings.values()].find((entry) => entry.workspace === workspace && entry.meetId === meetId)),
      spaceMeetingsByMessages: async (workspace, messages) => messages.length
        ? copy([...t().spaceMeetings.values()].filter((entry) => entry.workspace === workspace && entry.pollMessageId !== undefined && messages.includes(entry.pollMessageId)))
        : [],
      spaceMeetings: async (workspace, conversation, thread, limit = 50) => copy([...t().spaceMeetings.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation && (thread === undefined || entry.thread === thread))
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit)),
      async putSpaceMeeting(entry) { t().spaceMeetings.set(key(entry.workspace, entry.id), copy(entry)); },
      async swapSpaceMeeting(entry, expectedVersion) {
        const id = key(entry.workspace, entry.id);
        const existing = t().spaceMeetings.get(id);
        if (!existing || existing.version !== expectedVersion) return false;
        t().spaceMeetings.set(id, copy(entry));
        return true;
      },
      // Polls (CA7).
      poll: async (workspace, id) => copy(t().polls.get(key(workspace, id))),
      pollsByMessages: async (workspace, messages) => messages.length
        ? copy([...t().polls.values()].filter((entry) => entry.workspace === workspace && messages.includes(entry.messageId)))
        : [],
      polls: async (workspace, conversation, limit = 50) => copy([...t().polls.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit)),
      async putPoll(entry) { t().polls.set(key(entry.workspace, entry.id), copy(entry)); },
      async swapPoll(entry, expectedVersion) {
        const id = key(entry.workspace, entry.id);
        const existing = t().polls.get(id);
        if (!existing || existing.version !== expectedVersion) return false;
        t().polls.set(id, copy(entry));
        return true;
      },
      pollVotes: async (workspace, poll) => copy([...t().pollVotes.values()]
        .filter((entry) => entry.workspace === workspace && entry.poll === poll)
        .sort((left, right) => left.optionIndex - right.optionIndex || left.user.localeCompare(right.user))),
      pollVotesByPolls: async (workspace, polls) => polls.length
        ? copy([...t().pollVotes.values()]
          .filter((entry) => entry.workspace === workspace && polls.includes(entry.poll))
          .sort((left, right) => left.optionIndex - right.optionIndex || left.user.localeCompare(right.user)))
        : [],
      async replacePollVotes(workspace, poll, user, optionIndices, votedAt) {
        for (const [k, entry] of t().pollVotes) {
          if (entry.workspace === workspace && entry.poll === poll && entry.user === user) t().pollVotes.delete(k);
        }
        for (const optionIndex of optionIndices) {
          t().pollVotes.set(key(workspace, poll, user, String(optionIndex)), { workspace, poll, user, optionIndex, votedAt });
        }
      },
      async putPollReceipt(workspace, poll, user) {
        const k = key(workspace, poll, user);
        if (t().pollReceipts.has(k)) return false;
        t().pollReceipts.add(k);
        return true;
      },
      hasPollReceipt: async (workspace, poll, user) => t().pollReceipts.has(key(workspace, poll, user)),
      pollReceiptUsers: async (workspace, poll) => {
        const prefix = key(workspace, poll, "");
        return [...t().pollReceipts].filter((entry) => entry.startsWith(prefix)).map((entry) => entry.slice(prefix.length)).sort();
      },
      pollReceiptCount: async (workspace, poll) => {
        const prefix = key(workspace, poll, "");
        let count = 0;
        for (const entry of t().pollReceipts) if (entry.startsWith(prefix)) count++;
        return count;
      },
      pollReceiptsForUser: async (workspace, polls, user) => polls.filter((poll) => t().pollReceipts.has(key(workspace, poll, user))),
      async addPollAnonVotes(_workspace, entries) {
        for (const entry of entries) t().pollAnonVotes.set(key(entry.workspace, entry.poll, entry.id), copy(entry));
      },
      pollAnonVotes: async (workspace, poll) => copy([...t().pollAnonVotes.values()]
        .filter((entry) => entry.workspace === workspace && entry.poll === poll)
        .sort((left, right) => left.id.localeCompare(right.id))),
      pollAnonVotesByPolls: async (workspace, polls) => polls.length
        ? copy([...t().pollAnonVotes.values()]
          .filter((entry) => entry.workspace === workspace && polls.includes(entry.poll))
          .sort((left, right) => left.id.localeCompare(right.id)))
        : [],
      // Surveys (CA7).
      survey: async (workspace, id) => copy(t().surveys.get(key(workspace, id))),
      surveysByMessages: async (workspace, messages) => messages.length
        ? copy([...t().surveys.values()].filter((entry) => entry.workspace === workspace && messages.includes(entry.messageId)))
        : [],
      surveys: async (workspace, conversation, limit = 50) => copy([...t().surveys.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => right.createdAt - left.createdAt || right.id.localeCompare(left.id)).slice(0, limit)),
      async putSurvey(entry) { t().surveys.set(key(entry.workspace, entry.id), copy(entry)); },
      async swapSurvey(entry, expectedVersion) {
        const id = key(entry.workspace, entry.id);
        const existing = t().surveys.get(id);
        if (!existing || existing.version !== expectedVersion) return false;
        t().surveys.set(id, copy(entry));
        return true;
      },
      async putSurveyReceipt(workspace, survey, user) {
        const k = key(workspace, survey, user);
        if (t().surveyReceipts.has(k)) return false;
        t().surveyReceipts.add(k);
        return true;
      },
      hasSurveyReceipt: async (workspace, survey, user) => t().surveyReceipts.has(key(workspace, survey, user)),
      surveyReceiptCount: async (workspace, survey) => {
        const prefix = key(workspace, survey, "");
        let count = 0;
        for (const entry of t().surveyReceipts) if (entry.startsWith(prefix)) count++;
        return count;
      },
      surveyReceiptsForUser: async (workspace, surveys, user) => surveys.filter((survey) => t().surveyReceipts.has(key(workspace, survey, user))),
      async addSurveyResponse(entry) {
        t().surveyResponses.set(key(entry.workspace, entry.survey, entry.id), copy(entry));
      },
      surveyResponses: async (workspace, survey) => copy([...t().surveyResponses.values()]
        .filter((entry) => entry.workspace === workspace && entry.survey === survey)
        .sort((left, right) => left.id.localeCompare(right.id))),
      surveyResponseCounts: async (workspace, surveys) => {
        const counts = new Map<string, number>();
        if (!surveys.length) return counts;
        const wanted = new Set(surveys);
        for (const entry of t().surveyResponses.values()) {
          if (entry.workspace === workspace && wanted.has(entry.survey)) counts.set(entry.survey, (counts.get(entry.survey) ?? 0) + 1);
        }
        return counts;
      },
      // Daily stand-ups (CA7).
      standupConfig: async (workspace, conversation) => copy(t().standupConfigs.get(key(workspace, conversation))),
      async putStandupConfig(entry) { t().standupConfigs.set(key(entry.workspace, entry.conversation), copy(entry)); },
      standupRound: async (workspace, id) => copy(t().standupRounds.get(key(workspace, id))),
      standupRoundByDate: async (workspace, conversation, date) => copy([...t().standupRounds.values()]
        .find((entry) => entry.workspace === workspace && entry.conversation === conversation && entry.date === date)),
      standupRounds: async (workspace, conversation, limit = 20) => copy([...t().standupRounds.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => right.date.localeCompare(left.date) || right.createdAt - left.createdAt).slice(0, limit)),
      async putStandupRound(entry) {
        const dup = [...t().standupRounds.values()].some((existing) => existing.workspace === entry.workspace && existing.conversation === entry.conversation && existing.date === entry.date);
        if (dup || t().standupRounds.has(key(entry.workspace, entry.id))) return false;
        t().standupRounds.set(key(entry.workspace, entry.id), copy(entry));
        return true;
      },
      async swapStandupRound(entry, expectedVersion) {
        const id = key(entry.workspace, entry.id);
        const existing = t().standupRounds.get(id);
        if (!existing || existing.version !== expectedVersion) return false;
        t().standupRounds.set(id, copy(entry));
        return true;
      },
      standupPrompts: async (workspace, round) => copy([...t().standupPrompts.values()]
        .filter((entry) => entry.workspace === workspace && entry.round === round)
        .sort((left, right) => left.user.localeCompare(right.user))),
      standupPrompt: async (workspace, round, user) => copy(t().standupPrompts.get(key(workspace, round, user))),
      async putStandupPrompt(entry) { t().standupPrompts.set(key(entry.workspace, entry.round, entry.user), copy(entry)); },
      async markStandupReminded(workspace, round, user, at) {
        const k = key(workspace, round, user);
        const existing = t().standupPrompts.get(k);
        if (!existing || existing.remindedAt !== undefined || existing.submittedAt !== undefined) return false;
        t().standupPrompts.set(k, { ...existing, remindedAt: at });
        return true;
      },
      digests: async (workspace, conversation, reader, limit) => copy([...t().digests.values()].filter((entry) => entry.workspace === workspace && entry.conversation === conversation && entry.reader === reader)
        .sort((left, right) => right.at - left.at || right.id.localeCompare(left.id)).slice(0, limit)),
      faq: async (workspace, id) => copy(t().faqs.get(key(workspace, id))),
      async putFaq(entry) { t().faqs.set(key(entry.workspace, entry.id), copy(entry)); },
      async removeFaq(workspace, id) { t().faqs.delete(key(workspace, id)); },
      feedback: async (workspace, messages) => copy([...t().feedback.values()].filter((entry) => entry.workspace === workspace && messages.includes(entry.message))
        .sort((left, right) => left.at - right.at || (left.user < right.user ? -1 : 1))),
      async putFeedback(entry) { t().feedback.set(key(entry.workspace, entry.message, entry.user), copy(entry)); },
      async forgetAnswerRecords(workspace, conversation, messages) {
        const of = (entry: { workspace: string; conversation: string }, id: string) => entry.workspace === workspace && entry.conversation === conversation && (!messages || messages.includes(id));
        for (const [name, entry] of t().resolutions) if (of(entry, entry.thread)) t().resolutions.delete(name);
        for (const [name, entry] of t().feedback) if (of(entry, entry.message)) t().feedback.delete(name);
        const removed: string[] = [];
        for (const [name, entry] of t().faqs) if (of(entry, entry.thread) || (entry.source !== undefined && messages?.includes(entry.source))) { t().faqs.delete(name); removed.push(entry.id); }
        return removed.sort();
      },
      spaceAgent: async (workspace, conversation) => copy(t().spaceAgents.get(key(workspace, conversation))),
      spaceAgents: async (workspace, conversations) => copy(agentsOf(workspace).filter((entry) => conversations.includes(entry.conversation))
        .sort((left, right) => left.conversation < right.conversation ? -1 : 1)),
      spaceAgentByDelegation: async (workspace, delegation) => copy(agentsOf(workspace).find((entry) => entry.delegation === delegation)),
      spaceAgentsAppointedBy: async (workspace, user) => copy(agentsOf(workspace).filter((entry) => entry.delegation !== undefined && entry.appointedBy === user)
        .sort((left, right) => left.conversation < right.conversation ? -1 : 1)),
      async putSpaceAgent(entry) { t().spaceAgents.set(key(entry.workspace, entry.conversation), copy(entry)); },
      async putUnprompted(entry) {
        const id = key(entry.workspace, entry.message);
        if (!t().unprompted.has(id)) t().unprompted.set(id, copy(entry));
      },
      unprompted: async (workspace, conversation, since) => copy([...t().unprompted.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation && entry.at >= since)
        .sort((left, right) => left.at - right.at || (left.message < right.message ? -1 : 1))),
      async releaseUnprompted(workspace, message) { t().unprompted.delete(key(workspace, message)); },
      async forgetUnprompted(workspace, before) {
        let forgotten = 0;
        for (const [id, entry] of t().unprompted) if (entry.workspace === workspace && entry.at < before) { t().unprompted.delete(id); forgotten += 1; }
        return forgotten;
      },
      spaceGroups: async (workspace, conversation) => copy([...t().spaceGroups.values()].filter(row =>
        row.workspace === workspace && (conversation === undefined || row.conversation === conversation))),
      async putSpaceGroups(entry) {
        const id = key(entry.workspace, entry.conversation);
        if (!entry.links.length && !entry.removing.length) t().spaceGroups.delete(id);
        else t().spaceGroups.set(id, copy(entry));
      },
      conversation: async (workspace, id) => copy(t().conversations.get(key(workspace, id))),
      activeConversations: async (workspace, user) => (await repository.activeConversationMemberships(workspace, user)).map(row => row.conversation),
      async commonConversations(workspace, user, other, guest, after, limit) {
        const rooms = await repository.activeConversations(workspace, user);
        return rooms.filter(room => (room.kind === "group" || room.kind === "space")
          && (!guest || room.allowsGuests)
          && t().members.get(key(workspace, room.id, other))?.state === "active"
          && (!after || room.lastActivityAt < after.lastActivityAt || (room.lastActivityAt === after.lastActivityAt && room.id > after.id)))
          .sort((a, b) => b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? -1 : 1))
          .slice(0, limit);
      },
      async avatarMemberIds(workspace, ids, offset, limit) {
        const result = new Map<string, string[]>();
        for (const id of ids) {
          const members = await repository.activeMemberIds(workspace, id, true, offset + limit);
          result.set(id, members.slice(offset));
        }
        return result;
      },
      async activeConversationMemberships(workspace, user, ids) {
        const selected = ids && new Set(ids);
        const out: { conversation: StoredConversation; member: StoredMember }[] = [];
        for (const member of t().members.values()) {
          if (member.workspace !== workspace || member.user !== user || member.state !== "active") continue;
          if (selected && !selected.has(member.conversation)) continue;
          const conversation = t().conversations.get(key(workspace, member.conversation));
          if (conversation && conversation.deletedAt === undefined) out.push({ conversation, member });
        }
        return copy(out);
      },
      conversationByRoom: async (workspace, room) => copy([...t().conversations.values()].find((entry) => entry.workspace === workspace && entry.room === room)),
      direct: async (workspace, directKey) => copy([...t().conversations.values()].find((entry) => entry.workspace === workspace && entry.directKey === directKey)),
      async putConversation(entry) {
        const clash = [...t().conversations.values()].find((other) => other.workspace === entry.workspace && entry.directKey && other.directKey === entry.directKey && other.id !== entry.id);
        if (clash) throw new Error("UNIQUE constraint failed: chat_conversations.direct_key");
        const id = key(entry.workspace, entry.id);
        const next = copy(entry);
        next.historyEnabled = entry.historyEnabled ?? true;
        const existing = t().conversations.get(id);
        if (existing?.ownerId) next.ownerId = existing.ownerId;
        else if (existing) delete next.ownerId;
        const department = existing?.department;
        if (department) next.department = department;
        else delete next.department;
        const huddle = t().conversations.get(id)?.huddle;
        if (huddle) next.huddle = huddle;
        else delete next.huddle;
        t().conversations.set(id, next);
      },
      async setHuddle(workspace, id, call) {
        const room = t().conversations.get(key(workspace, id));
        if (room && call) room.huddle = call;
        else if (room) delete room.huddle;
      },
      async setOwner(workspace, id, ownerId) {
        const room = t().conversations.get(key(workspace, id));
        if (!room) return;
        if (ownerId) room.ownerId = ownerId;
        else delete room.ownerId;
        room.version++;
      },
      async setDepartment(workspace, id, department) {
        const room = t().conversations.get(key(workspace, id));
        if (room && department) room.department = department;
        else if (room) delete room.department;
      },
      discoverable: async (workspace) => copy([...t().conversations.values()]
        .filter((entry) => entry.workspace === workspace && entry.kind === "space" && entry.discoverable && !entry.deletedAt && !entry.allowsGuests)
        .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))),
      allConversations: async (workspace, limit, after) => copy([...t().conversations.values()]
        .filter((entry) => entry.workspace === workspace && !entry.deletedAt && (!after || entry.id > after))
        .sort((left, right) => left.id < right.id ? -1 : 1).slice(0, limit)),
      workspaces: async () => [...new Set([...t().conversations.values()].map((entry) => entry.workspace))].sort(),
      member: async (workspace, conversation, user) => copy(t().members.get(key(workspace, conversation, user))),
      async conversationMembership(workspace, id, user) {
        const conversation = t().conversations.get(key(workspace, id));
        const member = t().members.get(key(workspace, id, user));
        return conversation && member && copy({ conversation, member });
      },
      members: async (workspace, conversation) => copy([...t().members.values()].filter((entry) => entry.workspace === workspace && entry.conversation === conversation)
        .sort((left, right) => left.addedAt - right.addedAt || (left.user < right.user ? -1 : 1))),
      activeMemberIds: async (workspace, conversation, inJoinOrder, limit) => {
        const active = [...t().members.values()].filter(entry => entry.workspace === workspace && entry.conversation === conversation && entry.state === "active");
        if (inJoinOrder) active.sort((left, right) => left.addedAt - right.addedAt || (left.user < right.user ? -1 : 1));
        return active.slice(0, limit).map(entry => entry.user);
      },
      readerRoles: async (workspace, conversation, users) => {
        const roles = new Map<string, StoredMember["role"]>();
        for (const user of users) {
          const member = t().members.get(key(workspace, conversation, user));
          if (member?.state === "active") roles.set(user, member.role);
        }
        return roles;
      },
      projectionMembers: async (workspace, conversation, selected) => {
        const users = selected && new Set(selected);
        return [...t().members.values()]
          .filter(entry => entry.workspace === workspace && entry.conversation === conversation && entry.state === "active" &&
            (!users || users.has(entry.user) || (entry.notify === "all" && !entry.muted)))
          .map(({ user, notify, muted, conversationPausedUntil }) => ({ user, notify, muted, conversationPausedUntil }));
      },
      memberships: async (workspace, user) => copy([...t().members.values()].filter((entry) => entry.workspace === workspace && entry.user === user)),
      async putMember(entry) {
        const next = copy(entry);
        next.clearedBeforePosition = entry.clearedBeforePosition ?? 0;
        if (next.pinnedAt === undefined) delete next.pinnedAt;
        t().members.set(key(entry.workspace, entry.conversation, entry.user), next);
      },
      async nextPosition(workspace) {
        const next = (t().counters.get(workspace) ?? 0) + 1;
        t().counters.set(workspace, next);
        return next;
      },
      message: async (workspace, id) => copy(t().messages.get(key(workspace, id))),
      messageByEvent: async (workspace, eventId) => copy(messagesOf(workspace).find((entry) => entry.eventId === eventId)),
      hasMessage: async (workspace, id, eventId) => t().messages.has(key(workspace, id)) ||
        messagesOf(workspace).some(entry => entry.eventId === eventId),
      messagesById: async (workspace, ids) => copy(messagesOf(workspace).filter((entry) => ids.includes(entry.id)).sort((left, right) => left.position - right.position)),
      messagesByEvents: async (workspace, eventIds, source) => copy(messagesOf(workspace).filter(message => {
        if (source !== "builtin") return eventIds.includes(message.eventId) || (message.editEvent && eventIds.includes(message.editEvent));
        const id = message.editEvent ?? message.eventId;
        const event = t().providerEvents.get(key(workspace, id));
        return eventIds.includes(id) && event && event.redactedAt === undefined && (event.target ?? id) === message.eventId;
      }).sort((left, right) => left.position - right.position)),
      async editState(workspace, id) {
        const k = key(workspace, id);
        return t().messages.has(k) ? copy(t().edits.get(k) ?? { retaining: false, pending: [] }) : undefined;
      },
      async putEditState(workspace, id, state) {
        if (t().messages.has(key(workspace, id))) t().edits.set(key(workspace, id), copy(state));
      },
      async appendPlainMessage(entry, at) {
        const { workspace, conversation, sender: user, thread } = entry;
        const position = await repository.nextPosition(workspace);
        await repository.putMessage({ ...entry, position });
        const current = await repository.conversation(workspace, conversation);
        if (current) await repository.putConversation({ ...current, lastPosition: position, lastActivityAt: Math.max(current.lastActivityAt, entry.sentAt), changedAt: at });
        await repository.putRead({ workspace, conversation, position, user, thread, at });
        await repository.readNotifications(workspace, user, conversation, thread, position, at);
        return position;
      },
      async putMessage(entry) {
        const clash = messagesOf(entry.workspace).find((other) => other.eventId === entry.eventId && other.id !== entry.id);
        if (clash) throw new Error("UNIQUE constraint failed: chat_messages.event_id");
        const next = copy(entry);
        if (!next.hasImage) delete next.hasImage;
        if (!next.hasVideo) delete next.hasVideo;
        if (!next.hasLink) delete next.hasLink;
        if (!next.hasFile) delete next.hasFile;
        t().messages.set(key(entry.workspace, entry.id), next);
        if (entry.removedAt !== undefined) {
          for (const [name, reaction] of t().reactions) if (reaction.workspace === entry.workspace && reaction.message === entry.id) t().reactions.delete(name);
          for (const [name, notification] of t().notifications) if (notification.workspace === entry.workspace && notification.message === entry.id) t().notifications.delete(name);
        }
      },
      async deleteMessages(workspace, ids) {
        const deleted = messagesOf(workspace).filter((message) => ids.includes(message.id));
        for (const id of ids) {
          t().messages.delete(key(workspace, id));
          t().edits.delete(key(workspace, id));
          for (const [name, reaction] of t().reactions) if (reaction.workspace === workspace && reaction.message === id) t().reactions.delete(name);
          for (const [name, notification] of t().notifications) if (notification.workspace === workspace && notification.message === id) t().notifications.delete(name);
          for (const held of t().mentionHolds) if (held.startsWith(key(workspace, id, ""))) t().mentionHolds.delete(held);
          t().resolutions.delete(key(workspace, id));
          for (const [name, entry] of t().faqs) if (entry.workspace === workspace && entry.thread === id) t().faqs.delete(name);
          for (const [name, entry] of t().feedback) if (entry.workspace === workspace && entry.message === id) t().feedback.delete(name);
        }
        return copy(deleted);
      },
      async timeline(workspace, conversation, { thread, from, before, after, author, limit, order, now }) {
        const found = messagesOf(workspace).filter((entry) => entry.conversation === conversation && entry.thread === thread && entry.position >= from
          && (before === undefined || entry.position < before) && (after === undefined || entry.position > after)
          && (author === undefined || entry.sender === author && !entry.app && !entry.notice && !entry.removedAt)
          && (now === undefined || !isMessageExpired(entry, now)));
        found.sort((left, right) => order === "asc" ? left.position - right.position : right.position - left.position);
        return copy(found.slice(0, limit));
      },
      async threadRoots(workspace, user, conversation, from, now, options, limit) {
        const rows = messagesOf(workspace).filter(entry => entry.conversation === conversation && entry.position >= from
          && (!entry.thread || !entry.removedAt) && entry.removedBy !== "expiry" && !entry.notice && !isMessageExpired(entry, now));
        const latest = new Map<string, StoredMessage>();
        const unread = new Set<string>();
        for (const reply of rows) {
          if (!reply.thread) continue;
          if (reply.position > (latest.get(reply.thread)?.position ?? 0)) latest.set(reply.thread, reply);
          const read = readEntryOf(workspace, user, conversation, reply.thread);
          if (unreadFor(reply, user, read?.position ?? 0, Boolean(read?.markedUnread))) unread.add(reply.thread);
        }
        const follows = (id: string) => Boolean(t().follows.get(key(workspace, conversation, id, user))?.following);
        const roots = [];
        for (const root of rows) {
          const last = latest.get(root.id);
          if (root.thread || !last || (options.before !== undefined && last.position >= options.before)) continue;
          if (options.followedOnly && !follows(root.id) || options.unreadOnly && !unread.has(root.id)) continue;
          if (options.resolution && Boolean(await repository.resolution(workspace, root.id)) !== (options.resolution === "resolved")) continue;
          roots.push(options.includeLatestReply ? { ...root, latestReply: last } : root);
        }
        roots.sort((a, b) => (options.followedFirst ? Number(follows(b.id)) - Number(follows(a.id)) : 0)
          || latest.get(b.id)!.position - latest.get(a.id)!.position);
        return copy(roots.slice(0, limit));
      },
      async threads(workspace, conversation, roots, from, now) {
        return roots.flatMap((root) => {
          const replies = messagesOf(workspace).filter((entry) => entry.conversation === conversation && entry.thread === root && !entry.removedAt && entry.position >= from
            && (now === undefined || !isMessageExpired(entry, now)))
            .sort((left, right) => right.position - left.position);
          if (!replies.length) return [];
          const repliers: string[] = [];
          for (const reply of replies) if (!reply.app && !repliers.includes(reply.sender) && repliers.length < 3) repliers.push(reply.sender);
          return [{ root, replies: replies.length, lastAt: replies[0].sentAt, lastPosition: replies[0].position, repliers }];
        });
      },
      async threadDetails(workspace, user, roots, now) {
        const threads = [], unread = [], follows = [], resolutions = [];
        for (const { conversation, root, from } of roots) {
          threads.push(...await repository.threads(workspace, conversation, [root], from, now));
          unread.push(...await repository.threadUnread(workspace, user, conversation, [root], from, now));
          const follow = t().follows.get(key(workspace, conversation, root, user));
          if (follow) follows.push(copy(follow));
          const resolution = await repository.resolution(workspace, root);
          if (resolution?.conversation === conversation) resolutions.push(resolution);
        }
        return { threads, unread, follows, resolutions };
      },
      async conversationDetails(workspace, user, ids, now, includeMembers = true) {
        const result = new Map<string, ConversationDetails>();
        const blocks = includeMembers ? (await repository.directBlocks(workspace, user)).filter(row => row.user === user) : [];
        for (const id of ids) {
          const member = await repository.member(workspace, id, user);
          if (member?.state !== "active") continue;
          const page = await repository.timeline(workspace, id, { thread: "", from: readableFloor(member), order: "desc", limit: 3, now });
          const detail: ConversationDetails = { members: includeMembers ? await repository.activeMemberIds(workspace, id, true) : [] };
          for (const { peer } of blocks) {
            const other = t().members.get(key(workspace, id, peer));
            if (other && other.state !== "active") (detail.formerBlocked ??= []).push(peer);
          }
          if ((await repository.threadRoots(workspace, user, id, readableFloor(member), now, {}, 1)).length) detail.hasThreads = true;
          const read = readEntryOf(workspace, user, id, "");
          if (read) detail.read = copy(read);
          const last = page.find(message => !message.notice);
          if (last) detail.last = last;
          result.set(id, detail);
        }
        return result;
      },
      async unread(workspace, user, now, ids) {
        const wanted = ids && new Set(ids);
        const active = [...t().members.values()].filter((entry) => entry.workspace === workspace && entry.user === user && entry.state === "active"
          && (!wanted || wanted.has(entry.conversation)));
        return active.map((member) => {
          const floor = readableFloor(member);
          const messages = messagesOf(workspace).filter((entry) => entry.conversation === member.conversation && entry.position >= floor
            && (now === undefined || !isMessageExpired(entry, now)));
          const mainRead = readEntryOf(workspace, user, member.conversation, "");
          const unread = messages.filter((entry) => !entry.thread && unreadFor(entry, user, mainRead?.position ?? 0, Boolean(mainRead?.markedUnread))).length;
          const mentions = messages.filter((entry) => mentionsOf(entry, user) && unreadFor(entry, user, readOf(workspace, user, member.conversation, entry.thread))).length;
          const followed = [...t().follows.values()].filter((entry) => entry.workspace === workspace && entry.user === user && entry.conversation === member.conversation && entry.following);
          const threadUnread = followed.filter((follow) => {
            const root = t().messages.get(key(workspace, follow.thread));
            if (!root || root.conversation !== member.conversation || root.thread || root.position < floor || root.notice
              || root.removedBy === "expiry" || (now !== undefined && isMessageExpired(root, now))) return false;
            const threadRead = readEntryOf(workspace, user, member.conversation, follow.thread);
            return messages.some((entry) => entry.thread === follow.thread
              && unreadFor(entry, user, threadRead?.position ?? 0, Boolean(threadRead?.markedUnread)));
          }).length;
          return { conversation: member.conversation, unread, mentions, threadUnread };
        }).sort((left, right) => left.conversation < right.conversation ? -1 : 1);
      },
      async unreadMessages(workspace, user, conversation, from, limit, now) {
        const followed = new Set((await repository.follows(workspace, user, conversation)).filter(entry => entry.following).map(entry => entry.thread));
        const messages = messagesOf(workspace).filter(entry => entry.conversation === conversation && entry.position >= from
          && (now === undefined || !isMessageExpired(entry, now))
          && (!entry.thread || followed.has(entry.thread)) && unreadFor(entry, user, readOf(workspace, user, conversation, entry.thread)));
        return copy(messages.sort((a, b) => a.position - b.position).slice(0, limit));
      },
      async threadUnread(workspace, user, conversation, roots, from, now) {
        return roots.map((root) => {
          const read = readEntryOf(workspace, user, conversation, root);
          const replies = messagesOf(workspace).filter((entry) => entry.conversation === conversation && entry.thread === root && entry.position >= from
            && (now === undefined || !isMessageExpired(entry, now)) && unreadFor(entry, user, read?.position ?? 0, Boolean(read?.markedUnread)));
          return { root, unread: replies.length, mentions: replies.filter((entry) => mentionsOf(entry, user)).length };
        });
      },
      reads: async (workspace, user, conversation) => copy([...t().reads.values()].filter((entry) => entry.workspace === workspace && entry.user === user && entry.conversation === conversation)),
      async receiptPreference(workspace, user) {
        return copy(t().receiptPreferences.get(key(workspace, user)) ?? { enabled: true, revision: 0 });
      },
      async setReceiptPreference(workspace, user, enabled) {
        const before = await repository.receiptPreference(workspace, user);
        if (before.enabled !== enabled) t().receiptPreferences.set(key(workspace, user), { enabled, revision: before.revision + 1 });
      },
      async sharedReads(workspace, conversation, thread, policy, from, through, after, limit) {
        const result = [];
        for (const [name, receipt] of t().receipts) {
          const read = t().reads.get(name);
          if (!read || read.workspace !== workspace || read.conversation !== conversation || read.thread !== thread || read.user <= after) continue;
          const member = t().members.get(key(workspace, conversation, read.user));
          if (!member || member.state !== "active" || member.addedAt !== receipt.joined || receipt.policy !== policy) continue;
          const pref = await repository.receiptPreference(workspace, read.user);
          if (receipt.revision !== -1 && (!pref.enabled || pref.revision !== receipt.revision)) continue;
          const floor = Math.max(receipt.floor, readableFloor(member));
          if (floor <= through && receipt.through >= from) result.push({ user: read.user, from: floor, through: receipt.through });
        }
        return result.sort((a, b) => a.user < b.user ? -1 : 1).slice(0, limit);
      },
      async putRead(entry, share) {
        const name = key(entry.workspace, entry.conversation, entry.user, entry.thread);
        const before = t().reads.get(name);
        if (before && before.position >= entry.position && !(before.markedUnread && entry.position >= before.position)) return false;
        const clean: ReadPosition = { workspace: entry.workspace, conversation: entry.conversation, user: entry.user, thread: entry.thread, position: entry.position, at: entry.at };
        if (share) {
          const previous = t().receipts.get(name);
          const same = previous && previous.policy === share.policy && previous.revision === share.revision && previous.joined === share.joined;
          const floor = same ? previous.floor : Math.max(share.floor, (before?.position ?? 0) + 1);
          const through = same ? Math.max(previous.through, entry.position) : entry.position;
          t().receipts.set(name, { ...share, floor, through });
        }
        t().reads.set(name, copy(clean));
        return true;
      },
      async acknowledgeRead(entry, share) {
        if (!await repository.putRead(entry, share)) return false;
        await repository.readNotifications(entry.workspace, entry.user, entry.conversation, entry.thread, entry.position, entry.at);
        return true;
      },
      async setRead(entry) {
        const name = key(entry.workspace, entry.conversation, entry.user, entry.thread);
        const before = t().reads.get(name);
        const nextMarked = Boolean(entry.markedUnread);
        if (before && before.position === entry.position && Boolean(before.markedUnread) === nextMarked) return false;
        const stored: ReadPosition = {
          workspace: entry.workspace, conversation: entry.conversation, user: entry.user, thread: entry.thread,
          position: entry.position, at: entry.at, ...(nextMarked ? { markedUnread: true } : {}),
        };
        t().reads.set(name, copy(stored));
        return true;
      },
      async starMessage(entry) {
        const name = key(entry.workspace, entry.personId, entry.messageId);
        if (t().starredMessages.has(name)) return false;
        t().starredMessages.set(name, copy(entry));
        return true;
      },
      async unstarMessage(workspace, personId, messageId) {
        return t().starredMessages.delete(key(workspace, personId, messageId));
      },
      async messageDetails(workspace, user, ids) {
        const messages = [...new Set(ids)];
        return {
          reactions: await repository.reactions(workspace, messages),
          starredIds: await repository.starredMessageIds(workspace, user, messages),
          proposals: await repository.spaceMeetingsByMessages(workspace, messages),
          polls: await repository.pollsByMessages(workspace, messages),
          surveys: await repository.surveysByMessages(workspace, messages),
          forwards: await repository.forwardOrigins(workspace, messages),
        };
      },
      async starredMessageIds(workspace, personId, messageIds) {
        return messageIds.filter((id) => t().starredMessages.has(key(workspace, personId, id)));
      },
      async starredMessages(workspace, personId, { beforeAt, beforeId, limit }) {
        return copy([...t().starredMessages.values()]
          .filter((entry) => entry.workspace === workspace && entry.personId === personId
            && (beforeAt === undefined || entry.starredAt < beforeAt || (entry.starredAt === beforeAt && beforeId !== undefined && entry.messageId < beforeId)))
          .sort((left, right) => right.starredAt - left.starredAt || (left.messageId < right.messageId ? 1 : left.messageId > right.messageId ? -1 : 0))
          .slice(0, limit));
      },
      follows: async (workspace, user, conversation) => copy([...t().follows.values()].filter((entry) => entry.workspace === workspace && entry.user === user && entry.conversation === conversation)),
      followers: async (workspace, conversation, thread) => copy([...t().follows.values()].filter((entry) => entry.workspace === workspace && entry.conversation === conversation && entry.thread === thread)),
      async putFollow(entry) { t().follows.set(key(entry.workspace, entry.conversation, entry.thread, entry.user), copy(entry)); },
      async followed(workspace, user, limit) {
        const last = (follow: Follow) => Math.max(0, ...messagesOf(workspace).filter((entry) => entry.conversation === follow.conversation && entry.thread === follow.thread).map((entry) => entry.position));
        return copy([...t().follows.values()].filter((entry) => entry.workspace === workspace && entry.user === user && entry.following
          && activeMember(workspace, entry.conversation, user)).sort((left, right) => last(right) - last(left)).slice(0, limit));
      },
      async awaitingReply(workspace, user, conversation, limit, now) {
        const messages = messagesOf(workspace).sort((a, b) => b.position - a.position);
        const pending = new Map<string, { conversation: string; source: string; root: string }>();
        for (const message of messages) {
          const room = t().conversations.get(key(workspace, message.conversation)), member = activeMember(workspace, message.conversation, user);
          if (!room || room.deletedAt || room.encrypted || !member || member.muted || member.notify === "none" || (conversation && room.id !== conversation)) continue;
          const floor = readableFloor(member);
          const root = message.thread || message.id;
          const visibleRoot = t().messages.get(key(workspace, root));
          if (!visibleRoot || visibleRoot.removedAt || visibleRoot.position < floor || message.position < floor) continue;
          if (now !== undefined && (isMessageExpired(message, now) || isMessageExpired(visibleRoot, now))) continue;
          if (message.removedAt || message.notice || message.app || message.sender === user) continue;
          const direct = room.kind === "direct";
          if (!direct && !(message.mentions.includes(user) && !t().mentionHolds.has(key(workspace, message.id, user))) && !(message.thread && t().follows.get(key(workspace, room.id, root, user))?.following)) continue;
          const bucket = key(room.id, direct && !message.thread ? "" : root);
          if (pending.has(bucket) || messages.some(a => a.conversation === room.id && a.sender === user && !a.app && !a.notice && !a.removedAt
            && a.position > message.position && (a.thread === root || direct && !message.thread && !a.thread))) continue;
          pending.set(bucket, { conversation: room.id, source: message.id, root });
          if (pending.size === limit) break;
        }
        return [...pending.values()];
      },
      async mentioning(workspace, user, { before, limit, now }) {
        return copy(messagesOf(workspace).filter((entry) => {
          const member = activeMember(workspace, entry.conversation, user);
          return member && mentionsOf(entry, user) && (entry.app !== undefined || entry.sender !== user) && !entry.removedAt
            && entry.position >= readableFloor(member) && (now === undefined || !isMessageExpired(entry, now))
            && (before === undefined || entry.position < before);
        }).sort((left, right) => right.position - left.position).slice(0, limit));
      },
      async withFiles(workspace, conversation, { before, from, limit, now }) {
        return copy(messagesOf(workspace).filter((entry) => entry.conversation === conversation && entry.files.length && !entry.removedAt && entry.position >= from
          && (now === undefined || !isMessageExpired(entry, now))
          && (before === undefined || entry.position < before)).sort((left, right) => right.position - left.position).slice(0, limit));
      },
      emojis: async (workspace, viewer, admin) => copy([...t().emojis.values()].filter(entry => entry.workspace === workspace &&
        (entry.status === "approved" || (entry.status === "pending" && (admin || entry.creator === viewer))))),
      emoji: async (workspace, name) => {
        const entry = t().emojis.get(key(workspace, name));
        return entry?.status === "removed" ? undefined : copy(entry);
      },
      async addEmoji(workspace, entry) {
        const k = key(workspace, entry.name);
        if (t().emojis.has(k)) return false;
        t().emojis.set(k, { ...entry, workspace });
        return true;
      },
      async reviewEmoji(workspace, id, action) {
        const entry = [...t().emojis.values()].find(row => row.workspace === workspace && row.id === id);
        if (entry?.status !== (action === "remove" ? "approved" : "pending")) return;
        if (action === "reject") t().emojis.delete(key(workspace, entry.name));
        else entry.status = action === "approve" ? "approved" : "removed";
        return copy(entry);
      },
      reactions: async (workspace, messages) => copy([...t().reactions.values()].filter((entry) => entry.workspace === workspace && messages.includes(entry.message))
        .sort((left, right) => left.at - right.at || (left.eventId < right.eventId ? -1 : 1))),
      reactionByEvent: async (workspace, eventId) => copy(t().reactions.get(key(workspace, eventId))),
      async putReaction(entry) {
        for (const [name, other] of t().reactions) {
          if (other.workspace === entry.workspace && other.message === entry.message && other.user === entry.user && other.emoji === entry.emoji) t().reactions.delete(name);
        }
        t().reactions.set(key(entry.workspace, entry.eventId), copy(entry));
      },
      async removeReaction(workspace, eventId) { t().reactions.delete(key(workspace, eventId)); },
      async holdMentionMarks(workspace, _conversation, message, users) { for (const user of users) t().mentionHolds.add(key(workspace, message, user)); },
      async liftMentionMark(workspace, message, user) { return t().mentionHolds.delete(key(workspace, message, user)); },
      async mentionMarkHeld(workspace, message, user) { return t().mentionHolds.has(key(workspace, message, user)); },
      async addNotifications(workspace, entries) {
        const added = [];
        for (const entry of entries) {
          if (entry.workspace !== workspace) throw new Error("Notification workspace mismatch.");
          if ((t().pauses.get(key(workspace, entry.user)) ?? 0) > entry.at) continue;
          await repository.putNotification(entry);
          added.push(entry);
        }
        return added;
      },
      async putNotification(entry) { t().notifications.set(key(entry.workspace, entry.id), copy(entry)); },
      notification: async (workspace, id) => copy(t().notifications.get(key(workspace, id))),
      notifications: async (workspace, user, { before, limit }) => copy([...t().notifications.values()]
        .filter((entry) => entry.workspace === workspace && entry.user === user && (before === undefined || entry.at < before))
        .sort((left, right) => right.at - left.at || (left.id < right.id ? 1 : -1)).slice(0, limit)),
      async readNotifications(workspace, user, conversation, thread, upTo, at) {
        for (const entry of t().notifications.values()) {
          if (entry.workspace === workspace && entry.user === user && entry.conversation === conversation && entry.thread === thread && entry.position <= upTo && !entry.readAt) entry.readAt = at;
        }
      },
      pausedUntil: async (workspace, user) => t().pauses.get(key(workspace, user)),
      async putPause(workspace, user, until) {
        if (until === undefined) t().pauses.delete(key(workspace, user));
        else t().pauses.set(key(workspace, user), until);
      },
      stream: async (workspace) => t().streams.get(workspace),
      async putStream(workspace, since) { t().streams.set(workspace, since); },
      async forwardingRule(workspace, id) { return copy(t().rules.get(key(workspace, id))); },
      async incomingRule(workspace, address) {
        const found = [...t().rules.values()].find(row => row.workspace === workspace && !row.removed &&
          row.incoming?.installation === address.installation && row.incoming.conversation === address.conversation);
        return found && copy(found);
      },
      async forwardingSources(workspace, conversations) {
        const wanted = new Set(conversations);
        const found = new Set<string>();
        for (const row of t().rules.values()) {
          const source = row.rule.source.conversation;
          if (row.workspace === workspace && !row.removed && wanted.has(source)) found.add(source);
        }
        return [...found];
      },
      async forwardingRules(workspace, source, after, limit) {
        return copy([...t().rules.values()].filter(row => row.workspace === workspace && !row.removed && row.rule.id > after &&
          (source === undefined || source === row.rule.source.conversation)).sort((a, b) => a.rule.id < b.rule.id ? -1 : 1).slice(0, limit));
      },
      async putForwardingRule(entry) { t().rules.set(key(entry.workspace, entry.rule.id), copy(entry)); },
      async bindForward(workspace, user, operation, digest) {
        const id = key(workspace, user, operation);
        const stored = t().forwardBindings.get(id) ?? digest;
        t().forwardBindings.set(id, stored);
        return stored;
      },
      async forwardDeliveries(workspace, user, operation) {
        const prefix = key(workspace, user, operation, "");
        return [...t().forwards].filter(([id]) => id.startsWith(prefix)).map(([, receipt]) => copy(receipt));
      },
      async recordForward(workspace, user, operation, delivery) {
        const id = key(workspace, user, operation, delivery.address);
        if (!t().forwards.has(id)) t().forwards.set(id, copy(delivery));
      },
      async forwardOrigins(workspace, messages) {
        const visible = new Set(messages);
        return [...t().forwards].flatMap(([id, delivery]) => id.startsWith(key(workspace, "")) && delivery.message && visible.has(delivery.message)
          ? [{ message: delivery.message, origin: copy(delivery.origin) }] : []);
      },
      messagesAfter: async (workspace, position, limit, conversation) => copy(messagesOf(workspace)
        .filter((entry) => entry.position > position && (conversation === undefined || entry.conversation === conversation))
        .sort((left, right) => left.position - right.position).slice(0, limit)),
      async expired(workspace, kinds, before, limit, afterPosition = 0) {
        return copy(messagesOf(workspace).filter((entry) => {
          const conversation = t().conversations.get(key(workspace, entry.conversation));
          return conversation && kinds.includes(conversation.kind) && entry.position > afterPosition && (entry.sentAt < before || t().edits.get(key(workspace, entry.id))?.retaining);
        }).sort((left, right) => left.position - right.position).slice(0, limit));
      },
      invitationsForUser: async (workspace, user, state) => copy([...t().invitations.values()]
        .filter((entry) => entry.workspace === workspace && entry.user === user && (state === undefined || entry.state === state))
        .sort((left, right) => right.createdAt - left.createdAt || (left.id < right.id ? -1 : 1))),
      invitationsForConversation: async (workspace, conversation, state) => copy([...t().invitations.values()]
        .filter((entry) => entry.workspace === workspace && entry.conversation === conversation && (state === undefined || entry.state === state))
        .sort((left, right) => right.createdAt - left.createdAt || (left.id < right.id ? -1 : 1))),
      invitation: async (workspace, id) => copy(t().invitations.get(key(workspace, id))),
      async putInvitation(entry) {
        if (entry.state === "pending") {
          const clash = [...t().invitations.values()].find((other) => other.workspace === entry.workspace && other.conversation === entry.conversation
            && other.user === entry.user && other.state === "pending" && other.id !== entry.id);
          if (clash) throw new Error("UNIQUE constraint failed: chat_invitations_pending");
        }
        t().invitations.set(key(entry.workspace, entry.id), copy(entry));
      },
      async stats(workspace) {
        return {
          conversations: [...t().conversations.values()].filter((entry) => entry.workspace === workspace && !entry.deletedAt).length,
          messages: messagesOf(workspace).filter((entry) => !entry.notice && !entry.removedAt).length,
        };
      },
      async appendProviderMessage(entry) {
        const existing = await repository.providerEventByTx(entry.workspace, entry.txKey);
        if (existing) return existing;
        const row = { ...entry, type: "message" as const, seq: await repository.nextProviderSeq(entry.workspace) };
        await repository.putProviderEvent(row);
        return row;
      },
      async nextProviderSeq(workspace) {
        const next = (t().providerCounters.get(workspace) ?? 0) + 1;
        t().providerCounters.set(workspace, next);
        return next;
      },
      latestProviderSeq: async (workspace) => t().providerCounters.get(workspace) ?? 0,
      providerSearchHeads: async () => [...t().providerCounters].sort(([a], [b]) => a.localeCompare(b))
        .map(([workspace, seq]) => ({ workspace, seq })),
      providerSearchChanges: async (workspace, after, limit) => (await repository.providerEventsAfter(workspace, after, limit))
        .map(row => ({
          room: row.room, eventId: row.eventId, seq: row.seq,
          ...(row.searchText !== undefined && row.redactedAt === undefined && { searchText: row.searchText }),
          ...(row.type === "redaction" && row.target && { remove: row.target }),
        })),
      providerEvent: async (workspace, eventId) => copy(t().providerEvents.get(key(workspace, eventId))),
      providerEventByTx: async (workspace, txKey) => copy([...t().providerEvents.values()].find((entry) => entry.workspace === workspace && entry.txKey === txKey)),
      async putProviderEvent(entry) {
        if (entry.txKey) {
          const clash = [...t().providerEvents.values()].find((other) => other.workspace === entry.workspace && other.txKey === entry.txKey && other.eventId !== entry.eventId);
          if (clash) throw new Error("UNIQUE constraint failed: chat_provider_events.tx_key");
        }
        t().providerEvents.set(key(entry.workspace, entry.eventId), copy(entry));
      },
      async redactProviderEvent(workspace, room, eventId, at) {
        const existing = t().providerEvents.get(key(workspace, eventId));
        if (!existing || existing.room !== room || existing.redactedAt !== undefined) return;
        existing.payload = {};
        delete existing.searchText;
        existing.redactedAt = at;
      },
      providerPreviews: async (workspace, events) => copy([...t().providerEvents.values()].filter(entry =>
        entry.workspace === workspace && entry.redactedAt === undefined && events.get(entry.eventId) === entry.room)),
      providerEventsByIds: async (workspace, room, eventIds) => {
        if (!eventIds.length) return [];
        const rooms = new Set(typeof room === "string" ? [room] : room);
        const wanted = new Set(eventIds);
        return copy([...t().providerEvents.values()].filter((entry) => entry.workspace === workspace && rooms.has(entry.room) && entry.redactedAt === undefined && wanted.has(entry.eventId)));
      },
      providerEdits: async (workspace, room, target) => [...t().providerEvents.values()]
        .filter((entry) => entry.workspace === workspace && entry.room === room && entry.target === target && entry.type === "edit")
        .sort((left, right) => left.seq - right.seq)
        .map((entry) => entry.eventId),
      providerEventsAfter: async (workspace, afterSeq, limit) => copy([...t().providerEvents.values()]
        .filter((entry) => entry.workspace === workspace && entry.seq > afterSeq)
        .sort((left, right) => left.seq - right.seq)
        .slice(0, limit)),
      searchProviderEvents: async (workspace, rooms, tokens, beforeSeq, limit) => {
        if (!rooms.length || !tokens.length) return [];
        const roomSet = new Set(rooms);
        return [...t().providerEvents.values()]
          .filter((entry) => entry.workspace === workspace && roomSet.has(entry.room) && entry.redactedAt === undefined && entry.searchText !== undefined
            && (beforeSeq === undefined || entry.seq < beforeSeq)
            && tokens.every((token) => entry.searchText!.includes(token)))
          .sort((left, right) => right.seq - left.seq)
          .slice(0, limit)
          .map((entry) => ({ room: entry.room, eventId: entry.eventId, seq: entry.seq }));
      },
      async putProviderMedia(entry) { t().providerMedia.set(key(entry.workspace, entry.id), copy(entry)); },
      providerMedia: async (workspace, id) => copy(t().providerMedia.get(key(workspace, id))),
      async setHidden(workspace, conversation, user, through, at) {
        const member = t().members.get(key(workspace, conversation, user));
        if (!member) return;
        if (through === null) delete member.hiddenThrough;
        else member.hiddenThrough = through;
        member.changedAt = at;
      },
      async setBlockedPeer(workspace, conversation, user, peer, at) {
        const member = t().members.get(key(workspace, conversation, user));
        if (!member) return;
        if (peer === null) delete member.blockedPeer;
        else member.blockedPeer = peer;
        member.changedAt = at;
      },
      async directBlocks(workspace, user) {
        return [...t().members.values()].flatMap(entry =>
          entry.workspace === workspace && entry.blockedPeer && (entry.user === user || entry.blockedPeer === user)
            ? [{ user: entry.user, peer: entry.blockedPeer }] : []);
      },
      async setPin(workspace, conversation, user, pinnedAt, at) {
        const member = t().members.get(key(workspace, conversation, user));
        if (!member) return;
        if (pinnedAt === null) delete member.pinnedAt;
        else member.pinnedAt = pinnedAt;
        member.changedAt = at;
      },
      async clearHistory(workspace, conversation, user, position, at) {
        const member = t().members.get(key(workspace, conversation, user));
        if (!member) return 0;
        const next = Math.max(member.clearedBeforePosition ?? 0, position);
        member.clearedBeforePosition = next;
        member.changedAt = at;
        return next;
      },
      async dueForExpiry(workspace, now, limit) {
        if (limit <= 0) return [];
        return copy(messagesOf(workspace)
          .filter((entry) => entry.removedAt === undefined && typeof entry.expiresAt === "number" && entry.expiresAt <= now)
          .sort((left, right) => (left.expiresAt! - right.expiresAt!) || (left.position - right.position))
          .slice(0, limit));
      },
      async triggerEphemeralRead(workspace, conversation, messageIds, now, readSeconds) {
        if (!messageIds.length) return [];
        const readDeadline = now + readSeconds * 1000;
        const updated: { id: string; expiresAt: number; readTriggeredAt: number }[] = [];
        for (const id of new Set(messageIds)) {
          const entry = t().messages.get(key(workspace, id));
          if (!entry || entry.conversation !== conversation) continue;
          if (entry.readTriggeredAt !== undefined || entry.removedAt !== undefined) continue;
          if (entry.expiresAt !== undefined && entry.expiresAt <= now) continue;
          const candidates = [readDeadline];
          if (typeof entry.unreadExpiresAt === "number") candidates.push(entry.unreadExpiresAt);
          if (typeof entry.expiresAt === "number") candidates.push(entry.expiresAt);
          const nextExpiry = Math.min(...candidates);
          entry.readTriggeredAt = now;
          entry.expiresAt = nextExpiry;
          updated.push({ id: entry.id, expiresAt: nextExpiry, readTriggeredAt: now });
        }
        return updated.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
      },
      async updateEphemeralTimer(workspace, conversation, config, at) {
        const room = t().conversations.get(key(workspace, conversation));
        if (!room) return;
        room.ephemeralConfig = copy(config);
        room.changedAt = at;
        room.version += 1;
      },
      async endEphemeral(workspace, conversation, endedBy, endedAt) {
        const room = t().conversations.get(key(workspace, conversation));
        if (!room || room.ephemeralEndedAt !== undefined) return;
        room.ephemeralEndedAt = endedAt;
        room.ephemeralEndedBy = endedBy;
        room.changedAt = endedAt;
        room.version += 1;
      },
      async searchByType(workspace, filter) {
        if (!filter.conversations.length || filter.limit <= 0) return [];
        const allowed = new Set(filter.conversations);
        const matchesType = (entry: StoredMessage) => {
          switch (filter.type) {
            case "image": return Boolean(entry.hasImage);
            case "video": return Boolean(entry.hasVideo);
            case "link": return Boolean(entry.hasLink);
            case "file": return Boolean(entry.hasFile);
            case "text": return !entry.hasImage && !entry.hasVideo && !entry.hasFile && !entry.voice;
          }
        };
        return copy(messagesOf(workspace)
          .filter((entry) => allowed.has(entry.conversation)
            && entry.removedAt === undefined
            && entry.notice === undefined
            && !isMessageExpired(entry, filter.now)
            && entry.position >= (filter.floors[entry.conversation] ?? 0)
            && matchesType(entry)
            && (filter.sender === undefined || entry.sender === filter.sender)
            && (filter.after === undefined || entry.sentAt >= filter.after)
            && (filter.before === undefined || entry.sentAt < filter.before)
            && (filter.beforePosition === undefined || entry.position < filter.beforePosition))
          .sort((left, right) => right.position - left.position)
          .slice(0, filter.limit));
      },
      async unclassifiedMessages(workspace, limit) {
        if (limit <= 0) return [];
        return copy(messagesOf(workspace)
          .filter((entry) => entry.classifiedAt === undefined && entry.removedAt === undefined && entry.notice === undefined)
          .sort((left, right) => right.position - left.position)
          .slice(0, limit));
      },
      async setMessageClassifications(workspace, updates) {
        for (const entry of updates) {
          const stored = t().messages.get(key(workspace, entry.id));
          if (!stored) continue;
          if (entry.hasImage) stored.hasImage = true; else delete stored.hasImage;
          if (entry.hasVideo) stored.hasVideo = true; else delete stored.hasVideo;
          if (entry.hasLink) stored.hasLink = true; else delete stored.hasLink;
          if (entry.hasFile) stored.hasFile = true; else delete stored.hasFile;
          stored.classifiedAt = entry.classifiedAt;
        }
      },
      linkPreviewCache: async (workspace, urlHash) => copy(t().linkPreviews.get(key(workspace, urlHash))),
      async putLinkPreviewCache(entry) { t().linkPreviews.set(key(entry.workspace, entry.urlHash), copy(entry)); },
      async deleteLinkPreviewCacheByImage(workspace, imageKey) {
        const suffix = `/${imageKey}`;
        for (const [k, entry] of t().linkPreviews.entries()) {
          if (entry.workspace === workspace && (entry.imageKey === imageKey || entry.faviconUrl?.endsWith(suffix))) {
            t().linkPreviews.delete(k);
          }
        }
      },
      linkPreviewImageReferences: async (workspace, imageKey) => {
        const suffix = `/${imageKey}`;
        let count = 0;
        for (const entry of t().messages.values()) {
          if (entry.workspace !== workspace || entry.removedAt !== undefined || !entry.linkPreview) continue;
          if (entry.linkPreview.imageKey === imageKey || entry.linkPreview.faviconUrl?.endsWith(suffix)) count++;
        }
        return count;
      },
      sections: async (workspace, user) => copy([...t().sections.values()]
        .filter((entry) => entry.workspace === workspace && entry.user === user)
        .sort((left, right) => left.position - right.position || left.createdAt - right.createdAt || (left.id < right.id ? -1 : 1))),
      section: async (workspace, user, id) => {
        const stored = t().sections.get(key(workspace, id));
        return stored && stored.user === user ? copy(stored) : undefined;
      },
      async putSection(entry) {
        const k = key(entry.workspace, entry.id);
        const existing = t().sections.get(k);
        if (existing) {
          t().sections.set(k, {
            ...existing,
            name: entry.name,
            position: entry.position,
            collapsed: entry.collapsed,
            changedAt: entry.changedAt,
          });
          return;
        }
        t().sections.set(k, copy(entry));
      },
      async deleteSection(workspace, user, id) {
        const stored = t().sections.get(key(workspace, id));
        if (!stored || stored.user !== user) return false;
        t().sections.delete(key(workspace, id));
        for (const [k, item] of t().sectionItems.entries()) {
          if (item.workspace === workspace && item.user === user && item.section === id) t().sectionItems.delete(k);
        }
        return true;
      },
      async reorderSections(workspace, user, orderedIds, changedAt) {
        for (let i = 0; i < orderedIds.length; i++) {
          const stored = t().sections.get(key(workspace, orderedIds[i]!));
          if (stored && stored.user === user) {
            stored.position = i;
            stored.changedAt = changedAt;
          }
        }
      },
      sectionItems: async (workspace, user) => copy([...t().sectionItems.values()]
        .filter((entry) => entry.workspace === workspace && entry.user === user)
        .sort((left, right) => left.assignedAt - right.assignedAt || (left.conversation < right.conversation ? -1 : 1))),
      async setSectionItem(workspace, user, conversation, section, assignedAt) {
        const k = key(workspace, user, conversation);
        if (section === null) {
          t().sectionItems.delete(k);
          return;
        }
        t().sectionItems.set(k, { workspace, user, conversation, section, assignedAt });
      },
    };
    return repository;
  }

  const outside = over(() => tables);
  const token = {};
  const guarded = Object.fromEntries(Object.entries(outside).map(([name, method]) => [name,
    (...input: unknown[]) => transacting.getStore() === token ? Promise.reject(refusal()) : (method as (...input: unknown[]) => unknown)(...input)])) as unknown as ChatRepository;
  return {
    ...guarded,
    atomically<T>(_organization: string | readonly string[], change: (store: ChatRepository) => Promise<T>): Promise<T> {
      if (transacting.getStore() === token) return Promise.reject(refusal());
      const run = busy.then(() => transacting.run(token, async () => {
        const working: Tables = structuredClone(tables);
        const result = await change(over(() => working));
        tables = working;
        return result;
      }));
      busy = run.catch(() => undefined);
      return run;
    },
  };
}
