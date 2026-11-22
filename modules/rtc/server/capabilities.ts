import {
  callViewSchema, clientKinds, endpointModes, invitationViewSchema, joinAnswerSchema, participantViewSchema, type CallSnapshot,
} from "@open-workspace/core/call";
import { administrationLeftOut } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { JoinCall } from "@open-workspace/server-core/calls";
import type { MediaHealth } from "./media.ts";
import type { CallService } from "./service.ts";
import { checkIceServers, type IceCheck } from "./turn.ts";

/*
 * What programs, flows and the page can do with calls (section 10): look one up, join, answer, leave, end, ring more
 * people, and a host's acts on the call and its participants. Starting a call belongs to the module it starts from
 * (`meet.session.create`, `meet.call.start`, Chat's), which checks its own resource first. The low-level signaling
 * methods are never capabilities: a program that sends media opens the signaling connection with the join grant.
 */

const all = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["write"] }, openWorld: false } as const;
const reads = { channels: ["http", "mcp", "cli", "automation"], requires: { scopes: ["read"] }, openWorld: false, kind: "query", effect: "none", idempotent: true, execution: "inline" } as const;
const device = {
  channels: ["http", "mcp", "cli"], requires: { scopes: ["write"] }, openWorld: false,
  leftOut: { automation: "Joining or answering a call opens a device's session with audio and video, which a flow does not have; a flow rings people through the module that starts the call." },
} as const;
const command = { kind: "command", execution: "inline" } as const;
const callId = { type: "string", minLength: 1, maxLength: 64, description: "The call's id, from rtc.call.list, rtc.call.ringing, an rtc event or the module that started it." };
const participantId = { type: "string", minLength: 1, maxLength: 64, description: "The participant's id, from rtc.call.get." };
const joinOptions = {
  clientKind: { enum: [...clientKinds], description: "What joins: the page, the page on a phone, or a native app." },
  mode: { enum: [...endpointModes], description: "publish takes your publishing seat; listen only receives, as a second device." },
  handover: { type: "boolean", description: "Moves the call to this device from another of yours that publishes." },
  endpoint: { type: "string", description: "Your endpoint in this call from an earlier join, to come back after a refresh without a second place." },
};
const snapshotSchema = {
  type: "object", required: ["call", "participants", "invitations", "you"],
  properties: {
    call: callViewSchema, participants: { type: "array", items: participantViewSchema }, invitations: { type: "array", items: invitationViewSchema },
    you: { type: "object", properties: { participant: { type: "string" }, role: { type: "string" }, actions: { type: "array", items: { type: "string" } } } },
  },
};
const one = (key: string, schema: unknown) => ({ type: "object", required: [key], properties: { [key]: schema } });

function joining(input: JoinCall & { call: string }): JoinCall {
  const { clientKind, mode, handover, endpoint } = input;
  return { ...(clientKind ? { clientKind } : {}), ...(mode ? { mode } : {}), ...(handover ? { handover } : {}), ...(endpoint ? { endpoint } : {}) };
}

export function rtcCapabilities(service: CallService, deployment: {
  health(): Promise<MediaHealth>;
  iceUrls(): Promise<string[]>;
  turnSecret(): Promise<boolean>;
}): Capability[] {
  const snapshotOf = async (context: ExecutionContext, call: string): Promise<Omit<CallSnapshot, "producers">> => {
    const participant = await service.participant(context, call);
    if (!participant) throw new WorkspaceError("not_found", "There is no such call, or you are not in it.");
    const { producers: _producers, ...rest } = await service.snapshot(context.workspace, call, participant.id);
    return rest;
  };
  const get: Capability<{ call: string }> = {
    definition: {
      ...reads, id: "rtc.call.get", version: 1, module: "rtc",
      description: "Answers a call you take part in or were rung for: its state, who is in it and who was invited, each invitation's state, and your role and the actions it allows. The call's id comes from rtc.call.list, rtc.call.ringing or an rtc event.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: callId } }, output: snapshotSchema,
    },
    run: ({ call }, context) => snapshotOf(context, call),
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
  const ringing: Capability<Record<string, never>> = {
    definition: {
      ...reads, id: "rtc.call.ringing", version: 1, module: "rtc",
      description: "Lists the calls ringing for you now, each with who rings and until when. Answer one with rtc.call.answer; the rtc.invitation.offered event says when another starts.",
      input: { type: "object", additionalProperties: false, properties: {} }, output: one("invitations", { type: "array", items: invitationViewSchema }),
    },
    run: async (_input, context) => ({ invitations: await service.ringing(context) }),
  };
  const join: Capability<JoinCall & { call: string }> = {
    definition: {
      ...device, ...command, id: "rtc.call.join", version: 1, module: "rtc", effect: "write", idempotent: false,
      description: "Asks to join a call. The rules of what it was started from decide: you are let in with a role, wait for a host, or are refused. Once in, the answer gives your endpoint, a join grant for the signaling connection, the ICE servers and whether media is available. One device of yours publishes; join another to listen, or with handover to move the call.",
      input: { type: "object", required: ["call"], additionalProperties: false, properties: { call: callId, ...joinOptions } }, output: joinAnswerSchema,
    },
    run: (input, context) => service.join(context, input.call, joining(input)),
  };
  const answer: Capability<JoinCall & { call: string; accept: boolean }> = {
    definition: {
      ...device, ...command, id: "rtc.call.answer", version: 1, module: "rtc", effect: "write", idempotent: false,
      description: "Answers a call that rings for you: accept joins it on this device, and your other devices stop ringing; decline says no, which ends a direct call and leaves a group call going. Accepting answers as rtc.call.join does.",
      input: { type: "object", required: ["call", "accept"], additionalProperties: false, properties: { call: callId, accept: { type: "boolean" }, ...joinOptions } },
      output: { oneOf: [joinAnswerSchema, { type: "object", required: ["declined", "call"], properties: { declined: { const: true }, call: callViewSchema } }] },
    },
    run: ({ accept, ...input }, context) => service.answer(context, input.call, accept, joining(input)),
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
  const invite: Capability<{ call: string; users: string[] }> = {
    definition: {
      ...all, ...command, id: "rtc.call.invite", version: 1, module: "rtc", effect: "write", idempotent: false,
      description: "Rings more people for a group call or a meeting you are in. Each must be a member of your organization; people already in the call are left as they are. Answers the invitations made.",
      input: { type: "object", required: ["call", "users"], additionalProperties: false, properties: { call: callId, users: { type: "array", minItems: 1, maxItems: 50, items: { type: "string" }, description: "User ids of members, from the directory." } } },
      output: one("invitations", { type: "array", items: invitationViewSchema }),
    },
    run: async ({ call, users }, context) => ({ invitations: await service.invite(context, call, users) }),
  };
  const update: Capability<{ call: string; locked?: boolean; endsWithStarter?: boolean; publish?: { audio?: "everyone" | "hosts"; video?: "everyone" | "hosts"; screen?: "everyone" | "hosts" } }> = {
    definition: {
      ...all, ...command, id: "rtc.call.update", version: 1, module: "rtc", effect: "write", idempotent: true,
      description: "Changes a call's rules, as its hosts may: lock it so that nobody new comes in without a host, and let everyone or only hosts turn on their microphone, their camera or share a screen. Narrowing a rule stops the media it no longer allows at once.",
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
  const admit: Capability<{ call: string; participant: string; admit: boolean }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.admit", version: 1, module: "rtc", effect: "write", idempotent: false,
      description: "Lets someone who asks to join a call in, or not, as a host. The people waiting are the participants of rtc.call.get whose admission is waiting; the rtc.participant.waiting event says when one asks.",
      input: { type: "object", required: ["call", "participant", "admit"], additionalProperties: false, properties: { call: callId, participant: participantId, admit: { type: "boolean" } } },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, participant, admit: yes }, context) => ({ participant: await service.admit(context, call, participant, yes) }),
  };
  const remove: Capability<{ call: string; participant: string }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.remove", version: 1, module: "rtc", effect: "write", idempotent: true,
      description: "Removes someone from a call, as a host: their devices are disconnected and their media stops at once. They may ask to join again, and wait for a host.",
      input: { type: "object", required: ["call", "participant"], additionalProperties: false, properties: { call: callId, participant: participantId } },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, participant }, context) => ({ participant: await service.remove(context, call, participant) }),
  };
  const restrict: Capability<{ call: string; participant: string; stop: ("audio" | "video" | "screen")[] }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.restrict", version: 1, module: "rtc", effect: "write", idempotent: true,
      description: "Stops someone's microphone, camera or screen share, as a host. Their media stops at once; turning it on again is their own act, where the call's rules let them. Nobody's microphone is ever turned on remotely.",
      input: {
        type: "object", required: ["call", "participant", "stop"], additionalProperties: false,
        properties: { call: callId, participant: participantId, stop: { type: "array", minItems: 1, items: { enum: ["audio", "video", "screen"] } } },
      },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, participant, stop }, context) => ({ participant: await service.restrict(context, call, participant, stop) }),
  };
  const hand: Capability<{ call: string; raised: boolean }> = {
    definition: {
      ...all, ...command, id: "rtc.participant.hand", version: 1, module: "rtc", effect: "write", idempotent: true,
      description: "Raises or lowers your hand in a call you are in, so that its hosts and the others see you want to speak.",
      input: { type: "object", required: ["call", "raised"], additionalProperties: false, properties: { call: callId, raised: { type: "boolean" } } },
      output: one("participant", participantViewSchema),
    },
    run: async ({ call, raised }, context) => ({ participant: await service.hand(context, call, raised) }),
  };
  const check: Capability<Record<string, never>> = {
    definition: {
      id: "rtc.deployment.check", version: 1, module: "rtc", kind: "query", effect: "none", idempotent: true, execution: "inline", openWorld: true,
      channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true, requires: { scopes: ["admin"] },
      description: "Checks what calls need from the deployment, for its administrators: whether the media service answers, the address it announces to browsers and the ports it listens on, and whether each STUN and TURN server answers from here. It does not prove that media crosses every network; a call from outside does.",
      input: { type: "object", additionalProperties: false, properties: {} },
      output: one("checks", { type: "array", items: { type: "object", required: ["id", "state", "message"], properties: { id: { type: "string" }, state: { enum: ["ok", "warning", "failed", "not_configured"] }, message: { type: "string" } } } }),
    },
    async run() {
      const checks: { id: string; state: "ok" | "warning" | "failed" | "not_configured"; message: string }[] = [];
      const health = await deployment.health();
      if (!health.ok) checks.push({ id: "media", state: health.reason?.includes("WORKSPACE_RTC_MEDIA_URL") ? "not_configured" : "failed", message: health.reason ?? "The media service does not answer." });
      else {
        checks.push({ id: "media", state: "ok", message: `The media service answers: version ${health.version ?? "unknown"}, ${health.workers ?? 0} workers, ${health.rooms ?? 0} rooms.` });
        const address = health.announcedAddress;
        const internal = !address || /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|localhost$|::1$)/.test(address);
        checks.push({ id: "media.address", state: internal ? "warning" : "ok", message: address
          ? `Browsers are told to send media to ${address}${internal ? ", a private address: people outside this network reach it only through TURN" : ""}.`
          : "The media service announces no public address (WORKSPACE_RTC_ANNOUNCED_ADDRESS): only browsers on its own network reach it." });
        const listen = health.listen;
        if (listen) checks.push({ id: "media.ports", state: "ok", message: listen.webRtcServer ? `Listens on UDP ${listen.udp?.join(", ")} and TCP ${listen.tcp?.join(", ")}: open these in the firewall.` : `Listens on the ports ${listen.ports ?? "the system chooses"}: open them in the firewall.` });
      }
      const urls = await deployment.iceUrls();
      if (!urls.length) checks.push({ id: "turn", state: "not_configured", message: "No STUN or TURN server is set (WORKSPACE_RTC_TURN_URLS): people on networks that block UDP cannot send media." });
      else {
        if (urls.some((url) => url.startsWith("turn")) && !await deployment.turnSecret()) checks.push({ id: "turn.secret", state: "failed", message: "TURN servers are set without their secret (WORKSPACE_RTC_TURN_SECRET), so no credential can be made for them." });
        if (!urls.some((url) => /transport=tcp|^turns:/.test(url))) checks.push({ id: "turn.tcp", state: "warning", message: "No TURN server over TCP or TLS is set: networks that allow only web traffic cannot carry media." });
        for (const result of await checkIceServers(urls) as IceCheck[]) checks.push({ id: `ice:${result.url}`, state: result.state, message: result.message });
      }
      return { checks };
    },
  };
  return [get, list, ringing, join, answer, leave, end, invite, update, admit, remove, restrict, hand, check] as unknown as Capability[];
}
