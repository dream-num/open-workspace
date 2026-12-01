import { instantSchema, localDateTimeSchema, plainDateSchema, timeZoneSchema, type Instant, type PlainDate } from "@open-workspace/core/localization";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { BusinessCalendarRules } from "@open-workspace/intl/business";
import { dateOf, epochMilliseconds, instant, type ITimeService } from "@open-workspace/intl/time";
import type { Capability } from "@open-workspace/server-core/capabilities";
import { CALENDAR, primaryId } from "./access.ts";
import type { CalendarRepository } from "./repository.ts";
import { openings, type AvailabilityForScheduling } from "./scheduling.ts";

type Reader = (ctx: ExecutionContext, from: number, to: number, zone: string, store?: CalendarRepository) => Promise<AvailabilityForScheduling | undefined>;
type Reserve = (ctx: ExecutionContext, input: { title: string; description?: string; start: Instant; end: Instant }, guard: (store: CalendarRepository) => Promise<boolean>) => Promise<string | undefined>;
const base = { module: "calendar", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const duration = { type: "integer", minimum: 1, maximum: 1440 } as const;
const state = { type: "string", enum: ["suggested", "noOpening", "unavailable"] };
const scope = (_input: unknown, ctx: ExecutionContext) => ({ targets: [{ workspace: ctx.workspace, type: CALENDAR, id: primaryId(ctx.actor.id) }], uses: [] });

export function personalOpenings(time: ITimeService, from: number, to: number, zone: string, availability: AvailabilityForScheduling, duration: number) {
  const rules: BusinessCalendarRules = availability.rules ?? { timeZone: zone, workingDays: [1, 2, 3, 4, 5],
    hours: [{ start: "09:00:00", end: "17:00:00" }], holidays: [], exceptions: [] };
  return openings(time, from, to, [{ busy: availability.busy, rules }], duration);
}

export function personalScheduling(time: ITimeService, read: Reader, reserve: Reserve): Capability[] {
  async function free(ctx: ExecutionContext, date: PlainDate, zone: string, minutes: number, store?: CalendarRepository) {
    time.assertAuthoritative();
    const { start, end } = time.dayBounds(date, zone);
    const from = epochMilliseconds(start), to = epochMilliseconds(end);
    const availability = await read(ctx, from, to, zone, store);
    if (!availability) return;
    return personalOpenings(time, from, to, zone, availability, minutes * 60_000);
  }
  function zoneOf(ctx: ExecutionContext) {
    const zone = ctx.localization?.timeZone;
    if (ctx.actor.kind !== "person" || !zone || !time.isZone(zone)) throw new WorkspaceError("invalid_input", "A personal calendar and its owner's time zone are required.");
    return zone;
  }
  return [
    {
      definition: { ...base, id: "calendar.scheduling.personal", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
        acts: [{ act: "read_freebusy", resource: CALENDAR }], description: "Find the first future opening of the requested length on a date in your own time zone and working hours. Checks private appointments, invitations and busy sources without revealing their details. No model is used.",
        input: { type: "object", additionalProperties: false, required: ["date", "durationMinutes"], properties: { date: plainDateSchema, durationMinutes: duration } },
        output: { type: "object", additionalProperties: false, required: ["state", "timeZone"], properties: { state, timeZone: timeZoneSchema, start: instantSchema, end: instantSchema, localStart: localDateTimeSchema, localEnd: localDateTimeSchema } } },
      resources: scope,
      async run(input, ctx) {
        const zone = zoneOf(ctx), date = String(input.date), minutes = Number(input.durationMinutes);
        const spans = await free(ctx, date, zone, minutes), first = spans?.[0];
        if (!first) return { state: spans ? "noOpening" : "unavailable", timeZone: zone };
        const start = instant(first[0]), end = instant(first[0] + minutes * 60_000);
        return { state: "suggested", start, end, localStart: time.toLocal(start, zone), localEnd: time.toLocal(end, zone), timeZone: zone };
      },
    },
    {
      definition: { ...base, id: "calendar.scheduling.reserve", kind: "command", effect: "write", idempotent: false, requires: { scopes: ["read", "write"] },
        acts: [{ act: "read_freebusy", resource: CALENDAR }, { act: "create", resource: "calendar.event", undo: "calendar.event.delete" }],
        description: "Reserve exactly the requested future opening as a private event on your primary calendar with no guests. Rechecks current working hours, the clock and availability while serializing calendar writes. If the time no longer fits, returns unavailable without reserving a different time.",
        input: { type: "object", additionalProperties: false, required: ["start", "end", "title"], properties: { start: instantSchema, end: instantSchema, title: { type: "string", minLength: 1, maxLength: 1024 }, description: { type: "string", maxLength: 65536 } } },
        output: { type: "object", additionalProperties: false, required: ["state"], properties: { state: { enum: ["reserved", "unavailable"] }, event: { type: "string" } } } },
      resources: scope,
      async run(input, ctx) {
        const zone = zoneOf(ctx), { start, end, title, description } = input as { start: Instant; end: Instant; title: string; description?: string };
        const a = epochMilliseconds(start), b = epochMilliseconds(end), minutes = (b - a) / 60_000;
        if (a % 60_000 || !Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new WorkspaceError("invalid_input", "Use whole-minute bounds on one working day.");
        const event = await reserve(ctx, { start, end, title, description }, async store => {
          const spans = await free(ctx, dateOf(time.toLocal(start, zone)), zone, minutes, store);
          return a > epochMilliseconds(time.now()) && !!spans?.some(([from, to]) => from <= a && to >= b);
        });
        return event ? { state: "reserved", event } : { state: "unavailable" };
      },
    },
  ];
}
