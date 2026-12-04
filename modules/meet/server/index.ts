import { WorkspaceError } from "@open-workspace/core/errors";
import { CALL_RESOURCE } from "@open-workspace/core/call";
import { PRESENTATION_DEFAULTS, presentationEvents } from "@open-workspace/core/call-presentation";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { EventDefinition } from "@open-workspace/core/event";
import { AGENT_DELEGATIONS, HOST_ACTS } from "@open-workspace/server-core/agent-delegations";
import { AUDIENCES } from "@open-workspace/server-core/audiences";
import { AUTHORIZATION, type Placement } from "@open-workspace/server-core/authorization";
import { CALL_PRESENTATIONS, PRESENTATION_COLLAB } from "@open-workspace/server-core/call-presentations";
import { APPOINTMENT_MEETINGS, CALL_ATTENDANCE, CALL_SCHEDULES, CALLS } from "@open-workspace/server-core/calls";
import { CONFIGURATION, placesOf } from "@open-workspace/server-core/config/service";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";
import { DOCUMENTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { MEMBERSHIPS } from "@open-workspace/server-core/memberships";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TIME } from "@open-workspace/server-core/time";
import { meetCapabilities } from "./capabilities.ts";
import { captionCapabilities } from "./captions.ts";
import { CALL_AGENTS } from "@open-workspace/server-core/call-agents";
import { MODELS } from "@open-workspace/server-core/models";
import { createPresentationService } from "./presentation.ts";
import { MEET_REPOSITORY, meetingAccess, type MeetingAccess } from "./repository.ts";
import { createMeetService, MEETING_ORIGIN } from "./service.ts";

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
  { ...organization, key: "meet.presentationThrottleMs", type: "integer", default: PRESENTATION_DEFAULTS.throttleMs, minimum: 50, maximum: 5000, label: "Presentation view throttle (ms)",
    description: "Minimum interval in milliseconds between presenter view operations of the same type sent to followers (default 200 ms, matching Univer's SAME_OPERATION_SHARE_INTERVAL)." },
];

const events: EventDefinition[] = [
  { type: "meet.meeting.created", version: 1, description: "A meeting was made, with its code.", resource: "meet.meeting",
    data: { type: "object", properties: { meeting: { type: "string" }, code: { type: "string" } }, required: ["meeting"] } },
  { type: "meet.meeting.changed", version: 1, description: "A meeting's title, schedule, time zone, languages, access, guests or people changed.", resource: "meet.meeting",
    data: { type: "object", properties: { meeting: { type: "string" }, revision: { type: "integer" }, fields: { type: "array", items: { type: "string" } } }, required: ["meeting"] } },
  { type: "meet.message.posted", version: 1, description: "Someone wrote in the chat of a call; read it with meet.message.list.", resource: CALL_RESOURCE,
    data: { type: "object", properties: { call: { type: "string" }, message: { type: "string" } }, required: ["call", "message"] } },
  ...presentationEvents,
];

export const meet: ServerModule = {
  manifest: {
    id: "meet", version: "0.1.0", platform: PLATFORM_API,
    requires: [MEET_REPOSITORY, CALLS, CONFIGURATION], provides: [APPOINTMENT_MEETINGS, CALL_PRESENTATIONS],
    optional: [
      EVENTS, MEMBERSHIPS, AUTHORIZATION, TIME, CALL_SCHEDULES, CALL_ATTENDANCE, CALL_AGENTS, MODELS, DOCUMENTS,
      { ...PRESENTATION_COLLAB, lookup: "on-use" }, { ...AUDIENCES, lookup: "on-use" },
      { ...HOST_ACTS, lookup: "on-use" }, { ...AGENT_DELEGATIONS, lookup: "on-use" },
    ],
    configuration: settings, events,
  },
  async start(context, services) {
    const configuration = services.get(CONFIGURATION);
    const calls = services.get(CALLS);
    const repository = services.get(MEET_REPOSITORY);
    // Who reads a meeting, for the live channel: the people it names. Anyone else has only its code.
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
    const service = createMeetService({
      repository, calls, attendance: services.find(CALL_ATTENDANCE), events: services.find(EVENTS), memberships: services.find(MEMBERSHIPS), time: services.find(TIME),
      async defaults(workspace) {
        return {
          access: await configuration.value<MeetingAccess>("meet.defaultAccess", placesOf(workspace)) ?? "trusted",
          guests: await configuration.value<boolean>("meet.guests", placesOf(workspace)) ?? true,
        };
      },
    });
    services.provide(APPOINTMENT_MEETINGS, { async reserve(caller, input) {
      if (!await context.isOn(caller.workspace, { fresh: true })) throw new WorkspaceError("not_enabled", "Meet is turned off for this organization.");
      return service.appointments.reserve(caller, input);
    } });
    for (const rules of service.rules) calls.origin(rules);
    // Where recording is installed, a meeting's recording goes to its organizer and its invitees as Google Meet's does (R5).
    services.find(CALL_SCHEDULES)?.register({ type: MEETING_ORIGIN, schedule: (workspace, origin, at) => service.schedule(workspace, origin.id, at) });
    // Meet's meetings are held on calls: where the organization turned calls off, what joins one says so (RAT-01).
    const available = calls.available?.bind(calls);
    const presentation = createPresentationService({
      calls,
      documents: () => services.find(DOCUMENTS),
      collab: () => services.find(PRESENTATION_COLLAB),
      events: services.find(EVENTS),
      audiences: () => services.find(AUDIENCES),
      delegations: () => services.find(AGENT_DELEGATIONS),
      available,
      throttleMs: async (workspace) => await configuration.value<number>("meet.presentationThrottleMs", placesOf(workspace)) ?? PRESENTATION_DEFAULTS.throttleMs,
    });
    services.provide(CALL_PRESENTATIONS, presentation.port);
    const hostActs = services.find(HOST_ACTS);
    if (hostActs) presentation.registerHostActs(hostActs);
    // Captions a person reads for themselves (MA2), where calls can be heard.
    return {
      capabilities: [...meetCapabilities(service, available), ...captionCapabilities(() => services.find(CALL_AGENTS), () => services.find(MODELS)), ...presentation.capabilities],
      async close() { presentation.close(); },
    };
  },
};
