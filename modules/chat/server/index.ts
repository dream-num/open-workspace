import { randomUUID } from "node:crypto";
import { translateSettings } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { translateFeatures } from "@open-workspace/server-core/models";
import { BUS } from "@open-workspace/server-core/bus";
import { SEARCH_REPLICAS } from "@open-workspace/server-core/search-replicas";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { SERVICE_ACCOUNTS } from "@open-workspace/server-core/service-accounts";
import { AGENT_DELEGATIONS, DELEGATION_POLICY, HOST_ACTS } from "@open-workspace/server-core/agent-delegations";
import { INSIDE_AGENT_FEED } from "@open-workspace/server-core/agent-feed";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { SPACE_AGENT_RUNS } from "@open-workspace/server-core/space-agents";
import { PLACE_MEMORY, SPACE_MEMORY_POLICY } from "@open-workspace/server-core/place-memory";
import { SPACE_MEETING_PLANNER } from "@open-workspace/server-core/space-meetings";
import { MEETING_MINUTES_SOURCE } from "@open-workspace/server-core/call-permissions";
import { DEFAULT_MEETING_REMINDER_MINUTES } from "@open-workspace/core/space-meeting";
import { placesOf } from "@open-workspace/server-core/config/service";
import {
  MEETING_MINUTES_TASK, MEETING_REMINDER_TASK, MEETING_START_TASK, meetingEvents, spaceMeetings,
  type MeetingMinutesTask, type MeetingTask,
} from "./meetings.ts";
import { organizationAnnouncements } from "./announcements.ts";
import { agentStoppedMessages, spaceAgents, type SpaceAgents } from "./space-agent.ts";
import { answerMessages, spaceAnswers } from "./answers.ts";
import { MANAGED_TASK, managedWake, type ManagedTask } from "./managed.ts";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import type { EventEnvelope } from "@open-workspace/core/event";
import { spaceAgentEvents, type SpaceAgentDuty } from "@open-workspace/core/space-agent";
import { TASKS } from "@open-workspace/server-core/tasks";
import { FORWARD_RULE_FLOWS } from "@open-workspace/server-core/forward-rule-flows";
import { flowMessages } from "./flow-messages.ts";
import { forwardRuleDeliveries } from "./forward-rule-deliveries.ts";
import { ruleStoppedMessages } from "./forward-rule-notices.ts";
import { privateChannelInbox } from "./private-channel-inbox.ts";
import { chatForwardRules } from "./forward-rules.ts";
import { chatForwarding } from "./forward.ts";
import { CHAT_CATCH_UP_USE, CHAT_SPACE_ASYNC_USE, CHAT_SPACE_SUMMARIES_USE, CHAT_SPACE_TODOS_USE, CHAT_VOICE_MESSAGE_USE, CHAT_VOICE_USE, chatEvents, CONVERSATION, MESSAGE, MESSAGE_CREATED } from "@open-workspace/chat-contracts";
import { POLL_CLOSE_TASK, pollEvents, spacePolls, type PollCloseTask } from "./polls.ts";
import { SURVEY_CLOSE_TASK, surveyEvents, spaceSurveys, type SurveyCloseTask } from "./surveys.ts";
import {
  STANDUP_COMPILE_TASK, STANDUP_REMIND_TASK, STANDUP_START_TASK, spaceStandups, standupEvents, standupMessages,
  type StandupRoundTask, type StandupStartTask,
} from "./standups.ts";
import { catchUp } from "./catch-up.ts";
import { conversationSummary } from "./summary.ts";
import { DECISION_TASK, decisionEvents, decisionLog, type DecisionTask } from "./decision-log.ts";
import { managementEvents, managementMessages, spaceManagement, WELCOME_TASK, type WelcomeTask } from "./management.ts";
import { DOCUMENT_REVIEW } from "@open-workspace/server-core/document-review";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { DIGEST_TASK, QUIET_TASK, spaceSummaries, summaryEvents, summaryMessages, type DigestTask, type QuietTask } from "./summaries.ts";
import {
  COMMITMENT_TASK, REMINDER_TASK, WEEKLY_TODOS_TASK, spaceTodoEvents, spaceTodoMessages, spaceTodosService,
  type CommitmentTask, type ReminderTask, type SpaceTodosDeps, type WeeklyTodosTask,
} from "./space-todos.ts";
import { SPACE_TODOS } from "@open-workspace/server-core/space-todos";
import { INBOX_FORWARD } from "@open-workspace/server-core/inbox-forward";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { TIME } from "@open-workspace/server-core/time";
import { createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { mentionCreatedEvent, mentionHoldEventTypes, mentionRemovedEvent, type MentionCreated } from "@open-workspace/core/mention";
import { EMOJI_CATALOG } from "@open-workspace/server-core/emoji";
import { MENTION_ALERTS, MENTION_DELAY } from "@open-workspace/server-core/notifications";
import { alertTells, liveMembers, MENTION_ALERT_REQUESTED, raiseMentionAlert } from "./projection.ts";
import type { EventDefinition } from "@open-workspace/core/event";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { CHAT_ANNOUNCEMENTS, CHAT_POSTS, DEPARTMENT_CHAT_SPACES, MEETING_CONVERSATION_POSTS, PERSONAL_REPORT_CHAT, ORGANIZATION_GOALS, type ChatPostTarget } from "@open-workspace/server-core/chat-posts";
import { APPROVAL_CARD_ACTIONS, APPROVAL_CHAT_CARDS, type ApprovalChatCardDelivery } from "@open-workspace/server-core/approvals";
import { meetingConversationPosts } from "./meeting-posts.ts";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { STORAGE_QUOTA_PORT } from "@open-workspace/server-core/storage-quota";
import { DATA_EXPORTERS } from "@open-workspace/server-core/data-export";
import { CHAT_PRIVATE_INBOX, CHAT_FORWARD_DISPATCH, CHAT_TARGETS } from "@open-workspace/server-core/chat-targets";
import { MENTION_TASKS } from "@open-workspace/server-core/mention-tasks";
import { MENTIONABLE } from "@open-workspace/server-core/mentionable";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import type { ExecutionContext } from "@open-workspace/core/context";
import { CALLS } from "@open-workspace/server-core/calls";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { DOCUMENTS, EDITOR_SNAPSHOTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { PASSAGE_SOURCES, SHARED_FILE_ANSWERS } from "@open-workspace/server-core/knowledge";
import { spaceAgentHome, spaceQuestions } from "./space-questions.ts";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { TRUSTED_DOMAINS } from "@open-workspace/server-core/trusted-domains";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { MODELS } from "@open-workspace/server-core/models";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { SKILLS } from "@open-workspace/server-core/skills";
import { chatPosts } from "./app-posts.ts";
import { registerChatAccess } from "./access.ts";
import { chatCalls } from "./calls.ts";
import { chatAvailability, chatCapabilities } from "./capabilities.ts";
import { chatAudience } from "./audience.ts";
import { isMessageExpired } from "./lifecycle.ts";
import { chatPassages } from "./knowledge.ts";
import { chatRecipients } from "./recipients.ts";
import { readableFloor } from "./lifecycle.ts";
import { startConsumer } from "./consumer.ts";
import { systemContext } from "./projection.ts";
import { builtinChatProvider } from "./providers/builtin.ts";
import { serveChatSearch } from "./search-replica.ts";
import { matrixProvider } from "./providers/matrix.ts";
import { routingChatProvider } from "./providers/routing.ts";
import { CHAT_REPOSITORY } from "./repository.ts";
import { chatResourceLinkResolver, chatResourceLinks } from "./resource-links.ts";
import { chatSearch } from "./search.ts";
import { registerEmojiRoute } from "./emoji.ts";
import { CHAT_AVATARS_AREA, createConversationAvatarStore, registerConversationAvatarRoute } from "./avatar.ts";
import { createLinkPreviewService, LINK_PREVIEW_FETCHER, registerLinkPreviewRoute, type LinkPreviewService } from "./link-preview.ts";
import { spacePlaceMemoryPolicy } from "./place-memory.ts";
import { createChat, type ChatDeps } from "./service.ts";
import { chatSettings, chatSettingsOf } from "./settings.ts";

/*
 * People writing to people: direct messages, group conversations and spaces (M1; modules/chat/README.md). The
 * workspace decides who is in each conversation and what they may read; the organization's Matrix homeserver keeps the
 * messages (decisions 0006 and 0039). Without a homeserver set for an organization Chat says so there and nothing else
 * changes: the file suite works as before (AT-20, COM-01).
 */

/** How often retention is applied, per organization. */
const RETENTION_MS = 60 * 60 * 1000;
/** How often bounded classification backfill ticks in the background worker (CHAT-153). */
const BACKFILL_MS = 60 * 1000;
/** How often bounded due-time expiry cleanup runs for ephemeral and history-off messages (CL4, CL5). */
const EXPIRY_SWEEP_MS = 30 * 1000;

/** Asked of the notifications module when a message names someone and the organization holds mentions (MN1). */
const mentionAlertRequested: EventDefinition = {
  type: MENTION_ALERT_REQUESTED, version: 2, resource: CONVERSATION,
  description: "A message names a member, or everyone, and the organization holds mentions for a delay: the mention's own alert for that person is asked for. The message itself was delivered at once. The person is told when the delay ends, unless the mention is undone or edited out first; until then the message is no mention for them in Chat (its count, the Mentions view, a thread followed because of it). It is asked for every member the message names, and says nothing of what that member chose to be told of: whether it tells them anything when the delay ends is answered on the server, and for one who muted the conversation, chose None there or paused notifications it raises Chat's marks and tells nothing.",
  data: {
    type: "object", required: ["conversation", "message", "person"], additionalProperties: false,
    properties: {
      conversation: { type: "string" }, thread: { type: ["string", "null"] }, message: { type: "string" }, person: { type: "string", description: "The member the alert is for." },
    },
  },
};

export const chat: ServerModule = {
  manifest: {
    id: "chat", version: "0.1.0", platform: PLATFORM_API,
    provides: [CHAT_ANNOUNCEMENTS, CHAT_POSTS, DEPARTMENT_CHAT_SPACES, PERSONAL_REPORT_CHAT, MEETING_CONVERSATION_POSTS, CHAT_FORWARD_DISPATCH, CHAT_PRIVATE_INBOX, SPACE_MEMORY_POLICY, APPROVAL_CHAT_CARDS, MENTION_ALERTS, EMOJI_CATALOG], requires: [CHAT_REPOSITORY, CONFIGURATION, AUDIT_LOG], optional: [BUS, ORGANIZATION_GOALS, SERVICE_ACCOUNTS, { ...FORWARD_RULE_FLOWS, lookup: "on-use" }, BLOB_STORAGE, DATA_EXPORTERS, STORAGE_QUOTA_PORT, CAPABILITIES, TASKS, MENTION_TASKS, { ...MENTIONABLE, lookup: "on-use" }, MEMBERSHIPS, ADMIN_PRIVILEGES, TRUSTED_DOMAINS, DOCUMENTS, { ...EDITOR_SNAPSHOTS, lookup: "on-use" }, AUTHORIZATION, AUDIENCES, EVENTS, NOTIFICATIONS, CALLS, PASSAGE_SOURCES, SHARED_FILE_ANSWERS, MODELS, SERVER_SKILLS, CHAT_TARGETS, REGION_POLICY, RESOURCE_LINKS,
      SEARCH_REPLICAS,
      // The agents of spaces (CA1): whoever keeps appointments, people's agents and their runs starts after Chat, so each is looked up when used.
      { ...AGENT_DELEGATIONS, lookup: "on-use" }, { ...DELEGATION_POLICY, lookup: "on-use" }, { ...HOST_ACTS, lookup: "on-use" }, { ...AGENT_ACCOUNTS, lookup: "on-use" }, INSIDE_AGENT_FEED, { ...MENTION_DELAY, lookup: "on-use" }, SPACE_AGENT_RUNS, { ...SKILLS, lookup: "on-use" }, { ...SPACE_MEETING_PLANNER, lookup: "on-use" }, { ...MEETING_MINUTES_SOURCE, lookup: "on-use" }, { ...LOCALIZATION, lookup: "on-use" }, TIME, { ...RETENTION_PORT, lookup: "on-use" }, { ...DOCUMENT_REVIEW, lookup: "on-use" }, SPACE_TODOS, { ...INBOX_FORWARD, lookup: "on-use" }, { ...REQUESTS, lookup: "on-use" }, PLACE_MEMORY, { ...APPROVAL_CARD_ACTIONS, lookup: "on-use" }, { ...AI_DISCLOSURE_PORT, lookup: "on-use" }, RESOURCE_LINKS, { ...LINK_PREVIEW_FETCHER, lookup: "on-use" }],
    configuration: translateSettings(chatSettings, { "zh-CN": settingsZhCN }), events: [...chatEvents, ...spaceAgentEvents, ...summaryEvents, ...decisionEvents, ...spaceTodoEvents, ...meetingEvents, ...managementEvents, ...pollEvents, ...surveyEvents, ...standupEvents, mentionCreatedEvent("chat", CONVERSATION), mentionRemovedEvent("chat", CONVERSATION), mentionAlertRequested],
    resourceLinks: [chatResourceLinks],
    privileges: [
      {
        id: "chat.policy.manage",
        name: "Chat policies & settings",
        description: "Reads and updates Chat policy settings (history default, message expiry, external messaging, file sharing, third-party apps) org-wide or scoped to departments.",
        acts: ["read", "edit"],
        resourceKinds: ["workspace.module"],
        settingPrefixes: ["chat."],
        departmentScopable: true,
      },
      {
        id: "chat.spaces.manage",
        name: "Chat spaces & supervision",
        description: "Lists, modifies, and removes organization Chat spaces, manages space managers, announcement publishers, department space links, forwarding supervision, and retention sweeps.",
        acts: ["read", "edit", "delete", "change_role", "remove_member", "manage_access"],
        resourceKinds: ["chat.conversation"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      {
        resourceKind: "chat.conversation",
        label: "Chat space or conversation",
        roles: [
          { role: "owner", coreRole: "manager", description: "Owns the space, manages membership, settings, and deletion." },
          { role: "manager", coreRole: "manager", description: "Moderates messages, manages members, and edits space settings." },
          { role: "member", coreRole: "editor", description: "Reads messages, posts, replies, reacts, and participates." },
          { role: "viewer", coreRole: "viewer", description: "Reads space messages and files without posting." },
        ],
      },
      { resourceKind: "chat.thread", label: "Chat thread", roles: [{ role: "member", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "chat.message", label: "Chat message", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "member", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "chat.voice", label: "Chat voice message", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "member", coreRole: "editor" }] },
      { resourceKind: "chat.preference", label: "Chat preference", roles: [{ role: "owner", coreRole: "manager" }] },
      { resourceKind: "chat.target", label: "Chat external target", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "member", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "chat.forwardrule", label: "Chat forward rule", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
    // What a posted message says for certain, for the knowledge graph (KNO-020): who wrote it and where. Taken from
    // the message, so only those who read it in Chat are shown it, and it leaves the graph with the message.
    knowledge: { facts: [{ event: "chat.message.created", source: { resource: "chat.message", id: "message" }, relations: [
      { type: "authorOf", from: { actor: true }, to: { type: "Message", resource: "chat.message", id: "message" } },
      { type: "partOf", from: { type: "Message", resource: "chat.message", id: "message" }, to: { type: "Conversation", resource: "chat.conversation", id: "conversation" } },
    ] }] },
    // Voice (V3; docs/design/voice-input.md, section 8). Chat only declares the two uses: the models module's voice
    // endpoint serves the composer's microphone, and an administrator chooses each use's model and may turn it off.
    models: [{
      id: CHAT_VOICE_USE, kind: "transcription", priority: "interactive", label: "Chat voice input", sends: ["recordings"],
      description: "Turns what a person says into the text in Chat's composer, as they speak where the model streams. The text is sent as an ordinary message of theirs; the audio is not kept.",
    }, {
      id: CHAT_VOICE_MESSAGE_USE, kind: "transcription", priority: "batch", label: "Chat voice message transcripts", sends: ["recordings"],
      description: "Writes down what is said in a voice message, in the background after it is sent. The transcript becomes the message's text, which its readers open and search finds.",
    }, {
      // A space agent's summaries (CA5): a reader's private catch-up, asked by the reader and metered as theirs.
      id: CHAT_CATCH_UP_USE, kind: "chat", needs: ["structured-output"], priority: "interactive", label: "Chat catch-up", sends: ["messages"],
      description: "Summarizes the messages one reader has not read in a space, for that reader alone, from what they may read; each point names the messages it rests on.",
    }, {
      id: CHAT_SPACE_SUMMARIES_USE, kind: "chat", needs: ["structured-output"], priority: "batch", label: "Space agent summaries", sends: ["messages"],
      description: "Writes a space agent's daily or weekly digest and the conclusion of a resolved thread from the space's messages, posted only from what every member may read, or a member's own digest from what they may read.",
    }, {
      id: CHAT_SPACE_TODOS_USE, kind: "chat", needs: ["structured-output"], priority: "batch", label: "Space agent to-dos", sends: ["messages"],
      description: "Spots personal commitments in a Chat space's messages so the space's agent can propose pending to-dos to their owners for confirmation.",
    }, {
      id: CHAT_SPACE_ASYNC_USE, kind: "chat", needs: ["structured-output"], priority: "batch", label: "Space agent surveys and stand-ups", sends: ["messages"],
      description: "Summarizes anonymous written survey responses and daily stand-up updates in a Chat space; polls and surveys work without any model.",
    }],
    aiFeatures: translateFeatures([{
      id: "chat.dictation", name: "Voice input in Chat", uses: [CHAT_VOICE_USE], runs: "asked",
      description: "Turns what a person says into the text of their message with a speech model; the audio goes to the model while they speak.",
    }, {
      id: "chat.voiceTranscripts", name: "Transcripts of voice messages", uses: [CHAT_VOICE_MESSAGE_USE], runs: "itself",
      description: "Writes down every voice message after it is sent, with a speech model, so that its readers read it and search finds it.",
    }, {
      id: "chat.catchUp", name: "Catch-up in Chat", uses: [CHAT_CATCH_UP_USE], runs: "asked",
      description: "In a space whose agent makes summaries, summarizes a reader's unread messages for them alone when they ask, sending those messages to a chat model.",
    }, {
      id: "chat.spaceSummaries", name: "Space agent summaries", uses: [CHAT_SPACE_SUMMARIES_USE], runs: "itself", meter: "spaceAgent",
      description: "A space's agent writes its daily or weekly digest and a resolved thread's conclusion by itself, sending the space's messages to a chat model; metered on its appointer's agent.",
    }, {
      id: "chat.spaceTodos", name: "Space agent to-dos", uses: [CHAT_SPACE_TODOS_USE], runs: "itself", meter: "spaceAgent",
      description: "A space's agent spots commitments in messages and proposes pending to-dos to their owners for confirmation; metered on its appointer's agent.",
    }, {
      id: "chat.spaceAsync", name: "Space agent surveys and stand-ups", uses: [CHAT_SPACE_ASYNC_USE], runs: "itself", meter: "onItsOwn",
      description: "A space's agent summarizes anonymous written survey responses and daily stand-up updates; polls and surveys work without AI when off; metered on its appointer's agent.",
    }], { "zh-CN": featuresZhCN }),
    attentionKinds: [
      {
        id: "chat.mention",
        defaultLevel: "P1",
        decision: false,
        p0Criteria: "Direct mention in an incident channel or urgent escalation.",
        description: "A colleague mentioned the caller in a Chat message or thread.",
      },
      {
        id: "chat.direct",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0 by default; escalated only on explicit urgent SLA.",
        description: "A direct message waiting in Chat.",
      },
      {
        id: "chat.message",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; collected into digest unless raised.",
        description: "General space message or followed thread reply in Chat.",
      },
    ],
  },
  async start({ config, app, allow, isOn }, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("chat", new URL("../skills/", import.meta.url));
    const region = services.find(REGION_POLICY);
    region?.declareProviders("chat", async () => [{
      id: "chat.messages",
      name: "Chat conversations and messages store",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: false,
      private: true,
    }]);
    const repository = services.get(CHAT_REPOSITORY);
    const configuration = services.get(CONFIGURATION);
    const settings = chatSettingsOf(configuration);
    const events = services.find(EVENTS);
    events?.registerReplayAudience?.(MESSAGE_CREATED, (workspace, conversation) => liveMembers(repository, workspace, conversation));
    const time = services.find(TIME) ?? createTimeService();
    const replicas = services.find(SEARCH_REPLICAS);
    const builtin = builtinChatProvider({
      replicas,
      repository,
      blobs: services.find(BLOB_STORAGE)?.area("chat-voice"),
      now: () => Date.parse(time.now()),
    });
    const matrix = matrixProvider((workspace) => settings.matrix(workspace));
    const provider = routingChatProvider({ backend: (workspace) => settings.backend(workspace), builtin, matrix });
    // Calls are a feature of their own (RTC-001): installed, a conversation can start one; left out, Chat is text.
    const rtc = services.find(CALLS);
    // The agents of spaces are built on the service, which shows them: the holder is filled right after it.
    let agents: SpaceAgents | undefined;
    let todosCardReader: ((context: ExecutionContext, messages: readonly string[]) => Promise<Map<string, import("@open-workspace/chat-contracts").TodoReminderCard>>) | undefined;
    let pollCardReader: ChatDeps["pollCards"];
    let surveyCardReader: ChatDeps["surveyCards"];
    let onRecallBridged: ((workspace: string, conversation: string, message: string) => Promise<import("@open-workspace/chat-contracts").BridgeRecallWarning[]>) | undefined;
    let linkPreviewService: LinkPreviewService | undefined;
    const conversationAvatars = createConversationAvatarStore(services.find(BLOB_STORAGE)?.area(CHAT_AVATARS_AREA));
    const service = createChat({
      bus: services.find(BUS),
      emojiBlobs: services.find(BLOB_STORAGE)?.area("chat-emoji"),
      // The notifications module keeps the delay before a mention is told; without it Chat's mentions alert at once.
      mentionDelay: async (workspace) => await services.find(MENTION_DELAY)?.seconds(workspace) ?? 0,
      spaceAgents: {
        shown: async (context, conversations) => await agents?.shown(context, conversations) ?? new Map(),
        availability: async (context) => await agents?.availability(context) ?? false,
        named: async (context, conversation) => agents?.named(context, conversation),
        currentReader: async (workspace, conversation, delegation) => await agents?.currentReader(workspace, conversation, delegation) ?? false,
        mentionNames: async (context, conversation, ids) => await agents?.mentionNames(context, conversation, ids) ?? new Map(),
      },
      todoReminders: async (context, messages) => await todosCardReader?.(context, messages) ?? new Map(),
      pollCards: async (context, polls) => await pollCardReader?.(context, polls) ?? new Map(),
      surveyCards: async (context, surveys) => await surveyCardReader?.(context, surveys) ?? new Map(),
      approvalCards: async (context, conversationId, messages) => {
        const cardActions = services.find(APPROVAL_CARD_ACTIONS);
        const cards = new Map<string, import("@open-workspace/chat-contracts").ChatApprovalCard>();
        if (!cardActions) return cards;
        for (const msgId of messages) {
          if (!msgId.startsWith("approval-card:")) continue;
          const requestId = msgId.split(":")[1];
          if (!requestId) continue;
          const state = await cardActions.cardState(context, { requestId, messageId: msgId, conversationId }).catch(() => undefined);
          if (state) cards.set(msgId, state);
        }
        return cards;
      },
      onRecallBridged: async (workspace, conversation, message) => await onRecallBridged?.(workspace, conversation, message) ?? [],
      serviceAccounts: services.find(SERVICE_ACCOUNTS),
      registry: services.find(CAPABILITIES),
      organizationGoals: (workspace, conversation) => services.find(ORGANIZATION_GOALS)?.offers(workspace, conversation) ?? Promise.resolve([]),
      get connectors() { return services.find(MENTION_TASKS) ? services.find(MENTIONABLE) : undefined; },
      repository, provider, settings, memberships: services.find(MEMBERSHIPS), adminPrivileges: services.find(ADMIN_PRIVILEGES), trustedDomains: services.find(TRUSTED_DOMAINS),
      get retention() { return services.find(RETENTION_PORT); },
      get aiDisclosure() { return services.find(AI_DISCLOSURE_PORT); },
      get resourceLinks() { return services.find(RESOURCE_LINKS); },
      localization: async (workspace, user) => await services.find(LOCALIZATION)?.resolve(user ? { workspace, user } : { workspace }) ?? { uiLocale: "en-US" },
      documents: services.find(DOCUMENTS), authorization: services.find(AUTHORIZATION), events, calls: Boolean(rtc), storageQuota: services.find(STORAGE_QUOTA_PORT),
      // Turned off for the organization, a conversation offers its call disabled with the reason (R8, RAT-01).
      ...(rtc?.available ? { callsAvailable: (context: ExecutionContext) => rtc.available!(context) } : {}),
      // Without the models module a voice message is its recording alone.
      models: services.find(MODELS), log: (error) => app.log.error(error),
      linkPreviews: () => linkPreviewService,
      avatars: () => conversationAvatars,
      batchReads: config.chatBatchReads,
      configuration,
      publicUrl: config.url,
      inboxForward: () => services.find(INBOX_FORWARD),
      spaceTodos: () => services.find(SPACE_TODOS),
      origin: () => config.url ? new URL(config.url).origin : `http://localhost:${config.port}`,
      now: () => Date.parse(time.now()),
    });
    events?.registerLiveView?.(MESSAGE_CREATED, (context, event, after) => {
      const data = event.data as { message?: string; conversation?: string; thread?: string | null };
      if (!event.subject || data?.conversation !== event.subject || data.thread || !data.message) return Promise.resolve(undefined);
      return service.liveArrival(context, event.subject, data.message, after);
    });
    services.find(RESOURCE_LINKS)?.register(chatResourceLinkResolver({ repository, chat: service }));
    linkPreviewService = createLinkPreviewService({
      repository,
      settings,
      configuration,
      blobs: services.find(BLOB_STORAGE)?.area("chat-link-previews"),
      regionPolicy: region,
      transport: () => services.find(LINK_PREVIEW_FETCHER),
      publicUrl: config.url,
      now: () => Date.parse(time.now()),
      checkConversation: (context, conversationId) => service.conversationGuestCheck(context, conversationId),
    });
    registerLinkPreviewRoute({ app, allow }, linkPreviewService);
    registerEmojiRoute({ app, allow }, service.emoji);
    services.provide(EMOJI_CATALOG, {
      async available(workspace, value) {
        return await isOn(workspace, { fresh: true }) && service.emoji.available(workspace, value);
      },
    });
    registerConversationAvatarRoute(
      { app, allow },
      (workspace, userId, conversationId, avatarKey) => service.canReadAvatar(workspace, userId, conversationId, avatarKey),
      conversationAvatars,
    );
    // App posts and queued mentions enter through ports, outside the capability pipeline's module check.
    async function admit(input: ChatPostTarget) {
      if (await isOn(input.workspace)) return service.admitApp(input);
    }
    const reportChatAvailable = async (workspace: string) => await isOn(workspace, { fresh: true }) && await settings.configured(workspace);
    services.provide(PERSONAL_REPORT_CHAT, { available: reportChatAvailable, send: (context, input, authorize) => service.sendPersonalReport(context, input, async () => {
      if (!await reportChatAvailable(context.workspace)) throw new WorkspaceError("not_enabled", "Chat is unavailable.");
      await authorize();
    }) });
    services.provide(CHAT_POSTS, chatPosts({ repository, provider, audit: services.get(AUDIT_LOG), admit, projectSent: service.projectSent, outside: service.appOutside }));
    // A mention's own alert is raised when the notifications module says its person was told: after the organization's
    // delay, and not at all when the mention was undone or edited out first (MN1; the owner, 2026-12-10).
    events?.subscribe({
      name: "chat.mentionAlerts", types: [mentionHoldEventTypes.told],
      async handle(event) {
        const { person, resource, anchor } = event.data as { person?: string; resource?: { type?: string }; anchor?: { kind?: string; id?: string } };
        if (!person || resource?.type !== CONVERSATION || anchor?.kind !== "message" || !anchor.id) return;
        const context = systemContext(event.workspace, event.id);
        await repository.atomically(event.workspace, (store) => raiseMentionAlert(store, { events, now: Date.now }, context, anchor.id!, person));
      },
    });
    // Whether a held alert tells its person anything is asked here when its delay ends, never carried in the event:
    // a member's mute, None or pause is theirs alone (MN1).
    services.provide(MENTION_ALERTS, {
      tells: (workspace, person, place) => alertTells(repository, Date.now, workspace, person, place),
      async readMessages(workspace, user, conversation, ids) {
        const reads = await repository.reads(workspace, user, conversation);
        const positions = new Map(reads.map(row => [row.thread, row.position]));
        const messages = await repository.messagesById(workspace, ids);
        return messages.filter(message => message.conversation === conversation && message.position <= (positions.get(message.thread) ?? 0))
          .map(message => message.id);
      },
    });
    events?.subscribe({
      name: "chat.mentionTasks", types: ["chat.mention.created"],
      async handle(event) {
        if (event.actorkind !== undefined && event.actorkind !== "person") return;
        const { mention, author } = event.data as MentionCreated;
        if (mention.kind !== "connector" || mention.anchor?.kind !== "message" || author.kind !== "person") return;
        const tasks = services.find(MENTION_TASKS);
        if (!tasks) return;
        const message = await repository.message(event.workspace, mention.anchor.id);
        if (!message || message.app || message.removedAt || message.sender !== author.id || message.conversation !== mention.resource.id) return;
        const target = { workspace: event.workspace, conversation: message.conversation, thread: message.thread || message.id, connector: mention.id, requester: author.id };
        if (await admit(target)) await tasks.start({ ...target, message: message.id });
      },
    });
    const announcements = organizationAnnouncements({ withdrawn: async (workspace, conversation, account) => agents?.withdrawn(workspace, conversation, account), chat: service, repository, provider, available: async workspace => await isOn(workspace, { fresh: true }) && await settings.configured(workspace), memberships: services.find(MEMBERSHIPS), accounts: services.find(SERVICE_ACCOUNTS), authorization: services.find(AUTHORIZATION) });
    services.provide(CHAT_ANNOUNCEMENTS, announcements.port);
    services.provide(APPROVAL_CHAT_CARDS, {
      available: async (workspace) => await isOn(workspace, { fresh: true }) && await settings.configured(workspace),
      async postApprovalCard(input) {
        const deliveries: ApprovalChatCardDelivery[] = [];
        if (!(await isOn(input.workspace, { fresh: true })) || !(await settings.configured(input.workspace))) {
          return { deliveries };
        }
        for (const recipient of input.recipients) {
          if (!recipient || recipient === input.requesterId) continue;
          const requesterCtx: ExecutionContext = {
            workspace: input.workspace,
            role: "member",
            actor: { id: input.requesterId, name: input.requesterName, kind: "person" },
            scopes: ["read", "write"],
            channel: "automation",
            requestId: randomUUID(),
          };
          const direct = await service.create(requesterCtx, { kind: "direct", people: [recipient] });
          if (!direct.may.post.allowed) continue;
          const conv = await repository.conversation(input.workspace, direct.id);
          if (!conv?.room) continue;
          const messageId = `approval-card:${input.requestId}:${input.stepId}:${recipient}`;
          const existing = await repository.message(input.workspace, messageId);
          if (!existing) {
            const text = `Approval requested: ${input.title}\n${input.summary}\nOpen in Approvals: ${input.link}`;
            const sent = await provider.send(input.workspace, conv.room, input.requesterId, {
              id: messageId,
              text,
              mentions: [],
              everyone: false,
              files: [],
              audience: [input.requesterId, recipient],
              app: { connector: "approvals", requester: input.requesterId, name: "Approvals" },
            }, messageId);
            await service.projectSent(requesterCtx, conv, sent);
          }
          deliveries.push({ userId: recipient, conversationId: direct.id, messageId });
        }
        return { deliveries };
      },
    });
    const approvalCardCapability: Capability = {
      definition: {
        id: "chat.approval.card.decide",
        version: 1,
        module: "chat",
        kind: "command",
        effect: "write",
        idempotent: false,
        execution: "inline",
        openWorld: false,
        requires: { scopes: ["write"] },
        channels: ["http", "cli"],
        leftOut: {
          mcp: "Interactive Chat approval cards are decided directly by signed-in human approvers, never via MCP or agents.",
          automation: "Interactive Chat approval cards are decided directly by signed-in human approvers, never inside automated flows.",
        },
        acts: [{ act: "respond", resource: "chat.message", target: "message" }],
        description: "Decides an interactive Approval card directly from a Chat message (approve or decline), verifying caller membership on the conversation and delegating authorization and SoD checks to the Approvals module.",
        input: {
          type: "object",
          additionalProperties: false,
          required: ["conversation", "message", "decision"],
          properties: {
            conversation: { type: "string", minLength: 1, maxLength: 200, description: "Chat conversation id containing the approval card message." },
            message: { type: "string", minLength: 1, maxLength: 300, description: "Approval card message id." },
            decision: { type: "string", enum: ["approved", "declined"], description: "Decision to record on the approval." },
            comment: { type: "string", maxLength: 2000, description: "Optional decision comment." },
          },
        },
        output: { type: "object", additionalProperties: true },
      },
      availability: chatAvailability(settings),
      async run(rawInput, context) {
        const input = rawInput as { conversation: string; message: string; decision: "approved" | "declined"; comment?: string };
        const cardActions = services.find(APPROVAL_CARD_ACTIONS);
        if (!cardActions) throw new WorkspaceError("not_enabled", "Approvals module is not enabled.");
        // Verify the caller can read the Chat message in this conversation (never trust forged payloads!).
        const located = await service.locate(context, { conversation: input.conversation, message: input.message });
        if (located.conversation !== "ok" || located.message !== "ok") {
          throw new WorkspaceError("not_found", "Approval card message not found in this conversation.");
        }
        if (!input.message.startsWith("approval-card:")) {
          throw new WorkspaceError("invalid_input", "This message is not an interactive approval card.");
        }
        const requestId = input.message.split(":")[1];
        if (!requestId) throw new WorkspaceError("invalid_input", "Invalid approval card reference.");
        return cardActions.decideFromCard(context, {
          requestId,
          messageId: input.message,
          conversationId: input.conversation,
          decision: input.decision,
          ...(input.comment ? { comment: input.comment } : {}),
        });
      },
    };
    const log = (error: unknown) => app.log.error(error);
    agents = spaceAgents({
      chat: service, repository, settings, events, log,
      delegations: () => services.find(AGENT_DELEGATIONS), delegationPolicy: () => services.find(DELEGATION_POLICY), hostActs: () => services.find(HOST_ACTS),
      accounts: () => services.find(AGENT_ACCOUNTS), faces: () => services.find(INSIDE_AGENT_FEED), runs: () => services.find(SPACE_AGENT_RUNS),
      serviceAccounts: services.find(SERVICE_ACCOUNTS), given: announcements.given,
      // The organization's agents that already serve this space: those with a home in it and those its goal flows name.
      async candidates(workspace, conversation) {
        const goals = services.find(ORGANIZATION_GOALS);
        const homes = (await services.find(SERVICE_ACCOUNTS)?.homeSpaces?.(workspace) ?? []).filter((entry) => entry.conversation === conversation).map((entry) => entry.account);
        const addressed = await Promise.all((await goals?.offers(workspace, conversation) ?? []).map(async ({ id }) => (await goals!.resolve(workspace, conversation, id))?.id));
        return [...homes, ...addressed.filter((id): id is string => Boolean(id))];
      },
      documents: services.find(DOCUMENTS), authorization: services.find(AUTHORIZATION), memberships: services.find(MEMBERSHIPS), notifications: services.find(NOTIFICATIONS),
      skills: () => services.find(SKILLS),
      onChanged: async (workspace, conversation) => {
        await spaceTodos.agentChanged(workspace, conversation);
        await standups.agentChanged(workspace, conversation);
      },
    });
    const spaceAgent = agents;
    // Whoever keeps appointments is told Chat's places once every module has started, and again whenever it is asked.
    app.addHook("onReady", async () => { spaceAgent.link(); management.link(); });
    events?.subscribe({
      name: "chat.spaceAgent.mentioned", types: ["chat.mention.created"],
      async handle(event) { if (await isOn(event.workspace)) await spaceAgent.mentioned(event); },
    });
    // Public answers (CA2): the agent's answer, resolving threads, frequent questions and feedback.
    const answers = spaceAnswers({
      chat: service, repository, agents: spaceAgent, answers: () => services.find(SHARED_FILE_ANSWERS), audiences: () => services.find(AUDIENCES),
      placeMemory: () => services.find(PLACE_MEMORY),
      skills: () => services.find(SKILLS),
      documents: services.find(DOCUMENTS), events, notifications: services.find(NOTIFICATIONS), log,
      // The summaries, to-dos, meetings, and polls are made below; asked for by a mention, each handles its duty (CA5, CA4, CA6, CA7).
      conclusion: (context, record, space, thread) => summaries.conclusionOf(context, record, space, thread),
      proposeTodo: (context, record, space, asked) => spaceTodos.fromMention(context, record, space, asked),
      proposeMeeting: (context, record, space, asked) => meetings.proposeFromMention(context, record, space, asked),
      handlePoll: (context, record, space, asked) => polls.fromMention(context, record, space, asked),
    });
    events?.subscribe({
      name: "chat.spaceAgent.faq", types: ["chat.message.removed", "chat.conversation.deleted"],
      async handle(event) {
        const { conversation, message } = event.data as { conversation: string; message?: string };
        const target = event.type === "chat.message.removed" ? message : undefined;
        await answers.gone(event.workspace, conversation, target);
        await management.gone(event.workspace, conversation, target);
      },
    });
    // Managed mode's wake waits for people to answer first, in a task of its own queue.
    const queue = services.find(TASKS);
    queue?.defineQueue({ name: "chat.agents", concurrency: 2, timeoutMs: 120_000, maxWaiting: 100_000, maxWaitingPerOrganization: 10_000, organizationShare: 1 });
    const managed = managedWake({
      chat: service, repository, settings, agents: spaceAgent, events, notifications: services.find(NOTIFICATIONS),
      delegationPolicy: () => services.find(DELEGATION_POLICY), log,
      async schedule(task, runAfter, key, cause) {
        await queue?.enqueue(MANAGED_TASK, task, systemContext(cause.workspace, cause.id), { runAfter, idempotencyKey: key });
      },
    });
    queue?.define({ kind: MANAGED_TASK, queue: "chat.agents", description: "Wake a space's agent in managed mode for a member's question nobody answered.", maxAttempts: 3,
      async run(input: ManagedTask, { task, context }) {
        if (!await isOn(context.workspace)) return { woken: false };
        return managed.due(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: "chat.classification.backfill", queue: "chat.agents", description: "Classify a bounded batch of unclassified Chat messages for type-filtered search.", maxAttempts: 3,
      async run(input: { limit?: number }, { context }) {
        if (!await isOn(context.workspace)) return { processed: 0, remaining: false };
        const limit = typeof input?.limit === "number" && input.limit > 0 ? Math.min(Math.floor(input.limit), 500) : 100;
        return service.backfillClassifications(context.workspace, limit);
      } });
    // Space-agent subscribers skip queueing delivery tasks for conversations without an appointed agent matching the duty,
    // so ordinary conversations do not flood the shared `events` queue (organizationShare: 4).
    // A dispatch page contains one workspace and event type. Never share the appointment snapshot with a retry.
    const conversationOf = (event: EventEnvelope) => (event.data as { conversation?: string } | undefined)?.conversation;
    const conversationsOf = (page: readonly EventEnvelope[]) =>
      [...new Set(page.map(conversationOf).filter((id): id is string => !!id))];
    // Bulk admission can move a backlog into indexing faster than a shared API pool can drain it.
    // Keep embedded work demand-driven. Only a separate worker has its own connection budget.
    const prefetch = config.worker === "only";
    // Even an embedded worker can reuse a room lookup within one dispatch
    // page. Start it on demand. A retry creates a new page and reads again.
    function byRoom<T>(read: (conversation: string) => Promise<T>) {
      const seen = new Map<string, Promise<T>>();
      return (conversation: string) => {
        const known = seen.get(conversation);
        if (known) return known;
        const pending = read(conversation);
        seen.set(conversation, pending);
        return pending;
      };
    }
    const readAppointments = async (workspace: string, page: readonly EventEnvelope[]) => {
      if (!prefetch) {
        const appointment = byRoom(room => repository.spaceAgent(workspace, room));
        return (event: EventEnvelope) => {
          const conversation = conversationOf(event);
          return conversation ? appointment(conversation) : undefined;
        };
      }
      const records = await repository.spaceAgents(workspace, conversationsOf(page));
      const byConversation = new Map(records.map(record => [record.conversation, record]));
      return (event: EventEnvelope) => byConversation.get(conversationOf(event) ?? "");
    };
    const appointments = new WeakMap<readonly EventEnvelope[], ReturnType<typeof readAppointments>>();
    const lookup = (workspace: string, page: readonly EventEnvelope[]) => {
      let batch = appointments.get(page);
      if (!batch) {
        batch = readAppointments(workspace, page);
        appointments.set(page, batch);
      }
      return batch;
    };
    const managedDuty = (...duties: SpaceAgentDuty[]) => async (workspace: string, type: string, page: readonly EventEnvelope[]) => {
      const appointment = await lookup(workspace, page);
      return async (event: EventEnvelope) => {
        if (type === "chat.message.created" && event.actorkind !== undefined && event.actorkind !== "person") return false;
        const record = await appointment(event);
        return Boolean(record?.delegation && record.agent && record.mode === "managed" && duties.some(duty => record.duties.includes(duty)));
      };
    };
    events?.subscribe({
      name: "chat.spaceAgent.managed", types: ["chat.message.created"],
      select: managedDuty("answering", "housekeeping"),
      async handle(event) { if (queue && await isOn(event.workspace)) await managed.created(event); },
    });
    // Summaries (CA5): the digest at its time, and a thread's conclusion when it is resolved or goes quiet.
    const localization = async (workspace: string) => await services.find(LOCALIZATION)?.resolve({ workspace }) ?? { uiLocale: "en-US", timeZone: "UTC" };
    const scheduleTask = async (kind: string, task: object, runAfter: number, key: string, workspace: string) => {
      await queue?.enqueue(kind, task, systemContext(workspace), { runAfter, idempotencyKey: key });
    };
    // The decision log (CA5): a conclusion's decision is added as the agent's act, a proposal to the managers by default.
    const decisions = decisionLog({
      chat: service, repository, agents: spaceAgent, registry: () => services.find(CAPABILITIES), documents: services.find(DOCUMENTS), review: () => services.find(DOCUMENT_REVIEW),
      time, events, log, localization, schedule: scheduleTask,
    });
    queue?.define({ kind: DECISION_TASK, queue: "chat.agents", description: "Add a decision to a space's decision log as its agent, once its managers allow it.", maxAttempts: 3,
      async run(input: DecisionTask, { task, context }) {
        if (!await isOn(context.workspace)) return { added: false };
        return decisions.due(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    // Managing the group (CA3): pins, join requests with directory advice, batched welcomes, rule flags and inactive members.
    const management = spaceManagement({
      chat: service, repository, settings, agents: spaceAgent, registry: () => services.find(CAPABILITIES),
      requests: () => services.find(REQUESTS), memberships: services.find(MEMBERSHIPS), models: () => services.find(MODELS),
      localization, schedule: scheduleTask, notifications: services.find(NOTIFICATIONS), events, log,
      now: () => Date.parse(time.now()),
    });
    management.link();
    queue?.define({ kind: WELCOME_TASK, queue: "chat.agents", description: "Post one batched welcome message with the space's rules for members who joined together.", maxAttempts: 3,
      async run(input: WelcomeTask, { task, context }) {
        if (!await isOn(context.workspace)) return { welcomed: false };
        return management.welcomeDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    events?.subscribe({
      name: "chat.spaceAgent.welcome", types: ["chat.member.added"],
      select: managedDuty("welcoming"),
      async handle(event) { if (queue && await isOn(event.workspace)) await management.onMemberAdded(event); },
    });
    events?.subscribe({
      name: "chat.spaceAgent.housekeeping", types: ["chat.message.created"],
      select: managedDuty("housekeeping"),
      async handle(event) { if (await isOn(event.workspace)) await management.onMessageCreated(event); },
    });
    events?.subscribe({
      name: "chat.spaceAgent.resolvedPin", types: ["chat.thread.resolved"],
      select: managedDuty("housekeeping"),
      async handle(event) { if (await isOn(event.workspace)) await management.onThreadResolved(event); },
    });
    events?.subscribe({
      name: "chat.spaceAgent.approvedProposal", types: ["workspace.request.approved"],
      async handle(event) { if (await isOn(event.workspace)) await management.onRequestApproved(event); },
    });
    const summaries = spaceSummaries({
      chat: service, repository, settings, agents: spaceAgent, models: () => services.find(MODELS), audiences: () => services.find(AUDIENCES), registry: () => services.find(CAPABILITIES),
      time, events, notifications: services.find(NOTIFICATIONS), log, localization, schedule: scheduleTask, decided: decisions.decided,
    });
    // Arranging meetings from a space (CA6): free/busy proposals, confirmation, reminders, start cards, and minutes back.
    const meetings = spaceMeetings({
      chat: service, repository, agents: spaceAgent, registry: () => services.find(CAPABILITIES), planner: () => services.find(SPACE_MEETING_PLANNER),
      audiences: () => services.find(AUDIENCES), documents: services.find(DOCUMENTS), calls: () => services.find(CALLS), minutesSource: () => services.find(MEETING_MINUTES_SOURCE),
      time, events, log, schedule: scheduleTask,
      localization: async (workspace, user) => await services.find(LOCALIZATION)?.resolve(user ? { workspace, user } : { workspace }) ?? { uiLocale: "en-US", timeZone: "UTC" },
      reminderDefault: async (workspace) => await configuration.value<number>("calendar.defaultReminderMinutes", placesOf(workspace)) ?? DEFAULT_MEETING_REMINDER_MINUTES,
    });
    queue?.define({ kind: MEETING_REMINDER_TASK, queue: "chat.agents", description: "Post a meeting reminder in the originating Chat thread before start time.", maxAttempts: 3,
      async run(input: MeetingTask, { task, context }) {
        if (!await isOn(context.workspace)) return { reminded: false };
        return meetings.remindDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: MEETING_START_TASK, queue: "chat.agents", description: "Post the rich meeting card in the originating Chat thread at start time.", maxAttempts: 3,
      async run(input: MeetingTask, { task, context }) {
        if (!await isOn(context.workspace)) return { started: false };
        return meetings.startDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: MEETING_MINUTES_TASK, queue: "chat.agents", description: "Post meeting minutes back to the originating Chat thread as a shared Drive card.", maxAttempts: 3,
      async run(input: MeetingMinutesTask, { task, context }) {
        if (!await isOn(context.workspace)) return { posted: false };
        return meetings.minutesDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    events?.subscribe({
      name: "chat.spaceAgent.meetingMinutes", types: ["minutes.summary.ready"],
      async handle(event) { if (queue && await isOn(event.workspace)) await meetings.onMinutesReady(event); },
    });
    queue?.define({ kind: DIGEST_TASK, queue: "chat.agents", description: "Make a space agent's digest at the time its managers set.", maxAttempts: 3,
      async run(input: DigestTask, { task, context }) {
        if (!await isOn(context.workspace)) return { made: false };
        return summaries.due(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: QUIET_TASK, queue: "chat.agents", description: "Close a long thread that went quiet, so that the space's agent posts its conclusion.", maxAttempts: 3,
      async run(input: QuietTask, { task, context }) {
        if (!await isOn(context.workspace)) return { closed: false };
        return { closed: await summaries.quiet(context.workspace, input, { id: task.id, correlationid: task.id }) };
      } });
    events?.subscribe({
      name: "chat.spaceAgent.concluded", types: ["chat.thread.resolved"],
      select: managedDuty("summaries"),
      async handle(event) {
        const { conversation, thread } = event.data as { conversation: string; thread: string };
        if (await isOn(event.workspace)) await summaries.closed(event.workspace, conversation, thread, event);
      },
    });
    events?.subscribe({
      name: "chat.spaceAgent.quiet", types: ["chat.message.created"],
      select: managedDuty("summaries"),
      async handle(event) { if (queue && await isOn(event.workspace)) await summaries.replied(event); },
    });
    events?.subscribe({
      name: "chat.spaceAgent.place", types: ["chat.member.removed", "chat.member.changed", "chat.conversation.deleted"],
      async handle(event) { await spaceAgent.placeChanged(event); },
    });
    // Asynchronous work in a space (CA7): polls for people and agents, anonymous short surveys, and working-day daily stand-ups.
    const polls = spacePolls({
      chat: service, repository, agents: spaceAgent, audiences: () => services.find(AUDIENCES), registry: () => services.find(CAPABILITIES),
      events, schedule: scheduleTask, localization, log,
    });
    pollCardReader = polls.pollCards;
    queue?.define({ kind: POLL_CLOSE_TASK, queue: "chat.agents", description: "Close a Chat poll at its closing time and post the result summary.", maxAttempts: 3,
      async run(input: PollCloseTask, { task, context }) {
        if (!await isOn(context.workspace)) return { closed: false };
        return polls.closeDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    const surveys = spaceSurveys({
      chat: service, repository, agents: spaceAgent, models: () => services.find(MODELS), audiences: () => services.find(AUDIENCES),
      registry: () => services.find(CAPABILITIES), events, schedule: scheduleTask, localization, log,
    });
    surveyCardReader = surveys.surveyCards;
    queue?.define({ kind: SURVEY_CLOSE_TASK, queue: "chat.agents", description: "Close a Chat survey at its closing time and post its compiled results.", maxAttempts: 3,
      async run(input: SurveyCloseTask, { task, context }) {
        if (!await isOn(context.workspace)) return { closed: false };
        return surveys.closeDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    const standups = spaceStandups({
      chat: service, repository, agents: spaceAgent, models: () => services.find(MODELS), audiences: () => services.find(AUDIENCES),
      registry: () => services.find(CAPABILITIES), memberships: services.find(MEMBERSHIPS), notifications: services.find(NOTIFICATIONS),
      time, localization, schedule: scheduleTask, events, log,
    });
    queue?.define({ kind: STANDUP_START_TASK, queue: "chat.agents", description: "Start a space's daily stand-up on a working day and ask active participants.", maxAttempts: 3,
      async run(input: StandupStartTask, { task, context }) {
        if (!await isOn(context.workspace)) return { started: false };
        return standups.startDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: STANDUP_REMIND_TASK, queue: "chat.agents", description: "Send a single reminder to stand-up participants who have not checked in.", maxAttempts: 3,
      async run(input: StandupRoundTask, { task, context }) {
        if (!await isOn(context.workspace)) return { reminded: 0 };
        return standups.remindDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: STANDUP_COMPILE_TASK, queue: "chat.agents", description: "Compile and post a space's daily stand-up digest at cut-off.", maxAttempts: 3,
      async run(input: StandupRoundTask, { task, context }) {
        if (!await isOn(context.workspace)) return { compiled: false };
        return standups.compileDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    // To-dos in a space (CA4): commitment proposals, board, due/overdue reminders, weekly list, done from Chat.
    const spaceTodos = spaceTodosService({
      chat: service, repository, settings, agents: spaceAgent,
      todos: () => services.find(SPACE_TODOS), models: () => services.find(MODELS), audiences: () => services.find(AUDIENCES),
      registry: () => services.find(CAPABILITIES), time, localization, schedule: scheduleTask,
      events, notifications: services.find(NOTIFICATIONS), log,
    } satisfies SpaceTodosDeps);
    todosCardReader = spaceTodos.reminderCards;
    queue?.define({ kind: COMMITMENT_TASK, queue: "chat.agents", description: "Extract a member's commitment from a space message and propose a pending to-do.", maxAttempts: 3,
      async run(input: CommitmentTask, { task, context }) {
        if (!await isOn(context.workspace)) return { proposed: false };
        return spaceTodos.commitmentDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: REMINDER_TASK, queue: "chat.agents", description: "Send a due or overdue reminder for a space to-do.", maxAttempts: 3,
      async run(input: ReminderTask, { task, context }) {
        if (!await isOn(context.workspace)) return { reminded: false };
        return spaceTodos.reminderDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    queue?.define({ kind: WEEKLY_TODOS_TASK, queue: "chat.agents", description: "Post a space's weekly list of open to-dos.", maxAttempts: 3,
      async run(input: WeeklyTodosTask, { task, context }) {
        if (!await isOn(context.workspace)) return { posted: false };
        return spaceTodos.weeklyDue(context.workspace, input, { id: task.id, correlationid: task.id });
      } });
    events?.subscribe({
      name: "chat.spaceTodos.messages", types: ["chat.message.created"],
      async select(workspace, _type, page) {
        const appointment = await lookup(workspace, page);
        return async event => {
          if (event.actorkind !== undefined && event.actorkind !== "person") return false;
          const { conversation, thread } = event.data as { conversation?: string; thread?: string };
          if (!conversation) return false;
          const record = await appointment(event);
          if (record?.delegation && record.agent && record.duties.includes("todos")) return true;
          if (!thread) return false;
          return (await repository.todoRemindersInThread(workspace, conversation, thread)).length > 0
            || Boolean(await repository.todoReminderByMessage(workspace, thread));
        };
      },
      async handle(event) { if (await isOn(event.workspace)) await spaceTodos.messageCreated(event); },
    });
    events?.subscribe({
      name: "chat.spaceTodos.reactions", types: ["chat.reaction.added"],
      async handle(event) { if (await isOn(event.workspace)) await spaceTodos.reactionAdded(event); },
    });
    events?.subscribe({
      name: "chat.spaceTodos.items", types: ["todos.item.created", "todos.item.confirmed", "todos.item.changed", "todos.item.reopened"],
      async handle(event) { if (queue && await isOn(event.workspace)) await spaceTodos.todoChanged(event); },
    });
    events?.subscribe({
      name: "chat.spaceTodos.agent", types: ["chat.agent.appointed", "chat.agent.updated", "chat.agent.mode.changed"],
      async handle(event) {
        const { conversation } = event.data as { conversation?: string };
        if (queue && conversation && await isOn(event.workspace)) await spaceTodos.agentChanged(event.workspace, conversation);
      },
    });
    events?.subscribe({
      name: "chat.spaceTodos.spaceLifecycle", types: ["chat.conversation.changed", "chat.conversation.deleted"],
      async handle(event) {
        const { conversation, fields } = event.data as { conversation: string; fields?: string[] };
        const todosPort = services.find(SPACE_TODOS);
        if (!todosPort) return;
        if (event.type === "chat.conversation.deleted") await todosPort.deleteSpaceList?.(event.workspace, conversation);
        else if (fields?.includes("name")) {
          const space = await repository.conversation(event.workspace, conversation);
          if (space?.kind === "space") await todosPort.renameSpaceList?.(event.workspace, conversation, space.name);
        }
      },
    });
    registerChatAccess(services.find(AUTHORIZATION), repository, settings, service.rolesOf, () => services.find(AGENT_DELEGATIONS));
    const search = chatSearch(service, repository, provider);
    // Outside targets come from the identity module's connections once they have them (BR2); until then none.
    const recipients = chatRecipients({ chat: service, settings, registry: services.find(CAPABILITIES), targets: () => services.find(CHAT_TARGETS) });
    const blobs = services.find(BLOB_STORAGE)?.area("blobs");
    const forward = chatForwarding({ editorSnapshots: () => services.find(EDITOR_SNAPSHOTS), ...(blobs && { openFile: (key: string) => blobs.read(key) }), copyAllowed: settings.copyAllowed, chat: service, settings, registry: services.find(CAPABILITIES), documents: services.find(DOCUMENTS), targets: () => services.find(CHAT_TARGETS), origin: config.url, audit: services.get(AUDIT_LOG), events });
    const privateInbox = privateChannelInbox(service, forward, provider, isOn, settings);
    services.provide(CHAT_PRIVATE_INBOX, privateInbox);
    services.provide(MEETING_CONVERSATION_POSTS, meetingConversationPosts({
      chat: service, repository, audiences: () => services.find(AUDIENCES), isOn: (workspace) => isOn(workspace, { fresh: true }),
      now: () => epochMilliseconds(time.now()),
    }));
    events?.subscribe({
      name: "chat.groupSpaces",
      types: [
        "organization.group.member.changed", "organization.group.directory.changed", "organization.group.dynamic.changed",
        "organization.member.joined", "organization.member.changed", "organization.member.departed", "organization.member.rehired",
        "organization.department.moved", "chat.conversation.changed",
        "organization.department.changed", "organization.department.archived", "identity.scim.group.synced",
      ],
      // The committed link event also repairs an interrupted provider call, even without later directory changes.
      wants: event => event.type !== "chat.conversation.changed" ||
        (event.data as { fields?: string[] }).fields?.some(field => field === "groupLinks" || field === "membershipRepair") === true,
      async handle(event) {
        if (!await isOn(event.workspace)) return;
        const change = event.type === "chat.conversation.changed" ? event.data as { conversation: string; fields: string[] } : undefined;
        if (change?.fields.includes("membershipRepair")) await service.repairMembers(event.workspace, change.conversation);
        await service.linkedGroups.sync(systemContext(event.workspace, event.id), change?.conversation);
      },
    });
    services.provide(DEPARTMENT_CHAT_SPACES, {
      available: async (workspace) => (await isOn(workspace, { fresh: true })) && await settings.configured(workspace),
      ensureSpace: (caller, input) => service.ensureDepartmentSpace(caller, input),
      syncMembers: (caller, input) => service.syncDepartmentSpaceMembers(caller, input),
    });
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("chat", {
      "en-US": { ...ruleStoppedMessages["en-US"], ...agentStoppedMessages["en-US"], ...answerMessages["en-US"], ...summaryMessages["en-US"], ...spaceTodoMessages["en-US"], ...managementMessages["en-US"], ...standupMessages["en-US"] },
      "zh-CN": { ...ruleStoppedMessages["zh-CN"], ...agentStoppedMessages["zh-CN"], ...answerMessages["zh-CN"], ...summaryMessages["zh-CN"], ...spaceTodoMessages["zh-CN"], ...managementMessages["zh-CN"], ...standupMessages["zh-CN"] },
    });
    const memberships = services.find(MEMBERSHIPS);
    const roles = memberships?.roles?.bind(memberships);
    const readMembership = memberships?.withTransactionReads?.bind(memberships);
    const flowPort = () => services.find(FORWARD_RULE_FLOWS);
    const rules = chatForwardRules(service, forward, events, Date.now, {
      flows: flowPort,
      async member(workspace, user) {
        if (!readMembership || !roles) return false;
        const current = await readMembership(() => roles(workspace, [user]));
        return Boolean(current?.has(user) && current.get(user) !== "guest");
      },
    }, privateInbox.consentSince);
    const deliveries = forwardRuleDeliveries(service, forward, provider, () => services.find(CHAT_TARGETS), events, Date.now,
      notifications && roles && readMembership ? {
        notify: notifications.notify.bind(notifications),
        roles: (workspace, users) => readMembership(() => roles(workspace, users)),
      } : undefined, flowPort, services.find(TASKS));
    onRecallBridged = deliveries.revisedNow;
    const flowMessage = flowMessages({ chat: service, handover: deliveries, activeFlow: async (workspace, file) => flowPort()?.active(workspace, file), isOn: async workspace => {
      const off = await configuration.value<string[]>("workspace.servicesOff", { organization: workspace }) ?? [];
      return !off.includes("chat") && !off.includes("automation");
    }, registry: services.find(CAPABILITIES), documents: services.find(DOCUMENTS), authorization: services.find(AUTHORIZATION), forward, targets: () => services.find(CHAT_TARGETS) });
    services.provide(CHAT_FORWARD_DISPATCH, {
      allowFlow: flowMessage.allowFlow,
      resolve: (context, target, review) => review.rule ? deliveries.resolve(context, target, review) : forward.resolveDispatch(context, target, review),
      finished: deliveries.finished,
    });
    events?.subscribe({ name: "chat.forwardRules", types: ["chat.message.created", "chat.forwardrule.message", "chat.forwardrule.changed", "chat.forwardrule.progressed", "chat.conversation.changed", "chat.member.added", "chat.member.changed", "chat.member.removed"],
      async select(workspace, type, page) {
        // Rule edits and progress must still wake the delivery handler.
        if (type !== "chat.message.created") return () => true;
        if (!prefetch) {
          const hasRule = byRoom(async room => (await repository.forwardingRules(workspace, room, "", 1)).length > 0);
          return event => {
            const conversation = conversationOf(event);
            return conversation ? hasRule(conversation) : false;
          };
        }
        const sources = new Set(await repository.forwardingSources(workspace, conversationsOf(page)));
        return event => sources.has(conversationOf(event) ?? "");
      },
      async handle(event) {
        if (!await isOn(event.workspace)) return;
        const { conversation, rule } = event.data as { conversation: string; rule?: string };
        await deliveries.changed(event.workspace, conversation, rule);
      },
    });
    events?.subscribe({ name: "chat.pairedRevisions", types: ["chat.message.edited", "chat.message.removed"],
      async handle(event) {
        const { conversation, message } = event.data as { conversation: string; message: string };
        if (await isOn(event.workspace)) await deliveries.revised(event.workspace, conversation, message);
      },
    });
    events?.subscribe({ name: "chat.forwardFlowState", types: ["automation.flow.enabled", "automation.flow.disabled"],
      wants: event => Boolean(event.subject?.startsWith("chat-rule-")),
      async handle(event) {
        if (!await isOn(event.workspace)) return;
        if (event.type === "automation.flow.disabled") await rules.disabled(event.workspace, event.subject!, event.actorid);
        else if (event.actorkind === "person") await rules.enabled(event.workspace, event.subject!, (event.data as { revision: number }).revision, event.actorid);
      },
    });
    events?.subscribe({ name: "chat.forwardFlowCompleted", types: ["automation.run.completed", "automation.run.failed", "automation.run.cancelled"],
      async handle(event) {
        const { flow, id } = event.data as { flow: string; id: string };
        if (await isOn(event.workspace)) await deliveries.flowEnded(event.workspace, flow, id);
      },
    });
    events?.subscribe({ name: "chat.forwardFlowTargetEnded", types: ["workspace.task.completed", "workspace.task.failed", "workspace.task.cancelled"],
      wants: event => (event.data as { kind: string }).kind === "identity.platform.target.send" && /^[a-f0-9]{64}$/.test(event.correlationid),
      async handle(event) {
        const source = await events.get(event.correlationid);
        if (source?.module !== "chat" || source.workspace !== event.workspace || source.type !== "chat.forwardrule.message" || !await isOn(event.workspace)) return;
        await deliveries.flowEnded(source.workspace, (source.data as { flow: string }).flow, source.id);
      },
    });
    const calls = rtc && chatCalls({ chat: service, repository, calls: rtc, guestsAllowed: settings.guestsAllowed, events });
    // Audience safety (AX2): who is present in a conversation, and whether one of them reads a message.
    services.provide(SPACE_MEMORY_POLICY, spacePlaceMemoryPolicy({
      chat: service, repository, settings, delegations: () => services.find(AGENT_DELEGATIONS),
    }));
    const audiences = services.find(AUDIENCES);
    if (audiences) {
      const mine = chatAudience(service, repository, services.find(MEMBERSHIPS));
      audiences.register(mine.source);
      audiences.registerReader(mine.reader);
    }
    // Where the content index is installed, messages are a source of it (KG1); without it nothing changes.
    services.find(PASSAGE_SOURCES)?.register(MESSAGE, chatPassages(service, repository, provider, services.find(CAPABILITIES),
      workspace => isOn(workspace, { fresh: true }), () => Date.parse(time.now())));
    // The provider's stream and retention are the worker's work: a server that runs the API alone leaves them to it.
    const closeSearch = replicas?.serving ? serveChatSearch(replicas, repository, config.data, config.workerInterval) : undefined;
    const working = config.worker !== "off";
    const consumer = startConsumer({ repository, provider, events, documents: services.find(DOCUMENTS), roles: service.rolesOf, historyOffExpiryHours: settings.historyOffExpiryHours,
      mentionDelay: async (workspace) => await services.find(MENTION_DELAY)?.seconds(workspace) ?? 0, run: working, log });

    // Someone who leaves the organization leaves its conversations; a suspended member's sessions end (CHAT-005).
    events?.subscribe({
      name: "chat.membership", types: ["organization.member.changed", "organization.member.departed"],
      async handle(event) {
        const data = event.data as { userId: string; removed?: boolean; state?: string; role?: string };
        const left = data.removed || event.type === "organization.member.departed";
        if (left) await service.forget(event.workspace, data.userId, "membership");
        else {
          if (data.role === "guest") await service.forget(event.workspace, data.userId, "guest");
          if (data.state === "suspended") await provider.revoke(event.workspace, data.userId);
        }
        // The agents they appointed to spaces stop acting there (AGH-004).
        if (left || data.role === "guest" || data.state === "suspended") await spaceAgent.appointerLeft(event.workspace, data.userId, event.id);
      },
    });
    let retention: NodeJS.Timeout | undefined;
    let backfill: NodeJS.Timeout | undefined;
    let expirySweep: NodeJS.Timeout | undefined;
    let sweepingExpiry = false;
    if (working) {
      retention = setInterval(() => {
        void repository.workspaces().then(async (workspaces) => {
          for (const workspace of workspaces) {
            await service.retain(workspace).catch(log);
            const { spaceDays, messageExpiryDays } = await settings.retention(workspace).catch(() => ({ spaceDays: 0, messageExpiryDays: 0 }));
            const positiveDays = [spaceDays, messageExpiryDays].filter((days) => days > 0);
            const effectiveSpaceDays = positiveDays.length ? Math.min(...positiveDays) : 0;
            const before = effectiveSpaceDays > 0 ? Date.parse(time.now()) - effectiveSpaceDays * 24 * 60 * 60 * 1000 : undefined;
            await services.find(PLACE_MEMORY)?.purge(workspace, "space", undefined, before).catch(log);
          }
        }).catch(log);
      }, RETENTION_MS);
      retention.unref();
      let backfilling = false;
      backfill = setInterval(() => {
        if (backfilling) return;
        backfilling = true;
        void repository.workspaces().then(async (workspaces) => {
          for (const workspace of workspaces) {
            if (!await isOn(workspace).catch(() => false)) continue;
            await service.backfillClassifications(workspace, 100).catch(log);
          }
        }).catch(log).finally(() => { backfilling = false; });
      }, BACKFILL_MS);
      backfill.unref();
      expirySweep = setInterval(() => {
        if (sweepingExpiry) return;
        sweepingExpiry = true;
        void repository.workspaces().then(async (workspaces) => {
          for (const workspace of workspaces) {
            await service.expireDue(workspace, 200).catch(log);
          }
        }).catch(log).finally(() => { sweepingExpiry = false; });
      }, EXPIRY_SWEEP_MS);
      expirySweep.unref();
    }
    // Organization data export (Takeout; BP18, ADP-050): exports Chat conversations, memberships and messages.
    services.find(DATA_EXPORTERS)?.register({
      id: "chat",
      name: "Chat",
      description: "Chat spaces, group conversations, direct messages, memberships and message history.",
      moduleId: "chat",
      async export(request, writer) {
        const isPersonal = request.scope === "personal";
        const userFilter = request.users ? new Set(request.users) : undefined;
        const conversations = [];
        let after: string | undefined;
        for (;;) {
          if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
          const page = await repository.allConversations(request.workspace, 500, after);
          conversations.push(...page);
          if (page.length < 500) break;
          after = page[page.length - 1].id;
        }
        const exportNow = Date.parse(time.now());
        const exportedConversations = [];
        const exportedMessages = [];
        for (const conv of conversations) {
          if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
          if (isPersonal && conv.deletedAt !== undefined) continue;
          // Routine exports exclude ephemeral conversations unless an active legal hold covers them (CHAT-161, CHAT-162).
          if (conv.kind === "ephemeral") {
            if (isPersonal) continue;
            const retentionPort = services.find(RETENTION_PORT);
            if (!retentionPort) continue;
            const members = await repository.members(request.workspace, conv.id);
            const participantIds = members.map((entry) => entry.user);
            if (userFilter && !participantIds.some((userId) => userFilter.has(userId))) continue;
            const asOf = Date.parse(time.now());
            const exportCtx = systemContext(request.workspace);
            let convExported = false;
            let position = 0;
            for (;;) {
              if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
              const batch = await repository.messagesAfter(request.workspace, position, 200, conv.id);
              if (batch.length === 0) break;
              position = batch[batch.length - 1].position;
              const heldMessages = [];
              for (const msg of batch) {
                if (msg.notice) continue;
                const decision = await retentionPort.canDeleteByPolicy(exportCtx, {
                  app: "chat",
                  resourceId: msg.id,
                  containerId: conv.id,
                  userIds: [...new Set([msg.sender, ...participantIds])],
                  createdAt: msg.sentAt,
                  asOf,
                });
                if (!decision.allowed && decision.blockedBy === "hold") heldMessages.push(msg);
              }
              if (heldMessages.length > 0) {
                if (!convExported) {
                  convExported = true;
                  exportedConversations.push({
                    id: conv.id, kind: conv.kind, name: conv.name,
                    allowsGuests: conv.allowsGuests, discoverable: conv.discoverable,
                    createdBy: conv.createdBy, createdAt: conv.createdAt, lastActivityAt: conv.lastActivityAt,
                    members: members.map((entry) => ({
                      user: entry.user, role: entry.role, state: entry.state, addedAt: entry.addedAt,
                    })),
                  });
                }
                const eventIds = conv.room ? heldMessages.map((entry) => entry.editEvent ?? entry.eventId).filter((id) => !id.startsWith("notice:")) : [];
                const contents = conv.room && eventIds.length > 0
                  ? await provider.read(request.workspace, conv.room, eventIds).catch(() => new Map())
                  : new Map();
                for (const msg of heldMessages) {
                  const event = contents.get(msg.editEvent ?? msg.eventId);
                  const text = event && "message" in event ? event.message.text : undefined;
                  exportedMessages.push({
                    id: msg.id, conversation: conv.id, position: msg.position,
                    sender: msg.sender, sentAt: msg.sentAt,
                    ...(msg.removedAt !== undefined ? { removedAt: msg.removedAt, removedBy: msg.removedBy } : {}),
                    ...(text !== undefined ? { text } : {}),
                  });
                }
              }
              if (batch.length < 200) break;
            }
            continue;
          }
          const members = await repository.members(request.workspace, conv.id);
          let minPosition = 0;
          if (isPersonal) {
            const activeCallerMembers = members.filter((entry) => entry.state === "active" && Boolean(userFilter?.has(entry.user)));
            if (activeCallerMembers.length === 0) continue;
            minPosition = Math.max(0, ...activeCallerMembers.map((entry) => readableFloor(entry)));
          } else if (userFilter && !members.some((entry) => userFilter.has(entry.user))) {
            continue;
          }
          exportedConversations.push({
            id: conv.id, kind: conv.kind, name: conv.name,
            ...(conv.description ? { description: conv.description } : {}),
            ...(conv.department ? { department: conv.department } : {}),
            allowsGuests: conv.allowsGuests, discoverable: conv.discoverable,
            createdBy: conv.createdBy, createdAt: conv.createdAt, lastActivityAt: conv.lastActivityAt,
            members: members.map((entry) => ({
              user: entry.user, role: entry.role, state: entry.state, addedAt: entry.addedAt,
            })),
          });
          let position = minPosition > 0 ? minPosition - 1 : 0;
          for (;;) {
            if (request.signal?.aborted) throw new WorkspaceError("conflict", "Export was cancelled.");
            const batch = await repository.messagesAfter(request.workspace, position, 200, conv.id);
            if (batch.length === 0) break;
            position = batch[batch.length - 1].position;
            const visibleBatch = isPersonal ? batch.filter((entry) => entry.position >= minPosition && !isMessageExpired(entry, exportNow)) : batch;
            const live = visibleBatch.filter((entry) => !entry.removedAt);
            const eventIds = conv.room ? live.map((entry) => entry.editEvent ?? entry.eventId).filter((id) => !id.startsWith("notice:")) : [];
            const contents = conv.room && eventIds.length > 0
              ? await provider.read(request.workspace, conv.room, eventIds).catch(() => new Map())
              : new Map();
            const reactions = live.length > 0 ? await repository.reactions(request.workspace, live.map((entry) => entry.id)) : [];
            const reactionsByMessage = new Map<string, { user: string; emoji: string; at: number }[]>();
            for (const reaction of reactions) {
              const list = reactionsByMessage.get(reaction.message) ?? [];
              list.push({ user: reaction.user, emoji: reaction.emoji, at: reaction.at });
              reactionsByMessage.set(reaction.message, list);
            }
            for (const msg of visibleBatch) {
              const event = msg.removedAt ? undefined : contents.get(msg.editEvent ?? msg.eventId);
              const text = event && "message" in event ? event.message.text : undefined;
              exportedMessages.push({
                id: msg.id, conversation: conv.id, position: msg.position,
                ...(msg.thread ? { thread: msg.thread } : {}),
                sender: msg.sender, sentAt: msg.sentAt,
                ...(msg.editedAt !== undefined ? { editedAt: msg.editedAt } : {}),
                ...(msg.removedAt !== undefined ? { removedAt: msg.removedAt, removedBy: msg.removedBy } : {}),
                ...(text !== undefined ? { text } : {}),
                ...(msg.mentions.length ? { mentions: msg.mentions } : {}),
                ...(msg.files.length ? { files: msg.files } : {}),
                ...(reactionsByMessage.has(msg.id) ? { reactions: reactionsByMessage.get(msg.id) } : {}),
              });
            }
            if (batch.length < 200) break;
          }
        }
        writer.addJson("conversations.json", { workspace: request.workspace, count: exportedConversations.length, conversations: exportedConversations });
        writer.addJson("messages.json", { workspace: request.workspace, count: exportedMessages.length, messages: exportedMessages });
      },
    });
    return {
      capabilities: [...chatCapabilities(service, { search, recipients, forward, rules, settings, provider, repository, agents: spaceAgent, configuration, events, memberships, linkPreviews: linkPreviewService, ...(calls ? { calls } : {}) }), ...flowMessage.capabilities, announcements.grant as Capability,
        ...[...spaceAgent.capabilities, ...answers.capabilities].map((capability) => ({ ...capability, availability: chatAvailability(settings) }) as Capability),
        ...[false, true].map(sourcesOnly => ({ ...spaceQuestions(service, repository, () => services.find(ORGANIZATION_GOALS), () => services.find(SHARED_FILE_ANSWERS), sourcesOnly), availability: chatAvailability(settings) }) as Capability),
        { ...spaceAgentHome(service, services.find(SERVICE_ACCOUNTS), () => services.find(ORGANIZATION_GOALS)), availability: chatAvailability(settings) },
        // A space agent's summaries (CA5) and conversation+attached-file summary (BP33): permission-checked via Drive.
        catchUp({ chat: service, repository, agents: spaceAgent, models: () => services.find(MODELS), documents: services.find(DOCUMENTS), editorSnapshots: () => services.find(EDITOR_SNAPSHOTS), ...(blobs && { openFile: (key: string) => blobs.read(key) }), served: chatAvailability(settings) }).capability as Capability,
        conversationSummary({ chat: service, models: () => services.find(MODELS), documents: services.find(DOCUMENTS), editorSnapshots: () => services.find(EDITOR_SNAPSHOTS), ...(blobs && { openFile: (key: string) => blobs.read(key) }), served: chatAvailability(settings) }).capability as Capability,
        ...summaries.capabilities(chatAvailability(settings)) as Capability[], decisions.capability(chatAvailability(settings)) as Capability,
        ...spaceTodos.capabilities(chatAvailability(settings)) as Capability[],
        ...meetings.capabilities(chatAvailability(settings)) as Capability[],
        ...management.capabilities(chatAvailability(settings)) as Capability[],
        ...polls.capabilities(chatAvailability(settings)) as Capability[],
        ...surveys.capabilities(chatAvailability(settings)) as Capability[],
        ...standups.capabilities(chatAvailability(settings)) as Capability[],
        approvalCardCapability],
      status: () => ({ ready: true }),
      async close() {
        if (retention) clearInterval(retention);
        if (backfill) clearInterval(backfill);
        if (expirySweep) clearInterval(expirySweep);
        // A transcript being written is finished before the provider's sessions go.
        await service.settled();
        await consumer.stop();
        await closeSearch?.();
        await provider.close();
      },
    };
  },
};

export { systemContext };
