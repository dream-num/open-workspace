import type { CapabilityDefinition, JsonSchema } from "@open-workspace/core/capability";
import type { ErrorCode } from "@open-workspace/core/errors";
import type { EventDefinition } from "@open-workspace/core/event";
import { instantSchema } from "@open-workspace/core/localization";

/*
 * Durable runs (F3; EVT-04, FLW-030 to FLW-032; decision 0034, item 4; decision 0036, item 2). What a flow's run
 * waits for, kept beside the run so that a server that stops loses nothing: a time (`wait`), an event (`listen`), a
 * person's decision (the step "Ask for approval"); what a run does when a step fails (`try` and `catch`); and flows
 * that start again every so often (`schedule.every`) or some time after their last run ended (`schedule.after`).
 */

export const announcementReviewStep = "automation.announcement.review";

/** A length of time as the Open Workflow DSL writes it: an ISO 8601 duration, or its parts. */
export type FlowDuration = string | { days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number };

/** A duration's parts. Days are kept apart: a natural day is not 24 hours where the clocks change (GLB-032). */
export interface DurationParts { days: number; ms: number }

const ISO = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/;

/** A duration's days and the rest in milliseconds, or undefined when it is not one. Years and months are no fixed length and are refused. */
export function durationParts(value: unknown): DurationParts | undefined {
  if (typeof value === "string") {
    const match = ISO.exec(value);
    if (!match || value === "P" || value.endsWith("T")) return undefined;
    const [, weeks, days, hours, minutes, seconds] = match;
    return { days: Number(weeks ?? 0) * 7 + Number(days ?? 0), ms: Math.round(((Number(hours ?? 0) * 60 + Number(minutes ?? 0)) * 60 + Number(seconds ?? 0)) * 1000) };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const parts = value as Record<string, unknown>;
  const names = ["days", "hours", "minutes", "seconds", "milliseconds"];
  if (!Object.keys(parts).length || Object.keys(parts).some((key) => !names.includes(key))) return undefined;
  if (names.some((key) => parts[key] !== undefined && (typeof parts[key] !== "number" || !Number.isFinite(parts[key]) || (parts[key] as number) < 0))) return undefined;
  const n = (key: string) => (parts[key] as number | undefined) ?? 0;
  if (!Number.isInteger(n("days"))) return undefined;
  return { days: n("days"), ms: Math.round(((n("hours") * 60 + n("minutes")) * 60 + n("seconds")) * 1000 + n("milliseconds")) };
}

/** A duration written as ISO 8601, as a flow's view shows it. */
export function isoDuration(parts: DurationParts): string {
  const seconds = parts.ms / 1000;
  const h = Math.floor(seconds / 3600), m = Math.floor((seconds % 3600) / 60), s = Math.round((seconds % 60) * 1000) / 1000;
  const time = `${h ? `${h}H` : ""}${m ? `${m}M` : ""}${s ? `${s}S` : ""}`;
  const written = `P${parts.days ? `${parts.days}D` : ""}${time ? `T${time}` : ""}`;
  return written === "P" ? "PT0S" : written;
}

/** The longest a duration is, counting a day as 25 hours, the longest a natural day is: for bounding waits before a zone is known. */
export const longestMs = (parts: DurationParts) => parts.days * 25 * 3_600_000 + parts.ms;

/**
 * What a step of a durable run waits for, while it waits: a time, an event, a person's decision, or a request of the
 * request service: the confirmation a rule asks first for its act, decided by its person or administrators (AP3).
 */
export interface FlowStepAwait {
  for: "time" | "event" | "decision" | "request";
  /** Says it in words: "Waiting until 9:00", "Waiting for Ada or Bob to approve". */
  reason: string;
  /** When the wait ends by itself: the time a `wait` waits for, or when a `listen` or a decision gives up. */
  until?: number;
  /** For `event`: the type of event it waits for. */
  event?: string;
  /** For `decision`: the decision's id, which `automation.decision.answer` names. */
  decision?: string;
  /** For `decision`: who may answer it. */
  approvers?: { id: string; name?: string }[];
  /** For `request`: the request's id, which `workspace.request.decide` names, and the page that decides it. */
  request?: string;
  link?: string;
}

/** A decision a run waits for, as the people who may answer it see it. */
export interface FlowDecision {
  id: string;
  run: string;
  flow: string;
  /** The flow's name. */
  name?: string;
  /** The step that asks. */
  step: string;
  message: string;
  approvers: { id: string; name?: string }[];
  requirePerson?: boolean;
  /** Whom the run runs as: the person who asks, or the organization's service account. */
  asker: { id: string; name: string };
  state: "pending" | "approved" | "declined" | "expired" | "cancelled";
  askedAt: number;
  until: number;
  /** Who answered; `agent` when their Workspace Agent answered for them by their rules (WA4, WSA-029). */
  answeredBy?: { id: string; name: string; agent?: { id: string; name: string } };
  answeredAt?: number;
  note?: string;
}

/** The error a `catch` takes, in the DSL's form (type, status, title, detail) with the workspace's own code beside it. */
export interface FlowCaughtError { type: string; status: number; title: string; detail?: string; code: ErrorCode; hint?: string }

const DSL_ERRORS = "https://serverlessworkflow.io/spec/1.0.0/errors";
/** The DSL's standard error for a workspace error code (decision 0036, item 2: a refusal is the DSL's error). */
export function dslError(code: ErrorCode, timeout = false): { type: string; status: number } {
  if (timeout) return { type: `${DSL_ERRORS}/timeout`, status: 408 };
  switch (code) {
    case "invalid_input": return { type: `${DSL_ERRORS}/validation`, status: 400 };
    case "unauthenticated": return { type: `${DSL_ERRORS}/authentication`, status: 401 };
    case "forbidden": return { type: `${DSL_ERRORS}/authorization`, status: 403 };
    case "not_found": return { type: `${DSL_ERRORS}/runtime`, status: 404 };
    case "conflict": return { type: `${DSL_ERRORS}/runtime`, status: 409 };
    case "precondition_failed": return { type: `${DSL_ERRORS}/runtime`, status: 412 };
    case "rate_limited": return { type: `${DSL_ERRORS}/communication`, status: 429 };
    case "unavailable": return { type: `${DSL_ERRORS}/communication`, status: 503 };
    case "not_enabled": case "not_configured": case "unsupported": return { type: `${DSL_ERRORS}/configuration`, status: 501 };
    default: return { type: `${DSL_ERRORS}/runtime`, status: 500 };
  }
}

const shape = (properties: Record<string, JsonSchema>, required: string[]) => ({ type: "object", properties, required, additionalProperties: false } as const);
const id = { type: "string", minLength: 1 };
const text = { type: "string" };
const time = { type: "number" };
const person = shape({ id, name: text }, ["id"]);
const decisionState = { enum: ["pending", "approved", "declined", "expired", "cancelled"] };

export const waitUntilStep = {
  id: "automation.time.until",
  input: shape({ at: { ...instantSchema, description: "A UTC date and time, such as 2026-12-04T09:00:00Z, or an instant from a previous step." } }, ["at"]),
  output: shape({ until: { ...time, description: "The target instant in milliseconds since the Unix epoch." } }, ["until"]),
} as const;

export const flowDecisionSchema = shape({
  id, run: id, flow: id, name: text, step: text, message: text, approvers: { type: "array", items: person }, requirePerson: { type: "boolean" }, asker: shape({ id, name: text }, ["id", "name"]),
  state: decisionState, askedAt: time, until: time, answeredBy: shape({ id, name: text, agent: { ...shape({ id, name: text }, ["id", "name"]), description: "The person's Workspace Agent, when it answered for them by their rules (WA4)." } }, ["id", "name"]), answeredAt: time, note: text,
}, ["id", "run", "flow", "step", "message", "approvers", "asker", "state", "askedAt", "until"]);

/** The step "Ask for approval", a function of the catalog the engine runs itself, and what people answer it with. */
export const decisionSteps = {
  ask: {
    id: "automation.decision.ask",
    input: shape({
      message: { type: "string", minLength: 1, maxLength: 4000, description: "What the approvers are asked, in words: what they decide about and what follows." },
      approvers: { type: "array", maxItems: 50, uniqueItems: true, items: { type: "string", minLength: 1 }, description: "The ids of the people who may answer; the first answer decides. Left out: whom the run runs as." },
      requirePerson: { type: "boolean", description: "When true, one of the named people must answer in person. An app or Workspace Agent cannot answer on their behalf." },
      timeoutSeconds: { type: "integer", minimum: 60, description: "How long to wait for an answer, within the organization's longest wait (30 days unless changed). Left out: that limit." },
    }, ["message"]),
    output: shape({
      decision: { enum: ["approved", "declined", "expired"], description: "What was decided; expired when nobody answered in time. Branch on it with a Check if." },
      approved: { type: "boolean", description: "Whether it was approved: false when declined or expired." },
      by: shape({ id, name: text }, ["id", "name"]), note: text, at: time,
    }, ["decision", "approved", "at"]),
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output">>;

export const decisionOperations = {
  list: {
    id: "automation.decision.list",
    input: shape({ state: decisionState, limit: { type: "integer", minimum: 1, maximum: 200 } }, []),
    output: { type: "array", items: flowDecisionSchema },
  },
  answer: {
    id: "automation.decision.answer",
    input: shape({ id, approved: { type: "boolean", description: "true to approve, false to decline." }, note: { type: "string", maxLength: 2000, description: "Why, for the flow's owner and the run's history." } }, ["id", "approved"]),
    output: flowDecisionSchema,
  },
} as const satisfies Record<string, Pick<CapabilityDefinition, "id" | "input" | "output">>;

export const durableEvents = {
  awaiting: {
    type: "automation.run.awaiting", version: 1, resource: "automation.run",
    description: "A run stopped at a step that waits: until a time, for an event, for a person's decision, or for a request whose confirmation a rule asks for the step's act (workspace.request.get). It is kept as waiting and goes on when what it waits for comes, or its time runs out.",
    data: shape({ id, flow: id, revision: { type: "integer", minimum: 0 }, for: { enum: ["time", "event", "decision", "request"] }, until: time, event: text, decision: id, request: id }, ["id", "flow", "revision", "for"]),
  },
  decisionRequested: {
    type: "automation.decision.requested", version: 1, resource: "automation.decision",
    description: "A flow's run asks people to approve or decline: names the decision, the run, the flow and who may answer, never the flow's data.",
    data: shape({ id, run: id, flow: id, approvers: { type: "array", items: id }, requirePerson: { type: "boolean" }, until: time }, ["id", "run", "flow", "approvers", "until"]),
  },
  decisionAnswered: {
    type: "automation.decision.answered", version: 1, resource: "automation.decision",
    description: "A decision a run waited for was answered, or its time ran out: names what was decided and by whom; the run goes on.",
    data: shape({ id, run: id, flow: id, decision: { enum: ["approved", "declined", "expired", "cancelled"] }, by: id, agent: { ...id, description: "The Workspace Agent that answered for the person named by, by their rules." } }, ["id", "run", "flow", "decision"]),
  },
} as const satisfies Record<string, EventDefinition>;
