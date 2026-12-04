import { CALL_RESOURCE, LOBBY_RESOURCE } from "@open-workspace/core/call";
import type { EventDefinition } from "@open-workspace/core/event";

const ref = { type: "string", description: "The call's id; read it with rtc.call.get." } as const;
const user = { type: "string", description: "The person's user id." } as const;
const participant = { type: "string", description: "The participant's id in the call." } as const;
const event = (type: string, description: string, properties: Record<string, unknown>, resource: string = CALL_RESOURCE): EventDefinition =>
  ({ type, version: 1, description, resource, data: { type: "object", properties: { call: ref, ...properties }, required: ["call"] } });

const byAgent = {
  type: "object",
  description: "Present when an appointed agent performed this host control act (AGH-176).",
  properties: { id: { type: "string" }, name: { type: "string" }, of: { type: "string" }, ofName: { type: "string" }, delegation: { type: "string" } },
} as const;

export const rtcEvents: EventDefinition[] = [
  event("rtc.call.created", "A call was started from a meeting, a conversation or a direct call.", {
    origin: { type: "string", description: "The origin's type, such as meet.meeting." }, originId: { type: "string" }, mode: { type: "string", enum: ["direct", "group", "meeting"] },
  }),
  event("rtc.call.active", "Someone besides the caller joined a call, or the first person joined a meeting's call.", { startedAt: { type: "integer" } }),
  event("rtc.call.ended", "A call ended, for everyone: ended by a host, missed, declined, cancelled, left empty or failed.", {
    reason: { type: "string", enum: ["ended", "missed", "declined", "cancelled", "empty", "failed", "left"] }, endedAt: { type: "integer" }, byAgent,
  }),
  event("rtc.call.attendance", "The organizer changed attendance tracking in this call.", { enabled: { type: "boolean" }, version: { type: "integer" }, byAgent }),
  event("rtc.call.changed", "A call's rules changed: locked, or who may publish audio, video or a screen.", {
    policyRevision: { type: "integer" }, locked: { type: "boolean" }, target: participant, targetUser: user, targetName: { type: "string" },
    stopped: { type: "array", items: { type: "string", enum: ["audio", "video", "screen"] } }, reason: { type: "string" }, byAgent,
  }),
  event("rtc.call.media", "A call's media was placed at a media service, or placed again under a new epoch after its room there was lost: every device in the call sets its audio and video up again.", {
    mediaEpoch: { type: "integer", description: "The epoch the call's media is at now; rtc.call.get answers the same number." },
    reason: { type: "string", description: "placed for the first time, or why it was placed again: room_lost, worker_died, node_restarted, epoch_behind." },
  }),
  event("rtc.invitation.offered", "Someone is rung for a call, and may answer it until the ringing stops.", { invitee: user, expiresAt: { type: "integer", description: "When the ringing stops, in milliseconds since 1970." } }),
  event("rtc.invitation.answered", "Someone rung for a call accepted it on one of their devices, or declined it.", {
    invitee: user, state: { type: "string", enum: ["accepted", "declined"] }, endpoint: { type: "string", description: "The device that answered." },
  }),
  event("rtc.invitation.closed", "Ringing stopped without an answer: the caller cancelled, or the invitation expired.", {
    invitee: user, state: { type: "string", enum: ["cancelled", "expired"] },
  }),
  event("rtc.participant.waiting", "Someone asks to join a call and waits for a host to let them in.", { participant, user }, LOBBY_RESOURCE),
  event("rtc.participant.admitted", "Someone was let into a call, by its rules or by a host.", { participant, user, name: { type: "string" }, role: { type: "string" }, byAgent }),
  event("rtc.participant.denied", "A host did not let someone into a call.", { participant, user, name: { type: "string" } }),
  event("rtc.participant.removed", "A host removed someone from a call.", { participant, user, name: { type: "string" }, byAgent }),
  event("rtc.participant.hand", "An admitted participant raised or lowered their hand, or a host lowered it.", { participant, user, name: { type: "string" }, raised: { type: "boolean" }, byAgent }),
  event("rtc.participant.left", "Someone left a call on their last device.", { participant, user }),
  event("rtc.endpoint.changed", "One of a participant's devices lost its connection to the call and is reconnecting, came back, or stayed away past the grace period and left. For an agent, whose endpoint the server holds: the worker holding it was lost, another took it over, or the agent left the call.", {
    participant, endpoint: { type: "string", description: "The device's endpoint in the call." },
    state: { type: "string", enum: ["reconnecting", "connected", "left"] },
    reason: { type: "string", enum: ["connection_lost", "returned", "grace_ended", "holder_lost", "held", "agent_left"],
      description: "connection_lost: its signaling dropped; returned: it joined again in time; grace_ended: it did not. For an agent's endpoint: holder_lost, the worker that held it stopped; held, a worker holds it, the first or the one that took it over; agent_left, its appointment ended or it was removed." },
  }),
];
