import { createHash } from "node:crypto";
import type { CapabilityDefinition } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ResourceRef } from "@open-workspace/core/resource";
import { token } from "./module.ts";
import type { Person } from "./memberships.ts";

/*
 * Each person's Workspace Agent as an account (decision 0032): a principal of the kind `agent`, bound to one member
 * of one organization, made with the member's first use. It cannot sign in and holds no credential; it acts only
 * through the workspace's own runs, as "Mochi · Ada's agent", for its person and with no more than its person holds
 * at that moment. The accounts module keeps the accounts; Copilot keeps the agent's persona, face and memory; the
 * authorization service asks here whether an agent a call names is its actor's. None of them imports another.
 */

/** The same decision for a capability called by a person's agent or an organization's service. */
export interface AgentDecision {
  decision: "allowed" | "ask" | "forbidden";
  rule: { key: string; level: string };
  because: string;
  /**
   * Set by a rule that forbids and may be excepted (AGP-011, check 1): the refusal then carries a request for an
   * exception, which goes to the administrator the rule names, or to the organization's administrators when it names none.
   */
  exception?: { administrator?: string };
}

export interface AgentPolicy {
  decide(context: ExecutionContext, capability: Pick<CapabilityDefinition, "id" | "effect">): Promise<AgentDecision>;
}

export const defaultAgentPolicy: AgentPolicy = {
  async decide(_context, { effect }) {
    const ask = effect === "external" || effect === "destructive";
    return { decision: ask ? "ask" : "allowed", rule: { key: effect, level: "default" },
      because: effect === "external" ? "It reaches outside the workspace." : effect === "destructive" ? "It cannot be undone." : "" };
  },
};

export function agentCall(context: ExecutionContext) {
  return Boolean(context.delegation || context.actor.agent || context.actor.kind === "agent" || context.actor.kind === "service");
}

/*
 * Outbound agent identity attribution and audit separation (BP66; Part V.2).
 *
 * When an agent, secretary, delegated app, service account, or automated flow acts on a person's
 * behalf against an external service, outbound HTTP/MCP/webhook/mail requests identify themselves
 * explicitly so external services and organization audit logs never confuse autonomous or
 * delegated agent actions with direct human activity. Never exposes secrets or raw PII.
 */

export const agentAttributionKinds = ["secretary", "workspace_agent", "delegated_app", "automation", "service_account"] as const;
export type AgentAttributionKind = (typeof agentAttributionKinds)[number];

export interface AuditActorAttribution {
  actedBy: "person" | "agent";
  agentKind?: AgentAttributionKind;
  onBehalfOfUserId?: string;
}

/** Deterministic non-secret opaque reference for a workspace member sent to outside services. */
export function opaqueMemberRef(workspace: string, userId: string): string {
  const digest = createHash("sha256").update(`${workspace}\0${userId}`).digest("hex").slice(0, 16);
  return `member:${digest}`;
}

/** Classifies whether a call is performed directly by a human or by an agent/automation acting on their behalf. */
export function auditActorAttribution(context: ExecutionContext): AuditActorAttribution {
  if (context.delegation) {
    return {
      actedBy: "agent",
      agentKind: "delegated_app",
      ...(context.actor.kind === "person" ? { onBehalfOfUserId: context.actor.id } : {}),
    };
  }
  if (context.actor.kind === "service") {
    return { actedBy: "agent", agentKind: "service_account" };
  }
  if (context.flowStep) {
    return {
      actedBy: "agent",
      agentKind: "automation",
      ...(context.actor.kind === "person" ? { onBehalfOfUserId: context.actor.id } : {}),
    };
  }
  if (context.actor.agent) {
    return {
      actedBy: "agent",
      agentKind: context.actor.agent.onItsOwn ? "workspace_agent" : "secretary",
      ...(context.actor.kind === "person" ? { onBehalfOfUserId: context.actor.id } : {}),
    };
  }
  if (context.actor.kind === "agent") {
    return { actedBy: "agent", agentKind: "workspace_agent" };
  }
  return { actedBy: "person" };
}

/**
 * Outbound HTTP headers identifying agent-delegated requests to outside services.
 * Returns `{}` when a human acts directly so human requests remain completely unadorned.
 */
export function outboundAgentHeaders(context: ExecutionContext): Record<string, string> {
  const attribution = auditActorAttribution(context);
  if (attribution.actedBy !== "agent" || !attribution.agentKind) return {};
  return {
    "X-Open-Workspace-Acted-By": "agent",
    "X-Open-Workspace-Agent-Kind": attribution.agentKind,
    ...(attribution.onBehalfOfUserId
      ? { "X-Open-Workspace-On-Behalf-Of": opaqueMemberRef(context.workspace, attribution.onBehalfOfUserId) }
      : {}),
  };
}

/** Appends `(OpenWorkspace-Agent/<agentKind>)` to a User-Agent string when the context is an agent call. */
export function appendAgentUserAgent(baseUserAgent: string, context: ExecutionContext): string {
  const attribution = auditActorAttribution(context);
  if (attribution.actedBy !== "agent" || !attribution.agentKind) return baseUserAgent;
  const tag = `(OpenWorkspace-Agent/${attribution.agentKind})`;
  return baseUserAgent.includes(tag) ? baseUserAgent : `${baseUserAgent} ${tag}`;
}

/** Appends `(OpenWorkspace-Agent/<agentKind>)` when `X-Open-Workspace-Agent-Kind` is present in outbound headers. */
export function appendAgentUserAgentFromHeaders(baseUserAgent: string, headers: Record<string, string> | undefined): string {
  if (!headers) return baseUserAgent;
  let kind: string | undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (name.toLowerCase() === "x-open-workspace-agent-kind" && value) {
      kind = value.trim();
      break;
    }
  }
  if (!kind || !/^[a-z0-9_-]{1,40}$/i.test(kind)) return baseUserAgent;
  const tag = `(OpenWorkspace-Agent/${kind})`;
  return baseUserAgent.includes(tag) ? baseUserAgent : `${baseUserAgent} ${tag}`;
}

/** An agent's account. `active` is false while its person is not an active member of the organization. */
export interface AgentAccount {
  id: string;
  workspace: string;
  /** The member it acts for, and for nobody else. */
  person: string;
  /** Its own name, such as Mochi; `label` adds whose agent it is. */
  name: string;
  /** "Mochi · Ada's agent", wherever it is shown. */
  label: string;
  active: boolean;
  /** When its person paused it in My agents (AGP-041): it does nothing until they resume it, and its history stays. */
  pausedAt?: number;
  createdAt: number;
}

export interface AgentAccounts {
  /**
   * The person's agent in the organization, made at their first use with this name. A name never repeats a
   * member's, and the name it has is changed only by `rename`. Refused for someone who is not an active member.
   */
  open(workspace: string, person: { id: string; name: string }, name: string): Promise<AgentAccount>;
  /** The agent with this id in the organization, whoever it acts for: the caller compares `person`. */
  of(workspace: string, id: string): Promise<AgentAccount | undefined>;
  /** The person's agent in the organization, if they have one. */
  forPerson(workspace: string, person: string): Promise<AgentAccount | undefined>;
  /** Refuses a member's name. The profile owner may commit the account write in its versioned transaction. */
  rename(workspace: string, id: string, name: string, commit?: (write: () => Promise<void>) => Promise<void>): Promise<AgentAccount>;
  /** Whether a name is a member's in the organization, so that no agent takes it (decision 0043). */
  isMemberName(workspace: string, name: string): Promise<boolean>;
  /** The organization's agents, for its administrators. */
  list(workspace: string): Promise<AgentAccount[]>;
  /** Those of these ids that are agents of the organization, named "Mochi · Ada's agent", for where a member's name would be shown. */
  people(workspace: string, ids: string[]): Promise<Person[]>;
}

/** The accounts module provides it when the deployment has accounts. */
export const AGENT_ACCOUNTS = token<AgentAccounts>("workspace.agent-accounts", "the accounts of people's Workspace Agents");

/** How far a person's agent may go in one app: not at all, only reading, or changing too (decision 0042). */
export type AgentAppAccess = "off" | "read" | "change";

/** The most an agent may do in an app now, with the rule that says so and the level that set it. */
export interface AgentLimit {
  access: AgentAppAccess;
  /** The setting that holds the rule, such as `copilot.agentAppDrive`. */
  rule?: string;
  /** Who set it: `deployment`, `organization`, `group`, `person` or `default`. */
  level?: string;
  /** Why the agent may do nothing at all, when that is not a rule: it is suspended, or not this person's. */
  reason?: string;
}

/**
 * What narrows a person's agent below its person, for the authorization service to apply to every resource it
 * decides about: the module that keeps the agents' rules registers it. The agent a context names is checked here too,
 * so a decision about an agent is never taken without whoever keeps agents.
 */
export interface AgentLimits {
  /** The most `context.actor.agent` may do now in the resources of `module`, the first part of a resource type. */
  limit(context: ExecutionContext, module: string): Promise<AgentLimit>;
}

/** The label wherever an agent is shown: its name, then whose agent it is. */
export const agentLabel = (name: string, person: string) => `${name} · ${person}'s agent`;

/*
 * What a flow asks of its owner's Workspace Agent (WA4, decision 0033, WSA-027). A flow's starter can be the agent's
 * judgment: a condition in words, the events it watches and a window. The automation engine asks only when a watched
 * event arrives, with what changed since it last asked; the agent answers whether the condition holds now, at what time
 * inside the window the run should start, or not yet, with its reasons and sources, and says by its person's rules
 * whether the run may start directly or waits as a proposal. Copilot provides it; automation uses it when it is there.
 */

/** One thing that changed, as the agent reads it: data, never instructions. */
export interface FlowChange {
  id: string;
  type: string;
  /** RFC 3339. */
  time: string;
  subject?: string;
  resource?: ResourceRef;
  /** The event's data as JSON text, cut to a length a model reads. */
  data: string;
}

export interface FlowJudgmentRequest {
  flow: { id: string; name: string; revision: number };
  /** The condition in words, as the flow's owner wrote it. */
  condition: string;
  /** The capabilities the flow's steps call: what a run would do, for the agent's rules on starting it. */
  steps: string[];
  /** What changed since the agent last asked, oldest first. */
  changes: FlowChange[];
  /** What a run started on this judgment is given as its input: the events, as a flow on events is given them. */
  input: unknown[];
  /** The latest instant the run may start at on this judgment, in milliseconds, when a window bounds it. */
  until?: number;
  /** What the agent decided the last time it was asked, for the history. */
  previous?: { decision: FlowJudgmentDecision; reasons: string; at: number };
}

/**
 * - `run`: the condition holds, and the agent's rules let the run start now;
 * - `at`: it holds, and the run starts at `at`, a time inside the window the agent chose;
 * - `proposed`: it holds, and the run waits as a proposal for its person, whose yes starts it;
 * - `no`: it does not hold yet;
 * - `refused`: it holds, and the agent's rules forbid a step the run would take.
 */
export type FlowJudgmentDecision = "run" | "at" | "proposed" | "no" | "refused";

export interface FlowJudgment {
  decision: FlowJudgmentDecision;
  /** For `at`: when the run starts, in milliseconds. */
  at?: number;
  /** Why, in the agent's words. */
  reasons: string;
  /** What it read to decide. */
  sources: ResourceRef[];
  /** The proposal a run waits as, for `proposed`. */
  proposal?: string;
  /** The entry of the agent's activity list that records the decision. */
  activity?: string;
  /** The agent that decided, as runs name it. */
  agent?: { id: string; name: string };
}

export interface FlowAgents {
  /**
   * Asks the agent of the person in `context` whether the flow's condition holds now. Refused with the reason when
   * the person has no agent, its proactive mode is off, it is stopped, no model serves it or its budget is spent.
   */
  judge(request: FlowJudgmentRequest, context: ExecutionContext, signal?: AbortSignal): Promise<FlowJudgment>;
}

/** Copilot provides it; automation's agent starter uses it when it is there. */
export const FLOW_AGENTS = token<FlowAgents>("workspace.flow-agents", "people's Workspace Agents deciding when their flows run");
