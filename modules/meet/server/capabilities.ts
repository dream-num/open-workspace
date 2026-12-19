import { meetingConversationLinkSchema, meetingPostMinutesSettingsSchema } from "@open-workspace/core/call-after-meeting";
import { attendanceChange, attendanceReport, attendanceSelection, type AttendanceChange, type AttendanceSelection } from "@open-workspace/core/call-attendance";
import { recordingQualities } from "@open-workspace/core/call-artifacts";
import {
  appearanceTouchUpLevels, hostDelegateRoles, meetExternalInviteSchema, meetUserPreferencesSchema, meetingAutoCaptureSchema,
  type HostDelegateRole, type MeetUserPreferences,
} from "@open-workspace/core/call-management";
import { WorkspaceError } from "@open-workspace/core/errors";
import { attendanceCsv } from "./attendance.ts";
import { callViewSchema, clientKinds, endpointModes, joinAnswerSchema, listeningStateSchema } from "@open-workspace/core/call";
import { attendeeAgentViewSchema } from "@open-workspace/core/call-agent";
import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { instantSchema, localDateTimeSchema, localeTagSchema } from "@open-workspace/core/localization";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { JoinCall } from "@open-workspace/core/call-invitations";
import { meetingAccess } from "./repository.ts";
import type { MeetingInput, MeetService } from "./service.ts";

/*
 * What programs, flows and the page can do in Meet (section 10): make and change meetings, start and join the call a
 * meeting is held in, look up the times it was held, call people from Meet's Calls, and write in a call's chat. The
 * call itself, once joined, is the RTC module's: leaving, ending, host controls are rtc.* capabilities.
 */

const write = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] }, openWorld: false, kind: "command", execution: "inline" } as const;
const read = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, openWorld: false, kind: "query", effect: "none", idempotent: true, execution: "inline" } as const;
const device = {
  ...write, channels: ["http", "mcp", "cli"],
  leftOut: { automation: "Joining a meeting opens a device's session with audio and video, which a flow does not have; a flow makes the meeting and sends its link." },
} as const;
const text = { type: "string" } as const;
const languagesSchema = {
  type: "object", additionalProperties: false,
  description: "The languages of what is said, each its own (GLB-050): never taken from anyone's interface language or time zone. Left out: not chosen yet.",
  properties: {
    caption: { ...localeTagSchema, description: "The language captions are written in, such as en-US." },
    transcription: { ...localeTagSchema, description: "The language a transcript of the meeting is written in, such as zh-CN." },
  },
} as const;
const meetingSchema = {
  type: "object", required: ["id", "code", "link", "host", "cohosts", "invitees", "timeZone", "access", "guests", "allowAttendingAgents", "createdAt", "revision", "you"],
  properties: {
    id: { type: "string", description: "The meeting's id." }, code: { type: "string", description: "The code people join with, abc-defg-hij." },
    link: { type: "string", description: "Where the page opens it, under the workspace's address." }, title: text,
    host: { type: "object", properties: { id: text, name: text } }, cohosts: { type: "array", items: text }, invitees: { type: "array", items: text },
    start: { type: "integer", description: "The scheduled start in milliseconds since 1970, the same instant as startAt." }, end: { type: "integer" },
    timeZone: { type: "string", description: "The meeting's own IANA time zone, the organizer's when it was made: what its schedule was planned in." }, recurrence: text,
    calendarEventId: { type: "string", description: "Linked calendar event for the host and named invitees. Calendar checks who can manage it or respond." },
    startAt: { ...instantSchema, description: "The scheduled start, an instant in UTC; timeZone names the zone it was planned in." },
    endAt: { ...instantSchema, description: "The scheduled end, an instant in UTC." },
    local: {
      type: "object", description: "The scheduled start and end on the wall clock of the meeting's own time zone.",
      properties: { start: localDateTimeSchema, end: localDateTimeSchema },
    },
    occurrence: {
      type: "object", required: ["start", "local"],
      description: "The time it is held now or next: for a recurring meeting, the occurrence a join belongs to. Absent for an instant meeting, and once a series is over.",
      properties: { start: instantSchema, end: instantSchema, local: localDateTimeSchema },
    },
    languages: languagesSchema,
    files: { type: "array", items: text, description: "Drive file ids attached to the meeting; still checked per participant before use." },
    conversation: meetingConversationLinkSchema,
    postMinutes: meetingPostMinutesSettingsSchema,
    access: { enum: [...meetingAccess] }, guests: { type: "boolean" },
    allowAttendingAgents: { type: "boolean", description: "Whether invited organization members may send their personal agent to attend this meeting (AGH-190)." },
    autoCapture: meetingAutoCaptureSchema,
    externalInvitees: { type: "array", items: meetExternalInviteSchema, description: "External guest emails invited to this meeting (visible to hosts and co-hosts)." },
    attendingAgents: { type: "array", items: attendeeAgentViewSchema, description: "Invited members who configured their personal agent to attend this meeting." },
    createdAt: { type: "integer" }, revision: { type: "integer" }, you: { enum: ["host", "cohost", "invited", "none"] },
    lobby: {
      type: "object", required: ["count", "people"], description: "Other people currently present. Visible only to named workspace members on a lobby read.",
      properties: {
        count: { type: "integer", minimum: 0 },
        people: { type: "array", maxItems: 3, items: { type: "object", required: ["id", "name"], properties: { id: text, name: text, picture: text } } },
      },
    },
    call: { type: "object", description: "The call that holds it now, if one does.", properties: { id: text, state: text, startedAt: { type: "integer" }, listening: { type: "array", items: listeningStateSchema } } },
  },
} as const;
const messageSchema = {
  type: "object", required: ["id", "call", "author", "text", "at"],
  properties: { id: text, call: text, author: { type: "object", properties: { id: text, name: text } }, byAgent: { type: "boolean" }, files: { type: "array", items: text }, text, at: { type: "integer" } },
} as const;
const fields = {
  title: { type: "string", maxLength: 200, description: "What the meeting is about." },
  start: { type: "integer", description: "When it is scheduled, in milliseconds since 1970; left out for an instant meeting." },
  end: { type: "integer", description: "When it is scheduled to end, in milliseconds since 1970." },
  timeZone: { type: "string", description: "Its own time zone, an IANA name such as Europe/Paris; the organizer's when left out." },
  recurrence: { type: "string", maxLength: 500, description: "How it repeats, as an iCalendar rule such as FREQ=WEEKLY;BYDAY=MO. Each time it is held is a call of its own." },
  access: { enum: [...meetingAccess], description: "open: anyone in the organization with the link joins; trusted: members join and others ask; restricted: only people invited join and others ask." },
  guests: { type: "boolean", description: "Whether the organization's guests may ask to join." },
  allowAttendingAgents: { type: "boolean", description: "Whether invited organization members may send their personal agent to attend this meeting for them (AGH-190). Default true." },
  autoCapture: meetingAutoCaptureSchema,
  invitees: { type: "array", maxItems: 200, items: { type: "string" }, description: "User ids of members invited by name, who join without asking." },
  cohosts: { type: "array", maxItems: 20, items: { type: "string" }, description: "User ids of members who co-host: they let people in, mute and remove." },
  languages: { ...languagesSchema, description: "The languages of its captions and its transcript, each its own. Given on a change, it replaces both; {} clears them." },
  files: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 100 }, description: "Drive file ids attached to the meeting for grounding agent answers; access is still checked for every participant." },
  conversation: meetingConversationLinkSchema,
  postMinutes: meetingPostMinutesSettingsSchema,
} as const;
const which = {
  meeting: { type: "string", description: "The meeting's id, from meet.meeting.list or meet.meeting.create." },
  code: { type: "string", description: "Its code, abc-defg-hij, or the link that ends in it." },
} as const;
const joinFields = {
  clientKind: { enum: [...clientKinds] }, mode: { enum: [...endpointModes] }, handover: { type: "boolean" },
  endpoint: { type: "string", description: "Your endpoint in its call from an earlier join, to come back after a refresh." },
} as const;
const one = (key: string, schema: unknown) => ({ type: "object", required: [key], properties: { [key]: schema } });
const joining = ({ clientKind, mode, handover, endpoint }: JoinCall): JoinCall =>
  ({ ...(clientKind ? { clientKind } : {}), ...(mode ? { mode } : {}), ...(handover ? { handover } : {}), ...(endpoint ? { endpoint } : {}) });

/**
 * What is held on a call, and so needs calls to be on for the organization (RTC-001, RAT-01): starting and joining a
 * meeting's call, calling people, writing in a call's chat. Making, changing and reading meetings do not.
 */
export const onCalls = new Set(["meet.session.create", "meet.session.join", "meet.call.start", "meet.message.post"]);

export function meetCapabilities(service: MeetService, calls?: (context: ExecutionContext) => Promise<Availability>): Capability[] {
  const create: Capability<MeetingInput & { calendarEvent?: boolean; projectCalendar?: string }> = {
    definition: {
      ...write, id: "meet.meeting.create", version: 1, module: "meet", effect: "write", idempotent: false,
      acts: [{ act: "create", resource: "meet.meeting", reaches: ["people"] }],
      description: "Makes a meeting with a link, for now or for later, and answers it with its code. The caller hosts it; who joins without asking follows its access, and the people invited and co-hosts by name. Start its call with meet.session.create, or let the first person who joins start it.",
      input: { type: "object", additionalProperties: false, properties: { ...fields,
        projectCalendar: { type: "string", description: "A writable project calendar for this meeting." },
        calendarEvent: { type: "boolean", description: "Create a corresponding event for a scheduled meeting when Calendar is installed. Defaults to true. Set false when attaching the meeting to an event you are creating." },
      } }, output: one("meeting", meetingSchema),
    },
    run: async (input, context) => ({ meeting: await service.create(context, input) }),
  };
  const get: Capability<{ meeting?: string; code?: string; lobby?: boolean }> = {
    definition: {
      ...read, id: "meet.meeting.get", version: 1, module: "meet",
      acts: [{ act: "read", resource: "meet.meeting" }],
      description: "Answers a meeting by its code, as anyone with its link may, or by its id, as the people it names may: its title, host, schedule, access, and the call that holds it now with that call's id.",
      input: { type: "object", additionalProperties: false, properties: {
        ...which, lobby: { type: "boolean", description: "Include a pre-join count and up to three names and avatars when available." },
      } }, output: one("meeting", meetingSchema),
    },
    run: async (input, context) => ({ meeting: await service.get(context, input) }),
  };
  const list: Capability<{ limit?: number }> = {
    definition: {
      ...read, id: "meet.meeting.list", version: 1, module: "meet",
      acts: [{ act: "read", resource: "meet.meeting" }],
      description: "Lists the meetings you host, co-host or were invited to, newest first, each with its code, schedule and whether its call runs now.",
      input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 100 } } },
      output: one("meetings", { type: "array", items: meetingSchema }),
    },
    run: async ({ limit }, context) => ({ meetings: await service.list(context, limit ?? 50) }),
  };
  const update: Capability<MeetingInput & { meeting: string; expectedRevision?: number }> = {
    definition: {
      ...write, id: "meet.meeting.update", version: 1, module: "meet", effect: "write", idempotent: true,
      acts: [{ act: "edit", resource: "meet.meeting", target: "meeting", reaches: ["people"] }],
      description: "Changes a meeting, as its host or a co-host: title, schedule, access, guests, who is invited and, for the host, who co-hosts. Narrower rules apply to its running call at once: whoever they no longer let in is removed.",
      input: { type: "object", required: ["meeting"], additionalProperties: false, properties: { meeting: which.meeting, expectedRevision: { type: "integer", description: "The revision it was read at; a later change refuses this one." }, clearConversation: { type: "boolean", description: "True to unlink the meeting's Chat conversation." }, ...fields } },
      output: one("meeting", meetingSchema),
    },
    run: async ({ meeting, expectedRevision, ...change }, context) => ({ meeting: await service.update(context, meeting, change, expectedRevision) }),
  };
  const start: Capability<{ meeting?: string; title?: string }> = {
    definition: {
      ...write, id: "meet.session.create", version: 1, module: "meet", effect: "write", idempotent: true,
      acts: [{ act: "host", resource: "meet.session", reaches: ["people"] }],
      description: "Starts a meeting's call now, or answers the one that runs: with no meeting named, makes an instant meeting hosted by the caller first. Each time a meeting is held is a call of its own. Join it with meet.session.join.",
      input: { type: "object", additionalProperties: false, properties: { meeting: which.meeting, title: fields.title } },
      output: { type: "object", required: ["meeting", "call"], properties: { meeting: meetingSchema, call: callViewSchema } },
    },
    run: (input, context) => service.startSession(context, input),
  };
  const join: Capability<JoinCall & { meeting?: string; code?: string }> = {
    definition: {
      // The answer carries a join grant, which is used once: it is never kept to answer the same request again.
      ...device, id: "meet.session.join", version: 1, module: "meet", effect: "write", idempotent: false, oneTimeResult: true,
      acts: [{ act: "join", resource: "meet.session", reaches: ["people"], undo: "rtc.call.leave" }],
      description: "Asks to join a meeting by its code or id, starting its call when nobody is in it yet. The meeting's rules decide: you come in, wait for a host, or are refused. Once in, the answer has the join grant and the signaling address for the device's media, as rtc.call.join gives them.",
      input: { type: "object", additionalProperties: false, properties: { ...which, ...joinFields } },
      output: { type: "object", required: ["meeting", "join"], properties: { meeting: meetingSchema, join: joinAnswerSchema } },
    },
    run: ({ meeting, code, ...options }, context) => service.join(context, { ...(meeting ? { meeting } : {}), ...(code ? { code } : {}) }, joining(options)),
  };
  const sessions: Capability<{ meeting: string; limit?: number }> = {
    definition: {
      ...read, id: "meet.session.list", version: 1, module: "meet",
      acts: [{ act: "read", resource: "meet.session" }],
      description: "Lists the times a meeting was held, newest first: each a call with its own id, start and end. For the people the meeting names.",
      input: { type: "object", required: ["meeting"], additionalProperties: false, properties: { meeting: which.meeting, limit: { type: "integer", minimum: 1, maximum: 100 } } },
      output: one("calls", { type: "array", items: callViewSchema }),
    },
    run: async ({ meeting, limit }, context) => ({ calls: await service.sessions(context, meeting, limit ?? 20) }),
  };
  const call: Capability<{ users: string[] }> = {
    definition: {
      ...write, id: "meet.call.start", version: 1, module: "meet", effect: "write", idempotent: false,
      acts: [{ act: "host", resource: "rtc.call", reaches: ["people"], undo: "rtc.call.end" }],
      description: "Calls people from Meet's Calls: one person rings as a direct call, several as a group call. Each must be a member of your organization. Answers the call; join it with rtc.call.join, and they answer with rtc.call.answer.",
      input: { type: "object", required: ["users"], additionalProperties: false, properties: { users: { type: "array", minItems: 1, maxItems: 15, items: { type: "string" }, description: "User ids of members to ring." } } },
      output: one("call", callViewSchema),
    },
    run: async ({ users }, context) => ({ call: await service.callPeople(context, users) }),
  };
  const post: Capability<{ call: string; text?: string; files?: string[] }> = {
    definition: {
      ...write, id: "meet.message.post", version: 1, module: "meet", effect: "write", idempotent: false,
      acts: [{ act: "post", resource: "meet.session", target: "call", reaches: ["people"] }, { act: "read", resource: "drive.file", when: "files" }],
      description: "Writes a message in the chat of a call you are in, which the others in it see at once. Messages stay with that call: people who join later see them, and nobody outside it does.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: { type: "string" }, text: { type: "string", maxLength: 4_000 }, files: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: { type: "string", minLength: 1 }, description: "Drive file ids to attach to the message." } } },
      output: one("message", messageSchema),
    },
    resources: ({ files }, context) => (files ?? []).map((id) => ({ resource: { workspace: context.workspace, type: "drive.file", id }, action: "read" })),
    run: async ({ call: id, text: body, files }, context) => ({ message: await service.post(context, id, body ?? "", files) }),
  };
  const messages: Capability<{ call: string }> = {
    definition: {
      ...read, id: "meet.message.list", version: 1, module: "meet",
      acts: [{ act: "read", resource: "meet.session" }],
      description: "Lists the messages written in the chat of a call you are or were in, oldest first. The call's id comes from meet.session.join or rtc.call.list.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: { type: "string" } } },
      output: one("messages", { type: "array", items: messageSchema }),
    },
    run: async ({ call: id }, context) => ({ messages: await service.messages(context, id) }),
  };
  const attendanceGet: Capability<AttendanceSelection> = {
    definition: { ...read, module: "meet", version: 1, id: "meet.attendance.get", acts: [{ act: "read", resource: "meet.meeting", target: "meeting" }],
      description: "Read the organizer's attendance setting and final report for one call of a meeting. A report needs two distinct people observed while tracking was enabled.",
      input: attendanceSelection, output: attendanceReport },
    run: (input, ctx) => service.attendance(ctx, input),
  };
  const attendanceSet: Capability<AttendanceChange> = {
    definition: { ...write, effect: "write", idempotent: true, module: "meet", version: 1, id: "meet.attendance.set", acts: [{ act: "edit", resource: "meet.meeting", target: "meeting" }],
      description: "As the meeting organizer, enable or pause attendance tracking in this call. Pass the version from meet.attendance.get. Tracking starts at the time of this action.",
      input: attendanceChange, output: attendanceReport },
    run: (input, ctx) => service.attendance(ctx, input),
  };
  const attendanceExport: Capability<AttendanceSelection> = {
    definition: { ...read, module: "meet", version: 1, id: "meet.attendance.export", acts: [{ act: "read", resource: "meet.meeting", target: "meeting" }],
      description: "Export the organizer's final attendance report as CSV. Includes each person's first arrival, last exit and total connected time across devices in this call.",
      input: attendanceSelection, output: { type: "object", required: ["csv"], additionalProperties: false, properties: { csv: text } } },
    async run(input, ctx) {
      const report = await service.attendance(ctx, input);
      if (report.state !== "ready") throw new WorkspaceError("precondition_failed", "There is no final attendance report for this call.");
      return { csv: attendanceCsv(report.attendees) };
    },
  };
  const hostDelegate: Capability<{ meeting?: string; call?: string; user: string; role: HostDelegateRole }> = {
    definition: {
      ...write, id: "meet.host.delegate", version: 1, module: "meet", effect: "write", idempotent: true,
      acts: [{ act: "edit", resource: "meet.meeting", target: "meeting", when: "meeting", reaches: ["people"] }, { act: "host", resource: "rtc.call", target: "call", when: "call", reaches: ["people"] }],
      description: "As the meeting's host, promote an active organization member to co-host, demote a co-host back to participant, or transfer primary hosting (moving yourself to co-host). Takes effect immediately on the running call.",
      input: {
        type: "object", required: ["user", "role"], additionalProperties: false,
        properties: {
          meeting: which.meeting,
          call: { type: "string", minLength: 1, maxLength: 64, description: "The running call id (used to locate its meeting when meeting is omitted)." },
          user: { type: "string", minLength: 1, maxLength: 128, description: "User id of the organization member." },
          role: { enum: [...hostDelegateRoles], description: "cohost, host (transfer primary host), or participant (demote co-host)." },
        },
      },
      output: {
        type: "object", required: ["meeting", "previousRole", "role"],
        properties: { meeting: meetingSchema, previousRole: { enum: [...hostDelegateRoles] }, role: { enum: [...hostDelegateRoles] } },
      },
    },
    run: (input, ctx) => service.delegateHost(ctx, input),
  };
  const inviteExternal: Capability<{ meeting: string; email: string; name?: string }> = {
    definition: {
      ...write, id: "meet.external.invite", version: 1, module: "meet", effect: "write", idempotent: true,
      acts: [{ act: "edit", resource: "meet.meeting", target: "meeting", reaches: ["people", "outside"] }],
      description: "Invite an external attendee from another organization by email, honoring meet.guests and organization.trustedDomainsOnly. Only hosts and co-hosts may invite external guests.",
      input: {
        type: "object", required: ["meeting", "email"], additionalProperties: false,
        properties: {
          meeting: which.meeting,
          email: { type: "string", minLength: 3, maxLength: 254, description: "External attendee's email address." },
          name: { type: "string", minLength: 1, maxLength: 120, description: "Optional display name for the external attendee." },
        },
      },
      output: { type: "object", required: ["invite", "meeting"], properties: { invite: meetExternalInviteSchema, meeting: meetingSchema } },
    },
    run: (input, ctx) => service.inviteExternal(ctx, input),
  };
  const revokeExternal: Capability<{ meeting: string; email: string }> = {
    definition: {
      ...write, id: "meet.external.revoke", version: 1, module: "meet", effect: "write", idempotent: true,
      acts: [{ act: "edit", resource: "meet.meeting", target: "meeting", reaches: ["people"] }],
      description: "Revoke an external attendee's invitation to a meeting, re-evaluating their admission on any running call.",
      input: {
        type: "object", required: ["meeting", "email"], additionalProperties: false,
        properties: { meeting: which.meeting, email: { type: "string", minLength: 3, maxLength: 254 } },
      },
      output: { type: "object", required: ["revoked", "meeting"], properties: { revoked: { type: "boolean" }, meeting: meetingSchema } },
    },
    run: (input, ctx) => service.revokeExternal(ctx, input),
  };
  const preferencesGet: Capability<Record<string, never>> = {
    definition: {
      ...read, id: "meet.preferences.get", version: 1, module: "meet",
      acts: [{ act: "read", resource: "meet.preference" }],
      description: "Read your saved Meet device and media preferences: microphone noise suppression, studio sound enhancement, camera appearance touch-up, low-light adjustment and default shared-screen recording quality.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: one("preferences", meetUserPreferencesSchema),
    },
    run: async (_input, ctx) => ({ preferences: await service.preferencesGet(ctx) }),
  };
  const preferencesUpdate: Capability<Partial<Omit<MeetUserPreferences, "updatedAt">>> = {
    definition: {
      ...write, id: "meet.preferences.update", version: 1, module: "meet", effect: "write", idempotent: true,
      acts: [{ act: "edit", resource: "meet.preference" }],
      description: "Save your Meet microphone noise suppression, studio sound, camera appearance touch-up, video lighting adjustment and default recording quality preferences.",
      input: {
        type: "object", additionalProperties: false,
        properties: {
          noiseSuppression: { type: "boolean" },
          studioSound: { type: "boolean" },
          appearanceTouchUp: { enum: [...appearanceTouchUpLevels] },
          lightingAdjustment: { type: "boolean" },
          recordingQuality: { enum: [...recordingQualities] },
        },
      },
      output: one("preferences", meetUserPreferencesSchema),
    },
    run: async (input, ctx) => ({ preferences: await service.preferencesUpdate(ctx, input) }),
  };
  const files: Capability<{ call: string }> = {
    definition: { ...read, id: "meet.file.list", version: 1, module: "meet",
      acts: [{ act: "read", resource: "meet.session", target: "call" }],
      description: "Lists the Drive file ids sent during a call the caller participated in. Each file opens under its own access.",
      input: messages.definition.input, output: one("files", { type: "array", items: text }),
    },
    run: async ({ call }, context) => ({ files: await service.callFiles(context, call) }),
  };
  const upload: Capability<{ call: string }> = {
    definition: { ...write, id: "meet.upload.prepare", version: 1, module: "meet", effect: "write", idempotent: true,
      acts: [{ act: "create", resource: "drive.folder" }, { act: "read", resource: "meet.session", target: "call" }],
      description: "Prepares the uploader's Meet folder for this meeting, or for this call when there is no meeting.",
      input: messages.definition.input, output: one("folder", text),
    },
    run: async ({ call }, context) => ({ folder: await service.uploadFolder(context, call) }),
  };
  const all = [files, upload, create, get, list, update, start, join, sessions, call, post, messages, attendanceGet, attendanceSet, attendanceExport, hostDelegate, inviteExternal, revokeExternal, preferencesGet, preferencesUpdate] as unknown as Capability[];
  return calls ? all.map((capability) => onCalls.has(capability.definition.id) ? { ...capability, availability: calls } : capability) : all;
}
