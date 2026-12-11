import type { AccessLimit, Role, Subject } from "./access.ts";

/*
 * Parts of a resource (decision 0095; docs/design/permissions.md, section 7). A part is something inside a resource
 * that is kept from change apart from the rest: a protected range or sheet of a spreadsheet, a section of a document, a
 * slide. The module that owns the content keeps which part it is, inside the content, so that it moves with it; the
 * authorization service keeps each part's parent, its line and the grants on it, and decides as a narrowing under the
 * parent: whoever may not change the parent changes no part of it, and a grant on a part never gives more than the
 * parent does.
 *
 * Nothing here knows a document: a part's kind and its actions are the owning module's words. The service knows three
 * actions of its own: `view`, which is the parent's `read`; `manage`, changing or removing the part's protection and who
 * is named on it, which is for whoever made the part and for the parent's owner and managers (the owner, 2026-12-12);
 * and every other action, which needs the parent's `edit` and then passes the part's line. Whoever made a part is its
 * owner for as long as they may change the parent, and no longer.
 *
 * Not the protected places of decision 0044, which open only in approved browsers: those are about where content may
 * be read; a part is about who may change something inside it.
 */

/** Who passes a part's line for one action: everyone who may change the parent, or only whom the part names. */
export const partReaches = ["all", "named"] as const;
export type PartReach = (typeof partReaches)[number];

/**
 * A part's line. `edit` is the line for every action the part has no line of its own for; `actions` draws it apart for
 * the owning module's own actions, such as sorting in a protected sheet. There is no line for viewing: every reader of
 * the parent receives the whole of it, so hiding a part from them would not be secrecy (the owner, 2026-12-11).
 */
export interface PartLine { edit: PartReach; actions?: Record<string, PartReach> }

/**
 * The role a grant on a part gives: passing its line. There is no other: naming a viewer would give nothing, and
 * someone the part names changes what it covers, not its protection.
 */
export const PART_ROLE = "editor";
export type PartRole = typeof PART_ROLE;

/** The actions the service knows on every part. Any other is the owning module's, decided as `edit` with its own line. */
export const partActions = ["view", "edit", "manage"] as const;

/** A kind of part a module registers: its resource type, and the type of resource its parts are inside. */
export interface PartKind {
  /** `<module>.<type>`, such as `office.part`. */
  type: string;
  /** The resource type of its parents, such as `drive.file`. */
  parent: string;
}

/** A part as the service keeps it. */
export interface Part {
  type: string;
  id: string;
  /** The id of the resource it is inside, of its kind's parent type. */
  parent: string;
  /** The owning module's word for what it is, such as `sheet.range` or `doc.section`. */
  kind: string;
  name: string;
  line: PartLine;
  /** What the owning module keeps with it beside its line, such as the strategies of a protected sheet. */
  detail?: Record<string, unknown>;
  createdBy: string;
  createdAt: number;
  changedBy: string;
  changedAt: number;
  version: number;
  /**
   * Since when the parent's content does not hold it, as its module reported: from its making until its content binds
   * it, and from when its content lost it. A part whose content binds it again, by an undo or a restored version, is in
   * effect again with the grants it has then.
   */
  removedAt?: number;
}

/** What a module asks to make: everything but who and when, which the service fills in. */
export interface PartDraft {
  type: string;
  parent: string;
  kind: string;
  name?: string;
  line: PartLine;
  detail?: Record<string, unknown>;
  /** The people and sets of people it names at once. */
  named?: Subject[];
}

/** A change of a part: its name, its line, its module's detail, against the version it was read at when one is given. */
export interface PartChange { name?: string; line?: PartLine; detail?: Record<string, unknown>; expectedVersion?: number }

/** One answer about one action on a part: allowed, or what drew the line. */
export interface PartAnswer { allowed: boolean; limitedBy?: AccessLimit }

/** What the caller may do with one part, by action, and why. */
export interface PartDecision {
  id: string;
  /** Whether the id names a part of this parent at all. One that does not is answered closed: no one changes it. */
  known: boolean;
  /** Whether the part names the caller, by name or in a set of people; the parent's owner passes without it. */
  named: boolean;
  /** Whether the caller is the parent's owner, who passes every part's line (the owner, 2026-12-11). */
  owner: boolean;
  /** Whether the caller made the part and has a role that changes its parent: the part is theirs (the owner, 2026-12-12). */
  maker: boolean;
  /**
   * Whether the caller passes the part's own line, whatever the parent lets them do: the parent's owner, its maker,
   * someone it names, or anyone when its line is `all`. Copies ask this (the owner's decision 4).
   */
  passes: boolean;
  answers: Record<string, PartAnswer>;
}

/** Why the caller may or may not do what they ask with a part: the parent's answer first, then the part's own line. */
export interface PartExplanation {
  part: Part;
  named: boolean;
  owner: boolean;
  maker: boolean;
  passes: boolean;
  /** Whether whoever made the part still may change the parent, and so still holds it: if not, it is the parent's managers'. */
  held: boolean;
  /** How the part names the caller: by name, a group, a role, a set of people a module keeps. */
  sources: { via: "direct" | "group" | "role" | "members"; subject: Subject }[];
  /** The caller's role on the parent, and where it was checked. */
  parent: { type: string; id: string; role: Role | null };
  actions: Record<string, PartAnswer>;
}

/** A grant on a part as a list shows it: someone it names. */
export interface PartGrant { subject: Subject; grantedBy: string; grantedAt: number }

/** The detail of a refusal because of parts the caller does not pass, such as a copy refused (the owner's decision 4). */
export interface PartsRefusal {
  parts: { type: string; id: string; parent: string; name: string; kind: string }[];
}

/** What happened to a part, as its event says: made, its name or line changed, in effect since its content holds it, or out of effect since it does not. */
export const partChanges = ["created", "changed", "bound", "unbound"] as const;
export type PartChanged = (typeof partChanges)[number];

/** The event the service publishes when a part is made, changed, bound into its parent's content or taken out of it. */
export const PART_CHANGED = "authorization.part.changed";
