import { callViewSchema, invitationViewSchema, participantViewSchema } from "@open-workspace/core/call";
import { callInvitationCapabilities as contracts, lowerHandsCapability, type JoinCall, type RaisedHand } from "@open-workspace/core/call-invitations";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { RtcCallService } from "./call-service.ts";

const all = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] }, openWorld: false } as const;
const reads = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, openWorld: false, kind: "query", effect: "none", idempotent: true, execution: "inline" } as const;
const command = { kind: "command", execution: "inline" } as const;
const callId = { type: "string", minLength: 1, maxLength: 64, description: "The call's id, from rtc.call.list, rtc.call.ringing, an rtc event or the module that started it." };
const participantId = { type: "string", minLength: 1, maxLength: 64, description: "The participant's id, from rtc.call.get." };
const snapshotSchema = {
  type: "object", required: ["call", "participants", "invitations", "you"],
  properties: {
    call: callViewSchema, participants: { type: "array", items: participantViewSchema }, invitations: { type: "array", items: invitationViewSchema },
    you: { type: "object", properties: { participant: { type: "string" }, role: { type: "string" }, actions: { type: "array", items: { type: "string" } } } },
  },
};
const one = (key: string, schema: unknown) => ({ type: "object", required: [key], properties: { [key]: schema } });

export function rtcCapabilities(service: RtcCallService): Capability[] {
  const get: Capability<{ call: string; stage?: boolean }> = {
    definition: {
      ...reads, id: "rtc.call.get", version: 1, module: "rtc",
      acts: [{ act: "read", resource: "rtc.call", target: "call" }],
      description: "Answers a call you take part in or were rung for: its state, who is in it and who was invited, each invitation's state, and your role and the actions it allows. The call's id comes from rtc.call.list, rtc.call.ringing or an rtc event.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: {
        call: callId, stage: { type: "boolean", description: "For an admitted meeting participant, request the stage subset including yourself, initial seats, publishers, agents, raised hands and visible knocks. Omit for the complete roster." },
      } }, output: snapshotSchema,
    },
    run: ({ call, stage }, context) => service.snapshot(context, call, stage),
  };
  const list: Capability<{ limit?: number }> = {
    definition: {
      ...reads, id: "rtc.call.list", version: 1, module: "rtc",
      acts: [{ act: "read", resource: "rtc.call" }],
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
      acts: [{ act: "leave", resource: "rtc.call", target: "call", reaches: ["people"] }],
      description: "Leaves a call on one of your devices, or on all of them. The call goes on for the others; hanging up a call nobody answered cancels it, and one of two leaving ends a direct call. To end it for everyone, a host uses rtc.call.end.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: callId, endpoint: { type: "string", description: "One device to leave on; all of yours when left out." } } },
      output: one("call", callViewSchema),
    },
    run: async ({ call, endpoint }, context) => ({ call: await service.leave(context, call, endpoint) }),
  };
  const end: Capability<{ call: string }> = {
    definition: {
      ...all, ...command, id: "rtc.call.end", version: 1, module: "rtc", effect: "write", idempotent: true,
      acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
      description: "Ends a call for everyone in it: their media stops, ringing stops, and the call is recorded as ended. Only its hosts may; anyone else leaves with rtc.call.leave.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: callId } }, output: one("call", callViewSchema),
    },
    run: async ({ call }, context) => ({ call: await service.end(context, call) }),
  };
  const update: Capability<{ call: string; locked?: boolean; endsWithStarter?: boolean; publish?: { audio?: "everyone" | "hosts"; video?: "everyone" | "hosts"; screen?: "everyone" | "hosts" } }> = {
    definition: {
      ...all, ...command, id: "rtc.call.update", version: 1, module: "rtc", effect: "write", idempotent: true,
      acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
      description: "Changes a call's rules, as its hosts may: lock it so that nobody new comes in without a host, and let everyone or only hosts turn on their microphone, their camera or share a screen. The updated policy applies when checking permissions and outstanding join grants.",
      input: {
        type: "object", required: ["call"], additionalProperties: false,
        properties: {
          call: callId, locked: { type: "boolean" }, endsWithStarter: { type: "boolean" },
          publish: { type: "object", additionalProperties: false, properties: { audio: { enum: ["everyone", "hosts"] }, video: { enum: ["everyone", "hosts"] }, screen: { enum: ["everyone", "hosts"] } } },
        },
      },
      output: one("call", callViewSchema),
    },
    run: async ({ call, ...change }, context) => ({ call: await service.update(context, call, change) }),
  };
  const hand: Capability<{ call: string; raised: boolean }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.hand", version: 1, module: "rtc", effect: "write", idempotent: true,
      acts: [{ act: "participate", resource: "rtc.call", target: "call", reaches: ["people"] }],
      description: "Raises or lowers your own hand in a call you have joined. Use rtc.call.get to see raised hands in its roster.",
      input: { type: "object", required: ["call", "raised"], additionalProperties: false,
        properties: { call: callId, raised: { type: "boolean", description: "True to raise your hand, false to lower it." } } },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, raised }, context) => ({ participant: await service.hand(context, call, raised) }),
  };
  const lowerHands: Capability<{ call: string; hands: RaisedHand[] }> = {
    definition: lowerHandsCapability, run: ({ call, hands }, ctx) => service.lowerHands(ctx, call, hands),
  };
  const admit: Capability<{ call: string; participant: string; admit: boolean }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.admit", version: 1, module: "rtc", effect: "write", idempotent: false,
      acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
      description: "Lets someone who asks to join a call in, or not, as a host. The people waiting are the participants of rtc.call.get whose admission is waiting; the rtc.participant.waiting event says when one asks.",
      input: { type: "object", required: ["call", "participant", "admit"], additionalProperties: false, properties: { call: callId, participant: participantId, admit: { type: "boolean" } } },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, participant, admit: yes }, context) => ({ participant: await service.admit(context, call, participant, yes) }),
  };
  const remove: Capability<{ call: string; participant: string }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.remove", version: 1, module: "rtc", effect: "write", idempotent: true,
      acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
      description: "Removes someone from a call, as a host: the server closes their endpoints and revokes their call permissions. They may ask to join again, and wait for a host.",
      input: { type: "object", required: ["call", "participant"], additionalProperties: false, properties: { call: callId, participant: participantId } },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, participant }, context) => ({ participant: await service.remove(context, call, participant) }),
  };
  const restrict: Capability<{ call: string; participant: string; stop: ("audio" | "video" | "screen")[]; reason?: string }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.restrict", version: 1, module: "rtc", effect: "write", idempotent: true,
      acts: [{ act: "host", resource: "rtc.call", target: "call", reaches: ["people"] }],
      description: "Stops someone's microphone, camera or screen share, as a host. Their media stops at once; turning it on again is their own act, where the call's rules let them. Nobody's microphone is ever turned on remotely.",
      input: {
        type: "object", required: ["call", "participant", "stop"], additionalProperties: false,
        properties: {
          call: callId, participant: participantId, stop: { type: "array", minItems: 1, items: { enum: ["audio", "video", "screen"] } },
          reason: { type: "string", minLength: 1, maxLength: 300, description: "Optional private explanation for the muted participant (e.g. background noise, AGH-173)." },
        },
      },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, participant, stop, reason }, context) => ({ participant: await service.restrict(context, call, participant, stop, reason) }),
  };
  return [get, list, ringing, join, answer, leave, end, update, hand, lowerHands, admit, remove, restrict] as Capability[];
}
