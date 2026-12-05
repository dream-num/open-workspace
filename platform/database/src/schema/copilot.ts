import type { ResourceRef } from "@open-workspace/core/resource";
import type { PlaceMemoryCategory, PlaceMemoryKind, PlaceMemoryProvenance } from "@open-workspace/core/place-memory";
import type { RunState, RunStep, RunTarget, RunTime, RunView } from "@open-workspace/copilot-contracts";
import type { AgentFace, AgentPersona } from "@open-workspace/copilot-contracts";
import type { UsedSkill } from "@open-workspace/core/skills";
import type {
  StoredActivity, StoredAgent, StoredConnector, StoredDailyBriefing, StoredFailure, StoredGem,
  StoredInboxItem, StoredNote, StoredPlaceMemory, StoredResearchReport, StoredRun, StoredSession, StoredSkill, StoredSkillState, StoredWork,
} from "@open-workspace/copilot-server/repository";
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

/*
 * The skills people write (WA6): a person's skill is a Drive file and only who owns it and where it came from is kept
 * here; an organization's is kept whole. Each person's state of a skill is a row of its own. A run keeps the skills it
 * was given beside its steps.
 */
const skills = (big: string) => `
  CREATE TABLE copilot_skills (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    scope TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_skills_scope ON copilot_skills (workspace_id, scope, created_at);
  CREATE TABLE copilot_skill_states (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    person_id TEXT NOT NULL,
    skill_id TEXT NOT NULL,
    state TEXT NOT NULL,
    at ${big} NOT NULL,
    PRIMARY KEY (workspace_id, person_id, skill_id)
  );
  CREATE INDEX copilot_skill_states_skill ON copilot_skill_states (workspace_id, skill_id);
  ALTER TABLE copilot_runs ADD COLUMN skills TEXT;
`;

/** The skills' tables, in the order a move copies them (schema/index.ts). */
export const copilotSkillTables = ["copilot_skills", "copilot_skill_states"] as const;

/** The agents' work tables, in the order a move copies them (schema/index.ts). */
export const copilotWorkTables = ["copilot_agent_work", "copilot_agent_inbox", "copilot_activity", "copilot_failures", "copilot_thread_notices"] as const;

const threadNotices = (big: string) => `
  CREATE TABLE copilot_thread_notices (
    workspace_id TEXT NOT NULL, session_id TEXT NOT NULL, id TEXT NOT NULL, at ${big} NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, session_id, id),
    FOREIGN KEY (workspace_id, session_id) REFERENCES copilot_sessions (workspace_id, id) ON DELETE CASCADE
  );
  CREATE INDEX copilot_thread_notices_recent ON copilot_thread_notices (workspace_id, session_id, at, id);
`;

/*
 * Place-scoped memory (AX3; AGH-015, AGH-016): kept per meeting series (`meeting_series`) and per Chat space
 * (`space`), completely separate from personal memory (`copilot_agent_notes`).
 */
const placeMemories = (big: string) => `
  CREATE TABLE copilot_place_memories (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    place_kind TEXT NOT NULL,
    place_id TEXT NOT NULL,
    id TEXT NOT NULL,
    category TEXT NOT NULL,
    text TEXT NOT NULL,
    provenance TEXT NOT NULL,
    version INTEGER NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    expires_at ${big},
    archived_at ${big},
    PRIMARY KEY (workspace_id, place_kind, place_id, id)
  );
  CREATE INDEX copilot_place_memories_place ON copilot_place_memories (workspace_id, place_kind, place_id, updated_at);
  CREATE INDEX copilot_place_memories_expires ON copilot_place_memories (workspace_id, expires_at);
`;

/** The BP29 tables (connectors, Gems, research reports, daily briefings), in the order a move copies them (schema/index.ts). */
export const copilotBp29Tables = ["copilot_connectors", "copilot_gems", "copilot_research_reports", "copilot_daily_briefings"] as const;

const bp29Tables = (big: string) => `
  CREATE TABLE copilot_connectors (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_connectors_kind ON copilot_connectors (workspace_id, kind, updated_at);
  CREATE TABLE copilot_gems (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    scope TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_gems_scope ON copilot_gems (workspace_id, scope, updated_at);
  CREATE TABLE copilot_research_reports (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    created_at ${big} NOT NULL,
    updated_at ${big} NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_research_reports_user ON copilot_research_reports (workspace_id, user_id, created_at);
  CREATE TABLE copilot_daily_briefings (
    workspace_id TEXT NOT NULL REFERENCES workspaces (id) ON DELETE CASCADE,
    id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    created_at ${big} NOT NULL,
    body TEXT NOT NULL,
    PRIMARY KEY (workspace_id, id)
  );
  CREATE INDEX copilot_daily_briefings_user_day ON copilot_daily_briefings (workspace_id, user_id, day, created_at);
`;

// Before renames shared a transaction, a rejected profile edit could still change its identity account's name.
const reconcileAgentNames = `
  UPDATE agent_accounts AS account SET name = profile.name
  FROM copilot_agents AS profile
  WHERE account.workspace_id = profile.workspace_id AND account.person_id = profile.person_id
    AND account.id = profile.id AND account.name <> profile.name;
`;

export const copilotMigrations: Migration[] = [
  { id: 300, name: "private notices in a person's agent conversation", sqlite: threadNotices("INTEGER"), postgres: threadNotices("BIGINT") },
  { id: 40, name: "Copilot's conversations and runs", sqlite: tables("INTEGER"), postgres: tables("BIGINT") },
  // How a run's prompt was given (V2, VOI-020): `voice` for one the person said, nothing for a typed one, which is
  // what every run kept before this step is.
  { id: 41, name: "whether a Copilot prompt was spoken", sqlite: "ALTER TABLE copilot_runs ADD COLUMN input TEXT;", postgres: "ALTER TABLE copilot_runs ADD COLUMN input TEXT;" },
  { id: 179, name: "people's Workspace Agents: their accounts, names, personas, faces and memory", sqlite: agents("INTEGER"), postgres: agents("BIGINT") },
  { id: 184, name: "the Workspace Agents at work on their own: work, what changed, proposals, activity and failures", sqlite: work("INTEGER"), postgres: work("BIGINT") },
  { id: 192, name: "the skills people write for their Workspace Agents, who turned them on, and the skills a run used", sqlite: skills("INTEGER"), postgres: skills("BIGINT") },
  // The time a run reads its prompt in and the expressions it worked out (G8, GLB-051): JSON text, read with the run.
  // Runs kept before this step have none, which is what a run that names no time is.
  { id: 206, name: "the time a Copilot run reads its prompt in", sqlite: "ALTER TABLE copilot_runs ADD COLUMN run_time TEXT;", postgres: "ALTER TABLE copilot_runs ADD COLUMN run_time TEXT;" },
  { id: 301, name: "original recordings of private agent messages", sqlite: "ALTER TABLE copilot_runs ADD COLUMN voice_blob TEXT;", postgres: "ALTER TABLE copilot_runs ADD COLUMN voice_blob TEXT;" },
  { id: 306, name: "restore each personal agent account's committed profile name", sqlite: reconcileAgentNames, postgres: reconcileAgentNames },
  // AP3, step 6: what a person's agent proposes is a request of the request service, with a task that waits for it
  // (migration 250). Its own store goes, with what it held: nothing is kept for compatibility before the first release.
  {
    id: 260, name: "Copilot's proposals move onto the request service", sqlite: "DROP TABLE copilot_proposals;", postgres: "DROP TABLE copilot_proposals;",
    // It drops the table, which this release no longer reads.
    removes: { since: "0.1.0" },
  },
  { id: 405, name: "memory per meeting series and per space (AX3)", sqlite: placeMemories("INTEGER"), postgres: placeMemories("BIGINT") },
  { id: 500, name: "workspace connectors, Gems, research reports and daily briefings (BP29)", sqlite: bp29Tables("INTEGER"), postgres: bp29Tables("BIGINT") },
];

/** A row whose whole is its JSON body. */
export interface BodyRow { body: string }
export const bodyOf = <T>(row: BodyRow): T => JSON.parse(row.body) as T;
export const workValues = (entry: StoredWork) => [entry.workspace, entry.person, entry.nextWake ?? null, entry.version, JSON.stringify(entry)];
export const inboxValues = (entry: StoredInboxItem) => [entry.workspace, entry.person, entry.id, entry.at, JSON.stringify(entry)];
export const activityValues = (entry: StoredActivity) => [entry.workspace, entry.id, entry.person, entry.at, entry.undoneAt ?? null, JSON.stringify(entry)];
export const skillValues = (entry: StoredSkill) => [entry.workspace, entry.id, entry.scope, entry.owner.id, entry.createdAt, entry.updatedAt, JSON.stringify(entry)];
export interface SkillStateRow { workspace_id: string; person_id: string; skill_id: string; state: string; at: number | string }
export const skillStateRow = (row: SkillStateRow): StoredSkillState => ({ workspace: row.workspace_id, person: row.person_id, skill: row.skill_id, state: row.state as StoredSkillState["state"], at: Number(row.at) });
export const failureValues = (entry: StoredFailure) => [entry.workspace, entry.person, entry.key, entry.lastAt, entry.resolvedAt ?? null, JSON.stringify(entry)];
export const connectorValues = (entry: StoredConnector) => [entry.workspace, entry.id, entry.kind, entry.scope, entry.ownerId, entry.createdAt, entry.updatedAt, JSON.stringify(entry)];
export const gemValues = (entry: StoredGem) => [entry.workspace, entry.id, entry.scope, entry.ownerId, entry.createdAt, entry.updatedAt, JSON.stringify(entry)];
export const researchReportValues = (entry: StoredResearchReport) => [entry.workspace, entry.id, entry.userId, entry.createdAt, entry.updatedAt, JSON.stringify(entry)];
export const dailyBriefingValues = (entry: StoredDailyBriefing) => [entry.workspace, entry.id, entry.userId, entry.day, entry.createdAt, JSON.stringify(entry)];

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

export interface PlaceMemoryRow {
  workspace_id: string;
  place_kind: string;
  place_id: string;
  id: string;
  category: string;
  text: string;
  provenance: string;
  version: number | string;
  created_at: number | string;
  updated_at: number | string;
  expires_at: number | string | null;
  archived_at: number | string | null;
}
export const placeMemoryColumns = "workspace_id, place_kind, place_id, id, category, text, provenance, version, created_at, updated_at, expires_at, archived_at";
export const placeMemoryValues = (entry: StoredPlaceMemory) => [
  entry.workspace, entry.placeKind, entry.placeId, entry.id, entry.category, entry.text, JSON.stringify(entry.provenance),
  entry.version, entry.createdAt, entry.updatedAt, entry.expiresAt ?? null, entry.archivedAt ?? null,
];
export const placeMemoryRow = (row: PlaceMemoryRow): StoredPlaceMemory => ({
  workspace: row.workspace_id,
  placeKind: row.place_kind as PlaceMemoryKind,
  placeId: row.place_id,
  id: row.id,
  category: row.category as PlaceMemoryCategory,
  text: row.text,
  provenance: JSON.parse(row.provenance) as PlaceMemoryProvenance,
  version: Number(row.version),
  createdAt: Number(row.created_at),
  updatedAt: Number(row.updated_at),
  ...(row.expires_at !== null && row.expires_at !== undefined ? { expiresAt: Number(row.expires_at) } : {}),
  ...(row.archived_at !== null && row.archived_at !== undefined ? { archivedAt: Number(row.archived_at) } : {}),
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
  error: string | null; steps: string; artifacts: string; input: string | null; skills: string | null; run_time?: string | null; voice_blob?: string | null;
}
export const runColumns = "workspace_id, id, session_id, user_id, state, prompt, answer, target, context, profile_version, provider, use_id, started_at, ended_at, error, steps, artifacts, input, skills, run_time, voice_blob";
export const runValues = (entry: StoredRun) => [
  entry.workspace, entry.id, entry.session, entry.user, entry.state, entry.prompt, entry.answer, json(entry.target), json(entry.context), entry.profileVersion,
  entry.provider, entry.use, entry.startedAt, entry.endedAt ?? null, entry.error ?? null, JSON.stringify(entry.steps), JSON.stringify(entry.artifacts), entry.input ?? null, json(entry.skills), json(entry.time), entry.voiceBlob ?? null,
];
export const runRow = (row: RunRow): StoredRun => ({
  id: row.id, session: row.session_id, workspace: row.workspace_id, user: row.user_id, state: row.state as RunState, prompt: row.prompt,
  ...(row.voice_blob ? { voiceBlob: row.voice_blob } : {}),
  ...(row.input === "voice" ? { input: row.input } : {}), answer: row.answer,
  ...(row.target !== null ? { target: JSON.parse(row.target) as RunTarget } : {}), ...(row.context !== null ? { context: JSON.parse(row.context) as NonNullable<RunView["context"]> } : {}),
  profileVersion: row.profile_version, provider: row.provider, use: row.use_id, startedAt: Number(row.started_at),
  ...(row.ended_at !== null ? { endedAt: Number(row.ended_at) } : {}), ...(row.error !== null ? { error: row.error } : {}),
  steps: JSON.parse(row.steps) as RunStep[], artifacts: JSON.parse(row.artifacts) as ResourceRef[],
  ...(row.skills !== null && row.skills !== undefined ? { skills: JSON.parse(row.skills) as UsedSkill[] } : {}),
  ...(row.run_time !== null && row.run_time !== undefined ? { time: JSON.parse(row.run_time) as RunTime } : {}),
});
