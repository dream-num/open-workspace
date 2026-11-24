import type { FlowDocument, FlowRunError, FlowRunState, FlowRunStep, FlowSchedule } from "@open-workspace/automation-contracts";
import { token } from "@open-workspace/server-core/module";

/*
 * Where flows and their runs are kept. A flow is the organization's, made by a person who it runs as; its
 * definition will move into a file of Drive with F1, and the runs stay here.
 */

/** What sets a flow off: an event of one type, optionally only when fields of its data have given values. */
export interface Starter {
  event: string;
  where?: Record<string, string | number | boolean | null>;
}

/** What a flow does: one capability of the registry, with its input, where `{{event.…}}` stands for a part of the event. */
export interface Step {
  capability: string;
  input: Record<string, unknown>;
}

export interface Flow {
  id: string;
  workspace: string;
  name: string;
  /** Who it runs as: whoever turned it on, with the permission they have when it runs (AG-08). */
  owner: { id: string; name: string };
  starter: Starter;
  steps: Step[];
  enabled: boolean;
  createdAt: number;
}

/** One time a flow was set off. `suppressed` says why it did not run; otherwise the task says how it went. */
export interface FlowRun {
  id: string;
  flow: string;
  workspace: string;
  event: string;
  correlationId: string;
  task?: string;
  suppressed?: "loop" | "limit";
  at: number;
}

/*
 * Flows kept as files (F1, decision 0034). The definition is the content of a Drive file of kind `flow`: Drive keeps
 * its name, its place, its sharing and its saved revisions. What automation keeps beside it is what runs: the
 * revision that is on and whom it runs as, each revision it was shown (so that the one that is on stays as it was
 * when the draft moves on), the runs and each step of each run.
 */

/** A flow kept as a file: its record beside the file, whose id it shares. */
export interface DocumentFlow {
  id: string;
  workspace: string;
  name: string;
  owner: { id: string; name: string };
  createdAt: number;
  enabled: boolean;
  activeRevision?: number;
  /** Whom its runs run as: whoever turned the active revision on (AG-08). */
  enabledBy?: { id: string; name: string };
  /** The event type the active revision starts on, so that an event finds its flows at once. */
  starterEvent?: string;
  paused?: { reason: string; at: number; by?: string };
  failing?: { since: number; runs: number; error?: FlowRunError };
  /** For a flow on a schedule: what it runs by, fixed when its active revision was turned on, and its next planned occurrence (GLB-032). */
  schedule?: ArmedSchedule;
}

/**
 * A schedule as it is kept. `armedAt` is when it was turned on: it tells this arming's tasks from an earlier one's,
 * so that a flow turned off and on again plans afresh. `task` is the task that waits for the next occurrence.
 */
export interface ArmedSchedule extends FlowSchedule {
  armedAt: number;
  task?: string;
}

/** One saved revision of a flow's definition, as automation was shown it. */
export interface FlowRevisionRecord {
  flow: string;
  workspace: string;
  revision: number;
  definition: FlowDocument;
  savedAt: number;
  by?: { id: string; name: string };
  /** It passed the checks when it was turned on. */
  verified: boolean;
}

/** One run of a flow kept as a file. Its state is its own: a run waits, fails and is resumed apart from its tasks. */
export interface DocumentRun {
  id: string;
  flow: string;
  workspace: string;
  revision: number;
  mode: "live" | "test";
  state: FlowRunState;
  at: number;
  endedAt?: number;
  /** The event that started it, for a run an event started. */
  event?: string;
  correlationId: string;
  /** The task running it now. */
  task?: string;
  actor: { id: string; name: string };
  reason?: string;
  error?: FlowRunError;
  /** What it was started with: the events, or the values a person gave. */
  input?: unknown;
  /** The steps of a test run the person confirmed may act for real, by pointer. */
  confirmed?: string[];
}

/** One step of a run. `key` is its pointer, and for a step in loops the index of each loop around it. */
export interface StepRecord {
  run: string;
  key: string;
  /** Its place among the run's steps, in the order they were reached. */
  position: number;
  pointer: string;
  name: string;
  iteration: number[];
  state: FlowRunStep["state"];
  attempt: number;
  startedAt?: number;
  durationMs?: number;
  input?: unknown;
  output?: unknown;
  error?: FlowRunError;
  preview?: true;
  confirm?: true;
  path?: string;
}

export interface RunFilter { flow?: string; state?: FlowRunState; after?: number; before?: number; actor?: string; limit: number }

export interface AutomationRepository {
  documentFlows(workspace: string): Promise<DocumentFlow[]>;
  documentFlow(workspace: string, id: string): Promise<DocumentFlow | undefined>;
  /** The enabled flows kept as files that an event of this type starts. */
  startingDocuments(workspace: string, event: string): Promise<DocumentFlow[]>;
  /** The enabled flows on a schedule, of every organization: what the server looks over when it starts. */
  scheduledDocuments(): Promise<DocumentFlow[]>;
  putDocumentFlow(flow: DocumentFlow): Promise<void>;
  removeDocumentFlow(workspace: string, id: string): Promise<void>;
  putRevision(revision: FlowRevisionRecord): Promise<void>;
  revision(workspace: string, flow: string, revision: number): Promise<FlowRevisionRecord | undefined>;
  /** A flow's revisions, newest first. */
  revisions(workspace: string, flow: string): Promise<FlowRevisionRecord[]>;
  /** Adds a run, unless the flow has one for its event already: answers whether it was added. */
  addDocumentRun(run: DocumentRun): Promise<boolean>;
  putDocumentRun(run: DocumentRun): Promise<void>;
  documentRun(workspace: string, id: string): Promise<DocumentRun | undefined>;
  /** Runs newest first, of the flows given or all. */
  documentRuns(workspace: string, filter: RunFilter & { flows?: string[] }): Promise<DocumentRun[]>;
  /** Whether a flow kept as a file ran already in this chain of work, for another event. */
  documentRanInChain(flow: string, correlationId: string, event: string): Promise<boolean>;
  /** How many live runs a flow kept as a file started since a time, suppressed ones apart. */
  documentRunsSince(flow: string, since: number): Promise<number>;
  putStep(step: StepRecord): Promise<void>;
  /** A run's steps, in the order they were reached. */
  steps(run: string): Promise<StepRecord[]>;

  /** Install a W7 row as a Drive file and initial document revision in the same transaction as its creation. */
  adoptFlow(workspace: string, id: string): Promise<void>;
  trashFlowFile(workspace: string, id: string, at: number): Promise<void>;
  isFileBacked(workspace: string, id: string): Promise<boolean>;
  flows(workspace: string): Promise<Flow[]>;
  flow(workspace: string, id: string): Promise<Flow | undefined>;
  /** The enabled flows of an organization that an event of this type sets off. */
  starting(workspace: string, event: string): Promise<Flow[]>;
  putFlow(flow: Flow): Promise<void>;
  removeFlow(workspace: string, id: string): Promise<void>;
  /** Adds a run, unless the flow has one for the event already: answers whether it was added. */
  addRun(run: FlowRun): Promise<boolean>;
  /** Whether the flow ran already in this chain of work, for another event. */
  ranInChain(flow: string, correlationId: string, event: string): Promise<boolean>;
  /** How many runs the flow started since a time. */
  runsSince(flow: string, since: number): Promise<number>;
  /** An organization's runs, newest first, of one flow or all. */
  runs(workspace: string, filter: { flow?: string; limit: number }): Promise<FlowRun[]>;
  atomically<T>(change: (store: AutomationRepository) => Promise<T>): Promise<T>;
}

export const AUTOMATION_REPOSITORY = token<AutomationRepository>("automation.repository", "where flows and their runs are kept");
