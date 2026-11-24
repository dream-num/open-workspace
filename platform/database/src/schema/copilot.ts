import type { ResourceRef } from "@open-workspace/core/resource";
import type { RunState, RunStep, RunTarget, RunView } from "@open-workspace/copilot-contracts";
import type { AgentFace, AgentPersona } from "@open-workspace/copilot-contracts";
import type { StoredActivity, StoredAgent, StoredFailure, StoredInboxItem, StoredNote, StoredProposal, StoredRun, StoredSession, StoredWork } from "@open-workspace/copilot-server/repository";
import { agentAccountsTable } from "./accounts.ts";
import type { Migration } from "./migration.ts";

/*
 * Copilot's tables (modules/copilot, C1): a person's conversations and their runs, each with its organization. A run's
 * target, context, steps and artifacts are JSON text in both databases: they are read and written with the run, never
 * searched.
 */

const tables = (big: string) => `
  CREATE TABLE copilot_sessions (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id),
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    title TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_sessions_person ON copilot_sessions (workspace_id, user_id, updated_at);
  CREATE TABLE copilot_runs (
    workspace_id TEXT NOT NULL,
    id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    state TEXT NOT NULL,
    prompt TEXT NOT NULL,
    answer TEXT NOT NULL,
    target TEXT,
    context TEXT,
    profile_version TEXT NOT NULL,
    provider TEXT NOT NULL,
    use_id TEXT NOT NULL,
    started_at ${big} NOT NULL,
    ended_at ${big},
    error TEXT,
    steps TEXT NOT NULL,
    artifacts TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, session_id) REFERENCES copilot_sessions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX copilot_runs_session ON copilot_runs (workspace_id, session_id, started_at);
  CREATE INDEX copilot_runs_state ON copilot_runs (state);
`;

/*
 * People's Workspace Agents (WA1, decision 0032): the account the accounts module keeps (agent_accounts), and what
 * Copilot keeps of each agent, its name, persona and face, and the notes of its memory, which are its person's data.
 */
const agents = (big: string) => `${agentAccountsTable(big)}
  CREATE TABLE copilot_agents (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    persona TEXT NOT NULL,
    face TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, person_id),
    UNIQUE (workspace_id, id)
  );
  CREATE TABLE copilot_agent_notes (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_agent_notes_person ON copilot_agent_notes (workspace_id, person_id, updated_at);
`;

/*
 * The agents at work on their own (WA2, decision 0032): each agent's work state, what changed for it since it last
 * looked, its proposals, its activity and its failures. Each row is its person's; the whole of it is JSON, beside the
 * columns that are searched or changed on a condition.
 */
const work = (big: string) => `
  CREATE TABLE copilot_agent_work (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    next_wake ${big},
    version INTEGER NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, person_id)
  );
  CREATE TABLE copilot_agent_inbox (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    id TEXT NOT NULL,
    at ${big} NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, person_id, id)
  );
  CREATE INDEX copilot_agent_inbox_at ON copilot_agent_inbox (workspace_id, person_id, at);
  CREATE TABLE copilot_proposals (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at ${big} NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_proposals_person ON copilot_proposals (workspace_id, person_id, created_at);
  CREATE TABLE copilot_activity (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    person_id TEXT NOT NULL,
    at ${big} NOT NULL,
    undone_at ${big},
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_activity_person ON copilot_activity (workspace_id, person_id, at);
  CREATE TABLE copilot_failures (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    key TEXT NOT NULL,
    last_at ${big} NOT NULL,
    resolved_at ${big},
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, person_id, key)
  );
`;

/** The agents' work tables, in the order a move copies them (schema/index.ts). */
export const copilotWorkTables = ["copilot_agent_work", "copilot_agent_inbox", "copilot_proposals", "copilot_activity", "copilot_failures"] as const;

export const copilotMigrations: Migration[] = [
  { id: 40, name: "Copilot's conversations and runs", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  // How a run's prompt was given (V2, VOI-020): `voice` for one the person said, nothing for a typed one, which is
  // what every run kept before this step is.
  { id: 41, name: "whether a Copilot prompt was spoken", sqlite: "ALTER TABLE copilot_runs ADD COLUMN input TEXT;", postgres: "ALTER TABLE copilot_runs ADD COLUMN input TEXT;" },
  { id: 179, name: "people's Workspace Agents: their accounts, names, personas, faces and memory", sqlite: agents("INTEGER"), postgres: agents("BIGINT") },
  { id: 184, name: "the Workspace Agents at work on their own: work, what changed, proposals, activity and failures", sqlite: work("INTEGER"), postgres: work("BIGINT") },
];

/** A row whose whole is its JSON body. */
export interface BodyRow { body: string }
export const bodyOf = <T>(row: BodyRow): T => JSON.parse(row.body) as T;
export const workValues = (entry: StoredWork) => [entry.workspace, entry.person, entry.nextWake ?? null, entry.version, JSON.stringify(entry)];
export const inboxValues = (entry: StoredInboxItem) => [entry.workspace, entry.person, entry.id, entry.at, JSON.stringify(entry)];
export const proposalValues = (entry: StoredProposal) => [entry.workspace, entry.id, entry.person, entry.state, entry.createdAt, JSON.stringify(entry)];
export const activityValues = (entry: StoredActivity) => [entry.workspace, entry.id, entry.person, entry.at, entry.undoneAt ?? null, JSON.stringify(entry)];
export const failureValues = (entry: StoredFailure) => [entry.workspace, entry.person, entry.key, entry.lastAt, entry.resolvedAt ?? null, JSON.stringify(entry)];

export interface AgentRow { workspace_id: string; person_id: string; id: string; name: string; persona: string; face: string; version: number | string; created_at: number | string; updated_at: number | string }
export const agentColumns = "workspace_id, person_id, id, name, persona, face, version, created_at, updated_at";
export const agentValues = (entry: StoredAgent) => [entry.workspace, entry.person, entry.id, entry.name, entry.persona, JSON.stringify(entry.face), entry.version, entry.createdAt, entry.updatedAt];
export const agentRow = (row: AgentRow): StoredAgent => ({
  workspace: row.workspace_id, person: row.person_id, id: row.id, name: row.name, persona: row.persona as AgentPersona, face: JSON.parse(row.face) as AgentFace,
  version: Number(row.version), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});
export interface NoteRow { workspace_id: string; id: string; person_id: string; text: string; created_at: number | string; updated_at: number | string }
export const noteRow = (row: NoteRow): StoredNote => ({
  workspace: row.workspace_id, person: row.person_id, id: row.id, text: row.text, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

const json = (value: unknown) => value === undefined ? null : JSON.stringify(value);

export interface SessionRow { workspace_id: string; id: string; user_id: string; title: string; created_at: number | string; updated_at: number | string }
export const sessionValues = (entry: StoredSession) => [entry.workspace, entry.id, entry.user, entry.title, entry.createdAt, entry.updatedAt];
export const sessionRow = (row: SessionRow): StoredSession => ({
  id: row.id, workspace: row.workspace_id, user: row.user_id, title: row.title, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
});

export interface RunRow {
  workspace_id: string; id: string; session_id: string; user_id: string; state: string; prompt: string; answer: string; target: string | null;
  context: string | null; profile_version: string; provider: string; use_id: string; started_at: number | string; ended_at: number | string | null;
  error: string | null; steps: string; artifacts: string; input: string | null;
}
export const runColumns = "workspace_id, id, session_id, user_id, state, prompt, answer, target, context, profile_version, provider, use_id, started_at, ended_at, error, steps, artifacts, input";
export const runValues = (entry: StoredRun) => [
  entry.workspace, entry.id, entry.session, entry.user, entry.state, entry.prompt, entry.answer, json(entry.target), json(entry.context), entry.profileVersion,
  entry.provider, entry.use, entry.startedAt, entry.endedAt ?? null, entry.error ?? null, JSON.stringify(entry.steps), JSON.stringify(entry.artifacts), entry.input ?? null,
];
export const runRow = (row: RunRow): StoredRun => ({
  id: row.id, session: row.session_id, workspace: row.workspace_id, user: row.user_id, state: row.state as RunState, prompt: row.prompt,
  ...(row.input === "voice" ? { input: row.input } : {}), answer: row.answer,
  ...(row.target !== null ? { target: JSON.parse(row.target) as RunTarget } : {}), ...(row.context !== null ? { context: JSON.parse(row.context) as NonNullable<RunView["context"]> } : {}),
  profileVersion: row.profile_version, provider: row.provider, use: row.use_id, startedAt: Number(row.started_at),
  ...(row.ended_at !== null ? { endedAt: Number(row.ended_at) } : {}), ...(row.error !== null ? { error: row.error } : {}),
  steps: JSON.parse(row.steps) as RunStep[], artifacts: JSON.parse(row.artifacts) as ResourceRef[],
});
