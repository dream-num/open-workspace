import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";
import { instantSchema } from "@open-workspace/core/localization";

/** Automatic vacation reply on the organization's mail server. A missing start means now and a missing end means until the owner ends it. */
export interface VacationMessage { start?: string; end?: string; subject?: string; text?: string }
export interface VacationReply extends VacationMessage {
  mailbox: string;
  state: string;
  enabled: boolean;
  restriction?: "active_filter" | "rich_text";
}
export interface VacationUpdate { mailbox: string; expectedState: string; enabled: boolean; message?: VacationMessage }

const mailbox = { type: "string", minLength: 1, maxLength: 254 };
const state = { type: "string", minLength: 1, maxLength: 256 };
const fields = { start: instantSchema, end: instantSchema, subject: { type: "string", maxLength: 511 }, text: { type: "string", maxLength: 2047 } };
const object = (properties: Record<string, JsonSchema>, required: string[]) =>
  ({ type: "object" as const, properties, required, additionalProperties: false });
const output = object({ mailbox, state, enabled: { type: "boolean" }, ...fields,
  restriction: { type: "string", enum: ["active_filter", "rich_text"] } }, ["mailbox", "state", "enabled"]);
const base = { module: "mail", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", idempotent: true } as const;
const target = { resource: "mail.mailbox", target: "mailbox" } as const;
export const vacationCapabilities = {
  get: {
    ...base, id: "mail.vacation.get", kind: "query", effect: "none", openWorld: false, requires: { scopes: ["read"] },
    description: "Read the automatic vacation reply for your bound personal organization mailbox, its provider state and any restriction on editing the plain text.",
    input: object({ mailbox }, ["mailbox"]), output, acts: [{ ...target, act: "read", reaches: ["outside"] }],
  },
  update: {
    ...base, id: "mail.vacation.update", kind: "command", effect: "external", openWorld: true, requires: { scopes: ["write"] },
    description: "Enable, schedule or end automatic replies from your own organization mailbox. Use the state from mail.vacation.get. An enabled reply can reach future outside senders. Supply message to replace its plain text and optional time window, or omit it to keep existing content. End with enabled false.",
    input: object({ mailbox, expectedState: state, enabled: { type: "boolean" }, message: object(fields, []) }, ["mailbox", "expectedState", "enabled"]),
    output, acts: [{ ...target, act: "change", reaches: ["outside"] }],
  },
} satisfies Record<string, CapabilityDefinition>;

export const vacationChanged = {
  type: "mail.vacation.changed", version: 1, resource: "mail.mailbox",
  description: "The owner changed automatic replies for this personal mailbox. Read its current settings with mail.vacation.get.",
  data: object({ mailbox, enabled: { type: "boolean" } }, ["mailbox", "enabled"]),
} satisfies EventDefinition;
