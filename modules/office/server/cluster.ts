import { randomBytes } from "node:crypto";
import { MemorySessionTicketStore, UniverCollabEndpoint, type IPubSubAdapter, type ISessionTicketStore, type SessionTicketRecord } from "@univerjs-pro/collaboration-endpoint";
import type { UniverCollabService } from "@univerjs-pro/collaboration-service";
import { administrationLeftOut, type CapabilityDefinition } from "@open-workspace/core/capability";
import { WorkspaceError, type ErrorBody } from "@open-workspace/core/errors";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { BUS_RETRY_SECONDS, busDown, type Bus } from "@open-workspace/server-core/bus";

/*
 * Collaboration on several machines (N4; docs/design/cluster.md, section 6; decision 0017). The Univer Server SDK runs
 * one unit's sessions on several endpoint processes when every endpoint is given the same pub/sub and a session-ticket
 * store they share. The SDK's own adapters for Redis, `RedisPubSubAdapter` and `RedisSessionTicketStore`, come in
 * `@univerjs-pro/collaboration-cluster-redis`, which this workspace does not install; the interfaces they answer,
 * `IPubSubAdapter` and `ISessionTicketStore`, are the endpoint's own, so they are answered here on the workspace's bus
 * (`BUS`, N3), which already speaks to the cluster's Valkey, standalone or in cluster mode with sharded channels. One
 * set of connections, one state of the bus, and one place that says it is down.
 *
 * - Pub/sub: a channel of the SDK is a channel of the bus under `office.collab.`. A message is a hint, as the SDK
 *   says of its broadcasts: one published while the bus is down is lost, and clients recover what they missed from
 *   the revisions (fetch-missing), so publishing never fails a submission that the database already committed.
 * - Tickets: an opaque random string, its record kept on the bus as a value read once (`once`, GETDEL), so that a
 *   ticket handed out by one machine opens a session on any other and opens one at most. Its `customData` is stored as
 *   JSON, as the SDK's Redis store does: the request's `ExecutionContext` is plain data and comes back whole.
 */

const CHANNELS = "office.collab.";
const TICKETS = "office.collab.ticket:";

/** The SDK's pub/sub on the workspace's bus. */
export function busPubSub(bus: Bus): IPubSubAdapter {
  const stops = new Set<() => void>();
  return {
    async publish(channel, payload) {
      // `false` when the bus is down: the message is lost, which the SDK's clients recover from by revision.
      await bus.publish(CHANNELS + channel, payload);
    },
    async subscribe(channel, handler) {
      const stop = bus.subscribe(CHANNELS + channel, handler);
      stops.add(stop);
      return { dispose() { stops.delete(stop); stop(); } };
    },
    async dispose() {
      for (const stop of stops) stop();
      stops.clear();
    },
  };
}

/** The SDK's session tickets on the workspace's bus: issued on one machine, redeemed once on any. */
export function busTickets(bus: Bus): ISessionTicketStore {
  return {
    async issue(record, ttlMs) {
      const ticket = randomBytes(32).toString("base64url");
      await bus.once.put(TICKETS + ticket, JSON.stringify({ userID: record.userID, customData: record.customData }), ttlMs);
      return ticket;
    },
    async consume(ticket) {
      // Only what a ticket can look like reaches the bus.
      if (!/^[A-Za-z0-9_-]{16,128}$/.test(ticket)) return null;
      const stored = await bus.once.take(TICKETS + ticket);
      if (stored === undefined) return null;
      const parsed = JSON.parse(stored) as SessionTicketRecord;
      return { userID: parsed.userID, customData: parsed.customData ?? {} };
    },
  };
}

/** How collaboration runs on this machine, for Admin and the notes printed at start. */
export interface CollaborationNodes {
  /**
   * `one`: the endpoint serves this process alone, as on a machine of its own (the bus is in memory). `several`: it
   * shares its rooms and tickets with every machine through the bus. `refused`: the machines share a bus, but the
   * Univer license is for one node, so the SDK refused the pub/sub: the gateway still sends one document's requests to
   * one process, and what another machine commits reaches open editors only when they next ask for missing changes.
   */
  mode: "one" | "several" | "refused";
  /** The nodes the Univer license allows, `null` for no limit, as the SDK reads it from the license. */
  nodesLimit: number | null;
  /** The SDK's own view of this node against that limit, on several machines. */
  nodesStatus: string;
}

/** The SDK's own routes that begin a session: the ticket, and the WebSocket it opens. */
// A worktree's sessions begin under its own prefix (AP5), with the same two routes.
const sessionRoute = /\/universer-api\/(?:worktrees\/[^/?]+\/)?(?:user\/session-ticket|comb\/connect)(?:[/?]|$)/;

/**
 * The collaboration endpoint of this process: on several machines, given the bus's pub/sub and tickets. With a Univer
 * license for one node the SDK refuses the pub/sub at construction (its README, "License", "Nodes"); the endpoint is
 * then made without it, and Admin and the notes say why.
 */
export function collaborationNodes(service: UniverCollabService, bus: Bus | undefined, options: { log(message: string): void }) {
  const shared = Boolean(bus?.shared);
  const pubSub = shared ? busPubSub(bus!) : undefined;
  // The Worktree endpoint takes its sessions' tickets from the same store as this one (AP5), so on one machine the
  // store is made here instead of inside the endpoint.
  const ticketStore: ISessionTicketStore = shared ? busTickets(bus!) : new MemorySessionTicketStore();
  let endpoint: UniverCollabEndpoint;
  let mode: CollaborationNodes["mode"] = shared ? "several" : "one";
  if (pubSub) {
    try {
      endpoint = new UniverCollabEndpoint(service, { pubSub, ticketStore });
    } catch {
      mode = "refused";
      // Tickets on the bus still let a session open on whichever machine the WebSocket reaches.
      endpoint = new UniverCollabEndpoint(service, { ticketStore });
      options.log(service.license.nodesLimit === 1 ? "Collaboration runs without the bus between machines: the Univer license is for one node." : "The Univer SDK refused shared collaboration on this node. Local editing remains available.");
    }
  } else endpoint = new UniverCollabEndpoint(service, { ticketStore });

  return {
    endpoint, ticketStore,
    /** The bus between machines, where the license lets the endpoints use it. */
    get pubSub() { return mode === "several" ? pubSub : undefined; },
    /** Where collaboration stands on this machine. */
    state(): CollaborationNodes {
      return { mode, nodesLimit: service.license.nodesLimit, nodesStatus: mode === "several" ? endpoint.license.nodes.status : "normal" };
    },
    /**
     * Why a request that would begin a session is refused now, or `undefined`: while a shared bus is down, a new
     * session would not hear what the other machines commit, so it is refused with the bus's retryable 503 (CL-06).
     * Sessions already open go on; their clients catch up by revision once the bus is back.
     */
    refusal(url: string | undefined): { retryAfter: number; body: ErrorBody } | undefined {
      if (!shared || !sessionRoute.test(url ?? "")) return undefined;
      try {
        bus!.ready();
        return undefined;
      } catch {
        const body = busDown().toBody();
        return { retryAfter: body.retryAfter ?? BUS_RETRY_SECONDS, body };
      }
    },
    notes(): string[] {
      const limit = service.license.nodesLimit;
      if (mode === "refused") {
        if (limit !== 1) return ["The Univer SDK refused shared collaboration on this machine. Check the shared bus and the SDK license report in Admin › Apps › Office import and export."];
        return [`Collaboration on several machines needs a Univer license for several nodes; the one in use is for one, so the free tier's limits apply: each document is edited on one collab machine, and changes made on another reach open editors late. Set one in Admin › Apps › Office import and export or with \`open-workspace license set\` and start the machines again.`];
      }
      if (mode === "several" && endpoint.license.nodes.status !== "normal") {
        return [`This collab machine is beyond the ${limit ?? ""} nodes the Univer license allows (${endpoint.license.nodes.status}): new collaboration sessions will be refused once it goes offline. Set a license for more nodes with \`open-workspace license set\`.`];
      }
      return [];
    },
    async dispose() {
      await pubSub?.dispose?.();
    },
  };
}

/** Admin › Apps › Office import and export reads where collaboration stands through this, as a program may. */
export const collaborationGet: CapabilityDefinition = {
  id: "exchange.collaboration.get", version: 1, module: "exchange", kind: "query", effect: "none", idempotent: true,
  acts: [{ act: "read", resource: "workspace.cluster" }],
  requires: { scopes: ["read"] }, execution: "inline", openWorld: false, channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
  description: "Reads how the editors' collaboration runs on the machine that answers: `one` machine alone, `several` machines sharing their sessions through the bus, or `refused`, several machines whose Univer license is for one node, so that the free tier's limits apply; with the nodes the license allows and this machine's standing against them. For the deployment's administrators.",
  input: { type: "object", additionalProperties: false, properties: {} },
  output: {
    type: "object", required: ["mode", "nodesLimit", "nodesStatus"], additionalProperties: false,
    properties: {
      mode: { type: "string", enum: ["one", "several", "refused"] },
      nodesLimit: { type: ["integer", "null"], description: "The nodes the Univer license allows; null for no limit." },
      nodesStatus: { type: "string", enum: ["normal", "exceeded", "exceeded-warning", "exceeded-offlineSoon", "exceeded-offline"] },
    },
  },
};

export function collaborationCapabilities(nodes: { state(): CollaborationNodes }): Capability[] {
  return [{
    definition: collaborationGet,
    async run(_input, context) {
      if (!context.scopes.includes("admin")) throw new WorkspaceError("forbidden", "Only the deployment's administrators see how collaboration runs across machines.");
      return nodes.state();
    },
  }];
}
