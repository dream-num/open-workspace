import { administrationLeftOut, type CapabilityDefinition, type JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { dstPolicySchema, instantSchema, localDateTimeSchema, timeZoneSchema, type Instant, type ZonedSchedule } from "./localization.ts";

export interface PlatformSchedule {
  id: string;
  installationId: string;
  conversation: string;
  kind: "weekly_report";
  schedule: ZonedSchedule & { recurrence: "FREQ=WEEKLY" };
  serviceAccount: string;
  sourceId: string;
}
const id = { type: "string", minLength: 1 };
const object = (properties: Record<string, JsonSchema>) =>
  ({ type: "object" as const, additionalProperties: false, properties, required: Object.keys(properties) });
const weekly = object({ start: localDateTimeSchema, timeZone: timeZoneSchema, dst: dstPolicySchema, recurrence: { const: "FREQ=WEEKLY" } });
const fields = {
  installationId: id, conversation: id, kind: { const: "weekly_report" }, serviceAccount: id,
  sourceId: { ...id, pattern: "\\S", description: "The Drive folder or shared drive whose weekly changes the service account may report." }, schedule: weekly,
};
export const platformScheduleSchema = object({ id, ...fields });

const base = {
  module: "identity", version: 1, administrative: true, channels: ["http", "cli"], leftOut: administrationLeftOut,
  execution: "inline", openWorld: false,
} as const;
const command = { ...base, kind: "command", requires: { scopes: ["write"] } } as const;
const key = object({ installationId: id, id });
export const platformScheduleCapabilities = {
  add: { ...command, id: "identity.platform.schedule.add", effect: "write", idempotent: false,
    acts: [{ act: "edit", resource: "identity.app", undo: "identity.platform.schedule.remove" }],
    description: "Schedules a weekly report for an installation conversation under the organization's designated service account.",
    input: object({ ...fields, schedule: { ...weekly, required: ["start", "recurrence"],
      description: "Omit timeZone to use the organization's zone and dst to use the workspace automation policy." } }), output: platformScheduleSchema },
  list: { ...base, id: "identity.platform.schedule.list", kind: "query", effect: "none", idempotent: true, requires: { scopes: ["read"] },
    acts: [{ act: "read", resource: "identity.app" }],
    description: "Lists scheduled work for the specified installation in the administrator's current organization.",
    input: object({ installationId: id }), output: { type: "array", items: platformScheduleSchema } },
  remove: { ...command, id: "identity.platform.schedule.remove", effect: "destructive", idempotent: true,
    acts: [{ act: "edit", resource: "identity.app" }],
    description: "Removes a schedule from the specified installation and stops future occurrences of its weekly report.",
    input: key, output: object({ removed: { type: "boolean" } }) },
} satisfies Record<string, CapabilityDefinition>;
export const platformScheduleEvents = {
  added: { type: "identity.platform.schedule.added", version: 1, description: "An administrator scheduled work for an installation conversation.", data: key },
  removed: { type: "identity.platform.schedule.removed", version: 1, description: "An administrator removed scheduled work from an installation.", data: key },
} satisfies Record<string, EventDefinition>;

export const platformScheduleRunTask = "identity.platform.schedule.run";
export interface PlatformScheduleRunTask {
  installationId: string;
  id: string;
  /** The scheduled UTC occurrence identifies a retry of the same weekly report. */
  occurrence: Instant;
}
export const platformScheduleRunTaskSchema = object({ installationId: id, id, occurrence: instantSchema });
