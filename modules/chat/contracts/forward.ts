import type { JsonSchema } from "@open-workspace/core/capability";
import { recipientRefSchema, type RecipientRef } from "@open-workspace/core/recipient";

export const forwardCopySettings = { targets: "chat.forward.copyTargets", maxBytes: "chat.forward.maxCopyBytes" } as const;

/** A file stays a link unless the sender selects a copy for this particular recipient. */
export interface ForwardRecipient { recipient: RecipientRef; copies?: string[] }
export interface ForwardInput {
  conversation: string;
  message: string;
  /** Resolve aliases to concrete destinations. Equal choices coalesce; inconsistent copy choices for one destination are refused. */
  recipients: ForwardRecipient[];
  note?: string;
}
export interface ForwardSend extends ForwardInput {
  /** The current audience and content the sender saw. A changed preview must be shown again. */
  preview: string;
  /** A caller-generated identifier kept across retries of this particular send. Reuse for a different selection conflicts. */
  operation: string;
}
export type ForwardRefusal = "encrypted" | "guest" | "platform" | "policy" | "unavailable" | "copyPolicy" | "copyUnsupported" | "copyUnavailable" | "textLimit";
export interface ForwardFile {
  id: string;
  name: string;
  mode: "link" | "copy";
  url?: string;
  allCanOpen: boolean;
  /** Number of destination members who cannot open this file (CHAT-137). */
  cannotOpen?: number;
  /** Whether the forwarder may grant access to this file (CHAT-137). */
  canShare?: boolean;
  /** True when the file came from a workspace link in message text rather than an attached file. */
  fromLink?: boolean;
}
export interface ForwardPreview {
  preview: string;
  destinations: { recipient: RecipientRef; name: string; conversationId?: string; originalAuthor?: string; text: string; files: ForwardFile[]; refusal?: ForwardRefusal }[];
}
export interface ForwardReceipt {
  deliveries: { recipient: RecipientRef; state: "sent" | "queued" | "refused"; message?: string; task?: string; refusal?: ForwardRefusal }[];
}

const id: JsonSchema = { type: "string", minLength: 1 };
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema & { type: "object" } =>
  ({ type: "object", required, additionalProperties: false, properties });
const refusal = { enum: ["encrypted", "guest", "platform", "policy", "unavailable", "copyPolicy", "copyUnsupported", "copyUnavailable", "textLimit"] };
const fields = {
  conversation: id, message: id, note: { type: "string", maxLength: 4096 },
  recipients: { type: "array", minItems: 1, description: "Recipient aliases resolve to one destination. Equal selections send once. Different copy selections for that same destination are refused.", items: object({
    recipient: recipientRefSchema, copies: { type: "array", uniqueItems: true, items: id },
  }, ["recipient"]) },
};
const sourceFields = ["conversation", "message", "recipients"];
const fingerprint: JsonSchema = { type: "string", pattern: "^[0-9a-f]{64}$" };
const file = object({
  id, name: id, mode: { enum: ["link", "copy"] }, url: id, allCanOpen: { type: "boolean" },
  cannotOpen: { type: "integer", minimum: 0 }, canShare: { type: "boolean" }, fromLink: { type: "boolean" },
}, ["id", "name", "mode", "allCanOpen"]);
export const previewForward = {
  id: "chat.forward.preview", input: object(fields, sourceFields),
  output: object({ preview: fingerprint, destinations: { type: "array", items: object({
    recipient: recipientRefSchema, name: id, conversationId: id, originalAuthor: id, text: { type: "string" }, files: { type: "array", items: file }, refusal,
  }, ["recipient", "name", "text", "files"]) } }),
} as const;
export const sendForward = {
  id: "chat.message.forward",
  input: object({ ...fields, preview: fingerprint, operation: { type: "string", pattern: "^[A-Za-z0-9_-]{8,64}$" } },
    [...sourceFields, "preview", "operation"]),
  output: object({ deliveries: { type: "array", items: object({
    recipient: recipientRefSchema, state: { enum: ["sent", "queued", "refused"] }, message: id, task: id, refusal,
  }, ["recipient", "state"]) } }),
} as const;
