import type { ResourceRef } from "@open-workspace/core/resource";
import type {
  ActivityView, AgentFace, AgentPersona, FailureView, ProposalState, ProposalView, RunState, RunStep, RunTarget, RunView, WorkSource,
} from "@open-workspace/copilot-contracts";
import { token } from "@open-workspace/server-core/module";

/*
 * Where Copilot keeps its conversations and their runs (COP-12): a session per conversation, a run per turn with its
 * state, its target and the revision it read, the profile version it used, the calls it made and references to what it
 * produced. Not the documents it read and not what was sent to the model: the prompt and the answer are kept as the
 * conversation, under the organization's retention.
 */

export interface StoredSession { id: string; workspace: string; user: string; title: string; createdAt: number; updatedAt: number }

export interface StoredRun {
  id: string;
  session: string;
  workspace: string;
  user: string;
  state: RunState;
  prompt: string;
  /** `voice` when the person said the prompt (VOI-020); a typed prompt has none. */
  input?: "voice";
  answer: string;
  target?: RunTarget;
  context?: RunView["context"];
  profileVersion: string;
  provider: string;
  use: string;
  startedAt: number;
  endedAt?: number;
  error?: string;
  steps: RunStep[];
  /** What the run made: the files a call answered with. */
  artifacts: ResourceRef[];
}

/**
 * A person's Workspace Agent as Copilot keeps it (WA1): its name, persona and face. `id` is its account's, which the
 * accounts module gives where there are accounts; the person is the key, one agent each in an organization.
 */
export interface StoredAgent {
  workspace: string;
  person: string;
  id: string;
  name: string;
  persona: AgentPersona;
  face: AgentFace;
  version: number;
  createdAt: number;
  updatedAt: number;
}

/** A note of the agent's memory (WSA-004), its person's data. */
export interface StoredNote { workspace: string; person: string; id: string; text: string; createdAt: number; updatedAt: number }

/*
 * The agent at work on its own (WA2, migration 184): its work state, what changed for it since it last looked, its
 * proposals, its activity and its failures, each its person's. Kept as JSON beside the columns that are searched.
 */

/** An agent's work: whether its person stopped it, when it looks next, and today's spending (WSA-015). */
export interface StoredWork {
  workspace: string;
  person: string;
  /** When its person stopped it; a stop holds until they resume it (WSA-032). */
  stoppedAt?: number;
  stoppedBy?: string;
  /** When it was resumed last: a scheduled wake planned before then is not the current plan. */
  resumedAt?: number;
  nextWake?: number;
  lastWake?: number;
  /** The day its spending counts on, in its person's zone, and the model calls made that day. */
  day: string;
  calls: number;
  /** Work its person did that may repeat, by a key of what and where, each with the times seen (WA4, WSA-029). */
  repeats?: RepeatedWork[];
  version: number;
}

/** One piece of work its person did more than once: where, when in their week, and whether a flow was proposed for it. */
export interface RepeatedWork {
  key: string;
  /** The event it was seen by. */
  type: string;
  /** Each time, newest last: the instant, the local date and weekday (1 is Monday) and the minute of the day in the person's zone. */
  seen: { at: number; date: string; weekDay: number; minute: number }[];
  timeZone: string;
  proposedAt?: number;
}

/** Something that changed for the person since the agent last looked: an event, or a task its person handed it. */
export interface StoredInboxItem {
  workspace: string;
  person: string;
  /** The event's id, or the task's: an item is kept once. */
  id: string;
  at: number;
  source: WorkSource;
  /** For a task, what the person asked; for an event, what it says, as data. */
  text: string;
}

export type StoredProposal = ProposalView & { workspace: string; person: string };
export type StoredActivity = ActivityView & {
  workspace: string;
  person: string;
  /** How it is undone, when it can be: the capability and its input, run as the person. */
  inverse?: { capability: string; input: Record<string, unknown> };
};
/** A failure, under the key that makes the same failure one entry: `model`, `routine:<id>`, `budget`. */
export type StoredFailure = FailureView & { workspace: string; person: string; key: string; resolvedAt?: number };

export interface CopilotRepository {
  putSession(session: StoredSession): Promise<void>;
  session(workspace: string, id: string): Promise<StoredSession | undefined>;
  /** A person's conversations in an organization, the latest first. */
  sessions(workspace: string, user: string, limit: number): Promise<StoredSession[]>;
  /** Removes a conversation with its runs. */
  removeSession(workspace: string, id: string, user: string): Promise<boolean>;
  putRun(run: StoredRun): Promise<void>;
  run(workspace: string, id: string): Promise<StoredRun | undefined>;
  /** A conversation's runs, the first first. */
  runs(workspace: string, session: string, user: string): Promise<StoredRun[]>;
  /** Runs left running or waiting, in every organization: after a restart nothing runs them any more. */
  unfinished(): Promise<StoredRun[]>;
  /** Removes an organization's conversations not touched since `before`, with their runs. Answers how many. */
  purge(workspace: string, before: number): Promise<number>;
  /** The person's agent in the organization. */
  agent(workspace: string, person: string): Promise<StoredAgent | undefined>;
  /** The organization's agents, for its administrators, the first made first. */
  agents(workspace: string): Promise<StoredAgent[]>;
  /**
   * Keeps an agent, as its version `expectedVersion` was read: 0 makes it, and is refused when the person has one.
   * Answers false when it was changed or made in between, and nothing is kept.
   */
  putAgent(agent: StoredAgent, expectedVersion: number): Promise<boolean>;
  /** The agent's notes, the latest change first. */
  notes(workspace: string, person: string): Promise<StoredNote[]>;
  /** Adds a note or corrects one of the person's: another person's note is never touched. Answers whether it was kept. */
  putNote(note: StoredNote): Promise<boolean>;
  /** Removes one of the person's notes, or all of them without an id. Answers how many. */
  removeNotes(workspace: string, person: string, id?: string): Promise<number>;
  /** The agent's work state, when it has worked or been planned. */
  work(workspace: string, person: string): Promise<StoredWork | undefined>;
  /** Keeps it, as its version `expectedVersion` was read: 0 makes it. Answers false when it changed in between. */
  putWork(work: StoredWork, expectedVersion: number): Promise<boolean>;
  /**
   * The agents, in every organization, that have no wake planned at or after `before`: never planned, or a planned
   * wake that nobody ran. Each by its organization and person, the first made first.
   */
  unplanned(before: number, limit: number): Promise<{ workspace: string; person: string }[]>;
  /** Adds an item once: answers false when it was there. */
  addInbox(item: StoredInboxItem): Promise<boolean>;
  /** What waits for the agent, the oldest first. */
  inbox(workspace: string, person: string, limit: number): Promise<StoredInboxItem[]>;
  /** Removes what a wake has taken. Answers how many. */
  takeInbox(workspace: string, person: string, ids: string[]): Promise<number>;
  /** Keeps a proposal: a new one, or a change of one whose state is still `expectedState`. Answers whether it was kept. */
  putProposal(proposal: StoredProposal, expectedState?: ProposalState): Promise<boolean>;
  proposal(workspace: string, id: string): Promise<StoredProposal | undefined>;
  /** A person's proposals, the latest first, in one state or all. */
  proposals(workspace: string, person: string, filter: { state?: ProposalState; limit: number }): Promise<StoredProposal[]>;
  addActivity(entry: StoredActivity): Promise<void>;
  activity(workspace: string, id: string): Promise<StoredActivity | undefined>;
  /** A person's activity, the latest first, before a time for the next page. */
  activities(workspace: string, person: string, filter: { before?: number; limit: number }): Promise<StoredActivity[]>;
  /** Marks an entry of the person's undone, once: answers false when it was undone already or is not theirs. */
  markUndone(workspace: string, person: string, id: string, at: number, by: string): Promise<boolean>;
  failure(workspace: string, person: string, key: string): Promise<StoredFailure | undefined>;
  /** Keeps a failure under its key, replacing what was kept under it. */
  putFailure(failure: StoredFailure): Promise<void>;
  /** A person's failures not resolved, the latest first. */
  failures(workspace: string, person: string): Promise<StoredFailure[]>;
  atomically<T>(change: (store: CopilotRepository) => Promise<T>): Promise<T>;
}

export const COPILOT_REPOSITORY = token<CopilotRepository>("copilot.repository", "Copilot's conversations and runs");
