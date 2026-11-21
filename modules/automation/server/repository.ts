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

export interface AutomationRepository {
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
