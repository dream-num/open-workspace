import type { ErrorCode } from "@open-workspace/core/errors";
import type { ResourceRef } from "@open-workspace/core/resource";

/*
 * The Workspace Agent at work on its own (WA2; WSA-010 to WSA-017, WSA-032, WSA-040, WSA-050 to WSA-057; decisions
 * 0032 and 0033). A person's agent is woken on a schedule inside its person's working hours and when something that
 * concerns its person happens; each wake reads what changed since it last looked, decides by rules first, the fast
 * model next and the main model last, and acts as its person's agent under exactly the rules a run its person started
 * would. What it may not do directly waits as a proposal; what it did is in the activity list, undone from there where
 * it can be; what failed is said once, with what to do about it.
 */

/** The use of a model the agent works on its own with (decision 0032). */
export const AUTONOMOUS_USE = "copilot.autonomous";
/** The fast use that sorts what changed before the main model is asked (design/copilot.md, section 8). */
export const TRIAGE_USE = "copilot.triage";

/** The agent's daily budget, in model calls (WSA-015). */
export const DAILY_BUDGET_SETTING = "copilot.agentDailyBudget";
/** How many days a proposal waits for its person before it lapses (WSA-012, WSA-066). */
export const PROPOSAL_DAYS_SETTING = "copilot.agentProposalDays";
/** How often the agent looks on its own within working hours, in minutes (WSA-014). */
export const WAKE_MINUTES_SETTING = "copilot.agentWakeMinutes";
/** How many times in a row a routine may fail before it is paused (WAT-20: five failing weeks for a weekly one). */
export const FAILURES_BEFORE_PAUSE = 5;
/** The resource an event of the calendar is, as an act of the agent names what it made. */
export const CALENDAR_EVENT_RESOURCE = "calendar.event";
/** The address of the Agent page. */
export const AGENT_PAGE = "#/agent";

/** What the agent is doing on its own, for the Agent page (WSA-016), in order of what is said first. */
export const workStates = ["suspended", "off", "stopped", "notConfigured", "outOfBudget", "working", "outsideHours", "idle"] as const;
export type WorkState = (typeof workStates)[number];

/** What woke the agent, or started what it did: its schedule, an event, its person, a conversation, a routine. */
export const sourceKinds = ["schedule", "event", "person", "conversation", "routine"] as const;
export type SourceKind = (typeof sourceKinds)[number];
export interface WorkSource {
  kind: SourceKind;
  /** The event's type, the routine's id. */
  name?: string;
  /** The event's id, the run's. */
  id?: string;
  /** What it was about, when it was about one resource. */
  resource?: ResourceRef;
}

/** A run of the agent's work, as its page shows what it is doing now. */
export interface CurrentWork { run: string; prompt: string; startedAt: number; state: "running" | "waiting" }

export interface AgentStatus {
  agent: { id: string; name: string; label: string };
  /** Whether proactive mode is on for this person, and which level said so (WSA-010). */
  proactive: { on: boolean; level: string; locked?: boolean };
  state: WorkState;
  /** Why it is in that state, in words, for programs; the page says it in the person's language from `state`. */
  reason: string;
  current: CurrentWork[];
  /** When it looks next on its own, and when it last did. */
  nextWake?: number;
  lastWake?: number;
  stoppedAt?: number;
  /** Today's spending against the budget, in model calls, in its person's time zone (WSA-015). */
  budget: { day: string; used: number; limit: number };
  /** The person's working hours the agent keeps, and where they come from (WSA-014). */
  hours: { timeZone: string; workingDays: number[]; hours: { start: string; end: string }[]; source: "calendar" | "default"; working: boolean };
  /** How many proposals wait for the person. */
  waiting: number;
  /** What failed and is not resolved, with what to do about it (WSA-017). */
  failures: FailureView[];
  /** What it made, newest first: documents, events, drafts, each where it lives. */
  outputs: ActivityView[];
}

export const proposalStates = ["waiting", "accepted", "declined", "lapsed", "failed"] as const;
export type ProposalState = (typeof proposalStates)[number];

/** Something the agent wants to do and may not do directly: it waits for its person's yes (WSA-012, WSA-066). */
export interface ProposalView {
  id: string;
  agent: string;
  state: ProposalState;
  /** What: the capability and its input, with the capability's first sentence. */
  capability: string;
  input: Record<string, unknown>;
  title: string;
  effect: "none" | "write" | "external" | "destructive";
  /** To whom, as the input names them: people's ids, addresses. */
  to: string[];
  /** Why: the rule that asked first, and what the agent was doing. */
  why: string;
  rule?: { key: string; level: string };
  source: WorkSource;
  run?: string;
  createdAt: number;
  /** After this it lapses unanswered. */
  expiresAt: number;
  answeredAt?: number;
  /** Who answered: the person, never their agent. */
  answeredBy?: string;
  /** Why it lapsed or failed. */
  reason?: string;
  /** The activity its acceptance made. */
  activity?: string;
}

export const activityOutcomes = ["done", "refused", "proposed", "failed"] as const;
export type ActivityOutcome = (typeof activityOutcomes)[number];

/** One thing the agent did on its own, or tried to (WSA-013, WSA-065). */
export interface ActivityView {
  id: string;
  agent: string;
  at: number;
  capability: string;
  title: string;
  effect: "none" | "write" | "external" | "destructive";
  outcome: ActivityOutcome;
  /** Why it acted: the schedule, an event, its person, an accepted proposal. */
  source: WorkSource;
  run?: string;
  proposal?: string;
  /** The rule that refused or asked, with its level. */
  rule?: { key: string; level: string };
  reason?: string;
  /** What it made or changed, opened where it lives. */
  resource?: ResourceRef;
  /** Whether it can be undone in one step, and why not when it cannot. */
  undo: { available: boolean; reason?: string };
  undoneAt?: number;
  undoneBy?: string;
}

/** What a failure asks of the person, as a button where there is one (WSA-017). */
export type FailureAction =
  | { kind: "requestAccess"; resource: ResourceRef }
  | { kind: "tellAdministrator" }
  | { kind: "openSettings" }
  | { kind: "retry" };

export const failureKinds = ["noAccess", "unreadable", "modelUnavailable", "notConfigured", "budget", "moduleOff", "other"] as const;
export type FailureKind = (typeof failureKinds)[number];

/** A failure of the agent's work, said once with a count, not once per wake (WSA-017, WAT-20, WAT-21). */
export interface FailureView {
  id: string;
  kind: FailureKind;
  /** The code programs read (AGF-019). */
  code: ErrorCode;
  /** In words, for programs; the page says it in the person's language from `kind` and `subject`. */
  message: string;
  /** What it could not reach, by name, for the person's words: "Sales 2026". */
  subject?: string;
  action?: FailureAction;
  /** The routine that failed, when it was one: paused after FAILURES_BEFORE_PAUSE failures in a row. */
  routine?: string;
  paused: boolean;
  count: number;
  firstAt: number;
  lastAt: number;
}
