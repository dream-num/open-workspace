import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { EventDefinition } from "@open-workspace/core/event";

export interface SenderSignature { mailbox: string; state: string; text: string }
export interface SignatureUpdate { mailbox: string; expectedState: string; text: string }

const mailbox = { type: "string", minLength: 1, maxLength: 254 };
const state = { type: "string", minLength: 1, maxLength: 256 };
const text = { type: "string", maxLength: 2047 };
const object = (properties: Record<string, JsonSchema>, required: string[]) => ({ type: "object" as const, properties, required, additionalProperties: false });
const output = object({ mailbox, state, text }, ["mailbox", "state", "text"]);
const base = { module: "mail", version: 1, channels: ["http", "mcp", "cli", "automation"], execution: "inline", idempotent: true } as const;
const target = { resource: "mail.mailbox", target: "mailbox" } as const;

export const signatureCapabilities = {
  get: { ...base, id: "mail.signature.get", kind: "query", effect: "none", openWorld: false, requires: { scopes: ["read"] },
    description: "Read the plain-text sender signature and provider state for your own bound organization mailbox. A program may insert the text into a new draft before sending.",
    input: object({ mailbox }, ["mailbox"]), output, acts: [{ ...target, act: "read", reaches: ["outside"] }] },
  update: { ...base, id: "mail.signature.update", kind: "command", effect: "write", openWorld: true, requires: { scopes: ["write"] },
    description: "Set the plain-text sender signature of your own mailbox, or clear it with empty text. Supply the current state from mail.signature.get. Editing it preserves the provider’s HTML signature and existing drafts.",
    input: object({ mailbox, expectedState: state, text }, ["mailbox", "expectedState", "text"]), output, acts: [{ ...target, act: "change", reaches: ["outside"] }] },
} satisfies Record<string, CapabilityDefinition>;

export const signatureChanged = {
  type: "mail.signature.changed", version: 1, resource: "mail.mailbox",
  description: "The personal mailbox owner changed the plain-text sender signature. Read the current value with mail.signature.get.",
  data: object({ mailbox }, ["mailbox"]),
} satisfies EventDefinition;
