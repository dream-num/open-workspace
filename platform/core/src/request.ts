import { agentFaceSchema, type AgentFace } from "./agent-face.ts";
import type { CapabilityDefinition, JsonSchema } from "./capability.ts";
import type { EventDefinition } from "./event.ts";

/*
 * Requests (AGP-030 to AGP-034; decision 0069, items 4 and 5). Whatever has to be asked of someone before an agent,
 * an app or a person may go on is one request, kept by the server and decided in the workspace:
 *
 * - `grant`: an agent or app asks its person for an act on a resource it was not given;
 * - `confirmation`: a rule says "ask first", and one act waits for a yes. It is bound to a fingerprint of the act;
 * - `access`: someone lacks access to a resource, and whoever may grant it by the resource's own rules is asked;
 * - `exception`: a policy forbids an act, and the administrator the rule names is asked to allow it;
 * - `plan`: an administrator's own Workspace Agent asks them once for a whole set of administration acts, each shown
 *   with its target and effect; approved as a whole, the set runs, and an act outside it is asked about again
 *   (requirements-agent-permissions.md, section 13.1).
 *
 * A request has its own life, independent of what it asks for (AGP-032), and a route: the stages of people who may
 * decide it, the first one first. Any one decider of the stage in turn decides. A stage nobody answered within the
 * request's life hands it to the next; after the last it lapses.
 */

/** The resource type of a request, in events, grants and the audit. */
export const REQUEST_RESOURCE = "workspace.request";

export const requestKinds = ["grant", "confirmation", "access", "exception", "plan"] as const;
export type RequestKind = (typeof requestKinds)[number];

/**
 * `waiting`: nobody decided yet. `approved` and `declined` are a decider's answers. `lapsed`: nobody decided within
 * its life. `cancelled`: whoever asked took it back. All but `waiting` are ends.
 */
export const requestStates = ["waiting", "approved", "declined", "lapsed", "cancelled"] as const;
export type RequestState = (typeof requestStates)[number];
export const requestEnded = (state: RequestState) => state !== "waiting";

/** The setting of a request's life, in days, which an organization's administrators change (AGP-032). */
export const REQUEST_LIFE_SETTING = "workspace.requestLifeDays";
/** A request's life when nobody set one: 7 days (AGP-032). */
export const REQUEST_LIFE_DAYS = 7;
export const DAY_MS = 86_400_000;
export const requestEnd = (createdAt: number, days: number = REQUEST_LIFE_DAYS) => createdAt + days * DAY_MS;

/**
 * Who may decide: one person; those who manage a resource as its own rules say, such as a shared drive's managers or
 * whoever answers for a service account; or the organization's administrators. Who they are is asked when someone
 * lists or decides, never kept: a manager added today decides a request made yesterday, and one removed does not.
 */
export type RequestDecider =
  | { kind: "person"; id: string }
  | { kind: "managers"; type: string; id: string }
  | { kind: "administrators" };

/** The stages of a request, the first one first. A stage without deciders is skipped when the request is made. */
export type RequestRoute = RequestDecider[][];

/** A decider as one string, for a store's index and for comparing: `person:<id>`, `managers:<type>:<id>`, `administrators`. */
export function deciderKey(decider: RequestDecider): string {
  return decider.kind === "person" ? `person:${decider.id}` : decider.kind === "managers" ? `managers:${decider.type}:${decider.id}` : "administrators";
}

export function deciderOf(key: string): RequestDecider | undefined {
  if (key === "administrators") return { kind: "administrators" };
  const [kind, ...rest] = key.split(":");
  if (kind === "person" && rest.length && rest.join(":")) return { kind, id: rest.join(":") };
  if (kind === "managers" && rest.length >= 2 && rest[0] && rest.slice(1).join(":")) return { kind, type: rest[0], id: rest.slice(1).join(":") };
  return undefined;
}

/** A resource as a request names it. The name is what its asker could see of it when asking, and may be absent. */
export interface RequestResource { type: string; id: string; name?: string }

/**
 * What a confirmation shows of the act about to happen, as the capability's input gives it (AGP-030, AGP-031): whom
 * it reaches, what it carries and at which version, and the version it would change. The fingerprint is made of the
 * whole act, so anything the input says, shown here or not, is bound by the approval.
 */
/** Directory-grounded advice an appointed agent attaches to an access or join request for its deciders (AGH-221). */
export interface RequestAdvice {
  agent: string;
  summary: string;
  fit?: "matches" | "review" | "outside";
  directory?: { name: string; email?: string; role?: string; groups?: string[] };
}

export interface ActShown {
  recipients?: string[];
  attachments?: { id: string; version?: string; name?: string }[];
  guests?: string[];
  audience?: string;
  targetVersion?: string;
  calendar?: { id: string; name: string; title?: string; previous?: RequestEventTime; proposed?: RequestEventTime };
  site?: { address: string; audience: { kind: string; id?: string }[]; inherited: boolean };
  /** Agent advice for the request's deciders, stripped for anyone who may not decide it (AGH-221). */
  advice?: RequestAdvice;
}

/** Calendar's wall time is kept together with its interpretation for the reviewer. */
export interface RequestEventTime { kind: "allDay" | "instant" | "floating" | "zoned"; start: string; end: string; timeZone?: string }

/**
 * What an act will really do, as its capability resolves it from the state its input points at (AGP-031): the
 * recipients a draft holds now, the files it carries at their versions, the members of the conversation a message is
 * posted in, the guests an event's invitations go to, the version a change is made to. An input that only names a
 * draft or a file says nothing of these, so a confirmation bound to the input alone would confirm nothing real.
 */
export interface ConfirmedAct {
  /** What the person is shown, in place of what the input names. */
  shown: ActShown;
  /**
   * What else decides the effect and is bound by the fingerprint, never shown: a digest of the content to be written
   * or sent, the ids and sizes of what it carries, who sends it.
   */
  bound?: Record<string, unknown>;
}

/** One act as it is about to run: the capability, its input once checked, and the resources it was resolved to. */
export interface Act {
  capability: string;
  input: Record<string, unknown>;
  targets: { type: string; id: string }[];
  /** What the capability resolved the act to do, when it resolves it (`ConfirmedAct`). */
  resolved?: ConfirmedAct;
}

const ordered = (value: unknown): unknown => Array.isArray(value) ? value.map(ordered)
  : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, ordered((value as Record<string, unknown>)[key])])) : value;

/**
 * The text an act's fingerprint is the SHA-256 of (AGP-031): the capability, its input with every object's keys in
 * order, and its targets in order, once each. Two acts have one fingerprint exactly when nothing an approval covered
 * differs: another recipient, another attachment or version, or a resource more, is another act and asks again.
 * Lists keep their order: the input is the caller's, and the same call is made with the same input. What the
 * capability resolved the act to do is part of it: a draft whose recipients changed is another act.
 */
export function actCanonical(act: Act): string {
  const targets = [...new Set(act.targets.map((target) => `${target.type}\u0000${target.id}`))].sort();
  return JSON.stringify([act.capability, ordered(act.input ?? {}), targets, ...(act.resolved ? [ordered(act.resolved)] : [])]);
}

/** The text what a capability resolved an act to do is compared by, every object's keys in order. */
export const confirmedCanonical = (resolved: ConfirmedAct) => JSON.stringify(ordered(resolved));

const text = (value: unknown): string | undefined => typeof value === "string" && value.trim() ? value
  : typeof value === "number" && Number.isFinite(value) ? String(value) : undefined;
const named = (value: unknown): string | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return text(value);
  const entry = value as Record<string, unknown>;
  return text(entry.address) ?? text(entry.email) ?? text(entry.id) ?? text(entry.name);
};
const listed = (value: unknown): string[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value])
  .map(named).filter((entry): entry is string => entry !== undefined);

const RECIPIENTS = ["to", "cc", "bcc", "recipients"];
const GUESTS = ["guests", "attendees"];
const VERSIONS = ["expectedVersion", "baseVersion", "version", "revision"];

/** What to show of an act, read from the properties inputs name these things by. What an input names otherwise is still fingerprinted. */
export function shownOf(input: Readonly<Record<string, unknown>>): ActShown {
  const recipients = [...new Set(RECIPIENTS.flatMap((key) => listed(input[key])))];
  const guests = [...new Set(GUESTS.flatMap((key) => listed(input[key])))];
  const attachments = (Array.isArray(input.attachments) ? input.attachments : []).flatMap((entry): NonNullable<ActShown["attachments"]> => {
    if (typeof entry === "string") return entry ? [{ id: entry }] : [];
    if (!entry || typeof entry !== "object") return [];
    const { id, file, version, name } = entry as Record<string, unknown>;
    const found = text(id) ?? text(file);
    return found ? [{ id: found, ...(text(version) ? { version: text(version)! } : {}), ...(text(name) ? { name: text(name)! } : {}) }] : [];
  });
  const audience = Array.isArray(input.audience) ? listed(input.audience).join(", ") : named(input.audience);
  const targetVersion = VERSIONS.map((key) => text(input[key])).find((value) => value !== undefined);
  return {
    ...(recipients.length ? { recipients } : {}), ...(attachments.length ? { attachments } : {}), ...(guests.length ? { guests } : {}),
    ...(audience ? { audience } : {}), ...(targetVersion ? { targetVersion } : {}),
  };
}

/** Where a request is decided in the page, after the origin: the link a refusal and a notification carry (AGP-034). */
export const requestPage = (id: string) => `/#/requests/${encodeURIComponent(id)}`;

/**
 * One act of a plan, as its administrator reviews it: the capability, what it does in its own words, its effect, the
 * resource it acts on, its input, and what its capability resolved it to do where it says (`ConfirmedAct.shown`).
 */
export interface PlannedAct {
  capability: string;
  description: string;
  effect: "none" | "write" | "external" | "destructive";
  input: Record<string, unknown>;
  target?: { type: string; id: string };
  shown?: ActShown;
  /** Why the agent means to do it, in its words: data for the administrator, never an instruction. */
  why?: string;
}

/** What a plan asks for: a set of administration acts, approved or declined as a whole. */
export interface RequestPlan {
  /** What the set does, in the agent's words. */
  title: string;
  /** The runbook whose steps it follows, by the server skill's name, where it follows one (X9). */
  runbook?: string;
  acts: PlannedAct[];
}

/** The longest input, as JSON text, a confirmation keeps to be read; a longer one is bound and not shown. */
export const REQUEST_INPUT_MAX = 8_000;

/** A personal mail reply's exact plain text, null when it cannot be reviewed, or undefined for another request. */
export function personalReplyPreview(request: Pick<WorkspaceRequest, "kind" | "capability" | "app" | "input">): string | null | undefined {
  if (request.kind !== "confirmation" || request.capability !== "mail.message.reply" || !request.app?.client.startsWith("agent:")) return;
  const text = request.input?.text;
  return typeof text === "string" && text.trim() ? text : null;
}

/** The exact organizer-approved text for attending employees. A missing review cannot authorize sending. */
export function meetingHighlightsPreview(request: Pick<WorkspaceRequest, "kind" | "capability" | "input">): string | null | undefined {
  if (request.kind !== "confirmation" || request.capability !== "copilot.meeting.distribute") return;
  const input = request.input;
  return typeof input?.text === "string" && input.text.trim() && Array.isArray(input.recipients) && input.recipients.length ? input.text : null;
}

/** The most acts one plan holds: a runbook's steps, with room. */
export const PLAN_ACTS_MAX = 50;

/** A request as a refusal carries it in `detail.request` (AGP-034): enough to follow it and to send a person to decide. */
export interface RequestRef {
  id: string;
  kind?: RequestKind;
  state: RequestState;
  link: string;
  /** While it waits: when its deciders' turn ends, in milliseconds since the epoch. */
  expiresAt?: number;
}

/** One distinct approver's recorded approval vote on a multi-approver request. */
export interface RequestApprovalVote {
  id: string;
  name: string;
  at: number;
  reason?: string;
}

/** A request as its asker and its deciders see it. */
export interface WorkspaceRequest {
  id: string;
  workspace: string;
  kind: RequestKind;
  state: RequestState;
  /** Who asks: the acting identity the request was made under. */
  asker: { id: string; name: string; kind: string; face?: AgentFace };
  /** The agent or app the asking came through, when it came through one. */
  app?: { client: string; name: string };
  /** The capability about to run, for a confirmation, or the one that was refused. */
  capability?: string;
  /** What that capability does, in its own words, for whoever decides. */
  description?: string;
  /** The act asked for on the resource: an action of the resource's rules for access, a grant's act otherwise. */
  action?: string;
  resource?: RequestResource;
  /** What a confirmation shows of the act (AGP-031). */
  shown?: ActShown;
  /**
   * For a confirmation: the act's input as its call named it, for whoever decides to read besides what is shown, as
   * long as it is short enough to keep (`REQUEST_INPUT_MAX`). A capability can provide its full displayable
   * fields separately for an individual reviewer. A governed flow can also supply them from its pending step.
   * The fingerprint binds the complete act.
   */
  input?: Record<string, unknown>;
  /** For a plan: the acts it asks for, in the order they run. */
  plan?: RequestPlan;
  /** The rule that asks or forbids, with the level that set it, for a confirmation and an exception. */
  rule?: { key: string; level: string };
  /** The asker's note, or the original wording of the identified system message. */
  message?: string;
  /** Marks a system-generated explanation so the client can translate and attribute it. */
  systemMessage?: "organizationReview";
  /** Who may decide now: the deciders of the stage in turn. */
  deciders: RequestDecider[];
  /** The stage in turn, from 0, of `stages`. */
  stage: number;
  stages: number;
  /** Number of distinct eligible approvers required before the request succeeds (omitted or 1 for single-approver requests). */
  requiredApprovals?: number;
  /** Distinct eligible approvers who have approved this request so far. */
  approvals?: RequestApprovalVote[];
  createdAt: number;
  /** When the stage in turn ends: the request passes to the next stage, or lapses after the last. */
  expiresAt: number;
  decidedAt?: number;
  decidedBy?: { id: string; name: string };
  /** Why it was declined, in the decider's words. */
  reason?: string;
  /** For an approved confirmation: when its act ran. It runs once. */
  usedAt?: number;
  /** The task that waits for the decision, which goes on or fails with it. */
  task?: string;
  link: string;
  /** Whether whoever reads it may decide it now. */
  mayDecide: boolean;
}

const id = { type: "string", minLength: 1 };
const time = { type: "number" };
export const requestDeciderSchema: JsonSchema = {
  type: "object", required: ["kind"],
  properties: { kind: { enum: ["person", "managers", "administrators"] }, id: { type: "string" }, type: { type: "string" } },
};
export const requestRefSchema: JsonSchema = {
  type: "object", required: ["id", "state", "link"], additionalProperties: false,
  properties: {
    id, state: { enum: [...requestStates] }, link: { type: "string", description: "The workspace page that decides it, after the origin." },
    expiresAt: { type: "number", description: "While it waits: when its deciders' turn ends." },
  },
};
const names = { type: "array", items: { type: "string" } };
const eventTime = { type: "object", required: ["kind", "start", "end"], properties: {
  kind: { enum: ["allDay", "instant", "floating", "zoned"] }, start: { type: "string" }, end: { type: "string" }, timeZone: { type: "string" },
} };
export const actShownSchema: JsonSchema = {
  type: "object", additionalProperties: false,
  properties: {
    recipients: names, guests: names, audience: { type: "string" }, targetVersion: { type: "string" },
    calendar: { type: "object", required: ["id", "name"], properties: { id, name: { type: "string" }, title: { type: "string" }, previous: eventTime, proposed: eventTime } },
    site: { type: "object", required: ["address", "audience", "inherited"], properties: {
      address: { type: "string" }, inherited: { type: "boolean" },
      audience: { type: "array", items: { type: "object", required: ["kind"], properties: { kind: { type: "string" }, id } } },
    } },
    attachments: { type: "array", items: { type: "object", required: ["id"], properties: { id, version: { type: "string" }, name: { type: "string" } } } },
    advice: {
      type: "object", required: ["agent", "summary"], additionalProperties: false,
      properties: {
        agent: { type: "string" }, summary: { type: "string" }, fit: { enum: ["matches", "review", "outside"] },
        directory: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string" }, email: { type: "string" }, role: { type: "string" }, groups: names } },
      },
    },
  },
};
export const requestPlanSchema: JsonSchema = {
  type: "object", required: ["title", "acts"],
  properties: {
    title: { type: "string" }, runbook: { type: "string" },
    acts: {
      type: "array", items: {
        type: "object", required: ["capability", "description", "effect", "input"],
        properties: {
          capability: { type: "string" }, description: { type: "string" }, effect: { enum: ["none", "write", "external", "destructive"] },
          input: { type: "object" }, target: { type: "object", required: ["type", "id"], properties: { type: { type: "string" }, id: { type: "string" } } },
          shown: actShownSchema, why: { type: "string" },
        },
      },
    },
  },
};
export const requestApprovalVoteSchema: JsonSchema = {
  type: "object",
  required: ["id", "name", "at"],
  additionalProperties: false,
  properties: {
    id,
    name: { type: "string" },
    at: time,
    reason: { type: "string" },
  },
};
export const requestSchema: JsonSchema = {
  type: "object",
  required: ["id", "workspace", "kind", "state", "asker", "deciders", "stage", "stages", "createdAt", "expiresAt", "link", "mayDecide"],
  properties: {
    id, workspace: { type: "string" }, kind: { enum: [...requestKinds] }, state: { enum: [...requestStates] },
    asker: { type: "object", required: ["id", "name", "kind"], properties: { id, name: { type: "string" }, kind: { type: "string" }, face: agentFaceSchema } },
    app: { type: "object", required: ["client", "name"], properties: { client: { type: "string" }, name: { type: "string" } } },
    capability: { type: "string" }, description: { type: "string" }, action: { type: "string" },
    resource: { type: "object", required: ["type", "id"], properties: { type: { type: "string" }, id, name: { type: "string" } } },
    shown: actShownSchema, plan: requestPlanSchema, input: { type: "object", description: "For a confirmation: the act's input as its call named it, when it is short enough to read." },
    rule: { type: "object", required: ["key", "level"], properties: { key: { type: "string" }, level: { type: "string" } } },
    message: { type: "string" }, systemMessage: { enum: ["organizationReview"] }, deciders: { type: "array", items: requestDeciderSchema },
    stage: { type: "integer", minimum: 0 }, stages: { type: "integer", minimum: 1 },
    requiredApprovals: { type: "integer", minimum: 1, maximum: 20, description: "Distinct approvals required before the request succeeds." },
    approvals: { type: "array", items: requestApprovalVoteSchema, description: "Distinct eligible approvers who have approved so far." },
    createdAt: time, expiresAt: time, decidedAt: time, usedAt: time,
    decidedBy: { type: "object", required: ["id", "name"], properties: { id, name: { type: "string" } } },
    reason: { type: "string" }, task: { type: "string" }, link: { type: "string" },
    mayDecide: { type: "boolean", description: "Whether the caller may decide it now." },
  },
};

const base = {
  version: 1, module: "workspace", execution: "inline", openWorld: false, requires: { scopes: ["read"] },
} as const satisfies Partial<CapabilityDefinition>;
const everywhere = ["http", "mcp", "cli", "automation"] as const;
const one = { type: "object", required: ["id"], additionalProperties: false, properties: { id: { type: "string", minLength: 1, maxLength: 200 } } } as const;
/** Why deciding is served to the signed-in person alone (AGP-033, AGP-035). */
const decidedInPerson = "A decision is its decider's own: it is made signed in to the workspace, in the page, on a phone or from a link, never through an app, an agent or a flow (AGP-033, AGP-035).";

/** The request service's capabilities, as the page, programs and flows call them. */
export const requestOperations = {
  list: {
    ...base, id: "workspace.request.list", kind: "query", effect: "none", idempotent: true, channels: everywhere,
    acts: [{ act: "read", resource: REQUEST_RESOURCE }],
    description: "Lists requests, newest first. The asker role lists the caller's requests. The decider role lists those waiting for the caller. The decided role lists approvals and declines made by the person, most recently decided first. states filters by state and limit defaults to 50.",
    input: {
      type: "object", additionalProperties: false,
      properties: {
        role: { enum: ["asker", "decider", "decided"], description: "The caller's own requests, those waiting for their decision, or those they decided in person." },
        states: { type: "array", items: { enum: [...requestStates] } }, limit: { type: "integer", minimum: 1, maximum: 200 },
      },
    },
    output: { type: "array", items: requestSchema },
  },
  get: {
    ...base, id: "workspace.request.get", kind: "query", effect: "none", idempotent: true, channels: everywhere,
    acts: [{ act: "read", resource: REQUEST_RESOURCE, target: "id" }],
    description: "Where one request stands: waiting with who decides and until when, approved, declined with the reason, lapsed or cancelled. Answered to whoever asked it and to whoever may decide it now; to anyone else there is no such request.",
    input: one, output: requestSchema,
  },
  cancel: {
    ...base, id: "workspace.request.cancel", kind: "command", effect: "write", idempotent: true, channels: everywhere, requires: { scopes: ["write"] },
    acts: [{ act: "cancel", resource: REQUEST_RESOURCE, target: "id" }],
    description: "Takes back a request the caller made, while it waits: nobody is asked any more, and a task that waited for it fails with that reason. A request that has ended stays as it ended.",
    input: one, output: requestSchema,
  },
  decide: {
    ...base, id: "workspace.request.decide", kind: "command", effect: "write", idempotent: true, channels: ["http"], requires: { scopes: ["write"] },
    acts: [{ act: "approve", resource: REQUEST_RESOURCE, target: "id" }],
    leftOut: { mcp: decidedInPerson, cli: decidedInPerson, automation: decidedInPerson },
    description: "Approves or declines a request the caller may decide now, as the signed-in person. Approving does what was asked: a confirmation lets its one act run once, a plan lets its whole set of acts run once each, in order, a request for access gives the access by the resource's own sharing. Deciding again the same way answers the request as it stands; the other way is refused once it is decided.",
    input: {
      type: "object", required: ["id", "decision"], additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 200 }, decision: { enum: ["approve", "decline"] },
        reason: { type: "string", maxLength: 1000, description: "Why it is declined, for whoever asked." },
      },
    },
    output: requestSchema,
  },
} as const satisfies Record<string, CapabilityDefinition>;

const requestEvent = (verb: string, description: string): EventDefinition => ({
  type: `workspace.request.${verb}`, version: 1, description, resource: REQUEST_RESOURCE,
  data: {
    type: "object", required: ["id", "kind", "state", "asker"],
    properties: {
      id: { type: "string" }, kind: { enum: [...requestKinds] }, state: { enum: [...requestStates] },
      asker: { type: "string", description: "The id of who asked." }, capability: { type: "string" },
      resource: { type: "object", properties: { type: { type: "string" }, id: { type: "string" } } },
      stage: { type: "integer", description: "The stage in turn, from 0." },
      decidedBy: { type: "string", description: "The id of who decided." }, task: { type: "string", description: "The task that waits for the decision." },
    },
  },
});

/** What happens to a request. Each reaches whoever asked and whoever may decide it; what was asked is read with workspace.request.get. */
export const requestEvents: EventDefinition[] = [
  requestEvent("created", "Someone was asked: a request was made and waits for its first deciders."),
  requestEvent("escalated", "Nobody of a request's stage answered within its life: it passed to the next deciders, with a new life."),
  requestEvent("approved", "A decider approved a request. What it asked for is done or may now run once."),
  requestEvent("declined", "A decider declined a request, with the reason when one was given."),
  requestEvent("lapsed", "Nobody decided a request within its life: it ended, and what waited for it fails with that reason."),
  requestEvent("cancelled", "Whoever asked took a request back before it was decided."),
];
