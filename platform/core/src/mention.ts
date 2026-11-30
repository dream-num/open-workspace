import type { JsonSchema } from "./capability.ts";
import type { Actor } from "./context.ts";
import type { EventDefinition } from "./event.ts";
import type { ResourceRef } from "./resource.ts";

/*
 * A mention (PEO-004, PEO-005, PEO-006; decision 0030). A mention names a person, group, member's agent or connector by id,
 * with the place it was made: the resource and the anchor in it, such as a message, a comment, a line or a to-do. It
 * keeps no name: the text shown is drawn from the id when it is read, so a renamed person reads right everywhere
 * (PAT-05). Text that only looks like a mention, "@Bob" typed or pasted without picking, is no mention and tells
 * nobody (CHAT-011, PAT-06): only a reference made by picking is one.
 *
 * A mention grants nothing (MOD-05). The module that keeps the text decides, with the authorization service, whether
 * the person named can read the place; it tells the author before sending, and says so in the event, so that the
 * person is told only that they were mentioned until they may read it.
 *
 * Each module with mentions declares `<module>.mention.created` (`mentionCreatedEvent`) and publishes `MentionCreated`
 * as its data; the notifications module listens to every such type and tells each person once per place (K3).
 */

/** What a mention names. */
export type MentionKind = "person" | "group" | "agent" | "connector" | "organizationAgent";
export const mentionKinds: readonly MentionKind[] = ["person", "group", "agent", "connector", "organizationAgent"];

/** The authorized mention-task view, the answer to its waiting question, and cancellation through the task queue. */
export const mentionTaskCapabilities = {
  get: "automation.mentiontask.get",
  answer: "automation.mentiontask.answer",
  cancel: "workspace.task.cancel",
} as const;

/** Where in a resource a mention was made: a message, a comment, a line, a to-do, by the module's own kind and id. */
export interface MentionAnchor {
  kind: string;
  id: string;
}

/** A mention: whom it names, by id, and where. */
export interface MentionRef {
  kind: MentionKind;
  /** The directory entry's id, or the id of the connector admitted for the place. */
  id: string;
  /** The resource the text belongs to. */
  resource: ResourceRef;
  /** The place in it. Absent when the mention is in the resource as a whole, such as a to-do's related members. */
  anchor?: MentionAnchor;
}

/** A native space goal receipt names exactly one signed, human-authored message. Its text stays in Chat. */
export const organizationGoalAddressed = "chat.organizationgoal.addressed";
export interface OrganizationGoalReceipt { conversation: string; message: string; author: string; address: string }

/** Who made a mention. An agent's mention names the person it acted for (PEO-008). */
export interface MentionAuthor {
  id: string;
  kind: Actor["kind"];
  /** For an agent: the person it acts for. */
  for?: string;
}

/** The data of `<module>.mention.created`. */
export interface MentionCreated {
  mention: MentionRef;
  author: MentionAuthor;
  /**
   * Whether the person named could read the place when the mention was made. `false`: they are told only that they
   * were mentioned, without the text, until they may read it (PEO-005).
   */
  readable: boolean;
}

const text = (description: string) => ({ type: "string", minLength: 1, description });

export const mentionAnchorSchema: JsonSchema = {
  type: "object", required: ["kind", "id"], additionalProperties: false,
  properties: { kind: text("The module's kind of place: message, comment, line, todo."), id: text("The place's id in the resource.") },
};

export const mentionRefSchema: JsonSchema = {
  type: "object", required: ["kind", "id", "resource"], additionalProperties: false,
  properties: {
    kind: { enum: [...mentionKinds], description: "What is named: a person, group, member's agent, admitted connector or published space agent." },
    id: text("The id of the directory entry or admitted connector."),
    resource: {
      type: "object", required: ["workspace", "type", "id"],
      properties: { workspace: { type: "string" }, type: text("The resource's type, such as chat.conversation or drive.file."), id: { type: "string" } },
      description: "The resource the mention was made in.",
    },
    anchor: mentionAnchorSchema,
  },
};

export const mentionCreatedSchema: JsonSchema & { type: "object" } = {
  type: "object", required: ["mention", "author", "readable"],
  properties: {
    mention: mentionRefSchema,
    author: {
      type: "object", required: ["id", "kind"],
      properties: { id: { type: "string" }, kind: { enum: ["person", "agent", "service", "system"] }, for: { type: "string", description: "For an agent: the person it acts for." } },
      description: "Who made the mention.",
    },
    readable: { type: "boolean", description: "Whether the person named could read the place; if not, they are told only that they were mentioned." },
  },
};

/**
 * The declaration of a module's `<module>.mention.created`, for its manifest. `resource` is the type of resource its
 * mentions are made in, such as `chat.conversation`.
 */
export function mentionCreatedEvent(module: string, resource: string, description?: string): EventDefinition {
  return {
    type: `${module}.mention.created`, version: 1, resource,
    description: description ?? `Someone was mentioned in ${resource}: the person, group, agent or connector named by id, the place, the author, and whether the person named could read it.`,
    data: mentionCreatedSchema,
  };
}

/** What is wrong with a value that should be a `MentionRef`, in words; empty when it is one. */
export function mentionProblems(value: unknown): string[] {
  const problems: string[] = [];
  const object = (entry: unknown): entry is Record<string, unknown> => typeof entry === "object" && entry !== null && !Array.isArray(entry);
  const filled = (entry: unknown) => typeof entry === "string" && entry.length > 0;
  if (!object(value)) return ["a mention is an object"];
  if (!mentionKinds.includes(value.kind as MentionKind)) problems.push(`kind is one of ${mentionKinds.join(", ")}`);
  if (!filled(value.id)) problems.push("id names whom the mention is of");
  const resource = value.resource;
  if (!object(resource) || !filled(resource.workspace) || !filled(resource.type) || !filled(resource.id)) problems.push("resource names the workspace, type and id of the place");
  if (value.anchor !== undefined && (!object(value.anchor) || !filled(value.anchor.kind) || !filled(value.anchor.id))) problems.push("anchor, when given, has a kind and an id");
  return problems;
}

/** Whether a value is a `MentionRef`. */
export const isMentionRef = (value: unknown): value is MentionRef => mentionProblems(value).length === 0;

/** The same mention twice: one reference named at one place. What a module deduplicates by before telling. */
export const mentionKey = (mention: MentionRef) =>
  [mention.kind, mention.id, mention.resource.workspace, mention.resource.type, mention.resource.id, mention.anchor?.kind ?? "", mention.anchor?.id ?? ""].join("\u0000");
