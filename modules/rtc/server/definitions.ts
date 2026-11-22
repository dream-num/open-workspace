import { CALL_DEFAULTS, CALL_RESOURCE, LOBBY_RESOURCE } from "@open-workspace/core/call";
import type { ConfigScope } from "@open-workspace/core/configuration";
import type { EventDefinition } from "@open-workspace/core/event";
import type { ServerConfigDefinition } from "@open-workspace/server-core/config/values";

/*
 * The RTC module's settings (RTC-049; requirements, sections 9.1 and 9.2) and the kinds of event it publishes (section
 * 10). Ports, service connections and secrets are the deployment's; the limits of a call an organization may narrow.
 * Live track lists, volume and network statistics are never events: they travel on the signaling connection.
 */

const deployment = { scopes: [] as ConfigScope[], version: 1 };
const organization = { scopes: ["organization"] as ConfigScope[], version: 1, narrows: true, effect: "live" as const };

export const rtcSettings: ServerConfigDefinition[] = [
  { ...deployment, key: "rtc.provider", type: "enum", options: ["mediasoup"], default: "mediasoup", effect: "restart", label: "Media provider",
    description: "The implementation that forwards the media of calls. mediasoup, in the optional media service, is the one there is." },
  { ...deployment, key: "rtc.mediaUrl", type: "url", effect: "live", label: "Media service address",
    description: "The private address of the media service's control endpoint (services/media). Unset, calls work without audio and video, and say so." },
  { ...deployment, key: "rtc.mediaSecret", type: "secret", effect: "live", label: "Media service secret",
    description: "The secret the workspace and the media service sign their requests to each other with. The media service is given the same." },
  { ...deployment, key: "rtc.turnUrls", type: "list", effect: "live", label: "STUN and TURN servers",
    description: "The verified addresses of the STUN and TURN servers for networks where direct media does not get through, such as turn:turn.example.com:3478?transport=udp and turns:turn.example.com:443?transport=tcp." },
  { ...deployment, key: "rtc.turnSecret", type: "secret", effect: "live", label: "TURN secret",
    description: "The shared secret of the TURN server's REST API (coturn's static-auth-secret): each person who joins gets a credential made with it that expires." },
  { ...deployment, key: "rtc.turnCredentialSeconds", type: "integer", default: CALL_DEFAULTS.turnCredentialSeconds, minimum: 60, maximum: 86_400, effect: "live",
    label: "TURN credential lifetime", description: "How long a TURN credential lasts, in seconds. The TURN REST API (draft-uberti-behave-turn-rest-00) recommends a day." },
  { ...deployment, key: "rtc.grantKey", type: "secret", effect: "restart", label: "Join grant key",
    description: "The key join grants are signed with. Set it when several machines serve the workspace; one machine makes its own when it starts." },
  { ...deployment, key: "rtc.joinGrantSeconds", type: "integer", default: CALL_DEFAULTS.joinGrantSeconds, minimum: 10, maximum: 600, effect: "live",
    label: "Join grant lifetime", description: "How long a join grant may be used to open a signaling session, in seconds. It is used once." },
  { ...deployment, key: "rtc.leaseSeconds", type: "integer", default: CALL_DEFAULTS.leaseSeconds, minimum: 2, maximum: 60, effect: "live",
    label: "Media authorization lease", description: "How long media goes on without the workspace renewing its authorization, in seconds: the longest a revocation takes when a notice is lost." },
  { ...organization, key: "rtc.participants", type: "integer", default: CALL_DEFAULTS.participants, minimum: 2, maximum: 100,
    label: "People in a call", description: "The most people admitted to one call at a time. Sixteen fits one media worker with room to spare (requirements, RTC-032)." },
  { ...organization, key: "rtc.videos", type: "integer", default: CALL_DEFAULTS.videos, minimum: 1, maximum: 49,
    label: "Videos shown at once", description: "The most videos a person is sent at once; screens are counted apart." },
  { ...organization, key: "rtc.ringSeconds", type: "integer", default: CALL_DEFAULTS.ringSeconds, minimum: 10, maximum: 120,
    label: "Ringing", description: "How long a call rings before its invitation expires and it counts as missed, in seconds." },
  { ...organization, key: "rtc.emptyGraceSeconds", type: "integer", default: CALL_DEFAULTS.emptyGraceSeconds, minimum: 0, maximum: 3_600,
    label: "Empty call grace", description: "How long a call with nobody connected waits before it ends, in seconds." },
  { ...organization, key: "rtc.reconnectGraceSeconds", type: "integer", default: CALL_DEFAULTS.reconnectGraceSeconds, minimum: 5, maximum: 300,
    label: "Reconnection grace", description: "How long a device that lost its connection keeps its place in a call before it counts as gone, in seconds." },
  { ...organization, key: "rtc.seatsPerAccount", type: "integer", default: CALL_DEFAULTS.seatsPerAccount, minimum: 1, maximum: 4,
    label: "Publishing devices per person", description: "How many devices of one person may send audio and video in a call at once. Others join to listen, or take the call over." },
];

const ref = { type: "string", description: "The call's id; read it with rtc.call.get." } as const;
const user = { type: "string", description: "The person's user id." } as const;
const participant = { type: "string", description: "The participant's id in the call." } as const;
const event = (type: string, description: string, properties: Record<string, unknown>, resource: string = CALL_RESOURCE): EventDefinition =>
  ({ type, version: 1, description, resource, data: { type: "object", properties: { call: ref, ...properties }, required: ["call"] } });

export const rtcEvents: EventDefinition[] = [
  event("rtc.call.created", "A call was started from a meeting, a conversation or a direct call.", {
    origin: { type: "string", description: "The origin's type, such as meet.meeting." }, originId: { type: "string" }, mode: { type: "string", enum: ["direct", "group", "meeting"] },
  }),
  event("rtc.call.active", "Someone besides the caller joined a call, or the first person joined a meeting's call.", { startedAt: { type: "integer" } }),
  event("rtc.call.ended", "A call ended, for everyone: ended by a host, missed, declined, cancelled, left empty or failed.", {
    reason: { type: "string", enum: ["ended", "missed", "declined", "cancelled", "empty", "failed", "left"] }, endedAt: { type: "integer" },
  }),
  event("rtc.call.changed", "A call's rules changed: locked, or who may publish audio, video or a screen.", { policyRevision: { type: "integer" } }),
  event("rtc.invitation.offered", "Someone is rung for a call, and may answer it until the ringing stops.", { invitee: user, expiresAt: { type: "integer", description: "When the ringing stops, in milliseconds since 1970." } }),
  event("rtc.invitation.answered", "Someone rung for a call accepted it on one of their devices, or declined it.", {
    invitee: user, state: { type: "string", enum: ["accepted", "declined"] }, endpoint: { type: "string", description: "The device that answered." },
  }),
  event("rtc.invitation.closed", "Ringing stopped without an answer: the caller cancelled, or the invitation expired.", {
    invitee: user, state: { type: "string", enum: ["cancelled", "expired"] },
  }),
  event("rtc.participant.waiting", "Someone asks to join a call and waits for a host to let them in.", { participant, user }, LOBBY_RESOURCE),
  event("rtc.participant.admitted", "Someone was let into a call, by its rules or by a host.", { participant, user, role: { type: "string" } }),
  event("rtc.participant.denied", "A host did not let someone into a call.", { participant, user }),
  event("rtc.participant.removed", "A host removed someone from a call.", { participant, user }),
  event("rtc.participant.left", "Someone left a call on their last device.", { participant, user }),
];
