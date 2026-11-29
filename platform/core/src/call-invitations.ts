import type { CapabilityDefinition } from "./capability.ts";
import {
  callViewSchema, clientKinds, endpointModes, invitationViewSchema, joinAnswerSchema,
  type ClientKind, type EndpointMode,
} from "./call.ts";

/** Joining on a new device creates a new endpoint for the existing participant. */
export interface JoinCall {
  clientKind?: ClientKind;
  mode?: EndpointMode;
  handover?: boolean;
  /** Reconnect the caller's existing endpoint in this call. */
  endpoint?: string;
}

const call = { type: "string", minLength: 1, maxLength: 64, description: "The call ID returned by the originating app or rtc.call.ringing." };
const device = {
  clientKind: { type: "string", enum: [...clientKinds], description: "The type of client joining the call." },
  mode: { type: "string", enum: [...endpointModes], description: "Publish from this device or join it as an additional listener." },
  handover: { type: "boolean", description: "Transfer your existing publishing seat to this device." },
  endpoint: { type: "string", minLength: 1, maxLength: 64, description: "Your endpoint from a previous join of this call, for reconnecting." },
};
const joinCommand = {
  version: 1, module: "rtc", kind: "command", effect: "write", execution: "inline", openWorld: false, idempotent: false,
  oneTimeResult: true, channels: ["http", "mcp", "cli"], requires: { scopes: ["write"] },
  leftOut: { automation: "A device joins or answers a call. A flow has no device session." },
} as const;

export const callInvitationCapabilities = {
  ringing: {
    id: "rtc.call.ringing", version: 1, module: "rtc", kind: "query", effect: "none", execution: "inline", openWorld: false, idempotent: true,
    acts: [{ act: "read", resource: "rtc.call" }],
    channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] },
    description: "Lists the unexpired invitations currently ringing for you in this organization. Answer an invitation with rtc.call.answer.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", required: ["invitations"], properties: { invitations: { type: "array", items: invitationViewSchema } } },
  },
  join: {
    ...joinCommand, id: "rtc.call.join",
    acts: [{ act: "join", resource: "rtc.call", reaches: ["people"], undo: "rtc.call.leave" }],
    description: "Requests entry under the current rules of the meeting or conversation. An admitted participant gets an endpoint. A listening device can join alongside the device that publishes.",
    input: { type: "object", required: ["call"], additionalProperties: false, properties: { call, ...device } },
    output: joinAnswerSchema,
  },
  answer: {
    ...joinCommand, id: "rtc.call.answer",
    acts: [{ act: "respond", resource: "rtc.call", reaches: ["people"] }],
    description: "Accepts or declines your offered invitation. Answering stops ringing on your other devices. Declining ends an unanswered direct call and leaves a group call running.",
    input: { type: "object", required: ["call", "accept"], additionalProperties: false, properties: { call, accept: { type: "boolean" }, ...device } },
    output: { oneOf: [joinAnswerSchema, { type: "object", required: ["declined", "call"], additionalProperties: false, properties: { declined: { type: "boolean", enum: [true] }, call: callViewSchema } }] },
  },
} satisfies Record<"ringing" | "join" | "answer", CapabilityDefinition>;

/** A moderator can lower only hands they saw, even if the command is delivered twice. */
export interface RaisedHand {
  user: string;
  revision: number;
}

export const lowerHandsCapability = {
  id: "rtc.hand.lower", version: 1, module: "rtc", kind: "command", effect: "write", execution: "inline", openWorld: false, idempotent: true,
  acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
  channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] },
  description: "As an admitted host or co-host, lower one or more observed hands in this call. Read current user IDs and handRevision values with rtc.call.get. A changed raised hand requires a fresh read. Hands raised by others after the read stay up.",
  input: { type: "object", required: ["call", "hands"], additionalProperties: false, properties: {
    call, hands: { type: "array", minItems: 1, maxItems: 500, items: { type: "object", additionalProperties: false, required: ["user", "revision"], properties: {
      user: { type: "string", minLength: 1, maxLength: 256, description: "The participant’s user.id from the current call roster." }, revision: { type: "integer", minimum: 1 },
    } } },
  } },
  output: { type: "object", required: ["lowered"], properties: { lowered: { type: "integer", minimum: 0, description: "How many raised hands changed in this call." } } },
} satisfies CapabilityDefinition;
