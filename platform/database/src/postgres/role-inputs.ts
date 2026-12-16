import { authorizationRevisions } from "./authorization-revisions.ts";
import type { Queryable } from "./database.ts";

type Source = "organization" | "conversation";
type Audience<R> = { revision: string; roles: Map<string, R> };
type Group<R> = { revision: string | null; role: R; members: string[] | null };

const maxAudiences = 8;
const maxMembers = 16_384;

/** Large batches often revisit the same audience in different orders.
 * Retain the input roles only. Never infer access for an unobserved id. */
export function roleInputs<R extends string>(primary: Queryable, source: Source) {
  const cache = new Map<string, Audience<R>>();
  const prove = authorizationRevisions(primary);
  const organization = source === "organization";
  const revision = `SELECT revision::text FROM authorization_revisions
    WHERE workspace_id = $1 AND kind = '${source}' AND slot = ${organization ? "''" : "left(md5($2), 2)"}`;
  const ids = organization ? "$2::text[]" : "$3::text[]";
  // The primary keys guarantee at most one active row per requested user.
  // Only a complete, uniform group can omit the ids, including for duplicate input.
  const refresh = `SELECT (${revision}) AS revision, role,
      CASE WHEN count(*) <> cardinality(${ids}) THEN json_agg(user_id) END AS members
    FROM ${organization ? "memberships" : "chat_members"}
    WHERE workspace_id = $1 ${organization ? "" : "AND conversation_id = $2"}
      AND state = 'active' AND user_id = ANY(${ids}) GROUP BY role`;

  return async (on: Queryable, workspace: string, users: string[], room?: string) => {
    const scope = organization ? [workspace] : [workspace, room!];
    const key = JSON.stringify(scope);
    const retain = on === primary && users.length <= maxMembers;
    const known = retain ? cache.get(key) : undefined;
    if (known && users.every(user => known.roles.has(user))) {
      // A hit sends only the scope. A lost broker notice or stale local
      // entry cannot authorize a reader without the matching primary proof.
      if (await prove(workspace, source, room) === known.revision) {
        const result = new Map<string, R>();
        for (const user of users) result.set(user, known.roles.get(user)!);
        return result;
      }
    }

    // Read both the marker and the roles in one statement on a miss. A
    // transaction can see its own changes but cannot publish them to others.
    const { rows } = await on.query<Group<R>>(refresh, [...scope, users]);
    const result = new Map<string, R>();
    for (const row of rows) {
      for (const user of row.members ?? users) result.set(user, row.role);
    }
    const current = rows[0]?.revision;
    if (retain && current) {
      const previous = cache.get(key);
      let roles = previous?.revision === current ? previous.roles : new Map<string, R>();
      if (roles.size + result.size > maxMembers) roles = new Map();
      for (const [user, role] of result) roles.set(user, role);
      cache.delete(key);
      if (cache.size >= maxAudiences) cache.delete(cache.keys().next().value!);
      cache.set(key, { revision: current, roles });
    }
    return result;
  };
}
