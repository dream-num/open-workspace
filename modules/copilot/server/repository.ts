import type { ResourceRef } from "@open-workspace/core/resource";
import type { RunState, RunStep, RunTarget, RunView } from "@open-workspace/copilot-contracts";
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
  atomically<T>(change: (store: CopilotRepository) => Promise<T>): Promise<T>;
}

export const COPILOT_REPOSITORY = token<CopilotRepository>("copilot.repository", "Copilot's conversations and runs");
