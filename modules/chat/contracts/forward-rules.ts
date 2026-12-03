import { previewForward } from "./forward.ts";
import type { JsonSchema } from "@open-workspace/core/capability";
import { forwardingRuleSchema, type ForwardingRule, type RuleRecipient } from "@open-workspace/core/recipient";

export const forwardRuleChanged = "chat.forwardrule.changed";
export const forwardRuleMessage = "chat.forwardrule.message";

export const forwardPolicySettings = {
  scope: "chat.forward.outsideScope", departments: "chat.forward.allowedDepartments", guests: "chat.forward.roomsWithGuests", destinations: "chat.forward.allowedDestinations",
} as const;

/** Each entry scopes one target to one source conversation. The literal * permits all sources and targets. */
export const forwardDestinationKey = (source: string, target: string) => JSON.stringify([source, target]);

/** A named destination is visible to source members. A missing roster means the provider cannot identify the members. */
export interface ForwardRuleView {
  rule: ForwardingRule;
  version: number;
  sourceName: string;
  /** The editable Flow that now owns this rule. Reading its file still requires Drive permission. */
  flow?: string;
  receivePrivateText?: boolean;
  incomingSince?: number;
  destinations: { recipient: RuleRecipient; name: string; members?: string[] }[];
}

const id = { type: "string", minLength: 1 } as const;
const version = { type: "integer", minimum: 1 } as const;
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema & { type: "object" } =>
  ({ type: "object", additionalProperties: false, properties, required });
const department = { type: ["string", "null"], minLength: 1, description: "An existing organization group ID, or null to remove the association." } satisfies JsonSchema;
export const setForwardDepartment = {
  id: "chat.admin.department.set",
  input: object({ conversation: id, department, expectedDepartment: department }),
  output: object({ conversation: id, department }),
} as const;

const recipient = object({ kind: { enum: ["member", "conversation", "target", "outsidePerson"] }, id });
const view = object({ rule: forwardingRuleSchema, version, sourceName: id, flow: id, incomingSince: { type: "integer", description: "Start of the current pairing and installation consent, for an active incoming source." }, receivePrivateText: { type: "boolean" }, destinations: { type: "array", items: object({ recipient, name: id,
  members: { type: "array", items: id, description: "Names the caller may see. Absent when the destination membership is unknown." } }, ["recipient", "name"]) } }, ["rule", "version", "sourceName", "destinations"]);
const pagination = { after: id, limit: { type: "integer", minimum: 1, maximum: 100 } };
const page = object({ rules: { type: "array", items: view }, next: id }, ["rules"]);
const change = object({ rule: id, expectedVersion: version });

export const forwardingRules = {
  preview: { id: "chat.forwardrule.preview", input: object({ conversation: id, recipient, message: id,
    example: { type: "string", minLength: 1, maxLength: 4096 } }, ["conversation", "recipient", "example"]),
    output: previewForward.output },
  members: { id: "chat.forwardrule.members", input: object({ conversation: id, rule: id, target: id,
    after: { type: "string", minLength: 1, maxLength: 2048 } }, ["conversation", "rule", "target"]),
    output: object({ members: { type: "array", items: id }, next: id }, []) },
  list: { id: "chat.forwardrule.list", input: object({ conversation: id, rule: { ...id, description: "Return only this rule if it belongs to the conversation." }, incomingOnly: { type: "boolean", description: "Return active private-channel pairings only." }, ...pagination }, ["conversation"]), output: page },
  adminList: { id: "chat.forwardrule.supervise", input: object(pagination, []), output: page },
  create: { id: "chat.forwardrule.create", input: object({ conversation: id, recipient, sendPairedText: { type: "boolean", description: "Explicit manager consent to also send text through a separately verified private-channel bot route." }, receivePrivateText: { type: "boolean", description: "Opt a named private external conversation into incoming original text for this space." }, operation: { type: "string", minLength: 8, maxLength: 64,
    description: "Caller-generated operation ID. Retrying the same selection returns the original rule, including after a pause." } }, ["conversation", "recipient", "operation"]), output: view },
  customize: { id: "chat.forwardrule.customize", input: change, output: object({ flow: id, needsActivation: { type: "boolean", description: "The original rule stays in charge until its manager activates the staged Flow in their session." } }, ["flow"]) },
  pause: { id: "chat.forwardrule.pause", input: change, output: view },
  resume: { id: "chat.forwardrule.resume", input: change, output: view },
  remove: { id: "chat.forwardrule.remove", input: change, output: object({ rule: id }) },
} as const;
