import type { AgentDelegation, DelegatedAgent, DelegationEnd, DelegationPlaceType, DelegationRole } from "@open-workspace/core/agent-delegation";

/*
 * Agent delegations (AX1, modules/identity): the statements both databases run and the row they keep, so that the two
 * cannot differ. The lists are JSON arrays of capability ids. A delegation's row is ended, never removed.
 */

export interface DelegationRow {
  id: string; workspace_id: string; place_type: string; place_id: string; role: string;
  agent_kind: string; agent_id: string; agent_name: string; agent_person: string | null; appointed_by: string;
  free: string; ask: string; never: string; source: string; starts_at: number | string; expires_at: number | string | null;
  revision: number | string; created_at: number | string; ended_at: number | string | null; ended: string | null; ended_by: string | null;
}

export const delegationOf = (row: DelegationRow): AgentDelegation => ({
  id: row.id, workspace: row.workspace_id, place: { type: row.place_type as DelegationPlaceType, id: row.place_id }, role: row.role as DelegationRole,
  agent: { kind: row.agent_kind as DelegatedAgent["kind"], id: row.agent_id, name: row.agent_name, ...(row.agent_person === null ? {} : { person: row.agent_person }) },
  appointedBy: row.appointed_by, free: JSON.parse(row.free) as string[], ask: JSON.parse(row.ask) as string[], never: JSON.parse(row.never) as string[],
  source: row.source as AgentDelegation["source"], startsAt: Number(row.starts_at), ...(row.expires_at === null ? {} : { expiresAt: Number(row.expires_at) }),
  revision: Number(row.revision), ...(row.ended_at === null ? {} : { endedAt: Number(row.ended_at) }),
  ...(row.ended === null ? {} : { ended: row.ended as DelegationEnd }), ...(row.ended_by === null ? {} : { endedBy: row.ended_by }),
});

export function delegationStatements(p: (index: number) => string) {
  const columns = "id, workspace_id, place_type, place_id, role, agent_kind, agent_id, agent_name, agent_person, appointed_by, free, ask, never, source, starts_at, expires_at, revision, created_at";
  const values = Array.from({ length: 18 }, (_, index) => p(index + 1)).join(", ");
  return {
    // The partial unique indexes refuse a second delegation that has not ended: for the role and agent, and for a role one agent holds alone.
    add: `INSERT INTO agent_delegations (${columns}) VALUES (${values}) ON CONFLICT DO NOTHING`,
    get: `SELECT * FROM agent_delegations WHERE id = ${p(1)}`,
    at: `SELECT * FROM agent_delegations WHERE workspace_id = ${p(1)} AND place_type = ${p(2)} AND place_id = ${p(3)} AND ended_at IS NULL ORDER BY created_at, id`,
    ofAgent: `SELECT * FROM agent_delegations WHERE workspace_id = ${p(1)} AND agent_id = ${p(2)} AND ended_at IS NULL ORDER BY created_at DESC, id`,
    ofPerson: `SELECT * FROM agent_delegations WHERE workspace_id = ${p(1)} AND (appointed_by = ${p(2)} OR agent_person = ${p(2)}) AND ended_at IS NULL ORDER BY created_at DESC, id`,
    listed: `SELECT * FROM agent_delegations WHERE workspace_id = ${p(1)} AND (appointed_by = ${p(2)} OR agent_person = ${p(2)}) AND (ended_at IS NULL OR ended_at >= ${p(3)})
      ORDER BY created_at DESC, id LIMIT ${p(4)}`,
    change: `UPDATE agent_delegations SET free = ${p(1)}, ask = ${p(2)}, never = ${p(3)}, expires_at = ${p(4)}, revision = ${p(5)}
      WHERE workspace_id = ${p(6)} AND id = ${p(7)} AND revision = ${p(8)} AND ended_at IS NULL`,
    end: `UPDATE agent_delegations SET ended_at = ${p(1)}, ended = ${p(2)}, ended_by = ${p(3)}, revision = revision + 1
      WHERE id = ${p(4)} AND ended_at IS NULL`,
    bind: `INSERT INTO agent_delegation_bindings (workspace_id, binding, delegation_id, created_at) VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}) ON CONFLICT DO NOTHING`,
    bound: `SELECT delegation_id FROM agent_delegation_bindings WHERE workspace_id = ${p(1)} AND binding = ${p(2)}`,
    // A request's key is `request:<id>` (appointmentBindingKey); compared as text, so no character of an id is a pattern.
    requests: `SELECT binding FROM agent_delegation_bindings WHERE delegation_id = ${p(1)} AND substr(binding, 1, 8) = 'request:' ORDER BY created_at, binding`,
    due: `SELECT * FROM agent_delegations WHERE ended_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ${p(1)} ORDER BY expires_at, id LIMIT ${p(2)}`,
    standing: `SELECT * FROM agent_delegations WHERE ended_at IS NULL AND id > ${p(1)} ORDER BY id LIMIT ${p(2)}`,
  };
}

export const addParameters = (d: AgentDelegation, createdAt: number) => [d.id, d.workspace, d.place.type, d.place.id, d.role, d.agent.kind, d.agent.id, d.agent.name, d.agent.person ?? null,
  d.appointedBy, JSON.stringify(d.free), JSON.stringify(d.ask), JSON.stringify(d.never), d.source, d.startsAt, d.expiresAt ?? null, d.revision, createdAt];
export const changeParameters = (d: AgentDelegation, expectedRevision: number) => [JSON.stringify(d.free), JSON.stringify(d.ask), JSON.stringify(d.never), d.expiresAt ?? null, d.revision,
  d.workspace, d.id, expectedRevision];
