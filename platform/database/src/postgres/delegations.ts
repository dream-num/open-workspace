import type { DelegationRepository } from "@open-workspace/identity-server/delegations-repository";
import { addParameters, changeParameters, delegationOf, delegationStatements, type DelegationRow } from "../delegations.ts";
import { repositoryOf, type PostgresDatabase, type Queryable } from "./database.ts";

export function postgresDelegations(database: PostgresDatabase): DelegationRepository {
  const sql = delegationStatements(index => "$" + index);
  const rows = async (on: Queryable, text: string, values: unknown[]) => (await on.query<DelegationRow>(text, values)).rows.map(delegationOf);
  const one = async (on: Queryable, id: string) => (await rows(on, sql.get, [id]))[0];
  return repositoryOf<DelegationRepository>(database, {
    add: async (on, delegation, createdAt) => (await on.query(sql.add, addParameters(delegation, createdAt))).rowCount === 1,
    get: one,
    at: (on, workspace, place) => rows(on, sql.at, [workspace, place.type, place.id]),
    ofAgent: (on, workspace, agent) => rows(on, sql.ofAgent, [workspace, agent]),
    ofPerson: (on, workspace, person) => rows(on, sql.ofPerson, [workspace, person]),
    listed: (on, workspace, person, endedSince, limit) => rows(on, sql.listed, [workspace, person, endedSince, limit]),
    change: async (on, delegation, expectedRevision) => (await on.query(sql.change, changeParameters(delegation, expectedRevision))).rowCount === 1,
    end: async (on, id, end) => (await on.query(sql.end, [end.at, end.reason, end.by ?? null, id])).rowCount === 1 ? one(on, id) : undefined,
    async bind(on, workspace, key, delegation, at) {
      await on.query(sql.bind, [workspace, key, delegation, at]);
      return (await on.query<{ delegation_id: string }>(sql.bound, [workspace, key])).rows[0].delegation_id;
    },
    bound: async (on, workspace, key) => (await on.query<{ delegation_id: string }>(sql.bound, [workspace, key])).rows[0]?.delegation_id,
    requests: async (on, delegation) => (await on.query<{ binding: string }>(sql.requests, [delegation])).rows.map((row) => row.binding.slice("request:".length)),
    due: (on, now, limit) => rows(on, sql.due, [now, limit]),
    standing: (on, after, limit) => rows(on, sql.standing, [after ?? "", limit]),
  }, { lock: "agent_delegations", joins: true });
}
