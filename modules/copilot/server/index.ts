import { CAPABILITY_ID } from "@open-workspace/core/capability";
import { isWorkspaceError } from "@open-workspace/core/errors";
import { translateSettings } from "@open-workspace/core/configuration";
import { SPACE_AGENT_RUNS } from "@open-workspace/server-core/space-agents";
import { SPACE_MEETING_PLANNER } from "@open-workspace/server-core/space-meetings";
import { spaceAgentRuns } from "./space-agent-runs.ts";
import { spaceMeetingPlanner } from "./space-meetings.ts";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { copilotRunStarted, copilotSessionRemoved, runEventsRoute, COPILOT_RUNS, COPILOT_FEATURE, COPILOT_SPEECH_USE, COPILOT_VOICE_USE } from "@open-workspace/copilot-contracts";
import { agentRuleKeys, AUTONOMOUS_USE, TRIAGE_USE, WAKE_MINUTES_SETTING, WAKE_SCHEDULE_SETTING } from "@open-workspace/copilot-contracts";
import { AGENT_RUNS, PERSONAL_TASK_RULES, PERSONAL_TODO_AGENT } from "@open-workspace/server-core/agent-runs";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { AUDIENCE_ANSWERS } from "@open-workspace/server-core/knowledge";
import { AGENT_ACCOUNTS, FLOW_AGENTS } from "@open-workspace/server-core/agents";
import { DELEGATION_POLICY, HOST_ACTS } from "@open-workspace/server-core/agent-delegations";
import { ATTENDEE_NOTES_DELIVERY, CALL_AGENT_ANSWERS, CALL_ATTENDEE_NOTES, CALL_MEETING_INFO, CALL_VOICE_SESSIONS } from "@open-workspace/server-core/call-agents";
import { MEETING_SERIES_MEMORY_POLICY, PLACE_MEMORY, SPACE_MEMORY_POLICY } from "@open-workspace/server-core/place-memory";
import { AUDIT_LOG } from "@open-workspace/server-core/audit";
import { AUTHORIZATION } from "@open-workspace/server-core/authorization";
import { ARTIFACT_PERMISSIONS, MEETING_MINUTES_SOURCE } from "@open-workspace/server-core/call-permissions";
import { CAPABILITIES, contextFor } from "@open-workspace/server-core/capabilities";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import { SECRETS } from "@open-workspace/server-core/config/secrets";
import { DATA_NODES_PORT, FILE_LABELS } from "@open-workspace/server-core/data-sync";
import { OUTSIDE_CONNECTIONS_PORT } from "@open-workspace/server-core/outside-connections";
import { DECISION_AGENT_REVIEW_PORT, DECISION_RIGHTS_PORT, DECISION_SOURCE_PORT } from "@open-workspace/server-core/decisions";
import { PROCESS_CONTEXT_PORT } from "@open-workspace/server-core/process-standards";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { DIRECTORY } from "@open-workspace/server-core/directory";
import { EVENTS } from "@open-workspace/server-core/events";
import { ADMIN_PRIVILEGES } from "@open-workspace/server-core/admin-roles";
import { EMERGENCY_STOP_PORT } from "@open-workspace/server-core/aiops";
import { IDENTITY } from "@open-workspace/server-core/identity";
import { LEARNING_CAPTURE, LEARNING_GOVERNANCE } from "@open-workspace/server-core/learning";
import { PENDING_CHANGES_PORT, PENDING_CHANGES_REPOSITORY, PENDING_CHANGE_WORKTREE_PORT } from "@open-workspace/server-core/pending-changes";
import { pendingChangeEvents } from "@open-workspace/core/pending-changes";
import { aiFeedbackEvents } from "@open-workspace/core/ai-feedback";
import { AI_FEEDBACK_PORT } from "@open-workspace/server-core/ai-feedback";
import { CALENDAR_OOO_PORT } from "@open-workspace/server-core/approvals";
import { BITEMPORAL_KNOWLEDGE_PORT } from "@open-workspace/server-core/knowledge";
import { MINIMUM_GROUP_SIZE } from "@open-workspace/server-core/privacy";
import { LOCALIZATION } from "@open-workspace/server-core/localization";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { TRUSTED_DOMAINS } from "@open-workspace/server-core/trusted-domains";
import type { BusinessCalendarRules } from "@open-workspace/intl/business";
import { createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { SETUP } from "@open-workspace/server-core/setup";
import { SKILLS } from "@open-workspace/server-core/skills";
import { agentStep, finishAgentSetup } from "./setup.ts";
import { registerFaceImages } from "./face-image.ts";
import { agentCapabilities, agentEvents } from "./agent-capabilities.ts";
import { mailHistory } from "./mail-history.ts";
import { PERSONAL_REPORT_CHAT } from "@open-workspace/server-core/chat-posts";
import { dailyReportCapabilities } from "./daily-report.ts";
import { scheduledActionCapabilities } from "./scheduled-actions.ts";
import { scheduledActionEvents } from "@open-workspace/copilot-contracts";
import { secretaryRoutines } from "./secretary.ts";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";
import { sharedMeetingMinutes } from "./shared-minutes.ts";
import { absentMeetingRecaps, meetingRecapSettings } from "./meeting-recaps.ts";
import { meetingPreparation, meetingPrepSettings } from "./meeting-prep.ts";
import { meetingDistribution } from "./meeting-distribution.ts";
import { CALL_EXITS } from "@open-workspace/server-core/call-exits";
import { CALLS } from "@open-workspace/server-core/calls";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { RETENTION_PORT } from "@open-workspace/server-core/retention";
import { prepareUploadFolder, sweepTempUploadFolders } from "./attachments.ts";
import { voiceFiles } from "./voice-messages.ts";
import { copilotCapabilities, recordedMessageCapabilities } from "./capabilities.ts";
import { createPolicy, policySettings } from "./policy.ts";
import { createAgents } from "./workspace-agent.ts";
import { createReadAloud, readAloudSetting } from "./speech.ts";
import { createContexts } from "./context.ts";
import { POLICY, createProfiles, profileSettings } from "./profile.ts";
import { piProvider } from "./providers/pi.ts";
import { createMentionRuns } from "./mention-runs.ts";
import { CHAT_USE, createRuns } from "./runs.ts";
import { COPILOT_REPOSITORY } from "./repository.ts";
import { notificationTexts } from "./notification-texts.ts";
import { AGENT_RESOURCE, workCapabilities, workEvents } from "./work-capabilities.ts";
import { agentFeed } from "./feed.ts";
import { INSIDE_AGENT_FEED } from "@open-workspace/server-core/agent-feed";
import { createWork, validateWakeChange, workSettings } from "./work.ts";
import { skillCapabilityList, skillEventDefinitions } from "./skill-capabilities.ts";
import { personalSkillsSetting, createSkills } from "./skills.ts";
import { approvalSetting, createFlowAgents } from "./flows.ts";
import { personalAgentSession } from "./conversation.ts";
import { CALL_HOST_USE, CALL_HOSTING_FEATURE, CALL_TURN_USE, callAgentLoop, callHostingSettings } from "./call-loop.ts";
import { createCallAnswers } from "./call-answers.ts";
import { createPlaceMemory } from "./place-memory.ts";
import { placeMemoryCapabilities, placeMemoryEvents } from "./place-memory-capabilities.ts";
import { createGems, gemEvents } from "./gems.ts";
import { createResearch, researchEvents } from "./research.ts";
import { createBriefings, briefingEvents } from "./briefing.ts";
import { copilotImageEvents, copilotImageFeatureDeclaration, copilotImageUseDeclaration, createCopilotImages } from "./images.ts";
import { createCopilotDecks } from "./decks.ts";
import { createAppsStatus } from "./apps-status.ts";
import { createPendingChangesService, pendingChangeSettings } from "./pending-changes.ts";
import { decisionRightsGuidanceCapabilities } from "./decision-rights-guidance.ts";
import { processContextCapabilities } from "./process-context.ts";
import { AI_FEEDBACK_REPOSITORY, memoryAiFeedback } from "./feedback-repository.ts";
import { createAiFeedbackService } from "./feedback.ts";

/*
 * Copilot, the workspace's own assistant beside every app (C1; docs/design/copilot.md). It takes what a person has
 * open from the apps' context providers, checks it, and runs an agent for them on pi-agent-core with every model call
 * through the models module and every tool a capability called as the person through the pipeline. Its profile,
 * agent.md, is kept by the configuration service. The panel follows a run over server-sent events; programs follow it
 * through its capabilities, and interaction adapters such as AG-UI through `COPILOT_RUNS`.
 */

const SESSION = "copilot.session";
/** The route of a run's events, with its id as a parameter (contracts: `runEventsRoute`). */
const RUN_EVENTS = runEventsRoute("RUN").replace("RUN", ":id");
const ref = { type: "object", required: ["workspace", "type", "id"], properties: { workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" } } } as const;

export const copilotEvents: EventDefinition[] = [
  {
    type: copilotRunStarted, version: 1, resource: SESSION,
    description: "A person asked Copilot something: a run of their conversation started, on the resource it names as its target when there is one. A prompt that was said, not typed, says so.",
    data: {
      type: "object", required: ["run", "session"],
      properties: {
        run: { type: "string" }, session: { type: "string" }, input: { type: "string", enum: ["voice"], description: "voice when the person said the prompt; left out for a typed one." },
        target: { ...ref, description: "What the run works on." },
        skills: { type: "array", description: "The person's skills the run was given (WA6), by id and name.", items: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } } } },
      },
    },
  },
  {
    type: "copilot.run.ended", version: 1, resource: SESSION,
    description: "A run of Copilot ended: done, failed or stopped. Read it with copilot.run.read for its answer and the calls it made.",
    data: { type: "object", required: ["run", "session", "state"], properties: { run: { type: "string" }, session: { type: "string" }, state: { type: "string", enum: ["done", "failed", "cancelled"] } } },
  },
  {
    type: copilotSessionRemoved, version: 1, resource: SESSION,
    description: "A person deleted one of their conversations with Copilot, with its turns.",
    data: { type: "object", required: ["session"], properties: { session: { type: "string" } } },
  },
  {
    type: "copilot.profile.changed", version: 1,
    description: "An assistant profile changed: a person's own agent.md, or the organization's default or policy. The data names the scope and the items, never their text.",
    data: {
      type: "object", required: ["scope", "items"],
      properties: { scope: { type: "string", enum: ["person", "organization"] }, user: { type: "string", description: "Whose profile, for a person's." }, items: { type: "array", items: { type: "string" } } },
    },
  },
];

const settings: ServerConfigDefinition[] = [
  ...profileSettings,
  // The Workspace Agent's rules at four levels (WA1, decision 0042), copilot.agentExternalActions among them as C1 had it.
  ...policySettings,
  {
    key: "copilot.maxTurns", version: 1, type: "integer", default: 10, minimum: 1, maximum: 50, scopes: ["organization"], narrows: true, effect: "live",
    label: "Model calls in one answer",
    description: "How many times Copilot may call the model while answering one prompt, each followed by the tools it asked for. 10 by default, as the OpenAI Agents SDK's max_turns; an organization may lower it.",
  },
  {
    key: "copilot.retentionDays", version: 1, type: "integer", default: 548, minimum: 1, maximum: 3650, scopes: ["organization"], effect: "live",
    label: "Keep conversations for (days)",
    description: "How long a conversation with Copilot is kept after its last turn. 548 days by default, the 18 months Google keeps Gemini Apps activity unless a person chooses otherwise.",
  },
  readAloudSetting,
  // The agent at work on its own (WA2). Each number is a published default an organization changes (AGENTS.md).
  ...workSettings,
  ...meetingPrepSettings,
  ...meetingRecapSettings,
  // The skills people write (WA6): the organization's switch for its people's own.
  personalSkillsSetting,
  // The person's own rule of which flows' approvals their agent gives for them (WA4).
  approvalSetting,
  // Hosting a call: turn pause, barge-in threshold and speaking share (MA3).
  ...callHostingSettings,
  // Unified Pending Changes (BP60 Part N): initiation defaults and high-impact deletion thresholds.
  ...pendingChangeSettings,
];

export const copilot: ServerModule = {
  manifest: {
    id: "copilot", version: "0.1.0", platform: PLATFORM_API,
    requires: [COPILOT_REPOSITORY, CAPABILITIES, MODELS, CONFIGURATION], optional: [SECRETS, ADMIN_PRIVILEGES, EMERGENCY_STOP_PORT, LEARNING_CAPTURE, { ...LEARNING_GOVERNANCE, lookup: "on-use" }, PENDING_CHANGES_REPOSITORY, { ...PENDING_CHANGE_WORKTREE_PORT, lookup: "on-use" }, AI_FEEDBACK_REPOSITORY, { ...CALENDAR_OOO_PORT, lookup: "on-use" }, { ...BITEMPORAL_KNOWLEDGE_PORT, lookup: "on-use" }, { ...MINIMUM_GROUP_SIZE, lookup: "on-use" }, { ...TRUSTED_DOMAINS, lookup: "on-use" }, PERSONAL_TASK_RULES, PERSONAL_REPORT_CHAT, { ...MEETING_MINUTES_SOURCE, lookup: "on-use" }, { ...CALL_MEETING_INFO, lookup: "on-use" }, CALLS, CALL_EXITS, CALL_VOICE_SESSIONS, { ...CALL_ATTENDEE_NOTES, lookup: "on-use" }, { ...HOST_ACTS, lookup: "on-use" }, BLOB_STORAGE, { ...RETENTION_PORT, lookup: "on-use" }, AUDIT_LOG, EVENTS, DOCUMENTS, FILE_LABELS, AUTHORIZATION, MEMBERSHIPS, DIRECTORY, LOCALIZATION, IDENTITY, AGENT_ACCOUNTS, TASKS, NOTIFICATIONS, TIME, SERVER_SKILLS, REQUESTS, SETUP, AUDIENCES, { ...AUDIENCE_ANSWERS, lookup: "on-use" }, MEETING_SERIES_MEMORY_POLICY, SPACE_MEMORY_POLICY, REGION_POLICY, { ...DATA_NODES_PORT, lookup: "on-use" }, { ...OUTSIDE_CONNECTIONS_PORT, lookup: "on-use" }, { ...DECISION_SOURCE_PORT, lookup: "on-use" }, { ...DECISION_RIGHTS_PORT, lookup: "on-use" }, { ...DECISION_AGENT_REVIEW_PORT, lookup: "on-use" }, { ...PROCESS_CONTEXT_PORT, lookup: "on-use" }], provides: [COPILOT_RUNS, AGENT_RUNS, PERSONAL_TODO_AGENT, FLOW_AGENTS, SKILLS, INSIDE_AGENT_FEED, SPACE_AGENT_RUNS, SPACE_MEETING_PLANNER, DELEGATION_POLICY, CALL_AGENT_ANSWERS, ATTENDEE_NOTES_DELIVERY, PLACE_MEMORY, PENDING_CHANGES_PORT, AI_FEEDBACK_PORT],
    setup: [agentStep], configuration: translateSettings(settings, { "zh-CN": settingsZhCN }), events: [...copilotEvents, ...agentEvents, ...workEvents, ...skillEventDefinitions, ...placeMemoryEvents, ...gemEvents, ...researchEvents, ...briefingEvents, ...copilotImageEvents, ...scheduledActionEvents, ...pendingChangeEvents, ...aiFeedbackEvents],
    privileges: [
      {
        id: "copilot.agents.manage",
        name: "Workspace agents administration",
        description: "Inspects organization Workspace Agents, finishes agent setup, reviews prompt-injection flags, and governs Copilot settings.",
        acts: ["read", "edit"],
        resourceKinds: ["copilot.agent", "admin.setup", "copilot.injection_flag"],
        settingPrefixes: ["copilot."],
        departmentScopable: false,
      },
      {
        id: "copilot.skills.manage",
        name: "Organization skills catalog",
        description: "Publishes and unpublishes organization-wide agent skills.",
        acts: ["publish", "unpublish"],
        resourceKinds: ["copilot.skill"],
        departmentScopable: false,
      },
    ],
    resourceRoles: [
      { resourceKind: "copilot.agent", label: "Workspace Agent", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "copilot.profile", label: "Assistant profile", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "copilot.policy", label: "Agent policy", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "copilot.context", label: "Copilot context", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
      { resourceKind: "copilot.memory", label: "Agent memory", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "copilot.session", label: "Copilot session", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      { resourceKind: "copilot.run", label: "Copilot run", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
      { resourceKind: "copilot.activity", label: "Agent activity", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }] },
      { resourceKind: "copilot.skill", label: "Assistant skill", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "editor", coreRole: "editor" }, { role: "manager", coreRole: "manager" }] },
      {
        resourceKind: "copilot.pending_change",
        label: "Agent pending change",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Inspect pending agent changes and diffs waiting for review." },
          { role: "editor", coreRole: "editor", description: "Approve, reject, or apply pending agent changes." },
          { role: "manager", coreRole: "manager", description: "Govern organization pending-change thresholds and audit pending-change activity." },
        ],
      },
      {
        resourceKind: "copilot.injection_flag",
        label: "Prompt-injection flag",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Inspect prompt-injection flags raised during agent runs." },
          { role: "manager", coreRole: "manager", description: "Review and resolve prompt-injection flags across the organization." },
        ],
      },
      {
        resourceKind: "copilot.feedback",
        label: "AI output feedback",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "View own submitted AI feedback or aggregate organization feedback metrics." },
          { role: "editor", coreRole: "editor", description: "Submit or delete own AI output feedback and preferences." },
          { role: "manager", coreRole: "manager", description: "Curate feedback evaluation candidates and review aggregate organization feedback stats." },
        ],
      },
      {
        resourceKind: "copilot.feedback_request",
        label: "AI feedback request",
        roles: [
          { role: "viewer", coreRole: "viewer", description: "Receive or inspect targeted Level 3 AI feedback requests." },
          { role: "manager", coreRole: "manager", description: "Create and stop time-boxed Level 3 AI feedback requests." },
        ],
      },
    ],
    attentionKinds: [
      {
        id: "copilot.pending_change",
        defaultLevel: "P1",
        decision: true,
        defaultActions: ["copilot.pendingchange.confirm", "copilot.pendingchange.requestchanges", "copilot.pendingchange.discard", "copilot.pendingchange.undo"],
        p0Criteria: "Never P0 from outside content; only P0 if explicitly escalated for urgent internal action.",
        description: "A pending document worktree or external action proposed by the Workspace Agent awaiting confirmation.",
      },
      {
        id: "copilot.proposal",
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["workspace.request.decide"],
        p0Criteria: "Never P0 by default; only P0 when attached to an urgent same-day deadline.",
        description: "A proactive proposal from the person's Workspace Agent such as turning repeated work into a flow.",
      },
      {
        id: "copilot.worktree.stale",
        defaultLevel: "P2",
        decision: true,
        defaultActions: ["copilot.pendingchange.confirm", "copilot.pendingchange.discard", "office.worktree.merge", "office.worktree.discard"],
        p0Criteria: "Never P0; periodic staleness reminder before expiry.",
        description: "Reminder that an unconfirmed agent worktree was re-synced and is nearing expiry.",
      },
      {
        id: "copilot.agent.failure",
        defaultLevel: "P1",
        decision: false,
        p0Criteria: "Only P0 when blocking a critical scheduled operational routine.",
        description: "Notice that a background Workspace Agent routine failed or exhausted its budget.",
      },
      {
        id: "copilot.feedback.spike",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; weekly quality spike notice routed to AI learning administrators when bad feedback doubles.",
        description: "Notice that a task, skill, or knowledge source experienced a doubled bad feedback rate over the past week.",
      },
      {
        id: "copilot.feedback.resolved",
        defaultLevel: "P3",
        decision: false,
        p0Criteria: "Never P0; one-time aggregate resolution update when a promoted AI release addresses reported issues.",
        description: "One-time aggregate update informing reporters that a promoted AI release fixed issues they reported.",
      },
    ],
    models: [{
      id: CHAT_USE, kind: "chat", needs: ["tools"], priority: "interactive", label: "Copilot conversations", sends: ["typed", "documents", "messages"],
      description: "Answers a person in Copilot's panel and acts for them through the workspace's capabilities, as their assistant.",
    }, {
      // The composer's microphone (V2; docs/design/voice-input.md, section 7). The models module's voice endpoint serves
      // it; this module only declares it, so that an administrator chooses its model and may turn it off.
      id: COPILOT_VOICE_USE, kind: "transcription", priority: "interactive", label: "Copilot voice input", sends: ["recordings"],
      description: "Turns what a person says into the prompt in Copilot's composer, as they speak where the model streams. The text is sent as their message; the audio is not kept.",
    }, {
      // Answers read aloud (V5; section 7 there). The models module calls the speech model; this module declares the use,
      // so that an administrator chooses its model and may turn it off, and gives it an answer's text and nothing else.
      // An answer may repeat what Copilot read for the person, so it is held to the policy as all of that.
      id: COPILOT_SPEECH_USE, kind: "speech", priority: "interactive", label: "Copilot answers read aloud", sends: ["typed", "documents", "messages"],
      description: "Reads an answer of Copilot aloud when its person asks for that. It is sent the answer's text, without the calls Copilot made or what they gave back; the audio is not kept. Without a model here, the device's own voice reads where the organization allows engines on the device.",
    }, {
      // The agent on its own (WA2, decision 0032): asked only when something new needs judgment, after rules and the
      // fast use, at batch priority so that conversations go first, within each agent's daily budget.
      id: AUTONOMOUS_USE, kind: "chat", needs: ["tools"], priority: "batch", label: "Workspace Agent on its own", sends: ["typed", "documents", "messages"],
      description: "Acts for a person as their Workspace Agent on its own, on a schedule within their working hours and when something concerns them, through the workspace's capabilities and within the agent's rules.",
    }, {
      id: TRIAGE_USE, kind: "fast", needs: ["structured-output"], priority: "batch", label: "Workspace Agent sorting what changed", sends: ["documents", "messages"],
      description: "Sorts what changed for a person since their agent last looked, and says whether any of it needs the agent to act, so that the main model is asked only when it does.",
    }, {
      id: CALL_TURN_USE, kind: "fast", needs: ["structured-output"], priority: "interactive", label: "Call hosting turn decision", sends: ["typed", "messages"],
      description: "Decides whether an unaddressed remark in a call needs the hosting agent to speak, so the main model runs only when hosting requires it.",
    }, {
      id: CALL_HOST_USE, kind: "chat", needs: ["tools"], priority: "interactive", label: "Call hosting agent", sends: ["typed", "documents", "messages"],
      description: "Runs a hosting agent's spoken turn in a live call, restricted to sources everyone in the call may read and to the host's delegated acts.",
    }, copilotImageUseDeclaration],
    // What an administrator turns on (decision 0054). The person's own `copilot.readAloud` stays theirs: it says whether
    // each answer is read by itself, once "Answers read aloud" is on; off, the device's voice may still read. Each
    // names the inside agent's line its calls are metered in (AGP-073): a person talking with their agent, or the
    // agent working on its own.
    aiFeatures: translateFeatures([{
      id: COPILOT_FEATURE, name: "Copilot", uses: [CHAT_USE], runs: "asked", proposed: true, meter: "conversation",
      description: "The assistant in the side panel: answers a person and acts for them, sending what they ask and what the workspace's tools give back for them.",
    }, {
      id: "copilot.dictation", name: "Voice input in Copilot", uses: [COPILOT_VOICE_USE], runs: "asked", meter: "conversation",
      description: "Turns what a person says into Copilot's prompt with a speech model; the audio goes to the model while they speak.",
    }, {
      id: "copilot.answersAloud", name: "Copilot answers read aloud", uses: [COPILOT_SPEECH_USE], runs: "asked", meter: "conversation",
      description: "Reads an answer of Copilot aloud with a speech model when its person asks, sending the answer's text.",
    }, {
      id: "copilot.agentWork", name: "Workspace Agent on its own", uses: [AUTONOMOUS_USE, TRIAGE_USE], runs: "itself", meter: "onItsOwn",
      description: "Each person's agent works on its own, on a schedule within working hours and when something concerns its person, sending what changed and what the workspace's tools give back for them.",
    }, {
      id: CALL_HOSTING_FEATURE, name: "Hosting meetings as an agent", uses: [CALL_HOST_USE, CALL_TURN_USE], runs: "itself", meter: "meetingHost",
      description: "Runs an appointed Workspace Agent in a live call so it takes turns, answers questions from shared sources and speaks through the call's voice.",
    }, copilotImageFeatureDeclaration], { "zh-CN": featuresZhCN }),
  },
  async start({ app, allow, config, isOn, now: contextNow }, services) {
    registerFaceImages(app, config.trustedProxies ?? []);
    // Its skills for agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("copilot", new URL("../skills/", import.meta.url));
    const region = services.find(REGION_POLICY);
    region?.declareProviders("copilot", async () => [{
      id: "copilot.assistant",
      name: "Copilot sessions, memories and skills store",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: true,
      private: true,
    }]);
    const repository = services.get(COPILOT_REPOSITORY);
    const registry = services.get(CAPABILITIES);
    const models = services.get(MODELS);
    const configuration = services.get(CONFIGURATION);
    const events = services.find(EVENTS);
    const authorization = services.find(AUTHORIZATION);
    const notifications = services.find(NOTIFICATIONS);
    // What a person's agent asks of them is a request (AP3): its runs wait for one, its proposals are one.
    const requests = services.find(REQUESTS);
    notifications?.catalog("copilot", notificationTexts);

    // A conversation is its person's alone: the live channel and subscriptions hear of it only for them.
    // An agent's work and its activity are its person's alone, as its events are (WA2).
    authorization?.register({
      type: AGENT_RESOURCE,
      async resolve(workspace, ids) {
        const found = new Map();
        const agents = await repository.agents(workspace);
        for (const id of ids) {
          const agent = agents.find((entry) => entry.id === id);
          if (agent) found.set(id, { owner: agent.person, parents: [] });
        }
        return found;
      },
    });
    authorization?.register({
      type: SESSION,
      async resolve(workspace, ids) {
        const found = new Map();
        for (const id of ids) {
          const session = await repository.session(workspace, id);
          if (session) found.set(id, { owner: session.user, parents: [] });
        }
        return found;
      },
    });

    configuration.onChange("copilot", async (scope, at, changes, reader, context) => {
      await validateWakeChange(scope, at, changes, reader);
      const rules = changes.map(({ key }) => key).filter((key) => agentRuleKeys.includes(key) || key === WAKE_MINUTES_SETTING || key === WAKE_SCHEDULE_SETTING);
      if (rules.length && context && events && (scope === "user" || scope === "organization" || scope === "department" || scope === "group")) {
        await events.publish(context, "copilot.policy.changed", { scope: scope === "user" ? "person" : scope, rules, ...(scope === "user" ? { user: context.actor.id } : {}) });
      }
      const items = changes.map(({ key }) => key).filter((key) => key === "copilot.profile" || key.startsWith("copilot.profile.") || key === POLICY).map((key) => key === "copilot.profile" ? "instructions" : key.replace(/^copilot\.(profile\.)?/, ""));
      if (!items.length || !context || !events || (scope !== "user" && scope !== "organization")) return;
      await events.publish(context, "copilot.profile.changed", { scope: scope === "user" ? "person" : "organization", ...(scope === "user" ? { user: context.actor.id } : {}), items });
    });

    const contexts = createContexts({
      documents: services.find(DOCUMENTS), authorization,
      async offered(capability, context) {
        if (!CAPABILITY_ID.test(capability) || capability.startsWith("copilot.")) return false;
        const entry = (await registry.catalog({ ...context, channel: "mcp" })).find((each) => each.id === capability);
        return Boolean(entry?.channels.includes("mcp") && entry.availability.state === "ready");
      },
    });
    const profiles = createProfiles(configuration);
    // Each person's Workspace Agent and its rules (WA1). The authorization service holds the agent's calls to them.
    const policy = createPolicy(configuration, (capability) => registry.definitions().find((entry) => entry.id === capability)?.effect);
    const memberships = services.find(MEMBERSHIPS);
    // The organization's rules for agents appointed to a place (AX1, AX6): whether a person's agent may be appointed
    // in a role, the most each act may do at four narrowing levels, and meeting hearing / space mode rules.
    services.provide(DELEGATION_POLICY, {
      most: (workspace, person, role, capability) => policy.delegationMost(workspace, person, role, capability),
      appointing: (workspace, person, role) => policy.appointing(workspace, person, role),
      hearing: (workspace, person) => policy.hearing(workspace, person),
      space: (workspace, person) => policy.space(workspace, person),
    });
    const agents = createAgents({ repository, configuration, policy, accounts: services.find(AGENT_ACCOUNTS), memberships, events });
    registry.registerAgentPolicy({
      async decide(context, capability) {
        // A worker has a fresh request. Read the agent's current limits before Drive rechecks them in its transaction.
        if (context.taskId && context.actor.agent) await agents.prepare(context);
        return policy.decide(context, capability);
      },
    });
    authorization?.registerAgentLimits?.({ limit: (context, module) => agents.limit(context, module) });
    // Place-scoped memory per meeting series and per space (AX3; AGH-015, AGH-016), strictly apart from personal memory.
    const placeMemory = createPlaceMemory({
      repository,
      policies: {
        meeting_series: () => services.find(MEETING_SERIES_MEMORY_POLICY),
        space: () => services.find(SPACE_MEMORY_POLICY),
      },
      audiences: () => services.find(AUDIENCES),
      events,
    });
    services.provide(PLACE_MEMORY, placeMemory.port);
    // Unified X6/X8 outside connections (V.1-V.6), Gems, research reports, daily spoken briefings, image generation/editing, deck creation and connected apps overview.
    const outsideConnections = () => services.find(OUTSIDE_CONNECTIONS_PORT);
    const fileLabels = services.find(FILE_LABELS);
    const time = services.find(TIME) ?? createTimeService();
    const feedbackClock = () => (contextNow ? contextNow() : epochMilliseconds(time.now()));
    const aiFeedback = createAiFeedbackService({
      repository: services.find(AI_FEEDBACK_REPOSITORY) ?? memoryAiFeedback(),
      copilotRepository: repository,
      models,
      learningCapture: () => services.find(LEARNING_CAPTURE),
      learningGovernance: () => services.find(LEARNING_GOVERNANCE),
      bitemporalKnowledge: () => services.find(BITEMPORAL_KNOWLEDGE_PORT),
      calendarOoo: () => services.find(CALENDAR_OOO_PORT),
      documents: services.find(DOCUMENTS),
      authorization: services.find(AUTHORIZATION),
      artifactPermissions: () => services.find(ARTIFACT_PERMISSIONS),
      memberships,
      minimumGroupSize: () => services.find(MINIMUM_GROUP_SIZE),
      adminPrivileges: services.find(ADMIN_PRIVILEGES),
      notifications,
      events,
      audit: services.find(AUDIT_LOG),
      now: feedbackClock,
    });
    services.provide(AI_FEEDBACK_PORT, aiFeedback.port);
    const gems = createGems({ repository, models, documents: services.find(DOCUMENTS), fileLabels, connectors: outsideConnections, events, aiFeedback: aiFeedback.port });
    const research = createResearch({ repository, registry, models, documents: services.find(DOCUMENTS), fileLabels, connectors: outsideConnections, events, aiFeedback: aiFeedback.port });
    const briefings = createBriefings({ repository, registry, models, connectors: outsideConnections, events, aiFeedback: aiFeedback.port });
    const copilotImages = createCopilotImages({ models, events, aiFeedback: aiFeedback.port });
    const copilotDecks = createCopilotDecks({ registry, models, connectors: outsideConnections, aiFeedback: aiFeedback.port });
    const appsStatus = createAppsStatus({ registry, models, configuration, connectors: outsideConnections });
    let runsRef: ReturnType<typeof createRuns> | undefined;
    const pendingChanges = createPendingChangesService({
      repository: services.find(PENDING_CHANGES_REPOSITORY),
      configuration,
      registry,
      requests,
      audit: services.find(AUDIT_LOG),
      events,
      notifications,
      learningCapture: services.find(LEARNING_CAPTURE),
      learningGovernance: () => services.find(LEARNING_GOVERNANCE),
      worktrees: () => services.find(PENDING_CHANGE_WORKTREE_PORT),
      trustedDomains: () => services.find(TRUSTED_DOMAINS),
      decisionSources: () => services.find(DECISION_SOURCE_PORT),
      decisionAgentReview: () => services.find(DECISION_AGENT_REVIEW_PORT),
      resolveModelSource: (workspace, correlationId) => runsRef?.modelSourceFor(workspace, correlationId),
    });
    services.provide(PENDING_CHANGES_PORT, pendingChanges.port);
    const tasks = services.find(TASKS);
    // The agent at work on its own (WA2): its wakes are tasks, its model calls held to its budget.
    const work = createWork({ repository, registry, models, configuration, agents, ensureConversationAgent: agents.ensure, tasks, events, notifications, memberships, time, emergencyStop: services.find(EMERGENCY_STOP_PORT), pendingChanges: pendingChanges.port, documents: services.find(DOCUMENTS), minutes: () => services.find(MEETING_MINUTES_SOURCE), localize: services.find(LOCALIZATION)?.resolve, ...(requests ? { requests } : {}) });
    // The skills people write (WA6): files in Drive, chosen for each run, and applied by flows through SKILLS.
    const skills = createSkills({ repository, documents: services.find(DOCUMENTS), authorization, registry, configuration, models, events, draftUse: CHAT_USE });
    services.provide(SKILLS, skills.port);
    // What only Copilot knows of a person's agent, for My agents, which identity serves and asks for when it is opened.
    // The run of an agent appointed to a Chat space (CA2): its public answer, under the appointment Chat marked.
    services.provide(SPACE_AGENT_RUNS, spaceAgentRuns({ registry, models, skills: skills.port, work }));
    // Finding meeting times and drafting agendas for a Chat space (CA6).
    services.provide(SPACE_MEETING_PLANNER, spaceMeetingPlanner({ models, use: CHAT_USE, log: (error) => app.log.error(error) }));
    services.provide(INSIDE_AGENT_FEED, agentFeed({ repository, policy, work, configuration, ...(requests ? { requests } : {}) }));
    const storage = services.find(BLOB_STORAGE);
    const recordings = storage && voiceFiles(repository, storage.area("agent-voice"));
    const runs = createRuns({
      voiceFiles: recordings,
      repository, registry, provider: piProvider(models), learningCapture: services.find(LEARNING_CAPTURE), learningGovernance: () => services.find(LEARNING_GOVERNANCE), contexts, profiles, events, memberships, delegation: services.find(IDENTITY)?.delegation, isOn, agents,
      tasks, audit: services.find(AUDIT_LOG), ...(requests ? { requests } : {}), pendingChanges: pendingChanges.port, aiFeedback: aiFeedback.port, taskModel: (context) => models.available(CHAT_USE, context),
      work, backgroundProvider: piProvider(work.budgeted), skills, serverSkills: services.find(SERVER_SKILLS), adminPrivileges: services.find(ADMIN_PRIVILEGES), time,
      // A run that answers where others hear or read it reads through the audience of its place (AX2) and that place's memory (AX3).
      audiences: () => services.find(AUDIENCES), audienceAnswers: () => services.find(AUDIENCE_ANSWERS), documents: services.find(DOCUMENTS), blobs: storage?.area("blobs"), supportsImages: (context) => models.supports ? models.supports(CHAT_USE, "images-in", context) : Promise.resolve(false), fileLabels, placeMemory: placeMemory.port, dataNodes: () => services.find(DATA_NODES_PORT), decisionSources: () => services.find(DECISION_SOURCE_PORT),
      // A business calendar and a document's own settings are other modules': read as the caller, through the catalog (G8).
      async calendar(id, version, context) {
        const found = await registry.execute("calendar.businesscalendar.get", { id, ...(version !== undefined ? { version } : {}) }, context).catch(() => undefined) as
          { id: string; name?: string; version: number; rules: BusinessCalendarRules } | undefined;
        return found && { id: found.id, version: found.version, ...(found.name ? { name: found.name } : {}), rules: found.rules };
      },
      async documentSettings(id, context) {
        const found = await registry.execute("office.document.locale.get", { id }, context).catch(() => undefined) as
          { id: string; contentLanguage: string; calculationLocale: string; calculationTimeZone: string; dateSystem: "1900" | "1904" | null; version: number } | undefined;
        return found && { id: found.id, contentLanguage: found.contentLanguage, calculationLocale: found.calculationLocale, calculationTimeZone: found.calculationTimeZone, dateSystem: found.dateSystem, version: found.version };
      },
    async settings(context) {
        const at = placesOf(context.workspace, context.actor.id);
        return {
          maxTurns: await configuration.value<number>("copilot.maxTurns", at) ?? 10,
          retentionDays: await configuration.value<number>("copilot.retentionDays", at) ?? 548,
        };
      },
    });
    runsRef = runs;
    services.provide(COPILOT_RUNS, runs);
    services.provide(AGENT_RUNS, createMentionRuns(runs, pendingChanges.port));
    // Register the hosting & attending agent live call loop with RTC's voice sessions (MA3, MA10, AX3) and grounded Q&A port (MA6).
    services.find(CALL_VOICE_SESSIONS)?.loop(callAgentLoop({
      runs, registry, models, configuration,
      documents: services.find(DOCUMENTS),
      skills: skills.port,
      work,
      voiceSessions: () => services.find(CALL_VOICE_SESSIONS),
      hostActs: () => services.find(HOST_ACTS),
      placeMemory: placeMemory.port,
      attendeeNotes: () => services.find(CALL_ATTENDEE_NOTES),
      now: () => epochMilliseconds(time.now()),
      log: (error, message) => app.log.error(error, message),
    }));
    // MA10 (AGH-193, HAT-66, HAT-67): Deliver finalized attending-agent private notes ONLY to its person's private agent chat & notifications.
    services.provide(ATTENDEE_NOTES_DELIVERY, {
      async deliver(workspace, notes) {
        const personCtx: ExecutionContext = {
          workspace,
          actor: { id: notes.person, name: notes.person, kind: "person" },
          scopes: ["read", "write"],
          channel: "automation",
          requestId: `attendee-notes-${notes.id}`,
        };
        const notice = {
          id: `attendee-notes:${notes.id}`,
          at: notes.deliveredAt ?? notes.updatedAt,
          kind: "work" as const,
          attendeeNotes: {
            id: notes.id,
            call: notes.call,
            ...(notes.meeting ? { meeting: notes.meeting } : {}),
            ...(notes.meetingTitle ? { meetingTitle: notes.meetingTitle } : {}),
            agentName: notes.agentName,
            summary: notes.summary,
            spokeUpdate: notes.spokeUpdate,
            itemCount: notes.items.length,
          },
        };
        await repository.atomically(async (store) => {
          const agent = await store.agent(workspace, notes.person);
          if (!agent) return;
          const session = personalAgentSession(notes.person);
          if (await store.notice(workspace, session, notice.id)) return;
          const previous = await store.session(workspace, session);
          await store.putSession({
            id: session, workspace, user: notes.person, title: agent.name,
            createdAt: previous?.createdAt ?? notice.at,
            updatedAt: Math.max(notice.at, previous?.updatedAt ?? 0),
          });
          await store.addNotice(workspace, session, notice);
        }).catch(() => undefined);
        await notifications?.notify(personCtx, {
          recipients: [notes.person],
          includeActor: true,
          app: "copilot",
          category: "message",
          key: `copilot.attendee-notes:${notes.id}`,
          title: { id: "copilot.notify.attendeeNotes" },
          body: { id: "copilot.notify.attendeeNotesBody", params: { text: notes.summary } },
          link: "/#/meet",
        }).catch(() => undefined);
      },
    });
    services.provide(CALL_AGENT_ANSWERS, createCallAnswers({
      models,
      audiences: () => services.find(AUDIENCES),
      audienceAnswers: () => services.find(AUDIENCE_ANSWERS),
      documents: services.find(DOCUMENTS),
      skills: skills.port,
    }));
    work.attach(runs);
    work.define();
    sharedMeetingMinutes({ work, registry, repository, events, tasks, time, localize: services.find(LOCALIZATION)?.resolve });
    absentMeetingRecaps({
      work, repository, configuration, agents, time, events, tasks, notifications, memberships,
      calls: services.find(CALLS), documents: services.find(DOCUMENTS),
      emergencyStop: services.find(EMERGENCY_STOP_PORT),
      minutes: () => services.find(MEETING_MINUTES_SOURCE),
      meetingInfo: () => services.find(CALL_MEETING_INFO),
      aiFeedback: aiFeedback.port,
    });
    const daily = dailyReportCapabilities({ registry, repository, work, policy, time, memberships, documents: services.find(DOCUMENTS), chat: () => services.find(PERSONAL_REPORT_CHAT) });
    const scheduledActions = scheduledActionCapabilities({ registry, configuration, models, policy, agents, events });
    const secretary = secretaryRoutines({ registry, repository, work, tasks, documents: services.find(DOCUMENTS), events, time, pendingChanges: pendingChanges.port });
    const distribution = meetingDistribution({ registry, repository, work, notifications, requests, memberships, minutes: () => services.find(MEETING_MINUTES_SOURCE) });
    const meetingPrep = meetingPreparation({ registry, repository, configuration, work, tasks, documents: services.find(DOCUMENTS), events, time, origin: config.url, localize: services.find(LOCALIZATION)?.resolve });
    // With flows (WA4): deciding when a flow runs, a flow's step, proposing flows, approvals by rule.
    const flows = createFlowAgents({ repository, registry, configuration, policy, agents, work, runs, models, events, pendingChanges: pendingChanges.port });
    services.provide(FLOW_AGENTS, flows.provider);
    services.provide(PERSONAL_TODO_AGENT, flows.todoAgent);
    flows.define();
    work.routine({ id: "personalTaskRules", due: async context => await services.find(PERSONAL_TASK_RULES)?.enabled(context) ?? false,
      async run(context) {
        const rules = services.find(PERSONAL_TASK_RULES);
        if (rules) await rules.run(context, await work.routineActor(context));
      } });
    events?.subscribe({ name: "copilot.personal-task-rules", types: ["todos.rules.configured", "todos.item.created", "todos.item.changed", "calendar.event.created", "calendar.event.updated"],
      async handle(event) {
        const rules = services.find(PERSONAL_TASK_RULES);
        if (!rules || event.actorkind !== "person") return;
        const ctx = (person: string): ExecutionContext => ({ workspace: event.workspace, actor: { kind: "person", id: person, name: person }, scopes: ["read", "write"], requestId: event.id, channel: "automation" });
        let people: string[] = [];
        if (event.module === "calendar") {
          const calendar = await registry.execute("calendar.event.get", { event: (event.data as { event: string }).event }, ctx(event.actorid)).catch(() => undefined) as
            { createdBy: string; calendar: string; attendees: { id: string }[]; occurrences?: { attendees: { id: string }[] }[] } | undefined;
          if (calendar) people = [calendar.createdBy, ...(calendar.calendar.startsWith("primary:") ? [calendar.calendar.slice(8)] : []),
            ...calendar.attendees.map(member => member.id), ...(calendar.occurrences ?? []).flatMap(item => item.attendees.map(member => member.id))];
        } else if (event.type === "todos.rules.configured") people = [event.actorid];
        else {
          const owner = await rules.owner(event.workspace, (event.data as { item: string }).item);
          if (owner) people = [owner];
        }
        for (const person of new Set(people)) if (await rules.enabled(ctx(person))) await work.noticeChange(ctx(person));
      } });
    // A deleted Chat space loses its shared space memory durably through the outbox (AGH-015, CHAT-071).
    events?.subscribe({
      name: "copilot.placeMemory.lifecycle",
      types: ["chat.conversation.deleted"],
      async handle(event) {
        const conversation = (event.data as { conversation?: string }).conversation;
        if (conversation) await placeMemory.port.purge(event.workspace, "space", conversation);
      },
    });
    // Register members' Workspace Agents (with visual face metadata) into the organization directory (AGV0, OFF1).
    services.find(DIRECTORY)?.registerAgents({
      module: "copilot",
      async agents(workspace, of) {
        const all = await repository.agents(workspace);
        const wanted = of ? new Set(of) : undefined;
        return all
          .filter((entry) => !wanted || wanted.has(entry.person))
          .map((entry) => ({ id: entry.id, name: entry.name, of: entry.person, face: entry.face }));
      },
    });
    // A person removed, departed, or suspended takes their agent with them at once: what it is doing stops, and what it asked lapses.
    events?.listen((event) => {
      // What a person undid in My agents is no longer among what their agent made: identity tells, Copilot never asks it.
      if (event.type === "identity.activity.undone") {
        const undone = (event.data as { resource?: { id?: string } }).resource?.id;
        if (undone && event.actorkind === "person") void work.undone(event.workspace, event.actorid, undone, Date.parse(event.time) || Date.now()).catch(() => undefined);
        return;
      }
      if (event.type === "organization.member.departed") {
        const data = event.data as { userId?: string };
        if (data.userId) {
          runs.lapse(event.workspace, data.userId);
          void work.lapseAll(event.workspace, data.userId, "Its person is no longer an active member of the organization.").catch(() => undefined);
        }
        return;
      }
      if (event.type !== "organization.member.changed") return;
      const data = event.data as { userId?: string; removed?: boolean; state?: string };
      if (data.userId && (data.removed || data.state === "suspended" || data.state === "departed")) {
        runs.lapse(event.workspace, data.userId);
        void work.lapseAll(event.workspace, data.userId, "Its person is no longer an active member of the organization.").catch(() => undefined);
      }
    });
    // Every agent has a wake planned: at the start, and every quarter of an hour for agents made since (WSA-057).
    let sweeping: NodeJS.Timeout | undefined;
    if (config.worker !== "off" && tasks) {
      void work.sweep().catch(() => undefined);
      sweeping = setInterval(() => void work.sweep().catch(() => undefined), 15 * 60_000);
      sweeping.unref?.();
    }
    // Move untouched files in "Copilot temporary files" to Drive Trash after 30 days (respecting RETENTION_PORT legal holds).
    let tempUploadSweep: NodeJS.Timeout | undefined;
    if (config.worker !== "off") {
      const runTempSweep = () => sweepTempUploadFolders({
        repository,
        documents: services.find(DOCUMENTS),
        retention: services.find(RETENTION_PORT),
        now: feedbackClock,
      }).catch(() => undefined);
      tempUploadSweep = setInterval(() => void runTempSweep(), 60 * 60 * 1000);
      tempUploadSweep.unref?.();
    }
    // Reconcile terminal queue tasks without interrupting another worker's live runs.
    if (config.worker !== "only") await runs.recover();

    // The panel follows a run as server-sent events, from the last one it had: a page that went away and comes back
    // picks it up again (COP-12). The run is the caller's or it is not found.
    app.get<{ Params: { id: string }; Querystring: { after?: string } }>(RUN_EVENTS, {
      // A run's events as they come: for a program it is reading the run, decided as copilot.run.read is (AGP-070).
      preHandler: allow("read", { capability: "copilot.run.read", input: (request) => ({ id: (request.params as { id: string }).id }) }),
      schema: {
        summary: "A run's events as they happen", tags: ["copilot"],
        params: { type: "object", required: ["id"], properties: { id: { type: "string", maxLength: 100 } } },
        querystring: { type: "object", properties: { after: { type: "string", pattern: "^[0-9]{1,9}$" } } },
      },
    }, async (request, reply) => {
      const context = contextFor(request.principal!, "http", request.id);
      try {
        await runs.read(request.params.id, context);
      } catch (error) {
        if (!isWorkspaceError(error) || error.code === "internal") throw error;
        return reply.code(error.code === "forbidden" ? 403 : 404).send(error.toBody());
      }
      const last = request.headers["last-event-id"];
      const after = Number(request.query.after ?? (typeof last === "string" && /^\d+$/.test(last) ? last : 0));
      const stop = new AbortController();
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      raw.write(": following\n\n");
      // A comment now and then keeps proxies from closing a quiet stream while the run waits.
      const alive = setInterval(() => raw.write(": still here\n\n"), 15_000);
      raw.on("close", () => stop.abort());
      try {
        for await (const event of runs.follow(request.params.id, after, context, stop.signal)) {
          raw.write(`id: ${event.seq}\ndata: ${JSON.stringify(event)}\n\n`);
        }
      } finally {
        clearInterval(alive);
        raw.end();
      }
    });

    return {
      capabilities: [...(recordings ? recordedMessageCapabilities(recordings, models, registry, runs) : []), mailHistory({ registry, models, authorization, use: CHAT_USE }), ...copilotCapabilities({ calls: services.find(CALLS), media: services.find(CALL_EXITS), runs, contexts, profiles, models, readAloud: createReadAloud({ runs, models, configuration }), prepareUpload: (context) => prepareUploadFolder({ repository, documents: services.find(DOCUMENTS), now: feedbackClock }, context) }), ...agentCapabilities({ agents, policy }), ...placeMemoryCapabilities(placeMemory), ...gems.capabilities, ...research.capabilities, ...briefings.capabilities, ...copilotImages.capabilities, ...copilotDecks, ...appsStatus, ...pendingChanges.capabilities, ...decisionRightsGuidanceCapabilities(() => services.find(DECISION_RIGHTS_PORT)), ...processContextCapabilities(() => services.find(PROCESS_CONTEXT_PORT)), ...aiFeedback.capabilities, finishAgentSetup(() => services.find(SETUP)), ...workCapabilities(work, agents), ...secretary, ...daily, ...scheduledActions, ...meetingPrep, ...distribution, ...flows.capabilities, ...skillCapabilityList(skills, models, CHAT_USE)],
      status: () => ({ provider: "pi", supports: runs.supports() }),
      close: async () => { if (sweeping) clearInterval(sweeping); if (tempUploadSweep) clearInterval(tempUploadSweep); await runs.close(); },
    };
  },
};
