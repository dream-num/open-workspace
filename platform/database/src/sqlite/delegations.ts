import type { DelegationRepository } from "@open-workspace/identity-server/delegations-repository";
import { addParameters, changeParameters, delegationOf, delegationStatements, type DelegationRow } from "../delegations.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteDelegations(database: SqliteDatabase): DelegationRepository {
  const sql = delegationStatements(index => "?" + index);
  const add = database.prepare(sql.add), get = database.prepare(sql.get), change = database.prepare(sql.change), ending = database.prepare(sql.end);
  const bind = database.prepare(sql.bind), bound = database.prepare(sql.bound), requests = database.prepare(sql.requests);
  const lists = { at: database.prepare(sql.at), ofAgent: database.prepare(sql.ofAgent), ofPerson: database.prepare(sql.ofPerson), listed: database.prepare(sql.listed),
    due: database.prepare(sql.due), standing: database.prepare(sql.standing) };
  const rows = (statement: keyof typeof lists, ...values: (string | number)[]) => (lists[statement].all(...values) as unknown as DelegationRow[]).map(delegationOf);
  const one = (id: string) => { const row = get.get(id) as DelegationRow | undefined; return row && delegationOf(row); };
  return repositoryOf<DelegationRepository>(database, {
    add: (delegation, createdAt) => add.run(...addParameters(delegation, createdAt)).changes === 1,
    get: one,
    at: (workspace, place) => rows("at", workspace, place.type, place.id),
    ofAgent: (workspace, agent) => rows("ofAgent", workspace, agent),
    ofPerson: (workspace, person) => rows("ofPerson", workspace, person),
    listed: (workspace, person, endedSince, limit) => rows("listed", workspace, person, endedSince, limit),
    change: (delegation, expectedRevision) => change.run(...changeParameters(delegation, expectedRevision)).changes === 1,
    end: (id, end) => ending.run(end.at, end.reason, end.by ?? null, id).changes === 1 ? one(id) : undefined,
    bind(workspace, key, delegation, at) {
      bind.run(workspace, key, delegation, at);
      return (bound.get(workspace, key) as { delegation_id: string }).delegation_id;
    },
    bound: (workspace, key) => (bound.get(workspace, key) as { delegation_id: string } | undefined)?.delegation_id,
    requests: (delegation) => (requests.all(delegation) as { binding: string }[]).map((row) => row.binding.slice("request:".length)),
    due: (now, limit) => rows("due", now, limit),
    standing: (after, limit) => rows("standing", after ?? "", limit),
  }, { joins: true });
}
