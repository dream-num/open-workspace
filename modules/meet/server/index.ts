import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { BUS } from "@open-workspace/server-core/bus";
import { WorkspaceError } from "@open-workspace/core/errors";
import { CALL_RESOURCE } from "@open-workspace/core/call";
import { AFTER_MEETING_DEFAULTS, callAfterMeetingEvents } from "@open-workspace/core/call-after-meeting";
import { AGENDA_DEFAULTS, callAgendaEvents } from "@open-workspace/core/call-agenda";
import { PRESENTATION_DEFAULTS, presentationEvents } from "@open-workspace/core/call-presentation";
import { interactionEvents } from "@open-workspace/core/call-interaction";
import { callManagementEvents } from "@open-workspace/core/call-management";
import { CALL_AGENT_DEFAULTS, CALL_ROLE_ACTS, callAgentEvents } from "@open-workspace/core/call-agent";
import { callTranslationEvents } from "@open-workspace/core/call-translation";
import { createTimeService, epochMilliseconds } from "@open-workspace/intl/time";
import { AGENT_DELEGATIONS, DELEGATION_POLICY, HOST_ACTS, type AgentDelegations, type HostActs } from "@open-workspace/server-core/agent-delegations";
import { INSIDE_AGENT_FEED } from "@open-workspace/server-core/agent-feed";
import { SKILLS } from "@open-workspace/server-core/skills";
import { AGENT_ACCOUNTS } from "@open-workspace/server-core/agents";
import { ATTENDEE_NOTES_DELIVERY, CALL_AGENDA_NOTES, CALL_AGENT_ANSWERS, CALL_AGENTS, CALL_ATTENDEE_NOTES, CALL_MEETING_INFO, CALL_OPEN_QUESTIONS, CALL_VOICE_SESSIONS, type CallVoiceSessions } from "@open-workspace/server-core/call-agents";
import { MEETING_MINUTES_SOURCE, MEETING_TODOS } from "@open-workspace/server-core/call-permissions";
import { MEETING_CONVERSATION_POSTS } from "@open-workspace/server-core/chat-posts";
import { CAPABILITIES } from "@open-workspace/server-core/capabilities";
import { MEETING_SERIES_MEMORY_POLICY } from "@open-workspace/server-core/place-memory";
import { REQUESTS } from "@open-workspace/server-core/requests";
import { TEXT_TRANSLATOR } from "@open-workspace/server-core/translation";
import { AI_DISCLOSURE_PORT } from "@open-workspace/server-core/ai-disclosure";
import { PROJECT_IDENTITY_PORT } from "@open-workspace/server-core/projects";
import { REGION_POLICY } from "@open-workspace/server-core/region";
import { createMeetAfterMeeting, FOLLOWUP_CHECK_TASK, meetAfterMeetingNotificationTexts, meetAfterMeetingSettings } from "./after-meeting.ts";
import { meetAgent } from "./agent.ts";
import { meetAgenda, meetAgendaSettings } from "./agenda.ts";
import { createMeetAnswers } from "./answers.ts";
import { meetPlaceMemoryPolicy } from "./place-memory.ts";
import { translateSettings, type ConfigScope } from "@open-workspace/core/configuration";
import type { EventDefinition } from "@open-workspace/core/event";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { CALL_PRESENTATIONS, PRESENTATION_COLLAB } from "@open-workspace/server-core/call-presentations";
import { APPOINTMENT_MEETINGS, CALL_ATTENDANCE, CALL_EVENTS, CALL_SCHEDULES, CALLS, MEET_ATTENDEE_SYNC } from "@open-workspace/server-core/calls";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { NOTIFICATIONS } from "@open-workspace/server-core/notifications";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { TASKS } from "@open-workspace/server-core/tasks";
import { TIME } from "@open-workspace/server-core/time";
import { TRUSTED_DOMAINS } from "@open-workspace/server-core/trusted-domains";
import { RESOURCE_LINKS } from "@open-workspace/server-core/resource-links";
import { createMeetAssistant } from "./assistant.ts";
import { meetResourceLinkResolver, meetResourceLinks } from "./resource-links.ts";
import { meetCapabilities } from "./capabilities.ts";
import { captionCapabilities, LIVE_CAPTIONS_USE } from "./captions.ts";
import { createMeetMediaApi } from "./media-api.ts";
import { LIVE_INTERPRETATION_USE, LIVE_VOICE_USE } from "@open-workspace/server-core/call-agents";
import { MEET_AGENT_SPEECH_USE, speechCapabilities } from "./speech.ts";
import { createCallLiveTranslation, MEET_CAPTION_TRANSLATION_USE, MEET_INTERPRETATION_SPEECH_USE } from "./translation.ts";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { createInteractionService } from "./interaction.ts";
import { createPresentationService } from "./presentation.ts";
import { MEET_REPOSITORY, linkedScheduleTime, meetingAccess, type MeetingAccess, type MeetingRecord } from "./repository.ts";
import { createMeetService, MEETING_ORIGIN, newCode, type MeetingView } from "./service.ts";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";

/*
 * Meet (R2; docs/requirements-rtc-meet.md, RTC-009, RTC-012, RTC-022, RTC-026, RTC-057). Meetings with a link and
 * calls from Meet's Calls, held on the RTC module's calls: Meet decides who comes into its meetings and keeps the
 * meeting, its code and the chat of each call; RTC runs the call and its media. The interface follows Google Meet
 * (modules/meet/client).
 */

const organization = { scopes: ["organization"] as ConfigScope[], version: 1, effect: "live" as const };
const settings: ServerConfigDefinition[] = [
  { ...organization, key: "meet.defaultAccess", type: "enum", options: [...meetingAccess], default: "trusted", label: "Meeting access",
    description: "Who joins a new meeting without a host letting them in. Trusted, Google Meet's default for an organization: its members, and people invited; others ask." },
  { ...organization, key: "meet.guests", type: "boolean", default: true, narrows: true, label: "Guests in meetings",
    description: "Whether the organization's guests may ask to join its meetings. Turned off, no meeting lets them in." },
  { ...organization, key: "meet.mediaApiAccess", type: "boolean", default: true, narrows: true, label: "Programmatic access to meeting media",
    description: "Whether authorized programs may access meeting media metadata, recordings and transcripts over HTTP, MCP and CLI (still enforcing per-artifact permissions and auditing every read)." },
  { ...organization, key: "meet.presentationThrottleMs", type: "integer", default: PRESENTATION_DEFAULTS.throttleMs, minimum: 50, maximum: 5000, label: "Presentation view throttle (ms)",
    description: "Minimum interval in milliseconds between presenter view operations of the same type sent to followers (default 200 ms, matching Univer's SAME_OPERATION_SHARE_INTERVAL)." },
  { ...organization, key: "meet.present.followerRights", type: "enum", options: ["own", "view_only"], default: "own", label: "Follower rights in presentations",
    description: "Whether participants following a presented file use their own Drive rights (own, default) or are restricted to view-only for every presentation (view_only)." },
  { ...organization, key: "meet.agentHosting", type: "boolean", default: true, narrows: true, label: "Agents host meetings",
    description: "Whether a meeting's host may appoint their own Workspace Agent to host it. Turned off, nobody appoints one, and appointing is shown disabled with this reason." },
  { ...organization, key: "meet.agentAttending", type: "boolean", default: true, narrows: true, label: "Agents attend meetings for absent invitees",
    description: "Whether invited organization members may send their Workspace Agent to attend a meeting when they cannot come. Turned off, nobody sends an attending agent." },
  { ...organization, key: "meet.agentHostingMinutes", type: "integer", default: CALL_AGENT_DEFAULTS.hostingMinutes, minimum: 1, maximum: CALL_AGENT_DEFAULTS.hostingMinutes, label: "Longest hosting appointment",
    description: "How long an agent's appointment to host a call lasts at the most, in minutes. It ends with its call; 1440, a day, is Google Meet's longest meeting." },
  { ...organization, key: "meet.agentHearing", type: "boolean", default: true, narrows: true, label: "Agents hear meetings",
    description: "Whether a meeting's host may turn on room hearing for an appointed agent. Turned off, no agent hears a call." },
  { ...organization, key: "meet.agentHearingWithGuests", type: "boolean", default: true, narrows: true, label: "Agents hear meetings with guests",
    description: "Whether an appointed agent may hear a meeting while a guest is present. Allowed by default; turned off, hearing is refused with guests present and turns off if a guest joins." },
  ...meetAgendaSettings,
  ...meetAfterMeetingSettings,
];

const events: EventDefinition[] = [
  { type: "meet.meeting.created", version: 1, description: "A meeting was made, with its code.", resource: "meet.meeting",
    data: { type: "object", properties: { meeting: { type: "string" }, code: { type: "string" } }, required: ["meeting"] } },
  { type: "meet.meeting.changed", version: 1, description: "A meeting's title, schedule, time zone, languages, access, guests or people changed.", resource: "meet.meeting",
    data: { type: "object", properties: { meeting: { type: "string" }, revision: { type: "integer" }, fields: { type: "array", items: { type: "string" } } }, required: ["meeting"] } },
  { type: "meet.message.posted", version: 1, description: "Someone wrote in the chat of a call; read it with meet.message.list.", resource: CALL_RESOURCE,
    data: { type: "object", properties: { call: { type: "string" }, message: { type: "string" } }, required: ["call", "message"] } },
  { type: "meet.policy.changed", version: 1, description: "An organization's Meet policy setting changed, such as follower rights during presentations.", resource: "meet.meeting",
    data: {
      type: "object", additionalProperties: false, required: ["scope", "settings"],
      properties: {
        scope: { enum: ["organization"], description: "Whose Meet policy setting changed." },
        settings: { type: "array", items: { type: "string" }, description: "The Meet policy setting keys that changed, such as meet.present.followerRights." },
      },
    } },
  ...presentationEvents,
  // In-call interaction (MA7: polls, quick quizzes, Q&A queue, breakout rooms; reactions stay off the business bus).
  ...interactionEvents,
  // The hosting agent's appointment, hold, end and room hearing (MA1 to MA3), and agenda hosting (MA5).
  ...callAgentEvents,
  ...callAgendaEvents,
  // Per-listener live caption translation and spoken interpretation (MA11).
  ...callTranslationEvents,
  ...callAfterMeetingEvents,
  ...callManagementEvents,
];

export const meet: ServerModule = {
  manifest: {
    knowledge: { bindings: [{ type: "Meeting", resource: "meet.meeting", events: ["meet.meeting.created", "meet.meeting.changed"] }] },
    id: "meet", version: "0.1.0", platform: PLATFORM_API,
    requires: [MEET_REPOSITORY, CALLS, CONFIGURATION], provides: [APPOINTMENT_MEETINGS, CALL_PRESENTATIONS, CALL_AGENDA_NOTES, CALL_OPEN_QUESTIONS, MEETING_SERIES_MEMORY_POLICY, CALL_MEETING_INFO, CALL_ATTENDEE_NOTES, MEET_ATTENDEE_SYNC],
    optional: [
      BUS, EVENTS, MEMBERSHIPS, AUTHORIZATION, TIME, NOTIFICATIONS, TASKS, CALL_SCHEDULES, CALL_ATTENDANCE, MODELS, DOCUMENTS, AGENT_ACCOUNTS, REQUESTS, REGION_POLICY, RESOURCE_LINKS, SERVER_SKILLS,
      { ...CAPABILITIES, lookup: "on-use" }, { ...CALL_EVENTS, lookup: "on-use" }, { ...CALL_VOICE_SESSIONS, lookup: "on-use" },
      { ...CALL_AGENTS, lookup: "on-use" }, { ...CALL_AGENT_ANSWERS, lookup: "on-use" }, { ...ATTENDEE_NOTES_DELIVERY, lookup: "on-use" }, { ...TEXT_TRANSLATOR, lookup: "on-use" }, { ...PRESENTATION_COLLAB, lookup: "on-use" }, { ...AUDIENCES, lookup: "on-use" },
      { ...HOST_ACTS, lookup: "on-use" }, { ...AGENT_DELEGATIONS, lookup: "on-use" }, { ...DELEGATION_POLICY, lookup: "on-use" }, { ...INSIDE_AGENT_FEED, lookup: "on-use" }, { ...SKILLS, lookup: "on-use" },
      { ...MEETING_MINUTES_SOURCE, lookup: "on-use" }, { ...MEETING_TODOS, lookup: "on-use" }, { ...MEETING_CONVERSATION_POSTS, lookup: "on-use" },
      { ...TRUSTED_DOMAINS, lookup: "on-use" },
      { ...AI_DISCLOSURE_PORT, lookup: "on-use" },
      { ...PROJECT_IDENTITY_PORT, lookup: "on-use" },
    ],
    configuration: translateSettings(settings, { "zh-CN": settingsZhCN }), events,
    resourceLinks: [meetResourceLinks],
    resourceRoles: [
      {
        resourceKind: "meet.meeting",
        label: "Meeting",
        roles: [
          { role: "host", coreRole: "manager", description: "Starts, moderates, admits guests, configures access, and ends the meeting." },
          { role: "participant", coreRole: "editor", description: "Joins the meeting, shares audio/video/screen, and posts in meeting chat." },
          { role: "viewer", coreRole: "viewer", description: "Views meeting details without hosting controls." },
        ],
      },
      {
        resourceKind: "meet.session",
        label: "Meeting session",
        roles: [
          { role: "host", coreRole: "manager", description: "Moderates the live session and controls recording and admission." },
          { role: "participant", coreRole: "editor", description: "Participates in the live session and meeting chat." },
        ],
      },
      {
        resourceKind: "meet.preference",
        label: "Meet preference",
        roles: [{ role: "owner", coreRole: "manager" }],
      },
    ],
    models: [
      {
        id: LIVE_VOICE_USE, kind: "speech", priority: "interactive", needs: ["live-voice"],
        label: "Meeting voice Q&A", sends: ["recordings", "messages"],
        description: "Answer a public spoken question with a native audio model.",
      },
      {
        id: LIVE_INTERPRETATION_USE, kind: "speech", priority: "interactive", needs: ["live-interpretation"],
        label: "Direct speech translation", sends: ["recordings"],
        description: "Translate a spoken turn into private audio for listeners.",
      },
      {
        id: MEET_AGENT_SPEECH_USE, kind: "speech", priority: "interactive", label: "Meeting host agent voice",
        sends: ["typed", "messages", "documents"],
        description: "Synthesize speech for a meeting's hosting agent so everyone in the call hears it.",
      },
      {
        id: MEET_CAPTION_TRANSLATION_USE, kind: "translation", priority: "interactive", label: "Meeting caption translation",
        sends: ["messages", "recordings"],
        description: "Translate the text of live captions into the languages requested by meeting participants.",
      },
      {
        id: MEET_INTERPRETATION_SPEECH_USE, kind: "speech", priority: "interactive", label: "Meeting spoken interpretation",
        sends: ["typed", "messages", "recordings"],
        description: "Synthesize translated meeting captions as private spoken interpretation audio for listeners who turned it on.",
      },
    ],
    aiFeatures: translateFeatures([
      {
        id: LIVE_VOICE_USE, name: "Meeting voice Q&A",
        description: "Send an addressed public microphone turn to the selected model for an audio answer after the host introduction. Keep the regular meeting agent voice configured for fallback.",
        uses: [LIVE_VOICE_USE], runs: "asked", meter: "meetingHost",
      },
      {
        id: LIVE_INTERPRETATION_USE, name: "Direct speech translation",
        description: "When the host agent is listening, send a speaker’s audio to the chosen model for private interpretation. Keep translated captions and spoken interpretation enabled for fallback.",
        uses: [LIVE_INTERPRETATION_USE], runs: "asked", setupRequires: [MEET_INTERPRETATION_SPEECH_USE],
      },
      {
        id: "meet.agentSpeech", name: "Meeting host agent voice",
        description: "Synthesizes the hosting agent's spoken replies into the call using the chosen speech model.",
        uses: [MEET_AGENT_SPEECH_USE], runs: "asked", meter: "meetingHost",
      },
      {
        id: MEET_CAPTION_TRANSLATION_USE, name: "Meeting caption translation",
        description: "Sends caption text to the chosen translator when a participant requests translated captions or spoken interpretation. Live captions need a separate speech recognition model.",
        uses: [MEET_CAPTION_TRANSLATION_USE], runs: "asked", proposed: true, setupRequires: [LIVE_CAPTIONS_USE],
      },
      {
        id: MEET_INTERPRETATION_SPEECH_USE, name: "Meeting spoken interpretation",
        description: "Synthesizes translated meeting captions as private spoken audio for participants who enable spoken interpretation.",
        uses: [MEET_INTERPRETATION_SPEECH_USE], runs: "asked", proposed: true,
        setupRequires: [LIVE_CAPTIONS_USE, MEET_CAPTION_TRANSLATION_USE],
      },
    ], { "zh-CN": featuresZhCN }),
    attentionKinds: [
      {
        id: "meet.call.incoming",
        defaultLevel: "P0",
        decision: true,
        defaultActions: ["notifications.attention.act"],
        p0Criteria: "Active incoming call or ringing meeting invitation requiring immediate answer or decline.",
        description: "A live incoming call or meeting invitation ringing for the caller.",
      },
      {
        id: "meet.notes.ready",
        defaultLevel: "P2",
        decision: false,
        p0Criteria: "Never P0; informational notice when meeting notes or attendee summaries are ready.",
        description: "Meeting notes or attendee summaries are ready to review.",
      },
    ],
  },
  async start(context, services) {
    const configuration = services.get(CONFIGURATION);
    const calls = services.get(CALLS);
    const repository = services.get(MEET_REPOSITORY);
    services.find(SERVER_SKILLS)?.add("meet", new URL("../skills/", import.meta.url));
    const meetPolicyKeys = new Set<string>([
      "meet.present.followerRights",
      "meet.defaultAccess",
      "meet.guests",
      "meet.mediaApiAccess",
      "meet.presentationThrottleMs",
      "meet.agentHosting",
      "meet.agentAttending",
      "meet.agentHostingMinutes",
      "meet.agentHearing",
      "meet.agentHearingWithGuests",
    ]);
    configuration.onChange("meet", async (scope, at, changes, _reader, ctx) => {
      const changedKeys = changes.map(({ key }) => key).filter((key) => meetPolicyKeys.has(key));
      const workspace = ctx?.workspace ?? at.organization;
      if (!changedKeys.length || !workspace || scope !== "organization") return;
      const teller: ExecutionContext = ctx ?? { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: randomUUID() };
      await services.find(EVENTS)?.publish(teller, "meet.policy.changed", { scope: "organization", settings: changedKeys }, { subject: `organization:${workspace}` });
    });
    const region = services.find(REGION_POLICY);
    region?.declareProviders("meet", async () => [{
      id: "meet.sessions",
      name: "Meet schedules and session metadata store",
      kind: "database",
      region: region.homeRegion?.() ?? "local-primary",
      stores: true,
      processes: true,
      private: true,
    }]);
    // Who reads a meeting, for the live channel: the people it names. Anyone else has only its code.
    services.find(AUTHORIZATION)?.register({
      type: "meet.session",
      async resolve(workspace, ids, context) {
        const placements = new Map<string, Placement>();
        if (context.workspace !== workspace) return placements;
        for (const id of ids) {
          const participant = await calls.participant(context, id);
          if (participant?.admission !== "admitted" && participant?.admission !== "left") continue;
          const call = await calls.get(context, id);
          if (call) placements.set(id, { owner: call.createdBy, parents: [], boundary: { id, role: "viewer" } });
        }
        return placements;
      },
    });
    services.find(AUTHORIZATION)?.register({
      type: "meet.meeting",
      async resolve(workspace, ids, context) {
        const placements = new Map<string, Placement>();
        for (const id of ids) {
          const meeting = await repository.meeting(workspace, id);
          const user = context.actor.id;
          if (meeting && (meeting.host === user || meeting.cohosts.includes(user) || meeting.invitees.includes(user))) {
            placements.set(id, { owner: meeting.host, parents: [], boundary: { id, role: "viewer" } });
          }
        }
        return placements;
      },
    });
    let answersService: ReturnType<typeof createMeetAnswers> | undefined;
    let agentService: ReturnType<typeof meetAgent> | undefined;
    const notifications = services.find(NOTIFICATIONS);
    notifications?.catalog("meet", {
      "en-US": {
        "meet.notify.agentMuted": "{agent} muted your microphone ({reason}). You can unmute yourself at any time.",
        "meet.notify.agentMutedDefault": "{agent} muted your microphone. You can unmute yourself at any time.",
        "meet.notify.waitingGuest": "{name} is waiting to join the meeting. Review {agent}'s request to admit them.",
      },
      "zh-CN": {
        "meet.notify.agentMuted": "{agent} 已将你的麦克风静音（{reason}）。你可以随时自行取消静音。",
        "meet.notify.agentMutedDefault": "{agent} 已将你的麦克风静音。你可以随时自行取消静音。",
        "meet.notify.waitingGuest": "{name} 正在等候室等待加入会议。请审批 {agent} 的准入请求。",
      },
    });
    const tasks = services.find(TASKS);
    const editingSchedule = new AsyncLocalStorage<MeetingRecord>();
    const scheduleTask = "meet.calendar.schedule";
    async function publishCalendar(caller: ExecutionContext, meeting: MeetingView, projectCalendar?: string) {
      const registry = services.find(CAPABILITIES);
      if (meeting.calendarEventId || !meeting.startAt || !meeting.local || !registry) return;
      const time = meeting.recurrence
        ? { kind: "zoned", timeZone: meeting.timeZone, start: meeting.local.start, end: meeting.local.end ?? meeting.local.start,
          dst: { skipped: "shiftForward", repeated: "earlier" } }
        : { kind: "instant", start: meeting.startAt, end: meeting.endAt ?? meeting.startAt };
      await registry.execute("calendar.event.create", {
        ...(projectCalendar && { calendar: projectCalendar }),
        title: meeting.title || meeting.code, time, ...(meeting.recurrence ? { recurrence: meeting.recurrence } : {}),
        attendees: [...new Set([...meeting.invitees, ...meeting.cohosts])].filter(id => id !== meeting.host.id),
        attachments: [{ type: MEETING_ORIGIN, id: meeting.id }],
      }, { ...caller, idempotencyKey: "meet.calendar:" + meeting.id });
    }
    const service = createMeetService({
      documents: () => services.find(DOCUMENTS), resourceLinks: () => services.find(RESOURCE_LINKS),
      repository, calls, attendance: services.find(CALL_ATTENDANCE), events: services.find(EVENTS), memberships: services.find(MEMBERSHIPS), time: services.find(TIME),
      trustedDomains: () => services.find(TRUSTED_DOMAINS),
      calendar: {
        available: () => Boolean(services.find(CALL_EVENTS)),
        async canSchedule(caller, projectCalendar) {
          const scope = await services.find(PROJECT_IDENTITY_PORT)?.schedules?.get(caller, projectCalendar);
          return scope?.access === "write";
        },
        async enqueue(caller, meeting, projectCalendar) {
          // Commit the retry with the room. A crash between the two modules' writes must not lose the invitation.
          return (await tasks?.enqueue(scheduleTask, { meeting, projectCalendar }, caller, { idempotencyKey: meeting, runAfter: Date.now() + 30_000 }))?.id;
        },
        async cancelRetry(id) { await tasks?.cancel(id); },
        publish: publishCalendar,
        async update(caller, event, room, change) {
          const caps = services.find(CAPABILITIES);
          if (!caps) throw new WorkspaceError("unavailable", "Calendar is unavailable.");
          const current = await caps.execute("calendar.event.get", { event }, caller) as { version: number };
          const reschedule = change.start !== undefined || change.end !== undefined || change.timeZone !== undefined || change.recurrence !== undefined;
          const clock = services.find(TIME) ?? createTimeService();
          const when = reschedule && room.start !== undefined ? {
            kind: "zoned", timeZone: room.timeZone, start: clock.toLocal(new Date(room.start).toISOString(), room.timeZone),
            end: clock.toLocal(new Date(room.end ?? room.start).toISOString(), room.timeZone), dst: { skipped: "shiftForward", repeated: "earlier" },
          } : undefined;
          await editingSchedule.run(room, () => caps.execute("calendar.event.update", { event, expectedVersion: current.version, ...(when ? { time: when } : {}),
            ...(change.recurrence !== undefined ? { recurrence: change.recurrence || null } : {}),
            ...(change.title !== undefined ? { title: room.title || room.code } : {}),
            ...(change.invitees || change.cohosts ? { attendees: [...new Set([...room.invitees, ...room.cohosts])] } : {}),
          }, { ...caller, idempotencyKey: undefined }));
        },
      },
      onMessagePosted: (caller, callId, message) => {
        answersService?.onMessagePosted(caller, callId, message);
        void agentService?.onMessagePosted(caller, callId, message);
      },
      canLinkConversation: async (caller, conversation, thread) => {
        const port = services.find(MEETING_CONVERSATION_POSTS);
        return port ? port.canLink(caller, conversation, thread) : false;
      },
      async defaults(workspace) {
        return {
          access: await configuration.value<MeetingAccess>("meet.defaultAccess", placesOf(workspace)) ?? "trusted",
          guests: await configuration.value<boolean>("meet.guests", placesOf(workspace)) ?? true,
          attendingAgents: await configuration.value<boolean>("meet.agentAttending", placesOf(workspace)) ?? true,
        };
      },
    });
    services.find(RESOURCE_LINKS)?.register(meetResourceLinkResolver({
      repository,
      calls,
      memberships: services.find(MEMBERSHIPS),
      trustedDomains: () => services.find(TRUSTED_DOMAINS),
      async defaults(workspace) {
        return {
          access: await configuration.value<MeetingAccess>("meet.defaultAccess", placesOf(workspace)) ?? "trusted",
          guests: await configuration.value<boolean>("meet.guests", placesOf(workspace)) ?? true,
        };
      },
    }));
    services.provide(APPOINTMENT_MEETINGS, { async reserve(caller, input) {
      if (!await context.isOn(caller.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Meet is turned off for this organization.");
      return service.appointments.reserve(caller, input);
    } });
    for (const rules of service.rules) calls.origin(rules);
    // Where recording is installed, a meeting's recording goes to its organizer and its invitees as Google Meet's does (R5).
    services.find(CALL_SCHEDULES)?.register({ type: MEETING_ORIGIN, schedule: (workspace, origin, at) => service.schedule(workspace, origin.id, at) });
    // Meet's meetings are held on calls: where the organization turned calls off, what joins one says so (RAT-01).
    const available = calls.available?.bind(calls);
    // The agent that hosts a meeting (MA1). The delegations and host-acts registry may start after Meet: they are bound
    // when first found, registering the hosting role's acts, how a call's appointment ends by its place, and that Meet
    // wants to hear of every end.
    let bound: AgentDelegations | undefined, offeredTo: HostActs | undefined, unheard: (() => void) | undefined;
    const callOf = (input: Readonly<Record<string, unknown>>) => typeof input.call === "string" && input.call ? { type: "rtc.call" as const, id: input.call } : undefined;
    const whenHost: Record<string, string> = {
      "meet.agent.say": "Speak into the call while hosting it.",
      "rtc.participant.restrict": "Mute or restrict a participant's microphone or camera during the call.",
      "rtc.hand.lower": "Lower a participant's raised hand after calling on them.",
      "meet.message.post": "Post an in-call message to the meeting's chat.",
      "meet.agenda.update": "Update the meeting's agenda, propose items, or extend an item's time when the host asks.",
      "meet.agenda.advance": "Open the agenda, advance to the next agenda item, or move to closing.",
      "meet.agenda.park": "Park an off-topic point on the agenda with who raised it so it goes to the minutes.",
      "meet.agenda.decide": "Record, correct, or confirm a decision or action item (keeping unnamed owners/dates open) and state it aloud.",
      "meet.hand.next": "Call on the next participant strictly in raised-hand order and lower their hand.",
      "meet.openquestion.add": "Note an unanswered public question as open for the meeting's minutes.",
      "rtc.participant.admit": "Admit someone from the waiting room according to the host's admission rule.",
      "rtc.participant.remove": "Remove a disruptive participant from the call.",
      "rtc.call.end": "End the call for everyone when the meeting concludes.",
      "rtc.call.update": "Lock or unlock the meeting or adjust who may publish audio, video or screens.",
      "recording.recording.start": "Start recording the call when asked.",
      "recording.recording.stop": "Stop a recording of the call.",
      "meet.attendance.set": "Turn attendance tracking on or off during the call according to the host's rule.",
      "meet.attendance.get": "Read the call's attendance tracking state and report.",
      "meet.meeting.update": "Never: only a person changes a meeting's settings.",
      "meet.agent.appoint": "Never: an agent never appoints an agent.",
      "meet.agent.update": "Never: only the appointer changes an appointment.",
      "meet.agent.resume": "Never: only the appointer lifts a hold.",
      "meet.agent.instruct": "Never: only the host in person sends hosting instructions.",
      "meet.listening.set": "Never: only the host turns hearing on or off.",
      "meet.attendee.agent.set": "Never: only an invited member in person configures their attending agent.",
      "meet.call.answer.agent": "Never: only the invited member in person sends their attending agent to answer an incoming call.",
    };
    const delegations = () => {
      const acts = services.find(HOST_ACTS);
      if (acts && acts !== offeredTo) {
        offeredTo = acts;
        for (const act of CALL_ROLE_ACTS.host) {
          // Presentation host acts (including meet.present.start's audience guard) are registered by presentation.registerHostActs.
          if (act.capability.startsWith("meet.present.")) continue;
          try {
            acts.register({
              ...act, role: "host", placeOf: callOf,
              ...(act.capability === "rtc.participant.admit" ? { guard: agent.admitGuard } : {}),
              when: whenHost[act.capability] ?? "Never: only a person does this.",
            });
          }
          catch (error) { context.app.log.error(error, `Registering host act ${act.capability} failed`); }
        }
        for (const act of CALL_ROLE_ACTS.attendee) {
          try { acts.register({ ...act, role: "attendee", placeOf: callOf, when: "Speak the attending agent's brief update when explicitly given the floor (AGH-025)." }); }
          catch (error) { context.app.log.error(error, `Registering attendee act ${act.capability} failed`); }
        }
        presentation.registerHostActs(acts);
        interaction.registerHostActs(acts);
      }
      const found = services.find(AGENT_DELEGATIONS);
      if (found && found !== bound) {
        bound = found;
        found.register(agent.rules);
        unheard?.();
        unheard = found.onEnd((delegation) => {
          void agent.finished(delegation).catch((error) => context.app.log.error(error, "Making an agent leave whose appointment ended failed"));
          presentation.onDelegationEnded(delegation);
        });
      }
      return found;
    };
    const presentation = createPresentationService({
      calls, bus: services.find(BUS),
      documents: () => services.find(DOCUMENTS),
      authorization: () => services.find(AUTHORIZATION),
      collab: () => services.find(PRESENTATION_COLLAB),
      events: services.find(EVENTS),
      audiences: () => services.find(AUDIENCES),
      agents: () => services.find(CALL_AGENTS),
      models: () => services.find(MODELS),
      capabilities: () => services.find(CAPABILITIES),
      callAnswers: () => services.find(CALL_AGENT_ANSWERS),
      memberships: services.find(MEMBERSHIPS),
      inForce: (workspace, call) => agent.activeAppointment(workspace, call),
      onUse: () => { delegations(); },
      available,
      throttleMs: async (workspace) => await configuration.value<number>("meet.presentationThrottleMs", placesOf(workspace)) ?? PRESENTATION_DEFAULTS.throttleMs,
      followerRights: async (workspace) => await configuration.value<"own" | "view_only">("meet.present.followerRights", placesOf(workspace)) ?? "own",
      callTitle: async (workspace, callId) => {
        const origin = await calls.originOf?.(workspace, callId);
        if (origin?.type === MEETING_ORIGIN) {
          const meeting = await repository.meeting(workspace, origin.id);
          return meeting?.title?.trim() || meeting?.code;
        }
        return undefined;
      },
    });
    services.provide(CALL_PRESENTATIONS, presentation.port);
    const interaction = createInteractionService({
      repository,
      calls,
      events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS),
      agents: () => services.find(CALL_AGENTS),
      inForce: (workspace, call) => agent.activeAppointment(workspace, call),
      onUse: () => { delegations(); },
      available,
      log: (error, message) => context.app.log.error(error, message),
    });
    calls.origin(interaction.breakoutRules);
    notifications?.catalog("meet", meetAfterMeetingNotificationTexts);
    const timeService = services.find(TIME);
    const afterMeeting = createMeetAfterMeeting({
      repository,
      calls,
      events: services.find(EVENTS),
      memberships: services.find(MEMBERSHIPS),
      notifications,
      tasks,
      time: timeService,
      accounts: () => services.find(AGENT_ACCOUNTS),
      feed: () => services.find(INSIDE_AGENT_FEED),
      minutesSource: () => services.find(MEETING_MINUTES_SOURCE),
      meetingTodos: () => services.find(MEETING_TODOS),
      conversationPosts: () => services.find(MEETING_CONVERSATION_POSTS),
      documents: () => services.find(DOCUMENTS),
      delegations,
      capabilities: () => services.find(CAPABILITIES),
      isOn: (workspace) => context.isOn(workspace, { fresh: true }),
      log: (error, message) => context.app.log.error(error, message),
      async settings(workspace) {
        const places = placesOf(workspace);
        return {
          followUpDays: await configuration.value<number>("meet.actionFollowUpDays", places) ?? AFTER_MEETING_DEFAULTS.followUpDays,
          reminderLeadHours: await configuration.value<number>("meet.actionReminderLeadHours", places) ?? AFTER_MEETING_DEFAULTS.reminderLeadHours,
        };
      },
    });
    services.provide(CALL_MEETING_INFO, afterMeeting.meetingInfoPort);
    tasks?.defineQueue({ name: "meet.followups", concurrency: 4, timeoutMs: 30_000, maxWaiting: 50_000, maxWaitingPerOrganization: 10_000, organizationShare: 2 });
    tasks?.define({ kind: scheduleTask, queue: "meet.followups", maxAttempts: 6, description: "File the scheduled meeting in its organizer’s calendar.",
      async run({ meeting, projectCalendar }: { meeting: string; projectCalendar?: string }, { context: caller }) {
        await publishCalendar(caller, await service.get(caller, { meeting }), projectCalendar);
      } });
    tasks?.define({
      kind: FOLLOWUP_CHECK_TASK,
      queue: "meet.followups",
      description: "Checks a tracked meeting action item against the workspace clock to send a pre-due reminder, notify the host if overdue, or end follow-up.",
      maxAttempts: 4,
      run: (input: { workspace: string; meeting?: string; followupId?: string }) =>
        afterMeeting.evaluateFollowups(input.workspace, { ...(input.meeting ? { meeting: input.meeting } : {}), ...(input.followupId ? { followupId: input.followupId } : {}) }),
    });
    const eventBus = services.find(EVENTS);
    eventBus?.subscribe({
      name: "meet.calendar.admission",
      types: ["meet.meeting.changed"],
      wants: event => (event.data as { fields?: string[] }).fields?.includes("schedule") === true,
      async handle(event) {
        const { meeting } = event.data as { meeting: string };
        await calls.revisit({ workspace: event.workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: event.id }, { type: MEETING_ORIGIN, id: meeting });
      },
    });
    eventBus?.subscribe({
      name: "meet.afterMeeting.minutesReady",
      types: ["minutes.summary.ready"],
      wants: (event) => event.module === "minutes" && Boolean((event.data as { summary?: string }).summary),
      async handle(event) {
        const summary = (event.data as { summary?: string }).summary;
        if (summary) await afterMeeting.handleMinutesReady(event.workspace, summary);
      },
    });
    eventBus?.subscribe({
      name: "meet.afterMeeting.todos",
      types: ["todos.item.completed", "todos.item.dismissed", "todos.item.deleted", "todos.item.confirmed", "todos.item.changed"],
      wants: async (event) => {
        const item = (event.data as { item?: string }).item;
        if (!item) return false;
        return Boolean(await repository.actionFollowupByTodo(event.workspace, item));
      },
      async handle(event) {
        await afterMeeting.onTodoChanged(event);
      },
    });
    const agent = meetAgent({
      repository, calls, events: services.find(EVENTS), agents: () => services.find(CALL_AGENTS), delegations, hostActs: () => { delegations(); return services.find(HOST_ACTS); }, accounts: () => services.find(AGENT_ACCOUNTS),
      models: () => services.find(MODELS), feed: () => services.find(INSIDE_AGENT_FEED), audiences: () => services.find(AUDIENCES), skills: () => services.find(SKILLS), memberships: services.find(MEMBERSHIPS),
      registry: () => services.find(CAPABILITIES), requests: () => services.find(REQUESTS), delegationPolicy: () => services.find(DELEGATION_POLICY), notifications,
      calendarEvents: () => services.find(CALL_EVENTS),
      notesDelivery: () => services.find(ATTENDEE_NOTES_DELIVERY),
      projectIdentity: () => services.find(PROJECT_IDENTITY_PORT),
      guestsAllowed: async (workspace) => (await configuration.value<boolean>("meet.guests", placesOf(workspace))) ?? true,
      onRevoked: (workspace, meeting, call, host, reason) => afterMeeting.markRevoked(workspace, meeting, call, host, reason),
      onAppointed: (workspace, call) => afterMeeting.clearRevoked(workspace, call),
      log: (error, message) => context.app.log.error(error, message),
      async policy(workspace) {
        return {
          hosting: await configuration.value<boolean>("meet.agentHosting", placesOf(workspace)) ?? true,
          attending: await configuration.value<boolean>("meet.agentAttending", placesOf(workspace)) ?? true,
          minutes: await configuration.value<number>("meet.agentHostingMinutes", placesOf(workspace)) ?? CALL_AGENT_DEFAULTS.hostingMinutes,
          hearing: await configuration.value<boolean>("meet.agentHearing", placesOf(workspace)) ?? true,
          hearingWithGuests: await configuration.value<boolean>("meet.agentHearingWithGuests", placesOf(workspace)) ?? true,
        };
      },
    });
    agentService = agent;
    services.provide(CALL_ATTENDEE_NOTES, agent.attendeeNotesPort);
    services.provide(MEET_ATTENDEE_SYNC, {
      ...agent.attendeeSyncPort,
      async splitSchedule(caller, id, previousEvent, nextEvent) {
        const room = await repository.meeting(caller.workspace, id);
        if (!room || room.calendarSchedule?.event !== previousEvent || room.calendarSchedule.cancelled) return;
        // A split has its own guest list, access policy and cancellation lifecycle. Past calls keep the original room.
        const next: MeetingRecord = { ...room, id: randomUUID(), code: newCode(), revision: 1,
          createdAt: timeService ? epochMilliseconds(timeService.now()) : Date.now(), calendarSchedule: { event: nextEvent } };
        while (!await repository.insertMeeting(next)) { next.id = randomUUID(); next.code = newCode(); }
        return next.id;
      },
      // Called inside Calendar's transaction after its normal permission and optimistic version checks.
      async applySchedule(caller, id, schedule) {
        const projected = await repository.projectSchedule(caller.workspace, id, room => {
          if (room.calendarSchedule?.cancelled) return;
          if (room.calendarSchedule && room.calendarSchedule.event !== schedule.event) return;
          if (!room.calendarSchedule && (caller.actor.id !== room.host || schedule.organizer !== room.host || schedule.cancelled)) return;
          const editing = editingSchedule.getStore();
          const pending = editing?.id === room.id && editing.workspace === room.workspace ? editing : undefined;
          if (pending && pending.revision !== room.revision + 1) {
            throw new WorkspaceError("conflict", "The meeting changed while you were editing its schedule. Reload it and try again.");
          }
          const revision = room.calendarSchedule ? room.revision + 1 : room.revision;
          return { ...(pending ?? room), title: schedule.title, ...linkedScheduleTime(schedule.series.time, room.timeZone, timeService),
            cohosts: (pending ?? room).cohosts.filter(person => schedule.attendees.includes(person)),
            recurrence: schedule.series.recurrence, invitees: schedule.attendees.filter(person => person !== room.host),
            calendarSchedule: { event: schedule.event, series: schedule.series, ...(schedule.cancelled ? { cancelled: true } : {}) }, revision };
        });
        if (!projected) return;
        await services.find(EVENTS)?.publish(caller, "meet.meeting.changed", { meeting: id, revision: projected.revision, fields: ["schedule"] }, { subject: id });
      },
    });
    const agenda = meetAgenda({
      repository, calls, events: services.find(EVENTS), memberships: services.find(MEMBERSHIPS),
      calendarEvents: () => services.find(CALL_EVENTS),
      agents: () => services.find(CALL_AGENTS),
      audiences: () => services.find(AUDIENCES),
      capabilities: () => services.find(CAPABILITIES),
      inForce: (workspace, call) => agent.activeAppointment(workspace, call),
      followupStatuses: (workspace, meetingId) => afterMeeting.followupStatusesForMeeting(workspace, meetingId),
      now: timeService ? () => epochMilliseconds(timeService.now()) : Date.now,
      log: (error, message) => context.app.log.error(error, message),
      async settings(workspace) {
        const places = placesOf(workspace);
        return {
          warningPercent: await configuration.value<number>("meet.agendaWarningPercent", places) ?? AGENDA_DEFAULTS.warningPercent,
          closingMinutes: await configuration.value<number>("meet.agendaClosingMinutes", places) ?? AGENDA_DEFAULTS.closingMinutes,
          offTopicSeconds: await configuration.value<number>("meet.agendaOffTopicSeconds", places) ?? AGENDA_DEFAULTS.offTopicSeconds,
        };
      },
    });
    services.provide(CALL_AGENDA_NOTES, agenda.notes);
    let promptedTo: CallVoiceSessions | undefined;
    const registerPrompt = () => {
      const sessions = services.find(CALL_VOICE_SESSIONS);
      if (sessions && sessions !== promptedTo) {
        promptedTo = sessions;
        try { sessions.prompt(agenda.promptSource); }
        catch (error) { context.app.log.error(error, "Registering meet.agenda prompt source failed"); }
      }
    };
    delegations();
    registerPrompt();
    services.provide(MEETING_SERIES_MEMORY_POLICY, meetPlaceMemoryPolicy({
      repository, calls, delegations, callAgents: () => services.find(CALL_AGENTS),
    }));
    services.find(MODELS)?.registerSetupCheck?.(MEET_CAPTION_TRANSLATION_USE, async (caller) => {
      if (!await context.isOn(caller.workspace)) return { state: "not_enabled", reason: "Meet is turned off for this organization." };
      if (!services.find(TEXT_TRANSLATOR)) return { state: "not_configured", reason: "Meeting captions need the Translation module." };
      return { state: "ready" };
    });
    const liveTranslation = createCallLiveTranslation({
      repository,
      calls,
      agents: () => services.find(CALL_AGENTS),
      translator: () => services.find(TEXT_TRANSLATOR),
      models: () => services.find(MODELS),
      events: services.find(EVENTS),
      available,
    });
    services.find(CALL_VOICE_SESSIONS)?.translator?.(liveTranslation.hook);
    let speech: ReturnType<typeof speechCapabilities> | undefined;
    const unlisten = services.find(EVENTS)?.listen((event) => {
      delegations();
      registerPrompt();
      agent.observe(event);
      if (event.type === "rtc.participant.hand" && typeof event.subject === "string") {
        agenda.wake(event.workspace, event.subject);
      }
      if (event.type === "rtc.call.ended" && typeof event.subject === "string") {
        liveTranslation.forgetCall(event.workspace, event.subject);
        speech?.forgetCall(event.workspace, event.subject);
      }
    });
    const unrestrict = calls.onRestrict?.((notice) => {
      void agent.recordPrivateRestriction(notice).catch((error) => context.app.log.error(error, "Recording private restriction notice failed"));
    });
    // Captions a person reads for themselves (MA2), live translation (MA11), speech by the hosting agent (MA3), and grounded Q&A with Sources panel (MA6).
    speech = speechCapabilities({
      agents: () => services.find(CALL_AGENTS),
      models: () => services.find(MODELS),
      audiences: () => services.find(AUDIENCES),
      delegations: () => services.find(AGENT_DELEGATIONS),
      disclosure: () => services.find(AI_DISCLOSURE_PORT),
      inForce: (workspace, call) => agent.activeAppointment(workspace, call),
      attendeeUpdate: (workspace, call, person) => agent.attendeeNotesPort.preparedUpdate(workspace, call, person),
      onAttendeeSpoke: (workspace, call, person, spokenText) => agent.attendeeNotesPort.markSpokeUpdate(workspace, call, person, spokenText),
      recordAnswer: (caller, record) => answersService!.recordPublicAnswer(caller, record),
    });
    answersService = createMeetAnswers({
      repository, calls,
      agents: () => services.find(CALL_AGENTS),
      audiences: () => services.find(AUDIENCES),
      callAnswers: () => services.find(CALL_AGENT_ANSWERS),
      documents: () => services.find(DOCUMENTS),
      memberships: services.find(MEMBERSHIPS),
      events: services.find(EVENTS),
      inForce: (workspace, call) => agent.activeAppointment(workspace, call),
      capabilities: () => services.find(CAPABILITIES),
      log: (error, message) => context.app.log.error(error, message),
    });
    services.provide(CALL_OPEN_QUESTIONS, answersService.openQuestionsPort);
    const mediaApi = createMeetMediaApi({
      repository,
      calls,
      capabilities: () => services.find(CAPABILITIES),
      mediaApiAllowed: async (workspace) => (await configuration.value<boolean>("meet.mediaApiAccess", placesOf(workspace))) ?? true,
    });
    const assistant = createMeetAssistant({
      repository,
      calls,
      agents: () => services.find(CALL_AGENTS),
      audiences: () => services.find(AUDIENCES),
      documents: () => services.find(DOCUMENTS),
      events: services.find(EVENTS),
      inForce: (workspace, call) => agent.activeAppointment(workspace, call),
      delegatePublicAsk: (ctx, input, signal) => answersService!.ask(ctx, { call: input.call, question: input.question, replyIn: "message", ...(input.files ? { files: input.files } : {}) }, signal),
      now: timeService ? () => epochMilliseconds(timeService.now()) : Date.now,
    });
    return {
      capabilities: [
        ...meetCapabilities(service, available),
        ...mediaApi.capabilities,
        ...assistant.capabilities,
        ...captionCapabilities(
          () => services.find(CALL_AGENTS),
          () => services.find(MODELS),
          async (ctx, callId, list, signal) => (await liveTranslation.enrichForCaller(ctx, callId, list, undefined, signal)).captions,
        ),
        ...liveTranslation.capabilities,
        ...agent.capabilities,
        ...speech.capabilities,
        ...presentation.capabilities,
        ...agenda.capabilities,
        ...answersService.capabilities,
        ...interaction.capabilities,
        ...afterMeeting.capabilities,
      ],
      async close() { unlisten?.(); unrestrict?.(); unheard?.(); presentation.close(); interaction.close(); liveTranslation.close(); },
    };
  },
};
