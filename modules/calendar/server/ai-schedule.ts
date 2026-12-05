import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { instantSchema, plainDateSchema, timeZoneSchema, type Instant, type PlainDate, type TimeZoneId } from "@open-workspace/core/localization";
import { addDays, dateOf, epochMilliseconds, instant, isInstant, isPlainDate, parsePlainDate, plainDate, type ITimeService } from "@open-workspace/intl/time";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Memberships } from "@open-workspace/server-core/memberships";
import type { ModelService } from "@open-workspace/server-core/models";
import { CALENDAR, primaryId, type CalendarAccess } from "./access.ts";
import type { CalendarRepository } from "./repository.ts";
import { readableExcludeEventId, resourceBusyMap } from "./resources.ts";
import { openings, schedulingUse, type AvailabilityForScheduling } from "./scheduling.ts";
import { dateList, resolvePersonWorkLocations } from "./work-locations.ts";

/*
 * Smart AI scheduling assistant (BP34; CAL-BP-006):
 * Extends Calendar's AI scheduling to support natural-language scheduling requests, multi-attendee
 * group scheduling, rescheduling existing events (excluding the event's own busy span), working hours,
 * working locations, and bookable conference room recommendations through modules/models (`calendar.scheduling`).
 * Never leaks private event titles or member names to the model; rechecks permissions and openings
 * immediately before model dispatch and before returning suggestions.
 */

const MINUTE = 60_000;
type Span = [number, number];

export interface AiScheduleInput {
  prompt?: string;
  attendees?: string[];
  date?: PlainDate;
  days?: number;
  timeZone: TimeZoneId;
  durationMinutes?: number;
  preferredStart?: string;
  maxSuggestions?: number;
  needRoom?: boolean;
  minCapacity?: number;
  requiredFeatures?: string[];
  excludeEventId?: string;
}

export interface AiScheduleSuggestion {
  start: Instant;
  end: Instant;
  reason: string;
  room?: { id: string; name: string; buildingName?: string; floor?: string; capacity?: number };
  workLocations?: { kind: string; count: number }[];
}

export interface AiScheduleAnswer {
  state: "suggested" | "noCommonTime" | "unavailable";
  draft?: { title?: string; durationMinutes: number; description?: string };
  suggestions: AiScheduleSuggestion[];
}

const aiScheduleInputSchema: JsonSchema & { type: "object" } = {
  type: "object", additionalProperties: false, required: ["timeZone"],
  properties: {
    prompt: { type: "string", maxLength: 1000, description: "Natural-language scheduling request, such as '1-hour design review tomorrow afternoon with a conference room'." },
    attendees: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 200 }, description: "Workspace member IDs to schedule with (supports 1:1 and group meetings)." },
    date: { ...plainDateSchema, description: "First date to search (YYYY-MM-DD). Left out: today in timeZone." },
    days: { type: "integer", minimum: 1, maximum: 14, description: "Number of consecutive days to search (default 3)." },
    timeZone: timeZoneSchema,
    durationMinutes: { type: "integer", minimum: 15, maximum: 480, description: "Meeting duration in minutes (default 30, or inferred from prompt)." },
    preferredStart: { type: "string", pattern: "^(?:[01][0-9]|2[0-3]):[0-5][0-9]$", description: "Optional preferred local start time HH:MM." },
    maxSuggestions: { type: "integer", minimum: 1, maximum: 5, description: "Maximum ranked time and room suggestions to return (default 3)." },
    needRoom: { type: "boolean", description: "When true, only propose slots with an available matching conference room and include the best room recommendation." },
    minCapacity: { type: "integer", minimum: 1, maximum: 10000, description: "Minimum conference room seating capacity." },
    requiredFeatures: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 100 }, description: "Required conference room features (for example Projector or Whiteboard)." },
    excludeEventId: { type: "string", maxLength: 200, description: "Existing event ID when rescheduling, so its current busy interval and room booking are excluded." },
  },
};

const aiScheduleOutputSchema: JsonSchema = {
  type: "object", additionalProperties: false, required: ["state", "suggestions"],
  properties: {
    state: { type: "string", enum: ["suggested", "noCommonTime", "unavailable"] },
    draft: {
      type: "object", additionalProperties: false, required: ["durationMinutes"],
      properties: { title: { type: "string" }, durationMinutes: { type: "integer" }, description: { type: "string" } },
    },
    suggestions: {
      type: "array",
      items: {
        type: "object", additionalProperties: false, required: ["start", "end", "reason"],
        properties: {
          start: instantSchema, end: instantSchema, reason: { type: "string" },
          room: {
            type: "object", additionalProperties: false, required: ["id", "name"],
            properties: {
              id: { type: "string" }, name: { type: "string" }, buildingName: { type: "string" },
              floor: { type: "string" }, capacity: { type: "integer" },
            },
          },
          workLocations: {
            type: "array",
            items: { type: "object", additionalProperties: false, required: ["kind", "count"], properties: { kind: { type: "string" }, count: { type: "integer" } } },
          },
        },
      },
    },
  },
};

export const aiScheduleDefinition: CapabilityDefinition = {
  id: "calendar.ai.schedule", module: "calendar", version: 1,
  channels: ["http", "mcp", "cli", "automation"],
  kind: "query", execution: "inline", effect: "none", idempotent: true, openWorld: true,
  description: "Smart AI scheduling assistant: combines a natural-language request with attendees' live free/busy, working hours, working locations and bookable room availability to recommend up to 5 optimal meeting slots, rooms and an unsaved event draft.",
  input: aiScheduleInputSchema, output: aiScheduleOutputSchema,
  requires: { scopes: ["read"] },
  acts: [{ act: "read", resource: CALENDAR, reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
};

/** Infer meeting duration in minutes from natural-language prompt when not explicitly given. */
function inferDurationMinutes(prompt?: string): number {
  if (!prompt) return 30;
  const hourMatch = prompt.match(/\b(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/i);
  if (hourMatch) {
    const mins = Math.round(Number(hourMatch[1]) * 60);
    if (mins >= 15 && mins <= 480) return mins;
  }
  const minMatch = prompt.match(/\b(\d+)\s*(?:minutes?|mins?|m)\b/i);
  if (minMatch) {
    const mins = Number(minMatch[1]);
    if (mins >= 15 && mins <= 480) return mins;
  }
  return 30;
}

export function aiScheduleCapability(options: {
  time: ITimeService;
  repository: CalendarRepository;
  access: CalendarAccess;
  memberships?: Memberships;
  models: () => ModelService | undefined;
  registry: () => CapabilityRegistry | undefined;
  workingLocationEnabled?: (workspace: string) => Promise<boolean>;
  availability: (context: ExecutionContext, people: string[], from: number, to: number, zone: string, excludeEventId?: string) => Promise<AvailabilityForScheduling[] | undefined>;
}): Capability {
  const { time, repository, access, memberships, models, registry, workingLocationEnabled, availability } = options;
  const missing = "Configure a scheduling model in Admin › Apps › AI models to use the Calendar AI scheduling assistant.";

  return {
    definition: aiScheduleDefinition,
    availability: (context) => models()?.available(schedulingUse, context) ?? { state: "not_configured", reason: missing },
    resources: (raw, context) => {
      const input = raw as Partial<AiScheduleInput>;
      const people = [...new Set([context.actor.id, ...(input.attendees ?? [])])];
      return {
        targets: [
          ...people.map((person) => ({ workspace: context.workspace, type: CALENDAR, id: primaryId(person) })),
          { workspace: context.workspace, type: "models.use", id: schedulingUse },
        ],
        uses: [],
      };
    },
    async run(raw, context, signal): Promise<AiScheduleAnswer> {
      const input = raw as unknown as AiScheduleInput;
      if (context.actor.kind !== "person") throw new WorkspaceError("forbidden", "AI scheduling assistant runs for a person.");
      if (!time.isZone(input.timeZone)) throw new WorkspaceError("invalid_input", "Provide a valid IANA time zone.");
      const service = models();
      if (!service) throw new WorkspaceError("unavailable", missing);
      time.assertAuthoritative();

      const people = [...new Set([context.actor.id, ...(input.attendees ?? []).filter((id) => id !== context.actor.id)])];
      if (memberships && (await memberships.people(context.workspace, people)).length !== people.length) {
        return { state: "unavailable", suggestions: [] };
      }

      if (input.date !== undefined && !isPlainDate(input.date)) {
        throw new WorkspaceError("invalid_input", "Provide a valid YYYY-MM-DD date.");
      }
      const startDate = input.date !== undefined
        ? plainDate(parsePlainDate(input.date))
        : dateOf(time.toLocal(time.now(), input.timeZone));
      const daysCount = input.days ?? 3;
      const endDate = addDays(startDate, daysCount - 1);
      const from = epochMilliseconds(time.dayBounds(startDate, input.timeZone).start);
      const to = epochMilliseconds(time.dayBounds(endDate, input.timeZone).end);
      const durationMinutes = input.durationMinutes ?? inferDurationMinutes(input.prompt);
      const durationMs = durationMinutes * MINUTE;
      const maxSuggestions = input.maxSuggestions ?? 3;

      const dates = dateList(startDate, endDate);
      const wlOn = await workingLocationEnabled?.(context.workspace) ?? true;
      const [allResources, allBuildings, rawLocations, safeExcludeId] = await Promise.all([
        repository.resources(context.workspace),
        repository.buildings(context.workspace),
        wlOn ? repository.workLocations(context.workspace, people, dates) : Promise.resolve([]),
        readableExcludeEventId(repository, access, context, input.excludeEventId),
      ]);
      const buildingMap = new Map(allBuildings.map((b) => [b.id, b]));
      const locByPerson = new Map<string, typeof rawLocations>();
      for (const row of rawLocations) {
        const list = locByPerson.get(row.person) ?? [];
        list.push(row);
        locByPerson.set(row.person, list);
      }
      // Summary of anonymous working location counts per date (no names/IDs sent to model).
      const locationsByDate = new Map<PlainDate, { kinds: Map<string, number>; buildings: Map<string, number> }>();
      for (const person of people) {
        const resolved = resolvePersonWorkLocations(locByPerson.get(person) ?? [], dates, buildingMap);
        for (const loc of resolved) {
          const entry = locationsByDate.get(loc.date) ?? { kinds: new Map(), buildings: new Map() };
          entry.kinds.set(loc.kind, (entry.kinds.get(loc.kind) ?? 0) + 1);
          if (loc.buildingId) entry.buildings.set(loc.buildingId, (entry.buildings.get(loc.buildingId) ?? 0) + 1);
          locationsByDate.set(loc.date, entry);
        }
      }

      const minCap = input.minCapacity ?? (input.needRoom ? people.length : undefined);
      const requiredFeatures = (input.requiredFeatures ?? []).map((f) => f.trim().toLowerCase()).filter(Boolean);
      const candidateRooms = allResources.filter((r) => {
        if (!r.active || r.kind !== "room") return false;
        if (minCap !== undefined && (r.capacity ?? 0) < minCap) return false;
        if (requiredFeatures.length > 0 && !requiredFeatures.every((req) => r.features.some((f) => f.toLowerCase().includes(req)))) return false;
        return true;
      });
      const roomMap = new Map(candidateRooms.map((r) => [r.id, r]));

      async function readOpenings() {
        const avail = await availability(context, people, from, to, input.timeZone, safeExcludeId);
        if (!avail) return undefined;
        const spans = openings(time, from, to, avail, durationMs);
        const roomBusy = candidateRooms.length > 0
          ? await resourceBusyMap(repository, time, context.workspace, candidateRooms.map((r) => r.id), from, to, safeExcludeId)
          : new Map<string, Span[]>();
        return { spans, roomBusy };
      }

      const initial = await readOpenings();
      if (!initial) return { state: "unavailable", suggestions: [] };
      if (initial.spans.length === 0) return { state: "noCommonTime", suggestions: [] };

      const roomFreeAt = (roomBusy: Map<string, Span[]>, roomId: string, startMs: number, endMs: number) =>
        !(roomBusy.get(roomId) ?? []).some(([s, e]) => s < endMs && startMs < e);

      const availableRoomsFor = (roomBusy: Map<string, Span[]>, startMs: number, endMs: number) => {
        const slotDate = dateOf(time.toLocal(instant(startMs), input.timeZone));
        const bldCounts = locationsByDate.get(slotDate)?.buildings;
        return candidateRooms
          .filter((r) => roomFreeAt(roomBusy, r.id, startMs, endMs))
          .sort((a, b) => {
            const aMatch = a.buildingId ? (bldCounts?.get(a.buildingId) ?? 0) : 0;
            const bMatch = b.buildingId ? (bldCounts?.get(b.buildingId) ?? 0) : 0;
            return bMatch - aMatch || (a.capacity ?? 999) - (b.capacity ?? 999) || a.name.localeCompare(b.name);
          });
      };

      // Build candidate discrete slots (aligned to 30-min steps or opening starts, up to 24 candidates) to give the model.
      const candidateSlots: { start: Instant; end: Instant; availableRooms: { id: string; name: string; capacity?: number; buildingName?: string; features: string[] }[]; workLocations: { kind: string; count: number }[] }[] = [];
      for (const [spanStart, spanEnd] of initial.spans) {
        let cursor = spanStart;
        while (cursor + durationMs <= spanEnd && candidateSlots.length < 24) {
          const rooms = availableRoomsFor(initial.roomBusy, cursor, cursor + durationMs);
          if (!input.needRoom || rooms.length > 0) {
            const d = dateOf(time.toLocal(instant(cursor), input.timeZone));
            const locSummary = [...(locationsByDate.get(d)?.kinds.entries() ?? [])].map(([kind, count]) => ({ kind, count }));
            candidateSlots.push({
              start: instant(cursor), end: instant(cursor + durationMs),
              availableRooms: rooms.slice(0, 5).map((r) => ({
                id: r.id, name: r.name, features: r.features,
                ...(r.capacity !== undefined ? { capacity: r.capacity } : {}),
                ...(r.buildingId && buildingMap.has(r.buildingId) ? { buildingName: buildingMap.get(r.buildingId)!.name } : {}),
              })),
              workLocations: locSummary,
            });
          }
          cursor += 30 * MINUTE;
        }
      }
      if (candidateSlots.length === 0) return { state: "noCommonTime", suggestions: [] };

      const permits = async () => {
        const current = registry();
        return current && !(await current.check("calendar.ai.schedule", input, context)).refusal;
      };
      const unavailable = new WorkspaceError("forbidden", "The calendars or the permission to use them changed.");
      async function authorize() {
        if (!await permits()) throw unavailable;
        const current = await readOpenings();
        if (!current || !initial!.spans.every(([before, after]) => current.spans.some(([a, b]) => a <= before && after <= b))) {
          throw unavailable;
        }
      }

      const response = await service.generate({
        use: schedulingUse, signal, authorize,
        messages: [
          {
            role: "system",
            content: "You are a Calendar scheduling assistant. Choose up to maxSuggestions optimal whole-minute UTC starts strictly inside the provided openings, keeping the requested duration. Prefer times matching the user's request, preferredStart, and available conference rooms (if needed or matching working locations). Optionally draft a concise event title. Return JSON matching the output schema.",
          },
          {
            role: "user",
            content: JSON.stringify({
              request: input.prompt ?? "",
              attendeeCount: people.length,
              timeZone: input.timeZone,
              durationMinutes,
              preferredStart: input.preferredStart,
              needRoom: Boolean(input.needRoom),
              maxSuggestions,
              openings: initial.spans.map(([a, b]) => ({ start: instant(a), end: instant(b) })),
              candidateSlots: candidateSlots.map((c) => ({
                start: c.start, end: c.end, rooms: c.availableRooms.map((r) => ({ id: r.id, name: r.name, capacity: r.capacity, building: r.buildingName })),
                ...(wlOn ? { workLocations: c.workLocations } : {}),
              })),
            }),
          },
        ],
        output: {
          type: "object", additionalProperties: false, required: ["suggestions"],
          properties: {
            title: { type: "string" },
            description: { type: "string" },
            suggestions: {
              type: "array",
              items: {
                type: "object", additionalProperties: false, required: ["start", "reason"],
                properties: { start: { type: "string" }, roomId: { type: "string" }, reason: { type: "string" } },
              },
            },
          },
        },
      }, context).catch((problem: unknown) => {
        if (problem === unavailable) return undefined;
        throw problem;
      });

      if (!response || !await permits()) return { state: "unavailable", suggestions: [] };
      const fresh = await readOpenings();
      if (!fresh) return { state: "unavailable", suggestions: [] };

      const fits = (startMs: number, endMs: number) => fresh.spans.some(([a, b]) => a <= startMs && endMs <= b);
      const rawOut = (response.output ?? {}) as {
        title?: unknown; description?: unknown;
        suggestions?: { start?: unknown; roomId?: unknown; reason?: unknown }[];
      };
      const verified: AiScheduleSuggestion[] = [];
      const seenStarts = new Set<number>();

      for (const item of Array.isArray(rawOut.suggestions) ? rawOut.suggestions : []) {
        if (verified.length >= maxSuggestions) break;
        if (typeof item.start !== "string" || !isInstant(item.start)) continue;
        const at = epochMilliseconds(item.start);
        const end = at + durationMs;
        if (at % MINUTE !== 0 || seenStarts.has(at) || !fits(at, end)) continue;
        const roomsNow = availableRoomsFor(fresh.roomBusy, at, end);
        let chosenRoom = typeof item.roomId === "string" && roomMap.has(item.roomId) && roomFreeAt(fresh.roomBusy, item.roomId, at, end)
          ? roomMap.get(item.roomId)
          : (input.needRoom || roomsNow.length > 0 ? roomsNow[0] : undefined);
        if (input.needRoom && !chosenRoom) continue;
        seenStarts.add(at);
        const slotDate = dateOf(time.toLocal(instant(at), input.timeZone));
        const locs = wlOn ? [...(locationsByDate.get(slotDate)?.kinds.entries() ?? [])].map(([kind, count]) => ({ kind, count })) : [];
        verified.push({
          start: instant(at), end: instant(end),
          reason: typeof item.reason === "string" && item.reason.trim() ? item.reason.trim().slice(0, 300) : "All attendees are free during working hours.",
          ...(chosenRoom ? {
            room: {
              id: chosenRoom.id, name: chosenRoom.name,
              ...(chosenRoom.buildingId && buildingMap.has(chosenRoom.buildingId) ? { buildingName: buildingMap.get(chosenRoom.buildingId)!.name } : {}),
              ...(chosenRoom.floor ? { floor: chosenRoom.floor } : {}),
              ...(chosenRoom.capacity !== undefined ? { capacity: chosenRoom.capacity } : {}),
            },
          } : {}),
          ...(locs.length > 0 ? { workLocations: locs } : {}),
        });
      }

      if (verified.length === 0) {
        throw new WorkspaceError("unavailable", "The scheduling model did not return any valid time inside the joint openings.");
      }

      const draftTitle = typeof rawOut.title === "string" && rawOut.title.trim() ? rawOut.title.trim().slice(0, 200) : undefined;
      const draftDesc = typeof rawOut.description === "string" && rawOut.description.trim() ? rawOut.description.trim().slice(0, 1000) : undefined;
      return {
        state: "suggested",
        draft: { durationMinutes, ...(draftTitle ? { title: draftTitle } : {}), ...(draftDesc ? { description: draftDesc } : {}) },
        suggestions: verified,
      };
    },
  };
}
