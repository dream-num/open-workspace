import type { Scope } from "./api.ts";
import type { FeatureSuiteId } from "./feature-suites.ts";

/*
 * A capability is something a module offers to the outside: a query or a command, described once and served
 * through every channel it names. The HTTP API, MCP, the CLI and automation are adapters over the same
 * definition and the same implementation (architecture.md, section 7). Internal classes, methods and editor
 * commands are never published by themselves: a module contributes its capabilities explicitly.
 */

/** A JSON Schema. It is what Fastify validates with, what OpenAPI is made of and what MCP tools carry. */
export type JsonSchema = { [keyword: string]: unknown };

/** The ways in that can serve a capability. */
export type Channel = "http" | "mcp" | "cli" | "automation";

/** Modules use dotted noun/verb IDs. Spec-defined names include knowledge.search/answer, admin.me/whoCan/context.explainSetting/featureSuites.list/set, authorization.review.byPerson/bySubject, authorization.decisionRights.*, copilot.feedbackRequest.*, calendar.externalAccount.*, automation.externalRef.*, automation.driver.reportHandover, automation.health.*, automation.outsideAgents.telemetry.*, decisions.recommend/decide/rights.whoDecides/agent.listUnreviewed/precedent.exceptionCount/outcome.recordStep/withdrawStep/type.seedStarters/review.triggerDue/time.checkDue/time.linkTask/policy.*, models.learning.datasets.decisionTraces.preview/export, and models.process.standards.listImports. */
export const CAPABILITY_ID = /^(?:knowledge\.(?:search|answer)|admin\.(?:me|whoCan|context\.explainSetting|featureSuites\.(?:list|set))|authorization\.review\.(?:byPerson|bySubject)|authorization\.decisionRights\.(?:list|get|upsert|delete|exportCsv|importCsv|delegation\.(?:grant|list|revoke))|copilot\.feedbackRequest\.(?:create|list|get|stop|next|dismiss)|calendar\.externalAccount\.(?:list|connect|update|disconnect|sync)|automation\.(?:externalRef\.(?:upsert|get|list|refreshStatus|resolveAnchor)|driver\.reportHandover|health\.(?:get|list|configureSteward|recordObservation|probe|resetBreaker)|outsideAgents\.telemetry\.(?:record|summary))|decisions\.(?:recommend|decide|rights\.whoDecides|agent\.listUnreviewed|precedent\.exceptionCount|outcome\.(?:recordStep|withdrawStep)|type\.seedStarters|review\.triggerDue|time\.(?:checkDue|linkTask)|policy\.(?:createDraft|updateDraft|approveAndLock|inForce|markOpened|pinToDecision|recordException|listPins|answerForDate))|models\.learning\.datasets\.decisionTraces\.(?:preview|export)|models\.process\.standards\.listImports|[a-z][a-z0-9]*(?:\.[a-z][a-z0-9]*){2,})$/;

/** The module's description of one grantable act. Undo names the capability that reverses it. */
export interface CapabilityAct {
  act: string;
  resource: string;
  /** Input property holding the resource id. Without a target the act applies to the collection. */
  target?: string;
  reaches?: ("people" | "outside")[];
  undo?: string;
  /** Input property that selects the entry when given (not absent, not `false`). */
  when?: string;
  /**
   * Input property that removes the entry when given: an act on the whole that a narrower entry stands for once the
   * property names a part, as reading a conversation becomes reading one thread of it (AGP-085).
   */
  unless?: string;
}
export const capabilityActsSchema = {
  type: "array", minItems: 1,
  items: {
    type: "object", additionalProperties: false, required: ["act", "resource"],
    properties: {
      act: { type: "string", minLength: 1, pattern: "\\S" }, resource: { type: "string", minLength: 1, pattern: "\\S" },
      target: { type: "string" },
      reaches: { type: "array", uniqueItems: true, items: { enum: ["people", "outside"] } },
      undo: { type: "string", pattern: CAPABILITY_ID.source }, when: { type: "string" }, unless: { type: "string" },
    },
  },
};

/** The schema checks each entry's shape. Its condition must also refer to the capability's own input. */
export function actConditionProblems(acts: readonly CapabilityAct[], input: JsonSchema): string[] {
  const declared = (name: string | undefined) => name === undefined || Object.hasOwn(input?.properties ?? {}, name);
  return acts.flatMap(({ when, unless }) => [
    ...declared(when) ? [] : [`acts.when "${when}" must name a declared input property`],
    ...declared(unless) ? [] : [`acts.unless "${unless}" must name a declared input property`],
    ...when !== undefined && when === unless ? [`acts.when and acts.unless cannot name the same property "${when}"`] : [],
  ]);
}

function allowsOnlyStrings(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") return false;
  const field = schema as JsonSchema;
  const type = field.type;
  if (field.nullable !== true && (type === "string" || (Array.isArray(type) && type.length === 1 && type[0] === "string"))) return true;
  if (typeof field.const === "string") return true;
  if (Array.isArray(field.enum) && field.enum.length > 0 && field.enum.every(value => typeof value === "string")) return true;
  if (Array.isArray(field.allOf) && field.allOf.some(allowsOnlyStrings)) return true;
  return [field.anyOf, field.oneOf].some(branches => Array.isArray(branches) && branches.length > 0 && branches.every(allowsOnlyStrings));
}

export function actTargetProblems(acts: readonly CapabilityAct[], input: JsonSchema): string[] {
  const properties = (input?.properties ?? {}) as Record<string, unknown>;
  return acts.flatMap(({ target }, index) => {
    if (target === undefined) return [];
    if (Object.hasOwn(properties, target) && allowsOnlyStrings(properties[target])) return [];
    return [`acts[${index}].target "${target}" must name a declared string input property`];
  });
}

/** Whether the caller gave the property, for `when`: present with any value but `false`, an empty one included (issue 453). */
export function actConditionGiven(input: Readonly<Record<string, unknown>>, name: string): boolean {
  const value = Object.hasOwn(input, name) ? input[name] : undefined;
  return value !== undefined && value !== false;
}

/**
 * Whether the property names a part, for `unless`: given, and not an empty string. An entry with `unless` takes an act
 * away, so only a part that is named may do that: `thread: ""` names no thread, and the act on the conversation stands.
 * `when` keeps the reading above, since it only adds acts: Drive takes `folder: ""` as the top, and its move must still
 * be asked for.
 */
export function actConditionNames(input: Readonly<Record<string, unknown>>, name: string): boolean {
  return actConditionGiven(input, name) && input[name] !== "";
}

/** The key under which a task's reach records whether an entry's condition held: `when`'s property, or `!` and `unless`'s. */
export function actConditionKey(act: Pick<CapabilityAct, "when" | "unless">): string | undefined {
  return act.when ?? (act.unless === undefined ? undefined : "!" + act.unless);
}

export function selectCapabilityActs(acts: readonly CapabilityAct[] | undefined, input: Readonly<Record<string, unknown>>): CapabilityAct[] {
  return (acts ?? []).filter(({ when, unless }) => (when === undefined || actConditionGiven(input, when)) && (unless === undefined || !actConditionNames(input, unless)));
}

export function capabilityActTargets(acts: readonly CapabilityAct[], input: Readonly<Record<string, unknown>>): { act: string; resource: string; id?: string }[] {
  return acts.map(({ act, resource, target }) => {
    const id = target !== undefined && Object.hasOwn(input, target) ? input[target] : undefined;
    return typeof id === "string" && id.length > 0 ? { act, resource, id } : { act, resource };
  });
}

export interface CapabilityDefinition {
  /** `<module>.<noun>.<verb>` in lower case, such as `drive.file.list`. Stable: a new meaning gets a new id or version. */
  id: string;
  /** Raised when the input or the output changes in a way an existing caller would notice. */
  version: number;
  /** The module that offers it, which is also the first part of its id. */
  module: string;
  /** A query changes nothing; a command may. */
  kind: "query" | "command";
  /** Written for a model and for a person: what it does, what it answers with, and what it needs. */
  description: string;
  input: JsonSchema & { type: "object" };
  output: JsonSchema;
  channels: readonly Channel[];
  /** Additional groups used to discover this capability over MCP. Access is checked by the registry. */
  toolsets?: readonly string[];
  /** Optional workspace Feature Suite that gates this capability across HTTP, MCP, CLI, Flows, and Copilot (BP93). */
  suite?: FeatureSuiteId;
  /** What the caller must be allowed. Actions on resources come with authorization (W5). */
  acts: readonly CapabilityAct[];
  requires: { scopes: readonly Scope[] };
  /**
   * What running it does outside the answer, so that a client can ask before it runs a destructive one. `none` is the
   * effect of a read: MCP clients see it as read-only.
   */
  effect: "none" | "write" | "external" | "destructive";
  /** `task` answers with a task to follow instead of the result. */
  execution: "inline" | "task";
  /** Whether running it twice with the same input does what running it once does. */
  idempotent: boolean;
  /** This command returns a credential once. Its result may not be stored in a replay receipt. */
  oneTimeResult?: true;
  /** The capability supports a preview that shows what it would do without applying its effects. */
  preview?: true;
  /**
   * Why it is not served on each channel it leaves out, written for a person reading the catalog and for a model that
   * looks for another way: administration that reaches MCP only where an organization opens it, a change kept from
   * agents. Every channel missing from `channels` has its reason here (AGF-001); `pnpm check` refuses one without.
   */
  leftOut?: Partial<Record<Channel, string>>;
  /**
   * Whether it reaches beyond the workspace: the Internet, another system, a mailbox kept elsewhere. MCP clients see it
   * as `openWorldHint`. Optional only so that definitions written before it still compile: `pnpm check` asks every
   * capability to say, so nothing is taken for granted.
   */
  openWorld?: boolean;
  /**
   * Administration: organizations' and the deployment's settings, members, roles and apps. Not offered to outside MCP
   * clients unless an organization opens it to them, and then still checked call by call (ADM-06, AT-50).
   */
  administrative?: boolean;
  /**
   * Recorded in the audit log even when it only reads, as an administrator's looking up a file is: a file's name and
   * who has it can say a lot (W13). Queries are otherwise not recorded.
   */
  audited?: boolean;
}

/**
 * Whether a capability can run now, and if not, why. Each state is its own answer (CAP-06): a capability that
 * is missing, switched off, not set up or out of reach for a moment is never reported as ready.
 */
export type AvailabilityState = "ready" | "not_enabled" | "not_configured" | "unavailable" | "unsupported";
export interface Availability {
  state: AvailabilityState;
  /** For a person who can do something about it: what is missing and how to put it right. */
  reason?: string;
}

/** A capability as the catalog shows it to one caller. */
export interface CatalogEntry extends CapabilityDefinition {
  availability: Availability;
}

/**
 * Why administration leaves out MCP and flows, for the capabilities marked `administrative` to give as their
 * `leftOut` (decision 0024). Once an organization opens administration to apps, the catalog lists it on MCP instead.
 */
export const administrationLeftOut = {
  mcp: "Administration reaches MCP clients only where the organization's administrators opened it to apps (decision 0024); there it is listed as a tool.",
  automation: "Administration is not a step of flows: it is served over HTTP to Admin, and over MCP where an organization opens it (decision 0024).",
} as const satisfies Partial<Record<Channel, string>>;

/** The name of a capability as an MCP tool. Some clients take only letters, digits, `_` and `-` in a tool's name. */
export const toolName = (id: string) => id.replaceAll(".", "_");
