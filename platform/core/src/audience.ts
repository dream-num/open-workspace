import type { JsonSchema } from "./capability.ts";
import { workspaceRoles, type WorkspaceRole } from "./organization.ts";
import { resourceRefSchema, type ResourceRef } from "./resource.ts";

/*
 * Audience safety (AX2; requirements-agent-host, AGH-010 to AGH-013; docs/design/agent-host.md, section 9): in a shared place, a call or a Chat conversation, an
 * agent uses only what everyone present may read. One contract answers who is present and, for each source, whether
 * every one of them may read it. It is written here because the module that owns a place says who is present, the
 * module that owns a source says who may read it, and Knowledge and Copilot ask, and none imports another.
 *
 * - The people present are principals with accounts: members and the organization's guests alike. A guest is checked
 *   by their own access, as anyone is; what a guest may not read nobody in the place is told.
 * - An agent in the place is not a principal of its audience: it reads for the people there, never for itself.
 * - A verdict says whether everyone may read a source and, when not, the kind of reason. It never says who could
 *   not: that would tell the place what one of its people has no access to.
 * - The check is made when the answer is given, against who is present then (AGH-011): an audience is as it was
 *   when it was read, its revision changes when someone joins or leaves, and an answer made under an older revision
 *   is checked again before it is spoken or posted.
 */

/** The kinds of shared place an audience is read for, by the resource type of the place. */
export const audiencePlaces = ["rtc.call", "chat.conversation"] as const;
export type AudiencePlaceType = (typeof audiencePlaces)[number];

/** Someone present in a shared place, with their role in the organization now. */
export interface AudiencePrincipal { id: string; role: WorkspaceRole }

export interface Audience {
  workspace: string;
  place: { type: AudiencePlaceType; id: string };
  /** Opaque, and different whenever the people present differ. */
  revision: string;
  principals: AudiencePrincipal[];
}

/**
 * Why not everyone may read a source. `unreadable`: someone present has no access. `gone`: it no longer exists, or
 * not at the revision asked. `protected`: it opens only in an approved browser, which a shared place is not.
 * `empty`: nobody is present, so there is nobody to answer for.
 */
export const audienceReasons = ["unreadable", "gone", "protected", "empty"] as const;
export type AudienceReason = (typeof audienceReasons)[number];

export interface AudienceVerdict {
  resource: ResourceRef;
  /** Whether every principal of the audience may read it now. */
  readable: boolean;
  reason?: AudienceReason;
}

/**
 * How much one check asks at most, and for how long an audience read once is used. Each is a setting administrators
 * change; none has a published default, so they are ours (docs/design/agent-host.md, section 9).
 */
export const AUDIENCE_DEFAULTS = {
  /** The most candidates given the full check in one answer. */
  candidates: 40,
  /** How long an audience read once is used while its place's revision stays, in seconds. */
  seconds: 5,
  /** The most principals an audience is checked for; a larger place is answered `unreadable` for every source. */
  principals: 500,
} as const;

/** The guests among the people present: those whose role in the organization is `guest`. */
export const audienceGuests = (audience: Pick<Audience, "principals">) => audience.principals.filter((principal) => principal.role === "guest");

/** How many single access checks a full check of these candidates is: one per principal and candidate. */
export const audienceChecks = (audience: Pick<Audience, "principals">, candidates: number) => audience.principals.length * Math.max(0, candidates);

/** The sources everyone may read, in the order they were asked. */
export const readableByAll = (verdicts: readonly AudienceVerdict[]) => verdicts.filter((verdict) => verdict.readable).map((verdict) => verdict.resource);

/**
 * Whether an answer made from these verdicts may be given to the place: every source it was made from readable, and
 * the audience still the one they were checked for.
 */
export function audienceStill(checked: { revision: string; verdicts: readonly AudienceVerdict[] }, now: Pick<Audience, "revision">): boolean {
  return checked.revision === now.revision && checked.verdicts.every((verdict) => verdict.readable);
}

const id = { type: "string", minLength: 1, maxLength: 200 } as const;

export const audienceSchema = {
  type: "object", required: ["workspace", "place", "revision", "principals"], additionalProperties: false,
  properties: {
    workspace: id,
    place: { type: "object", required: ["type", "id"], additionalProperties: false, properties: { type: { enum: [...audiencePlaces] }, id } },
    revision: { ...id, description: "Different whenever the people present differ." },
    principals: {
      type: "array", maxItems: AUDIENCE_DEFAULTS.principals,
      items: { type: "object", required: ["id", "role"], additionalProperties: false, properties: { id, role: { enum: [...workspaceRoles] } } },
    },
  },
} as const satisfies JsonSchema;

/** A verdict names the source and the kind of reason, never a person. */
export const audienceVerdictSchema = {
  type: "object", required: ["resource", "readable"], additionalProperties: false,
  properties: {
    resource: resourceRefSchema,
    readable: { type: "boolean", description: "Whether everyone present may read the source now." },
    reason: { enum: [...audienceReasons], description: "Why not, when not: never who." },
  },
} as const satisfies JsonSchema;
