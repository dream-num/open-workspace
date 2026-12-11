import type { JsonSchema } from "./capability.ts";
import type { Actor } from "./context.ts";
import type { EventDefinition } from "./event.ts";
import { NOTIFICATION_INBOX } from "./notification.ts";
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
 * as its data, for a name newly put in; the notifications module listens to every such type and tells each person once
 * per mention (K3). A name put in again later, once the earlier mention ended, is a new mention, told again (MN1).
 *
 * The person is told after a delay the organization sets, and not at all when the mention is taken back first (MN1,
 * decision 0094). A module therefore also declares `<module>.mention.removed` (`mentionRemovedEvent`) and publishes
 * `MentionRemoved` when a mention leaves its text or its place is deleted. Holding, undoing and telling once are the
 * notifications module's, for every app: what the page and programs need for it is at the end of this file.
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
  /**
   * The order of this event among the events of the same mention, where the module knows it better than the order
   * they reach the outbox in, such as the revision of a document that two tasks publish from concurrently (MN2).
   * Absent: the outbox's order. A module that gives it gives it on every event of that mention.
   */
  order?: number;
  /**
   * Where the name was not newly put in but is back, such as by an Undo and Redo or a cut and paste, in a module that
   * knows its mentions by ids of their own (MN2): how long after the mention was first made, in milliseconds. It is
   * the same mention, not a new one: held again where its delay would not have ended yet, with `author` still whoever
   * made it, and otherwise telling nobody. Absent: a mention newly made.
   */
  putBackAfter?: number;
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
    order: { type: "integer", minimum: 0, description: "The order of this event among the events of the same mention, such as the document's revision; absent, the order they were published in." },
    putBackAfter: { type: "integer", minimum: 0, description: "Set when the mention is not new but back in its place, as after an Undo and Redo: how many milliseconds after it was first made. It tells its person only where its delay would not have ended yet." },
  },
};

/**
 * The declaration of a module's `<module>.mention.created`, for its manifest. `resource` is the type of resource its
 * mentions are made in, such as `chat.conversation`.
 */
export function mentionCreatedEvent(module: string, resource: string, description?: string): EventDefinition {
  return {
    type: `${module}.mention.created`, version: 1, resource,
    description: description ?? `Someone was mentioned in ${resource}: the person, group, agent or connector named by id, the place, the author, and whether the person named could read it. Published when the mention is made: the person is told only when the organization's delay ends, and the mention may still be taken back (notifications.mention.dropped, ${module}.mention.removed).`,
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

/* ---- A mention taken back, and a mention held before its person is told (MN1, decision 0094). ---- */

/** The data of `<module>.mention.removed`: the mention that is no longer there, as `MentionCreated` named it. */
export interface MentionRemoved {
  mention: MentionRef;
  /** `deleted` when the place the mention was made in is gone; absent or `removed` when the name was taken out of it. */
  reason?: "removed" | "deleted";
  /** As `MentionCreated.order`: the order among the events of the same mention, where the module knows it. */
  order?: number;
}

export const mentionRemovedSchema: JsonSchema & { type: "object" } = {
  type: "object", required: ["mention"],
  properties: {
    mention: mentionRefSchema,
    reason: { type: "string", enum: ["removed", "deleted"], description: "deleted when the place the mention was made in is gone; removed, or absent, when the name was taken out of it." },
    order: { type: "integer", minimum: 0, description: "The order of this event among the events of the same mention, such as the document's revision; absent, the order they were published in." },
  },
};

/**
 * The declaration of a module's `<module>.mention.removed`, for its manifest, beside `mentionCreatedEvent`. A module
 * publishes it when a mention is edited out of its text, or when the place it was made in is deleted.
 */
export function mentionRemovedEvent(module: string, resource: string, description?: string): EventDefinition {
  return {
    type: `${module}.mention.removed`, version: 1, resource,
    description: description ?? `A mention in ${resource} is no longer there: it was edited out, or its place was deleted. Whoever it named is not told of it when they were not told yet.`,
    data: mentionRemovedSchema,
  };
}

/**
 * The organization's setting for how long a mention waits before its person is told, in seconds; 0 tells at once.
 * The default and the most are Gmail's for taking back a sent message: five seconds unless changed ("By default,
 * you'll have five seconds to click Undo", blog.google, "How to undo send in Gmail for up to 30 seconds"), and choices
 * of 5, 10, 20 or 30 seconds (support.google.com/mail/answer/2645922, "Send cancellation period").
 */
export const MENTION_DELAY_SETTING = "notifications.mention.delaySeconds";
export const DEFAULT_MENTION_DELAY_SECONDS = 5;
export const MOST_MENTION_DELAY_SECONDS = 30;

/** Listing the mentions the caller made whose people are not told yet, and taking one back before they are. */
export const mentionHoldCapabilities = {
  pending: "notifications.mention.pending",
  undo: "notifications.mention.undo",
} as const;

/**
 * Why a held mention told nobody: its author undid it, it was edited out of its text, its place was deleted, or the
 * person named could no longer read the place when the delay ended.
 */
export type MentionDropReason = "undone" | "removed" | "deleted" | "access";
export const mentionDropReasons: readonly MentionDropReason[] = ["undone", "removed", "deleted", "access"];

/** A mention whose person has not been told yet, as its author reads it. */
export interface PendingMention {
  /** The id to undo it by. */
  id: string;
  /** Whom it names, as the directory names them now. */
  person: { id: string; name: string };
  /** The app it was made in, such as chat or todos. */
  app: string;
  /** Where it was made. */
  resource?: { type: string; id: string };
  anchor?: MentionAnchor;
  /** When it was made, in milliseconds since 1970. */
  createdAt: number;
  /** When its person is told, unless it is undone or removed first. */
  dueAt: number;
}

/** What `notifications.mention.pending` answers. */
export interface PendingMentions {
  mentions: PendingMention[];
  /** The organization's delay, in seconds; 0 tells at once and holds nothing. */
  delaySeconds: number;
  /** The server's time when it answered: what is left of a delay is `dueAt` less this, whatever the reader's clock says. */
  at: number;
}

export const pendingMentionSchema: JsonSchema = {
  type: "object", required: ["id", "person", "app", "createdAt", "dueAt"],
  properties: {
    id: text("The id to undo it by, with notifications.mention.undo."),
    person: { type: "object", required: ["id", "name"], properties: { id: { type: "string" }, name: { type: "string" } }, description: "Whom it names, as the directory names them now." },
    app: text("The app it was made in, such as chat or todos."),
    resource: { type: "object", required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } }, description: "The resource it was made in." },
    anchor: mentionAnchorSchema,
    createdAt: { type: "integer", description: "When it was made, in milliseconds since 1970." },
    dueAt: { type: "integer", description: "When its person is told unless it is undone or removed first, in milliseconds since 1970." },
  },
};

/** The events about a held mention. Each is about its author's inbox, which only they read. */
export const mentionHoldEventTypes = {
  held: "notifications.mention.held",
  dropped: "notifications.mention.dropped",
  told: "notifications.mention.told",
} as const;

const heldMention = { type: "string", description: "The held mention, as notifications.mention.pending gives it." };
const heldPlace = {
  app: { type: "string", description: "The app the mention was made in, such as chat or todos." },
  resource: { type: "object", required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } }, description: "The resource it was made in." },
  anchor: mentionAnchorSchema,
};

export const mentionHoldEvents: EventDefinition[] = [{
  type: mentionHoldEventTypes.held, version: 1, resource: NOTIFICATION_INBOX,
  description: "A mention was recorded and its person will be told after the organization's delay. Its subject is the author, who may undo it until then with notifications.mention.undo.",
  data: {
    type: "object", required: ["mention", "person", "app", "dueAt"],
    properties: {
      mention: heldMention, person: { type: "string", description: "Whom it names, by id." }, app: { type: "string" },
      resource: { type: "object", required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } } }, anchor: mentionAnchorSchema,
      dueAt: { type: "integer", description: "When the person is told, in milliseconds since 1970." },
    },
  },
}, {
  type: mentionHoldEventTypes.dropped, version: 1, resource: NOTIFICATION_INBOX,
  description: "A held mention will tell nobody: its author undid it, it was edited out, its place was deleted, or its person could no longer read the place. Its subject is the author.",
  data: {
    type: "object", required: ["mention", "reason"],
    properties: { mention: heldMention, person: { type: "string" }, reason: { type: "string", enum: [...mentionDropReasons] }, ...heldPlace },
  },
}, {
  type: mentionHoldEventTypes.told, version: 1, resource: NOTIFICATION_INBOX,
  description: "A mention's person was told, in their list and on their phones as they chose: the delay of a held mention ended, or the organization has no delay. Its subject is the author. The module the mention was made in may listen to it to raise what marks the mention there.",
  data: { type: "object", required: ["mention"], properties: { mention: heldMention, person: { type: "string" }, ...heldPlace } },
}];
