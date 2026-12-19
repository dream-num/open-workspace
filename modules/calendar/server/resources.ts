import { randomUUID } from "node:crypto";
import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { instantSchema, type Instant } from "@open-workspace/core/localization";
import { administers } from "@open-workspace/core/organization";
import { expandSeries, type EventSeries } from "@open-workspace/intl/recurrence";
import { epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { atLeast, type CalendarAccess } from "./access.ts";
import type { BuildingRecord, CalendarRepository, EventRecord, EventResourceBooking, ResourceKind, ResourceRecord } from "./repository.ts";

/*
 * Conference rooms, buildings and bookable equipment resources (BP34; CAL-BP-001).
 * Administrators manage organization buildings, conference rooms and equipment resources.
 * When an event books a resource, availability is checked inside the write transaction:
 * free resources are automatically accepted; conflicting resources are automatically declined.
 */

const DAY = 86_400_000;
const HORIZON_DAYS = 180;
const LONGEST_RANGE = 400 * DAY;

export interface BuildingView {
  id: string;
  name: string;
  description?: string;
  floors: string[];
  address?: string;
  version: number;
  createdAt: Instant;
  updatedAt: Instant;
}

export interface ResourceView {
  id: string;
  kind: ResourceKind;
  name: string;
  buildingId?: string;
  buildingName?: string;
  floor?: string;
  capacity?: number;
  features: string[];
  description?: string;
  active: boolean;
  available?: boolean;
  version: number;
  createdAt: Instant;
  updatedAt: Instant;
}

export interface EventResourceView {
  id: string;
  name: string;
  kind: ResourceKind;
  buildingName?: string;
  floor?: string;
  capacity?: number;
  status: "accepted" | "declined";
}

const idSchema: JsonSchema = { type: "string", minLength: 1, maxLength: 200 };
const versionSchema: JsonSchema = { type: "integer", minimum: 0 };
const kindSchema: JsonSchema = { type: "string", enum: ["room", "equipment"], description: "Resource kind: conference room or bookable equipment." };

const buildingSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "floors", "version", "createdAt", "updatedAt"],
  properties: {
    id: idSchema, name: { type: "string" }, description: { type: "string" },
    floors: { type: "array", items: { type: "string" } }, address: { type: "string" },
    version: versionSchema, createdAt: instantSchema, updatedAt: instantSchema,
  },
};

const resourceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "kind", "name", "features", "active", "version", "createdAt", "updatedAt"],
  properties: {
    id: idSchema, kind: kindSchema, name: { type: "string" },
    buildingId: { type: "string" }, buildingName: { type: "string" }, floor: { type: "string" },
    capacity: { type: "integer", minimum: 1 }, features: { type: "array", items: { type: "string" } },
    description: { type: "string" }, active: { type: "boolean" },
    available: { type: "boolean", description: "Present when from and to are given: true when the resource has no conflicting accepted booking in that window." },
    version: versionSchema, createdAt: instantSchema, updatedAt: instantSchema,
  },
};

export const eventResourceSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["id", "name", "kind", "status"],
  properties: {
    id: idSchema, name: { type: "string" }, kind: kindSchema,
    buildingName: { type: "string" }, floor: { type: "string" }, capacity: { type: "integer", minimum: 1 },
    status: { type: "string", enum: ["accepted", "declined"], description: "Whether the resource automatically accepted the booking or declined due to a scheduling conflict." },
  },
};

const base = { version: 1, module: "calendar", execution: "inline", openWorld: false } as const;
const everywhere = { ...base, channels: ["http", "mcp", "cli", "automation"] } as const;
const query = { ...everywhere, kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] } } as const;
const adminCommand = {
  ...base, kind: "command", effect: "write", idempotent: false, requires: { scopes: ["write"] },
  channels: ["http", "cli"], leftOut: administrationLeftOut, administrative: true,
} as const;

export const resourceOperations = {
  listBuildings: {
    ...query, id: "calendar.building.list",
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Lists the organization's buildings configured for conference rooms and working locations, including floor names, addresses and versions.",
    input: { type: "object", additionalProperties: false, properties: {} },
    output: { type: "object", additionalProperties: false, required: ["buildings"], properties: { buildings: { type: "array", items: buildingSchema } } },
  },
  createBuilding: {
    ...adminCommand, id: "calendar.building.create",
    acts: [{ act: "create", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Creates an organization building for conference rooms and working locations with a name, optional floor labels, address and description. Requires administrator privileges.",
    input: {
      type: "object", additionalProperties: false, required: ["name"],
      properties: {
        name: { type: "string", minLength: 1, maxLength: 200 },
        description: { type: "string", maxLength: 1000 },
        floors: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 64 } },
        address: { type: "string", maxLength: 500 },
      },
    },
    output: buildingSchema,
  },
  updateBuilding: {
    ...adminCommand, id: "calendar.building.update",
    acts: [{ act: "edit", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Updates an organization building's name, floors, address or description using optimistic concurrency (expectedVersion). Requires administrator privileges.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "expectedVersion"],
      properties: {
        id: idSchema, expectedVersion: versionSchema,
        name: { type: "string", minLength: 1, maxLength: 200 },
        description: { type: "string", maxLength: 1000 },
        floors: { type: "array", maxItems: 100, items: { type: "string", minLength: 1, maxLength: 64 } },
        address: { type: "string", maxLength: 500 },
      },
    },
    output: buildingSchema,
  },
  deleteBuilding: {
    ...adminCommand, id: "calendar.building.delete", effect: "destructive",
    acts: [{ act: "delete", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Deletes an organization building and clears its building link from any resources referencing it. Requires administrator privileges.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
    output: { type: "object", additionalProperties: false, required: ["id", "deleted"], properties: { id: idSchema, deleted: { type: "boolean" } } },
  },
  listResources: {
    ...query, id: "calendar.resource.list",
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Lists the organization's bookable conference rooms and equipment resources, optionally filtered by kind, building, minimum capacity or feature, and optionally annotated with availability for a time range.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        kind: kindSchema,
        buildingId: { type: "string", maxLength: 200 },
        minCapacity: { type: "integer", minimum: 1, maximum: 10000 },
        feature: { type: "string", maxLength: 100 },
        includeInactive: { type: "boolean", description: "Include inactive resources (administrators only)." },
        from: { ...instantSchema, description: "Optional start instant to evaluate live booking availability." },
        to: { ...instantSchema, description: "Optional end instant to evaluate live booking availability." },
        excludeEventId: { type: "string", maxLength: 200, description: "Optional event ID to exclude when checking availability while editing an existing event." },
      },
    },
    output: { type: "object", additionalProperties: false, required: ["resources"], properties: { resources: { type: "array", items: resourceSchema } } },
  },
  createResource: {
    ...adminCommand, id: "calendar.resource.create",
    acts: [{ act: "create", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Creates a bookable conference room or equipment resource in the organization with optional building, floor, seating capacity and feature tags. Requires administrator privileges.",
    input: {
      type: "object", additionalProperties: false, required: ["kind", "name"],
      properties: {
        kind: kindSchema,
        name: { type: "string", minLength: 1, maxLength: 200 },
        buildingId: { type: "string", maxLength: 200 },
        floor: { type: "string", maxLength: 64 },
        capacity: { type: "integer", minimum: 1, maximum: 10000 },
        features: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 100 } },
        description: { type: "string", maxLength: 1000 },
        active: { type: "boolean" },
      },
    },
    output: resourceSchema,
  },
  updateResource: {
    ...adminCommand, id: "calendar.resource.update",
    acts: [{ act: "edit", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Updates a conference room or equipment resource's name, building, floor, capacity, features, description or active state using optimistic concurrency. Requires administrator privileges.",
    input: {
      type: "object", additionalProperties: false, required: ["id", "expectedVersion"],
      properties: {
        id: idSchema, expectedVersion: versionSchema,
        kind: kindSchema,
        name: { type: "string", minLength: 1, maxLength: 200 },
        buildingId: { type: ["string", "null"], maxLength: 200 },
        floor: { type: ["string", "null"], maxLength: 64 },
        capacity: { type: ["integer", "null"], minimum: 1, maximum: 10000 },
        features: { type: "array", maxItems: 50, items: { type: "string", minLength: 1, maxLength: 100 } },
        description: { type: ["string", "null"], maxLength: 1000 },
        active: { type: "boolean" },
      },
    },
    output: resourceSchema,
  },
  deleteResource: {
    ...adminCommand, id: "calendar.resource.delete", effect: "destructive",
    acts: [{ act: "delete", resource: "calendar.calendar", reaches: ["people"] }],
    description: "Deletes a conference room or equipment resource and removes its bookings from events. Requires administrator privileges.",
    input: { type: "object", additionalProperties: false, required: ["id"], properties: { id: idSchema } },
    output: { type: "object", additionalProperties: false, required: ["id", "deleted"], properties: { id: idSchema, deleted: { type: "boolean" } } },
  },
  resourceAvailability: {
    ...query, id: "calendar.resource.availability",
    acts: [{ act: "read", resource: "calendar.calendar" }],
    description: "Checks live availability and merged busy intervals for one or more bookable rooms or equipment resources over a requested time range.",
    input: {
      type: "object", additionalProperties: false, required: ["resources", "from", "to"],
      properties: {
        resources: { type: "array", minItems: 1, maxItems: 50, items: idSchema },
        from: instantSchema,
        to: instantSchema,
        excludeEventId: { type: "string", maxLength: 200 },
      },
    },
    output: {
      type: "object", additionalProperties: false, required: ["from", "to", "resources"],
      properties: {
        from: instantSchema, to: instantSchema,
        resources: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["id", "name", "kind", "available", "busy"],
            properties: {
              id: idSchema, name: { type: "string" }, kind: kindSchema, available: { type: "boolean" },
              busy: { type: "array", items: { type: "object", additionalProperties: false, required: ["start", "end"], properties: { start: instantSchema, end: instantSchema } } },
            },
          },
        },
      },
    },
  },
} satisfies Record<string, CapabilityDefinition>;

export const resourceEvents = {
  buildingChanged: {
    type: "calendar.building.changed", version: 1, resource: "calendar.calendar",
    description: "An organization building used for conference rooms and working locations was created, updated or deleted.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "action"],
      properties: { id: idSchema, action: { type: "string", enum: ["created", "updated", "deleted"] }, version: versionSchema },
    },
  },
  resourceChanged: {
    type: "calendar.resource.changed", version: 1, resource: "calendar.calendar",
    description: "An organization conference room or bookable equipment resource was created, updated or deleted.",
    data: {
      type: "object", additionalProperties: false, required: ["id", "kind", "action"],
      properties: { id: idSchema, kind: kindSchema, action: { type: "string", enum: ["created", "updated", "deleted"] }, version: versionSchema },
    },
  },
} satisfies Record<string, EventDefinition>;

function requireAdmin(context: ExecutionContext) {
  if (!administers(context.role) && !context.scopes.includes("admin")) {
    throw new WorkspaceError("forbidden", "Only an organization administrator manages Calendar buildings and bookable resources.");
  }
}

export function buildingView(record: BuildingRecord): BuildingView {
  return {
    id: record.id, name: record.name, floors: record.floors, version: record.version,
    createdAt: instant(record.createdAt), updatedAt: instant(record.updatedAt),
    ...(record.description ? { description: record.description } : {}),
    ...(record.address ? { address: record.address } : {}),
  };
}

export function resourceView(record: ResourceRecord, buildings: Map<string, BuildingRecord>, available?: boolean): ResourceView {
  const building = record.buildingId ? buildings.get(record.buildingId) : undefined;
  return {
    id: record.id, kind: record.kind, name: record.name, features: record.features, active: record.active,
    version: record.version, createdAt: instant(record.createdAt), updatedAt: instant(record.updatedAt),
    ...(record.buildingId ? { buildingId: record.buildingId } : {}),
    ...(building ? { buildingName: building.name } : {}),
    ...(record.floor ? { floor: record.floor } : {}),
    ...(record.capacity !== undefined ? { capacity: record.capacity } : {}),
    ...(record.description ? { description: record.description } : {}),
    ...(available !== undefined ? { available } : {}),
  };
}

/** Expand an event series into concrete millisecond intervals for conflict checking. */
export function eventIntervals(time: ITimeService, series: EventSeries, from: number, to: number): [number, number][] {
  const window = { from: instant(from), to: instant(to), viewerZone: "UTC", limit: 250 };
  let occurrences;
  try { occurrences = expandSeries(time, series, window); }
  catch {
    const { recurrence: _rule, ...single } = series;
    occurrences = expandSeries(time, single, window);
  }
  return occurrences
    .map((occ): [number, number] => [epochMilliseconds(occ.start), epochMilliseconds(occ.end)])
    .filter(([s, e]) => e > s);
}

/** Return excludeEventId only if it names an event the caller may read (prevents blind exclusion probing). */
export async function readableExcludeEventId(
  repository: CalendarRepository, access: CalendarAccess, context: ExecutionContext, excludeEventId?: string,
): Promise<string | undefined> {
  if (!excludeEventId) return undefined;
  const record = await repository.event(context.workspace, excludeEventId);
  if (!record) return undefined;
  const reach = await access.event(context, record);
  return reach.invited || atLeast(reach.level, "read") ? record.id : undefined;
}

/** Compute merged busy spans for each requested resource ID over `[from, to]`. */
export async function resourceBusyMap(
  store: CalendarRepository, time: ITimeService, workspace: string, resourceIds: string[], from: number, to: number, excludeEventId?: string,
): Promise<Map<string, [number, number][]>> {
  const result = new Map<string, [number, number][]>(resourceIds.map((id) => [id, []]));
  if (resourceIds.length === 0) return result;
  const booked = await store.resourceEvents(workspace, resourceIds, from, to);
  for (const event of booked) {
    if (excludeEventId && event.id === excludeEventId) continue;
    const intervals = eventIntervals(time, event.series, from, to);
    for (const booking of event.resources ?? []) {
      if (booking.status !== "accepted") continue;
      const list = result.get(booking.resourceId);
      if (!list) continue;
      for (const [s, e] of intervals) {
        const clampedStart = Math.max(from, s), clampedEnd = Math.min(to, e);
        if (clampedEnd > clampedStart) list.push([clampedStart, clampedEnd]);
      }
    }
  }
  for (const [id, spans] of result) {
    spans.sort((a, b) => a[0] - b[0]);
    const merged: [number, number][] = [];
    for (const span of spans) {
      const last = merged.at(-1);
      if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1]);
      else merged.push(span);
    }
    result.set(id, merged);
  }
  return result;
}

function intervalsOverlap(a: [number, number][], b: [number, number][]): boolean {
  for (const [s1, e1] of a) {
    for (const [s2, e2] of b) {
      if (s1 < e2 && s2 < e1) return true;
    }
  }
  return false;
}

/**
 * Conflict-preventing booking for conference rooms & equipment (BP34):
 * validates that requested resources exist and are active in the workspace,
 * then checks each resource against existing accepted bookings inside the transaction.
 * Free resources are auto-accepted; conflicting resources are auto-declined.
 */
export async function resolveResourceBookings(
  store: CalendarRepository, time: ITimeService, workspace: string, resourceIds: string[], series: EventSeries,
  firstAt: number, lastAt: number | null, excludeEventId?: string,
): Promise<EventResourceBooking[]> {
  const unique = [...new Set(resourceIds.map((id) => id.trim()).filter(Boolean))];
  if (unique.length === 0) return [];
  const allResources = await store.resources(workspace);
  const byId = new Map(allResources.map((r) => [r.id, r]));
  for (const id of unique) {
    const found = byId.get(id);
    if (!found || !found.active) {
      throw new WorkspaceError("not_found", `Resource ${id} does not exist or is inactive in this organization. calendar.resource.list names bookable resources.`, { hintCapabilities: ["calendar.resource.list"] });
    }
  }
  const nowMs = epochMilliseconds(time.now());
  const from = lastAt === null && firstAt < nowMs - 2 * DAY ? nowMs - 2 * DAY : firstAt;
  const to = lastAt !== null ? Math.min(lastAt, from + HORIZON_DAYS * DAY) : from + HORIZON_DAYS * DAY;
  const candidateIntervals = eventIntervals(time, series, from, to);
  const busyMap = await resourceBusyMap(store, time, workspace, unique, from, to, excludeEventId);
  return unique.map((resourceId) => {
    const busy = busyMap.get(resourceId) ?? [];
    const conflicts = intervalsOverlap(candidateIntervals, busy);
    return { resourceId, status: conflicts ? "declined" : "accepted" };
  });
}

/** Resolve EventResourceBooking[] into displayable EventResourceView[]. */
export async function eventResourceViews(
  repository: CalendarRepository, workspace: string, bookings: EventResourceBooking[] | undefined,
): Promise<EventResourceView[] | undefined> {
  if (!bookings || bookings.length === 0) return undefined;
  const resources = await repository.resources(workspace, bookings.map(booking => booking.resourceId));
  const buildings = resources.some(resource => resource.buildingId) ? await repository.buildings(workspace) : [];
  const resMap = new Map(resources.map((r) => [r.id, r]));
  const bldMap = new Map(buildings.map((b) => [b.id, b]));
  const views: EventResourceView[] = [];
  for (const booking of bookings) {
    const res = resMap.get(booking.resourceId);
    if (!res) continue;
    const bld = res.buildingId ? bldMap.get(res.buildingId) : undefined;
    views.push({
      id: res.id, name: res.name, kind: res.kind, status: booking.status,
      ...(bld ? { buildingName: bld.name } : {}),
      ...(res.floor ? { floor: res.floor } : {}),
      ...(res.capacity !== undefined ? { capacity: res.capacity } : {}),
    });
  }
  return views.length > 0 ? views : undefined;
}

export function resourceCapabilities(repository: CalendarRepository, access: CalendarAccess, events: Events, time: ITimeService): Capability[] {
  const capability = <Input,>(definition: CapabilityDefinition, run: (input: Input, context: ExecutionContext) => unknown): Capability => ({ definition, run: run as Capability["run"] });
  const now = () => epochMilliseconds(time.now());
  const cleanList = (items?: string[]) => [...new Set((items ?? []).map((item) => item.trim()).filter(Boolean))];
  const ops = resourceOperations;

  return [
    capability<Record<string, never>>(ops.listBuildings, async (_input, context) => {
      const buildings = await repository.buildings(context.workspace);
      return { buildings: buildings.map(buildingView) };
    }),
    capability<{ name: string; description?: string; floors?: string[]; address?: string }>(ops.createBuilding, async (input, context) => {
      requireAdmin(context);
      const name = input.name.trim();
      if (!name) throw new WorkspaceError("invalid_input", "A building needs a name.");
      const at = now();
      const record: BuildingRecord = {
        id: `bld-${randomUUID()}`, workspace: context.workspace, name, floors: cleanList(input.floors),
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        ...(input.address?.trim() ? { address: input.address.trim() } : {}),
        version: 1, createdAt: at, updatedAt: at,
      };
      await repository.atomically(async (store) => {
        await store.putBuilding(record);
        await events.publish(context, resourceEvents.buildingChanged.type, { id: record.id, action: "created", version: 1 }, { subject: record.id });
      });
      return buildingView(record);
    }),
    capability<{ id: string; expectedVersion: number; name?: string; description?: string; floors?: string[]; address?: string }>(ops.updateBuilding, async (input, context) => {
      requireAdmin(context);
      const updated = await repository.atomically(async (store) => {
        const current = await store.building(context.workspace, input.id);
        if (!current) throw new WorkspaceError("not_found", `Building ${input.id} does not exist.`);
        if (current.version !== input.expectedVersion) throw new WorkspaceError("conflict", `${current.name} is at version ${current.version}. Read it again before updating.`);
        const name = input.name !== undefined ? input.name.trim() : current.name;
        if (!name) throw new WorkspaceError("invalid_input", "A building needs a name.");
        const { description: _d, address: _a, ...rest } = current;
        const description = input.description !== undefined ? input.description.trim() : current.description;
        const address = input.address !== undefined ? input.address.trim() : current.address;
        const next: BuildingRecord = {
          ...rest, name, floors: input.floors !== undefined ? cleanList(input.floors) : current.floors,
          ...(description ? { description } : {}), ...(address ? { address } : {}),
          version: current.version + 1, updatedAt: now(),
        };
        await store.putBuilding(next);
        await events.publish(context, resourceEvents.buildingChanged.type, { id: next.id, action: "updated", version: next.version }, { subject: next.id });
        return next;
      });
      return buildingView(updated);
    }),
    capability<{ id: string }>(ops.deleteBuilding, async (input, context) => {
      requireAdmin(context);
      await repository.atomically(async (store) => {
        const current = await store.building(context.workspace, input.id);
        if (!current) throw new WorkspaceError("not_found", `Building ${input.id} does not exist.`);
        await store.removeBuilding(context.workspace, current.id);
        await events.publish(context, resourceEvents.buildingChanged.type, { id: current.id, action: "deleted" }, { subject: current.id });
      });
      return { id: input.id, deleted: true };
    }),
    capability<{ kind?: ResourceKind; buildingId?: string; minCapacity?: number; feature?: string; includeInactive?: boolean; from?: Instant; to?: Instant; excludeEventId?: string }>(ops.listResources, async (input, context) => {
      const [allResources, allBuildings] = await Promise.all([repository.resources(context.workspace), repository.buildings(context.workspace)]);
      const buildingMap = new Map(allBuildings.map((b) => [b.id, b]));
      const isAdmin = administers(context.role) || context.scopes.includes("admin");
      const showInactive = Boolean(input.includeInactive && isAdmin);
      const featureFilter = input.feature?.trim().toLowerCase();
      let filtered = allResources.filter((r) => {
        if (!showInactive && !r.active) return false;
        if (input.kind && r.kind !== input.kind) return false;
        if (input.buildingId && r.buildingId !== input.buildingId) return false;
        if (input.minCapacity !== undefined && (r.capacity ?? 0) < input.minCapacity) return false;
        if (featureFilter && !r.features.some((f) => f.toLowerCase().includes(featureFilter))) return false;
        return true;
      });
      let busyMap: Map<string, [number, number][]> | undefined;
      if (input.from !== undefined || input.to !== undefined) {
        if (!input.from || !input.to) throw new WorkspaceError("invalid_input", "Provide both from and to when checking live resource availability.");
        const from = epochMilliseconds(input.from), to = epochMilliseconds(input.to);
        if (to <= from) throw new WorkspaceError("invalid_input", "to must be later than from.");
        if (to - from > LONGEST_RANGE) throw new WorkspaceError("invalid_input", "Ask for at most 400 days at a time.");
        const safeExcludeId = await readableExcludeEventId(repository, access, context, input.excludeEventId);
        busyMap = await resourceBusyMap(repository, time, context.workspace, filtered.map((r) => r.id), from, to, safeExcludeId);
      }
      return {
        resources: filtered.map((r) => resourceView(r, buildingMap, busyMap ? (busyMap.get(r.id)?.length ?? 0) === 0 : undefined)),
      };
    }),
    capability<{ kind: ResourceKind; name: string; buildingId?: string; floor?: string; capacity?: number; features?: string[]; description?: string; active?: boolean }>(ops.createResource, async (input, context) => {
      requireAdmin(context);
      const name = input.name.trim();
      if (!name) throw new WorkspaceError("invalid_input", "A resource needs a name.");
      const at = now();
      const record: ResourceRecord = {
        id: `res-${randomUUID()}`, workspace: context.workspace, kind: input.kind, name,
        ...(input.buildingId ? { buildingId: input.buildingId } : {}),
        ...(input.floor?.trim() ? { floor: input.floor.trim() } : {}),
        ...(input.capacity !== undefined ? { capacity: input.capacity } : {}),
        features: cleanList(input.features),
        ...(input.description?.trim() ? { description: input.description.trim() } : {}),
        active: input.active ?? true, version: 1, createdAt: at, updatedAt: at,
      };
      const buildingMap = await repository.atomically(async (store) => {
        const buildings = await store.buildings(context.workspace);
        const map = new Map(buildings.map((b) => [b.id, b]));
        if (input.buildingId && !map.has(input.buildingId)) {
          throw new WorkspaceError("not_found", `Building ${input.buildingId} does not exist in this organization.`);
        }
        await store.putResource(record);
        await events.publish(context, resourceEvents.resourceChanged.type, { id: record.id, kind: record.kind, action: "created", version: 1 }, { subject: record.id });
        return map;
      });
      return resourceView(record, buildingMap);
    }),
    capability<{ id: string; expectedVersion: number; kind?: ResourceKind; name?: string; buildingId?: string | null; floor?: string | null; capacity?: number | null; features?: string[]; description?: string | null; active?: boolean }>(ops.updateResource, async (input, context) => {
      requireAdmin(context);
      const { next: updated, buildingMap } = await repository.atomically(async (store) => {
        const buildings = await store.buildings(context.workspace);
        const map = new Map(buildings.map((b) => [b.id, b]));
        if (input.buildingId && !map.has(input.buildingId)) {
          throw new WorkspaceError("not_found", `Building ${input.buildingId} does not exist in this organization.`);
        }
        const current = await store.resource(context.workspace, input.id);
        if (!current) throw new WorkspaceError("not_found", `Resource ${input.id} does not exist.`);
        if (current.version !== input.expectedVersion) throw new WorkspaceError("conflict", `${current.name} is at version ${current.version}. Read it again before updating.`);
        const name = input.name !== undefined ? input.name.trim() : current.name;
        if (!name) throw new WorkspaceError("invalid_input", "A resource needs a name.");
        const { buildingId: _b, floor: _f, capacity: _c, description: _d, ...rest } = current;
        const buildingId = input.buildingId === null ? undefined : input.buildingId ?? current.buildingId;
        const floor = input.floor === null ? undefined : input.floor !== undefined ? input.floor.trim() || undefined : current.floor;
        const capacity = input.capacity === null ? undefined : input.capacity ?? current.capacity;
        const description = input.description === null ? undefined : input.description !== undefined ? input.description.trim() || undefined : current.description;
        const next: ResourceRecord = {
          ...rest, kind: input.kind ?? current.kind, name,
          ...(buildingId ? { buildingId } : {}), ...(floor ? { floor } : {}),
          ...(capacity !== undefined ? { capacity } : {}),
          features: input.features !== undefined ? cleanList(input.features) : current.features,
          ...(description ? { description } : {}),
          active: input.active ?? current.active, version: current.version + 1, updatedAt: now(),
        };
        await store.putResource(next);
        await events.publish(context, resourceEvents.resourceChanged.type, { id: next.id, kind: next.kind, action: "updated", version: next.version }, { subject: next.id });
        return { next, buildingMap: map };
      });
      return resourceView(updated, buildingMap);
    }),
    capability<{ id: string }>(ops.deleteResource, async (input, context) => {
      requireAdmin(context);
      await repository.atomically(async (store) => {
        const current = await store.resource(context.workspace, input.id);
        if (!current) throw new WorkspaceError("not_found", `Resource ${input.id} does not exist.`);
        await store.removeResource(context.workspace, current.id);
        await events.publish(context, resourceEvents.resourceChanged.type, { id: current.id, kind: current.kind, action: "deleted" }, { subject: current.id });
      });
      return { id: input.id, deleted: true };
    }),
    capability<{ resources: string[]; from: Instant; to: Instant; excludeEventId?: string }>(ops.resourceAvailability, async (input, context) => {
      const from = epochMilliseconds(input.from), to = epochMilliseconds(input.to);
      if (to <= from) throw new WorkspaceError("invalid_input", "to must be later than from.");
      if (to - from > LONGEST_RANGE) throw new WorkspaceError("invalid_input", "Ask for at most 400 days at a time.");
      const unique = [...new Set(input.resources)];
      const allResources = await repository.resources(context.workspace);
      const byId = new Map(allResources.map((r) => [r.id, r]));
      const existing = unique.filter((id) => byId.has(id));
      const safeExcludeId = await readableExcludeEventId(repository, access, context, input.excludeEventId);
      const busyMap = await resourceBusyMap(repository, time, context.workspace, existing, from, to, safeExcludeId);
      return {
        from: instant(from), to: instant(to),
        resources: existing.map((id) => {
          const res = byId.get(id)!;
          const busy = busyMap.get(id) ?? [];
          return {
            id: res.id, name: res.name, kind: res.kind, available: res.active && busy.length === 0,
            busy: busy.map(([start, end]) => ({ start: instant(start), end: instant(end) })),
          };
        }),
      };
    }),
  ];
}
