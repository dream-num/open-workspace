import type { JsonSchema } from "./capability.ts";
import type { ResourceRef } from "./resource.ts";

/*
 * People and mentions (PE1, decision 0030; PEO-001 to PEO-008). One directory every app finds people in, kept by the
 * organization module under its policy of who may find whom; one picker, one @ behavior and one person card in the
 * client core; and one model of a mention, here, that every module uses in its content. A mention names someone by
 * id with the place it was made in: the text a reader sees is drawn from the id when read, so a renamed person reads
 * right everywhere, and text that only looks like a mention names nobody (PEO-004, CHAT-011). A mention grants
 * nothing (PEO-005).
 */

/** What the directory finds: a member, a group, or later a member's Workspace Agent (WSA-001). */
export type PersonKind = "person" | "group" | "agent";
export const personKinds: readonly PersonKind[] = ["person", "group", "agent"];

/** Where in its resource a mention was made: a comment, a message, a line, a to-do. */
export interface MentionAnchor {
  /** `comment`, `message`, `line`, `todo`, or whatever the module calls its parts. */
  kind: string;
  id: string;
}

/** A mention (PEO-004): who is named, by id, and the resource and anchor where. */
export interface MentionRef {
  kind: PersonKind;
  id: string;
  resource: ResourceRef;
  anchor?: MentionAnchor;
}

/** Why a picker offers someone where it does (PEO-003): in the place, worked with lately, or from the directory. */
export type DirectoryReason = "place" | "recent" | "directory";

/** A person, group or agent as a picker lists them. */
export interface DirectoryEntry {
  kind: PersonKind;
  id: string;
  name: string;
  email?: string;
  picture?: string;
  /** A guest of the organization: shown as such, and finding only the people they share something with. */
  guest?: boolean;
  /** For an agent, whose it is. */
  of?: { id: string; name: string };
  reason: DirectoryReason;
}

/** What the person card shows (PEO-002), as far as the viewer may see it. */
export interface PersonCardData {
  kind: PersonKind;
  id: string;
  name: string;
  email?: string;
  picture?: string;
  guest?: boolean;
  of?: { id: string; name: string };
  /** The groups they are in, for a viewer who sees the directory. */
  groups?: { id: string; name: string }[];
  /** Their time zone (IANA), for their local time. */
  timeZone?: string;
  /** Free, busy or out, read from their calendar with the viewer's access (COM-07, PEO-051); absent until a calendar answers. */
  availability?: "free" | "busy" | "out";
  /** Asked with a resource: whether they can open it now, so that its author is told before sending (PEO-005). */
  canOpen?: boolean;
}

/** The data of `<module>.mention.created` (PEO-006): one event per mention of one person, which notifications tell once (K3). */
export interface MentionCreated {
  mention: MentionRef;
  /** Who wrote it; an agent's mention says it came from the agent (PEO-008). */
  author: { id: string; kind: "person" | "agent" | "system" };
  /** Whether the person mentioned could open the place when it was made; one who could not is told only that they were mentioned (PEO-005). */
  readable: boolean;
}

/** A module's event type for a mention made in its content. */
export const mentionEventType = (module: string) => `${module}.mention.created`;

/** The schema of `MentionCreated`, for a module to declare its mention event with (EVT-05). */
export const mentionCreatedSchema: JsonSchema & { type: "object" } = {
  type: "object", required: ["mention", "author", "readable"],
  properties: {
    mention: {
      type: "object", required: ["kind", "id", "resource"],
      properties: {
        kind: { enum: [...personKinds] }, id: { type: "string", description: "The person, group or agent mentioned." },
        resource: { type: "object", required: ["type", "id"], properties: { workspace: { type: "string" }, type: { type: "string" }, id: { type: "string" } } },
        anchor: { type: "object", required: ["kind", "id"], properties: { kind: { type: "string" }, id: { type: "string" } } },
      },
    },
    author: { type: "object", required: ["id", "kind"], properties: { id: { type: "string" }, kind: { enum: ["person", "agent", "system"] } } },
    readable: { type: "boolean", description: "Whether the person mentioned could open the place; one who could not is told only that they were mentioned." },
  },
};
