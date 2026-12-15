import { randomUUID } from "node:crypto";
import { appointmentIdSchema as id, hasAvailability, appointmentSchemas, type AppointmentSchedule, type AppointmentSettings } from "@open-workspace/calendar-contracts/booking";
import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { EventDefinition } from "@open-workspace/core/event";
import { WorkspaceError } from "@open-workspace/core/errors";
import { epochMilliseconds, type ITimeService } from "@open-workspace/intl/time";
import type { Capability } from "@open-workspace/server-core/capabilities";
import type { Events } from "@open-workspace/server-core/events";
import { CALENDAR, type CalendarAccess } from "./access.ts";
import { checkedAppointmentSettings } from "./booking-slots.ts";
import type { AppointmentScheduleRecord, CalendarRepository } from "./repository.ts";

const calendarId = { type: "string", minLength: 1, maxLength: 200 };
const version = { type: "integer", minimum: 1 };
const input = (properties: Record<string, JsonSchema>): CapabilityDefinition["input"] => ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false });
const target = { calendar: calendarId, id }, revision = { ...target, expectedVersion: version };
const base = { module: "calendar", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", openWorld: false } as const;
const read = { ...base, kind: "query", effect: "none", requires: { scopes: ["read"] }, idempotent: true } as const;
const write = { ...base, kind: "command", effect: "write", requires: { scopes: ["write"] }, idempotent: false } as const;
const resource = { resource: CALENDAR, target: "calendar" } as const;
const readActs = [{ ...resource, act: "read" }] as const;
const output = appointmentSchemas.schedule;

export const scheduleOperations = {
  list: { ...read, id: "calendar.appointment.list", description: "List the organizer's appointment schedules on a specific calendar that they own.",
    input: input({ calendar: calendarId }), output: { type: "array", items: output }, acts: readActs },
  get: { ...read, id: "calendar.appointment.get", description: "Read the settings and current publication link of one of the organizer's appointment schedules.",
    input: input(target), output, acts: readActs },
  create: { ...write, id: "calendar.appointment.create", description: "Create an unpublished appointment schedule on the organizer's calendar with its local hours and limits.",
    input: input({ calendar: calendarId, settings: appointmentSchemas.settings }), output, acts: [{ ...resource, act: "create" }] },
  update: { ...write, id: "calendar.appointment.update", description: "Replace a schedule's complete settings at its current version. Published changes affect the times shown to visitors.",
    openWorld: true, input: input({ ...revision, settings: appointmentSchemas.settings }), output,
    acts: [{ ...resource, act: "write_draft" }, { ...resource, act: "publish", reaches: ["outside"] }] },
  publish: { ...write, id: "calendar.appointment.publish", description: "Publish this version as a booking page accessible to anyone with its public link.",
    openWorld: true, input: input(revision), output, acts: [{ ...resource, act: "publish", reaches: ["outside"], undo: "calendar.appointment.withdraw" }] },
  withdraw: { ...write, id: "calendar.appointment.withdraw", description: "Withdraw this schedule's public link. Existing appointments and their individual guest links are retained.",
    openWorld: true, input: input(revision), output, acts: [{ ...resource, act: "unpublish" }] },
} satisfies Record<string, CapabilityDefinition>;

export const scheduleChanged: EventDefinition = {
  type: "calendar.appointment.changed", resource: CALENDAR, version: 1, description: "An organizer created, changed, published or withdrew an appointment schedule.",
  data: { type: "object", required: ["id", "version", "action"], additionalProperties: false, properties: {
    id, version, action: { enum: ["create", "update", "publish", "withdraw"] },
  } },
};

type Input = { calendar: string; id?: string; expectedVersion?: number; settings?: AppointmentSettings };
function view({ workspace: _workspace, owner: _owner, ...schedule }: AppointmentScheduleRecord): AppointmentSchedule { return schedule; }
const missing = () => new WorkspaceError("not_found", "This appointment schedule is unavailable.");
const changed = () => new WorkspaceError("conflict", "The appointment schedule changed. Read its current version.");

export function appointmentCapabilities(repository: CalendarRepository, access: CalendarAccess, time: ITimeService, events: Events): Capability[] {
  const owner = async (context: ExecutionContext, calendar: string) => {
    const reached = await access.require(context, calendar, "manage");
    if (context.actor.kind !== "person" || context.actor.id !== reached.calendar.owner || context.role === "guest") {
      throw new WorkspaceError("forbidden", "Manage appointment schedules on a calendar you own.");
    }
    return reached.calendar;
  };
  async function find(store: CalendarRepository, context: ExecutionContext, input: Input) {
    const found = input.id && await store.appointmentSchedule(context.workspace, input.id);
    if (!found || found.calendar !== input.calendar || found.owner !== context.actor.id) throw missing();
    return found;
  }
  return (Object.keys(scheduleOperations) as (keyof typeof scheduleOperations)[]).map(action => ({
    definition: scheduleOperations[action],
    resources: (raw, context) => ({ targets: [{ workspace: context.workspace, type: CALENDAR, id: (raw as Input).calendar }], uses: [] }),
    ...(action === "update" && { acts: async (raw: Record<string, unknown>, context: ExecutionContext) => {
      const input = raw as Input;
      const current = await find(repository, context, input);
      if (current.version !== input.expectedVersion) throw changed();
      return [current.publicId ? scheduleOperations.update.acts[1] : scheduleOperations.update.acts[0]];
    } }),
    async run(raw, context) {
      const input = raw as Input;
      if (action === "list" || action === "get") {
        await owner(context, input.calendar);
        return action === "list" ? (await repository.appointmentSchedules(context.workspace, input.calendar)).filter(s => s.owner === context.actor.id).map(view)
          : view(await find(repository, context, input));
      }
      const reached = await owner(context, input.calendar);
      return repository.atomically(async store => {
        const calendar = await store.calendar(context.workspace, reached.id) ?? (reached.version === 0 ? reached : undefined);
        if (!calendar || calendar.owner !== context.actor.id) throw missing();
        const current = action === "create" ? undefined : await find(store, context, input);
        if (current && current.version !== input.expectedVersion) throw changed();
        if (!calendar.version) {
          const at = epochMilliseconds(time.now());
          await store.putCalendar({ ...calendar, version: 1, createdAt: at, updatedAt: at });
        }
        const settings = input.settings ? checkedAppointmentSettings(input.settings, time) : current!;
        const next: AppointmentScheduleRecord = { ...settings, workspace: context.workspace, owner: context.actor.id, calendar: calendar.id,
          id: current?.id ?? randomUUID(), version: (current?.version ?? 0) + 1 };
        if (action === "publish" && !hasAvailability(next)) throw new WorkspaceError("invalid_input", "Set availability before publishing.");
        if (action === "withdraw") delete next.publicId;
        else if (current?.publicId || action === "publish") next.publicId = current?.publicId ?? randomUUID();
        if (!await store.putSchedule(next, current?.version ?? null)) throw changed();
        await events.publish(context, scheduleChanged.type, { id: next.id, version: next.version, action }, { subject: calendar.id });
        return view(next);
      });
    },
  }));
}
