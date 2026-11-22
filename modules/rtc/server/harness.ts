import { randomUUID } from "node:crypto";
import type { AdmissionDecision, CallOrigin, CallView } from "@open-workspace/core/call";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { CallOriginRules } from "@open-workspace/server-core/calls";
import { createEvents } from "@open-workspace/server-core/events";
import { memoryOutbox } from "@open-workspace/server-core/events/repository";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import type { Memberships } from "@open-workspace/server-core/memberships";
import { rtcEvents } from "./definitions.ts";
import { MediaRefusal, type MediaInput, type MediaProvider } from "./media.ts";
import { memoryRtc } from "./memory.ts";
import { createCallService, type CallLimits } from "./service.ts";

/*
 * What the RTC module's tests share: a call service on the memory store, with an event bus, a directory of people, an
 * origin whose rules the test sets, a clock it moves, and a media service that keeps what it was asked to make by
 * call, endpoint and epoch, and refuses what another endpoint or an old epoch names, as services/media does.
 */

export const people = { ada: "Ada Lovelace", grace: "Grace Hopper", alan: "Alan Turing", hedy: "Hedy Lamarr", guest: "Gus Guest" } as Record<string, string>;
export const as = (user: string, role: ExecutionContext["role"] = user === "guest" ? "guest" : "member"): ExecutionContext => ({
  workspace: "default", role, actor: { id: user, name: people[user] ?? user, kind: "person" }, scopes: ["read", "write"], channel: "page", requestId: randomUUID(),
});

export interface FakeMedia extends MediaProvider {
  calls: { method: string; input: MediaInput }[];
  objects: Map<string, { kind: string; call: string; endpoint: string; epoch: number }>;
  configured: boolean;
  /** Forgets every room, as a media service that restarted does. */
  restart(): void;
  /** Makes the next command of this method time out after doing it, as a lost answer does. */
  loseNext?: string;
}

export function fakeMedia(): FakeMedia {
  const rooms = new Map<string, { id: string; epoch: number }>();
  const objects = new Map<string, { kind: string; call: string; endpoint: string; epoch: number }>();
  const operations = new Map<string, unknown>();
  const media: FakeMedia = {
    id: "mediasoup", calls: [], objects, configured: true,
    async settings() { return media.configured ? { url: "http://media.test", secret: "s" } : undefined; },
    async health() { return media.configured ? { ok: true, node: "n1", version: "test", workers: 1, rooms: rooms.size } : { ok: false, reason: "No media service." }; },
    async call<T>(method: string, input: MediaInput): Promise<T> {
      media.calls.push({ method, input });
      if (method === "operation.get") return (operations.has(input.operationId!) ? { state: "done", result: operations.get(input.operationId!) } : { state: "unknown" }) as T;
      if (input.operationId && operations.has(input.operationId)) return operations.get(input.operationId) as T;
      const room = rooms.get(input.call);
      const result = await (async (): Promise<unknown> => {
        if (method === "room.ensure") {
          if (room && room.epoch > input.epoch) throw new MediaRefusal("stale_epoch", "old epoch");
          if (!room || room.epoch < input.epoch) rooms.set(input.call, { id: randomUUID(), epoch: input.epoch });
          return { room: rooms.get(input.call)!.id, node: "n1", rtpCapabilities: { codecs: [] } };
        }
        if (!room) throw new MediaRefusal("not_found", "No such room.");
        if (room.epoch !== input.epoch) throw new MediaRefusal("stale_epoch", "old epoch");
        const own = (id: unknown) => {
          const found = objects.get(String(id));
          if (!found || found.call !== input.call || found.epoch !== input.epoch) throw new MediaRefusal("not_found", "No such object.");
          if (found.endpoint !== input.endpoint) throw new MediaRefusal("forbidden", "Not this endpoint's.");
          return found;
        };
        const make = (kind: string) => { const id = randomUUID(); objects.set(id, { kind, call: input.call, endpoint: input.endpoint!, epoch: input.epoch }); return id; };
        const payload = input.payload ?? {};
        switch (method) {
          case "transport.create": return { id: make("transport"), iceParameters: {}, iceCandidates: [], dtlsParameters: {} };
          case "transport.connect": own(payload.transport); return { connected: true };
          case "transport.restartIce": own(payload.transport); return { iceParameters: { usernameFragment: randomUUID() } };
          case "producer.create": own(payload.transport); return { id: make("producer") };
          case "producer.pause": case "producer.resume": own(payload.producer); return {};
          case "producer.close": own(payload.producer); objects.delete(String(payload.producer)); return {};
          case "consumer.create": {
            own(payload.transport);
            const producer = objects.get(String(payload.producer));
            if (!producer || producer.call !== input.call || producer.epoch !== input.epoch) throw new MediaRefusal("not_found", "No such producer here.");
            return { id: make("consumer"), kind: "audio", rtpParameters: {} };
          }
          case "consumer.resume": case "consumer.pause": case "consumer.close": own(payload.consumer); return {};
          case "endpoint.close": for (const [id, entry] of objects) if (entry.endpoint === input.endpoint) objects.delete(id); return {};
          case "endpoint.renew": return { renewed: (payload.endpoints as string[]).length };
          case "room.close": rooms.delete(input.call); return {};
          default: throw new MediaRefusal("unsupported", method);
        }
      })();
      if (input.operationId) operations.set(input.operationId, result);
      if (media.loseNext === method) {
        media.loseNext = undefined;
        throw new WorkspaceError("unavailable", "timed out");
      }
      return result as T;
    },
    restart() { rooms.clear(); objects.clear(); operations.clear(); },
  };
  return media;
}

/** An origin whose rules the test sets: members join, guests wait, strangers are refused, `hosts` (Ada unless said) are hosts. */
export function testOrigin(type = "test.room", rules: { hosts?: string[]; strangers?: string[]; waits?: string[] } = { hosts: ["ada"] }): CallOriginRules & { asked: string[] } {
  const asked: string[] = [];
  return {
    type, asked,
    async admit(context: ExecutionContext, _origin: CallOrigin, _call: CallView): Promise<AdmissionDecision> {
      asked.push(context.actor.id);
      if (rules.strangers?.includes(context.actor.id)) return { outcome: "deny", role: "participant", reason: "Not a member of this room", source: "room.member" };
      if (rules.hosts?.includes(context.actor.id)) return { outcome: "admit", role: "host", reason: "Runs the room", source: "room.host" };
      if (context.role === "guest" || rules.waits?.includes(context.actor.id)) return { outcome: "wait", role: "guest", reason: "Guests ask to join", source: "room.guest" };
      return { outcome: "admit", role: "participant", reason: "A member of the room", source: "room.member" };
    },
    async title() { return "Room"; },
  };
}

export const defaultLimits: CallLimits = { participants: 16, ringSeconds: 45, emptyGraceSeconds: 30, reconnectGraceSeconds: 30, seatsPerAccount: 1, joinGrantSeconds: 60 };

export function setUp(options: { limits?: Partial<CallLimits>; origin?: CallOriginRules } = {}) {
  const repository = memoryRtc();
  const tasks = createTasks({ repository: memoryTasks() });
  const events = createEvents({ outbox: memoryOutbox(), tasks });
  events.declare("rtc", rtcEvents);
  const clock = { now: 1_000_000 };
  const media = fakeMedia();
  const memberships = {
    async people(_workspace: string, ids: string[]) { return ids.filter((id) => people[id]).map((id) => ({ id, name: people[id] })); },
    async roles(_workspace: string, ids: string[]) { return new Map(ids.filter((id) => people[id]).map((id) => [id, id === "guest" ? "guest" as const : "member" as const])); },
  } as unknown as Memberships;
  const grantKey = Buffer.alloc(32, 7);
  const errors: unknown[] = [];
  const service = createCallService({
    repository, media, events, memberships, grantKey, now: () => clock.now,
    limits: async () => ({ ...defaultLimits, ...options.limits }), iceServers: async () => [],
    log: (error) => { errors.push(error); },
  });
  const origin = options.origin ?? testOrigin();
  service.origin(origin);
  const published = async (type?: string) => (await events.list({ workspace: "default", limit: 500 })).filter((event) => !type || event.type === type).reverse();
  return { repository, events, service, clock, media, grantKey, origin, published, errors };
}
