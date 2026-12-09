import type { Delegation, Scope } from "./api.ts";
import type { Channel } from "./capability.ts";
import type { LocalizationContext } from "./localization.ts";
import type { WorkspaceRole } from "./organization.ts";
import type { ExtractedOtelGenAiTelemetry } from "./outside-health-telemetry.ts";
import type { BrowserProof } from "./protection.ts";

/*
 * Who a piece of work is done for, and through what. It is built from a verified session or token for every
 * call and every task, and handed down; no service keeps a current user or a current workspace (DI-03).
 */

/**
 * The organization a deployment starts with, which holds what it had before it had organizations. A deployment
 * without accounts works in it alone.
 */
export const DEFAULT_WORKSPACE = "default";

export interface Actor {
  id: string;
  name: string;
  /**
   * A person signs in; an agent is a program acting with an account of its own; a service is a service account of
   * the organization, which works for no person (decision 0056); `system` is the workspace doing its own work, such
   * as delivering an event, for nobody in particular.
   */
  kind: "person" | "agent" | "service" | "system";
  /**
   * The person's Workspace Agent, when it does this work for them (decision 0032). The actor stays the person, so that
   * every module decides as it would for them and the agent never holds what its person does not hold now; the
   * authorization service narrows that further by the agent's rules and refuses it once the agent is not its person's
   * or the person is no longer a member. The audit log keeps the actor whole, so its records name both.
   */
  agent?: AgentActor;
}

/** A person's Workspace Agent, as the work it does for them names it: its account's id and "Mochi · Ada's agent". */
export interface AgentActor {
  id: string;
  name: string;
  /**
   * Set by the module that runs the agent when it works on its own (a wake, a background run, a flow's step, a proposal
   * accepted), never in a conversation its person holds: whose cost a model call made in this work is (AGP-073).
   */
  onItsOwn?: true;
}

/** The workspace itself, as the actor of work nobody asked for in person. */
export const SYSTEM_ACTOR: Actor = { id: "system", name: "Open Workspace", kind: "system" };

export interface ExecutionContext {
  /** The organization the work is done in. */
  workspace: string;
  /** The actor's role in that organization. Absent for work no member asked for, such as the system's own. */
  role?: WorkspaceRole;
  actor: Actor;
  /** What the caller may do at all. Permission on a resource is decided per call (W5). */
  scopes: Scope[];
  /** The way in: a protocol, or the workspace's own page. */
  channel: Channel | "page";
  /** Ties together what one request caused: its log lines, its audit record, the events it sent. */
  requestId: string;
  /**
   * The chain of work this belongs to: the run of an automation and everything it caused, or else the first
   * request. Absent: the chain starts here, with `requestId`. Events carry it, and a starter ignores its own (EVT-06).
   */
  correlationId?: string;
  /** Validated W3C Trace Context `traceparent` (`00-<32hex>-<16hex>-<2hex>`) carried across workspace and outside hops (BP78, Y.1). */
  traceparent?: string;
  /** Optional validated OpenTelemetry GenAI semantic conventions extracted from inbound MCP `_meta` or `x-otel-genai-*` headers (BP79, Y.7). */
  otelGenAi?: ExtractedOtelGenAiTelemetry;
  /** The event or request that caused this directly. */
  causationId?: string;
  /**
   * The caller's key for this command (`Idempotency-Key` over HTTP; an automation's rule and event). The same key
   * with the same input answers what the first call answered, without doing it again.
   */
  idempotencyKey?: string;
  /** The exact account the employee selected for this private question. Supplied by the secretary runtime only. */
  privateSource?: { connector: string; connection: string; authorization?: string };
  /** Supplied by the flow runner only. A step may check its real file and the subject of the event which started it. */
  flowStep?: { file: string; /** A scheduler-admitted occurrence. Manual and test runs never carry this. */ scheduled?: { revision: number; at: string }; /** Trusted run of a service flow subject to organization task review. */ organizationReviewRun?: string; event?: { type: string; subject?: string; mentionTarget?: string; personalActivation?: string } };
  /** Set when the work belongs to a long-running task. */
  taskId?: string;
  /**
   * The one act this call is, set by the pipeline when it takes the call (AGP-044): a retry of the same act, by the
   * same idempotency key or as the same step of a task, carries the same id; a second act carries another. The audit
   * record keeps it, and a person's activity shows it, so that one act retried is not read as two.
   */
  operationId?: string;
  /**
   * Asks a capability that declares `preview: true` for what it would do, without doing it: a flow's test run
   * (FLW-021). Such a call changes nothing and answers in the shape of the capability's output. A capability that
   * declares no preview is never called with it; the pipeline refuses the call.
   */
  preview?: true;
  /** Set when an app does the work for the actor, by a grant the actor gave it (K1). */
  delegation?: Delegation;
  /**
   * Set for a session the set-up link started, until the deployment has an administrator who can sign in (FR1): the
   * pipeline lets it call only what making the administrator needs (`setupSessionCapabilities` of setup.ts).
   */
  setup?: true;
  /**
   * The language, format region and time zone the work is done in (GLB-008). The server fills this in from
   * the caller's settings before a call runs. A task retains the snapshot it was queued with.
   */
  localization?: LocalizationContext;
  /**
   * The browser's key the request proved it holds, with a proof the identity module verified (EN2, decision 0044):
   * absent for every other way in. Protected content reaches only a request whose key is approved for its place.
   */
  browser?: BrowserProof;
}
