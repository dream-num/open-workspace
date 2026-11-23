import { callViewSchema, invitationViewSchema, participantViewSchema } from "@open-workspace/core/call";
import { callInvitationCapabilities as contracts, type JoinCall } from "@open-workspace/core/call-invitations";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { RtcCallService } from "./call-service.ts";

const all = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] }, openWorld: false } as const;
const reads = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, openWorld: false, kind: "query", effect: "none", idempotent: true, execution: "inline" } as const;
const command = { kind: "command", execution: "inline" } as const;
const callId = { type: "string", minLength: 1, maxLength: 64, description: "The call's id, from rtc.call.list, rtc.call.ringing, an rtc event or the module that started it." };
const snapshotSchema = {
  type: "object", required: ["call", "participants", "invitations", "you"],
  properties: {
    call: callViewSchema, participants: { type: "array", items: participantViewSchema }, invitations: { type: "array", items: invitationViewSchema },
    you: { type: "object", properties: { participant: { type: "string" }, role: { type: "string" }, actions: { type: "array", items: { type: "string" } } } },
  },
};
const one = (key: string, schema: unknown) => ({ type: "object", required: [key], properties: { [key]: schema } });

export function rtcCapabilities(service: RtcCallService): Capability[] {
  const get: Capability<{ call: string }> = {
    definition: {
      ...reads, id: "rtc.call.get", version: 1, module: "rtc",
      description: "Answers a call you take part in or were rung for: its state, who is in it and who was invited, each invitation's state, and your role and the actions it allows. The call's id comes from rtc.call.list, rtc.call.ringing or an rtc event.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: callId } }, output: snapshotSchema,
    },
    run: ({ call }, context) => service.snapshot(context, call),
  };
  const list: Capability<{ limit?: number }> = {
    definition: {
      ...reads, id: "rtc.call.list", version: 1, module: "rtc",
      description: "Lists your calls, newest first: the ones you took part in or were rung for, with their state, when they started and ended, and where they came from (a meeting, a conversation, a direct call).",
      input: { type: "object", additionalProperties: false, properties: { limit: { type: "integer", minimum: 1, maximum: 100, description: "How many, 20 when left out." } } },
      output: one("calls", { type: "array", items: callViewSchema }),
    },
    run: async ({ limit }, context) => ({ calls: await service.list(context, limit ?? 20) }),
  };
  const ringing: Capability = { definition: contracts.ringing, run: async (_input, ctx) => ({ invitations: await service.ringing(ctx) }) };
  const join: Capability<JoinCall & { call: string }> = {
    definition: contracts.join, run: ({ call, ...options }, ctx) => service.join(ctx, call, options),
  };
  const answer: Capability<JoinCall & { call: string; accept: boolean }> = {
    definition: contracts.answer, run: ({ call, accept, ...options }, ctx) => service.answer(ctx, call, accept, options),
  };
  const leave: Capability<{ call: string; endpoint?: string }> = {
    definition: {
      ...all, ...command, id: "rtc.call.leave", version: 1, module: "rtc", effect: "write", idempotent: true,
      description: "Leaves a call on one of your devices, or on all of them. The call goes on for the others; hanging up a call nobody answered cancels it, and one of two leaving ends a direct call. To end it for everyone, a host uses rtc.call.end.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: callId, endpoint: { type: "string", description: "One device to leave on; all of yours when left out." } } },
      output: one("call", callViewSchema),
    },
    run: async ({ call, endpoint }, context) => ({ call: await service.leave(context, call, endpoint) }),
  };
  const end: Capability<{ call: string }> = {
    definition: {
      ...all, ...command, id: "rtc.call.end", version: 1, module: "rtc", effect: "write", idempotent: true,
      description: "Ends a call for everyone in it: their media stops, ringing stops, and the call is recorded as ended. Only its hosts may; anyone else leaves with rtc.call.leave.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: callId } }, output: one("call", callViewSchema),
    },
    run: async ({ call }, context) => ({ call: await service.end(context, call) }),
  };
  return [get, list, ringing, join, answer, leave, end];
}
