import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import { chatFlowSend, recipientRefSchema, type RecipientRef } from "@open-workspace/core/recipient";

export interface FlowMessage { recipients: RecipientRef[]; text: string }
export interface FlowMessagePreview extends FlowMessage { flow: string; from?: string }
export interface FlowMessageResult {
  personal: boolean;
  destinations: {
    recipient: RecipientRef; name: string; text: string;
    state: "preview" | "unavailable" | "sent" | "queued"; reason?: string; message?: string; task?: string;
  }[];
}

const id = { type: "string", minLength: 1 };
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)) =>
  ({ type: "object" as const, properties, required, additionalProperties: false });
const fields = {
  recipients: { type: "array", minItems: 1, items: recipientRefSchema, description: "Fixed recipients or recipients selected by an earlier data field. Me is available only in a personal flow." },
  text: { type: "string", minLength: 1, description: "Only this resolved text goes to each destination. Insert the individual fields to disclose. Other flow data stays in the workspace." },
};
const output = object({
  personal: { type: "boolean", description: "The caller owns this flow and its file has no other audience." },
  destinations: { type: "array", items: object({ recipient: recipientRefSchema, name: id, text: { type: "string" },
    state: { enum: ["preview", "unavailable", "sent", "queued"] }, reason: id, message: id, task: id,
  }, ["recipient", "name", "text", "state"]) },
});
export const flowMessage = {
  preview: {
    id: "chat.flowmessage.preview", version: 1, module: "chat", kind: "query", effect: "none", execution: "inline", openWorld: false, idempotent: true,
    channels: ["http", "mcp", "cli"], leftOut: { automation: "The Send message step automatically previews without sending in test runs." },
    requires: { scopes: ["read"] }, acts: [{ act: "read", resource: "drive.file", target: "flow" }],
    description: "Preview a flow's proposed text without posting, creating a conversation, or queueing work. Give the readable flow file, selected recipients and the example's resolved text. For a Chat starter, include the source conversation. An empty selection answers whether the flow is personal.",
    input: object({ flow: id, from: id, recipients: { ...fields.recipients, minItems: 0 }, text: { type: "string" } }, ["flow", "recipients", "text"]), output,
  },
  send: {
    id: chatFlowSend, version: 1, module: "chat", kind: "command", effect: "external", execution: "inline", openWorld: true, idempotent: true, preview: true,
    channels: ["automation"], leftOut: {
      http: "Send through automation.flow.run so the server can identify the flow, its current audience and the real start event.",
      mcp: "Make a flow with this action and run it using automation_flow_run. Inspect its example with chat_flowmessage_preview.",
      cli: "Run the saved flow with automation flow run. Its file and source authority come from the run.",
    },
    requires: { scopes: ["write"] }, acts: [
      { act: "post", resource: "chat.conversation", reaches: ["people"] },
      { act: "post", resource: "organization.member", reaches: ["people"] },
      { act: "send_external", resource: "chat.target", reaches: ["people", "outside"] },
    ],
    description: "Send message. Post only the selected text to each chosen Chat recipient, or queue that text for an authorized outside conversation. Expressions may select fields and fixed member IDs. Me requires a private, personally owned flow. A test run previews each destination.",
    input: object(fields), output,
  },
} satisfies Record<"preview" | "send", CapabilityDefinition>;
