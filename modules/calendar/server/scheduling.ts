import { schedulingInput, schedulingOutput, type SchedulingAnswer, type SchedulingInput } from "@open-workspace/calendar-contracts/scheduling";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { PlainDate } from "@open-workspace/core/localization";
import { dayStatus, type BusinessCalendarRules, type WorkingHours } from "@open-workspace/intl/business";
import { dateOf, epochMilliseconds, instant, isInstant, isPlainDate, type ITimeService } from "@open-workspace/intl/time";
import type { Capability, CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import { CALENDAR, primaryId } from "./access.ts";

export const schedulingUse = "calendar.scheduling";
const minute = 60_000;
type Span = [number, number];
export interface AvailabilityForScheduling { busy: Span[]; rules?: BusinessCalendarRules }

function working(time: ITimeService, rules: BusinessCalendarRules) {
  const dates = new Map<PlainDate, WorkingHours[]>();
  return (at: number) => {
    const local = time.toLocal(instant(at), rules.timeZone);
    const date = dateOf(local);
    let hours = dates.get(date);
    if (!hours) {
      hours = dayStatus(rules, date).hours;
      dates.set(date, hours);
    }
    // Checking both ends respects second-precision business hours and actual instants through a DST transition.
    const start = local.slice(11), end = time.toLocal(instant(at + minute - 1), rules.timeZone).slice(11);
    return hours.some(window => start >= window.start && end < window.end);
  };
}

/** Intersect people's allowed time over exactly one requested civil date, in whole minutes. */
export function openings(time: ITimeService, from: number, to: number, people: AvailabilityForScheduling[], duration: number): Span[] {
  const blocks = people.flatMap(person => person.busy).sort((a, b) => a[0] - b[0]);
  const rules = people.flatMap(person => person.rules ? [working(time, person.rules)] : []);
  const result: Span[] = [];
  let next = 0;
  for (let at = Math.ceil(Math.max(from, epochMilliseconds(time.now())) / minute) * minute; at + minute <= to; at += minute) {
    while (next < blocks.length && blocks[next][1] <= at) next++;
    if (next < blocks.length && blocks[next][0] < at + minute || !rules.every(works => works(at))) continue;
    const last = result.at(-1);
    if (last && last[1] === at) last[1] += minute;
    else result.push([at, at + minute]);
  }
  return result.filter(([a, b]) => b - a >= duration);
}

export function schedulingCapability(time: ITimeService, models: () => ModelService | undefined, registry: () => CapabilityRegistry | undefined,
  availability: (context: ExecutionContext, people: string[], from: number, to: number, zone: string) => Promise<AvailabilityForScheduling[] | undefined>): Capability {
  const missing = "Configure a scheduling model in the organization's AI settings.";
  return {
    definition: {
      id: "calendar.scheduling.suggest", module: "calendar", version: 1, channels: ["http", "mcp", "cli", "automation"],
      kind: "query", execution: "inline", effect: "none", idempotent: true, openWorld: true,
      description: "Suggest a time for the caller and one other member on a date. The configured model receives only joint openings and the supplied timing preference. The answer does not reserve a time or invite anyone.",
      input: schedulingInput, output: schedulingOutput, requires: { scopes: ["read"] },
      acts: [{ act: "read", resource: CALENDAR, reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
    },
    availability: context => models()?.available(schedulingUse, context) ?? { state: "not_configured", reason: missing },
    resources: (input, context) => ({ targets: [
      ...[context.actor.id, String(input.guest)].map(person => ({ workspace: context.workspace, type: CALENDAR, id: primaryId(person) })),
      { workspace: context.workspace, type: "models.use", id: schedulingUse },
    ], uses: [] }),
    async run(raw, context, signal): Promise<SchedulingAnswer> {
      const input = raw as unknown as SchedulingInput;
      if (context.actor.kind !== "person" || context.actor.id === input.guest || !isPlainDate(input.date) || !time.isZone(input.timeZone)) {
        throw new WorkspaceError("invalid_input", "Choose another workspace member, a calendar date and an IANA time zone.");
      }
      const service = models();
      if (!service) throw new WorkspaceError("unavailable", missing);
      time.assertAuthoritative();
      const day = time.dayBounds(input.date, input.timeZone), from = epochMilliseconds(day.start), to = epochMilliseconds(day.end);
      const duration = input.durationMinutes * minute;
      async function read() {
        const people = await availability(context, [context.actor.id, input.guest], from, to, input.timeZone);
        return people && openings(time, from, to, people, duration);
      }
      const free = await read();
      if (!free) return { state: "unavailable" };
      if (!free.length) return { state: "noCommonTime" };
      const permits = async () => {
        const current = registry();
        return current && !(await current.check("calendar.scheduling.suggest", input, context)).refusal;
      };
      const unavailable = new WorkspaceError("forbidden", "The calendars or the permission to use them changed.");
      async function authorize() {
        if (!await permits()) throw unavailable;
        const current = await read();
        // Every interval in the queued prompt must still be publishable, including on provider fallback.
        if (!current || !free!.every(([before, after]) => current.some(([a, b]) => a <= before && after <= b))) throw unavailable;
      }
      const response = await service.generate({
        use: schedulingUse, signal, authorize,
        messages: [
          { role: "system", content: "Choose one whole-minute UTC start inside a joint opening, keeping the requested duration and honoring the preferred local time. Return only the chosen start." },
          { role: "user", content: JSON.stringify({ openings: free.map(([a, b]) => ({ start: instant(a), end: instant(b) })), timeZone: input.timeZone,
            preferredStart: input.preferredStart, durationMinutes: input.durationMinutes, preference: input.preference }) },
        ],
        output: { type: "object", properties: { start: { type: "string" } }, required: ["start"], additionalProperties: false },
      }, context).catch((problem: unknown) => {
        if (problem === unavailable) return undefined;
        throw problem;
      });
      if (!response || !await permits()) return { state: "unavailable" };
      const start = (response.output as { start?: unknown } | undefined)?.start;
      if (typeof start !== "string" || !isInstant(start)) throw new WorkspaceError("unavailable", "The scheduling model returned an invalid start.");
      const at = epochMilliseconds(start), end = at + duration;
      const fits = (spans: Span[]) => spans.some(([a, b]) => a <= at && end <= b);
      if (at % minute || !fits(free)) throw new WorkspaceError("unavailable", "The scheduling model chose a time outside the joint openings.");
      const current = await read();
      if (!current || !fits(current)) return { state: "unavailable" };
      return { state: "suggested", start: instant(at), end: instant(end) };
    },
  };
}
