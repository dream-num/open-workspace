import { credentialReads } from "./credential-reads.ts";
import type { Queryable } from "./database.ts";

type Kind = "organization" | "conversation" | "rules";

// The stores share only the primary query. Every caller compares its own
// snapshot with its own marker and handles missing rows independently.
function reader(primary: Queryable) {
  const read = credentialReads(primary, async (on, workspace, keys) => {
    const inputs = keys.map(key => JSON.parse(key) as [Kind, string | null]);
    const { rows } = await on.query<{ ordinal: number; revision: string }>(
      `SELECT r.ordinal::integer, v.revision::text
       FROM unnest($2::text[], $3::text[]) WITH ORDINALITY AS r(kind, id, ordinal)
       JOIN authorization_revisions v ON v.workspace_id = $1 AND v.kind = r.kind
         AND v.slot = CASE WHEN r.kind = 'organization' THEN '' ELSE left(md5(r.id), 2) END`,
      [workspace, inputs.map(([kind]) => kind), inputs.map(([, id]) => id)]);
    return new Map(rows.map(({ ordinal, revision }) => [keys[ordinal - 1], revision]));
  });
  return (workspace: string, kind: Kind, id?: string) => read(primary, workspace, JSON.stringify([kind, id]));
}

const readers = new WeakMap<Queryable, ReturnType<typeof reader>>();

export function authorizationRevisions(primary: Queryable) {
  const prove = readers.get(primary) ?? reader(primary);
  readers.set(primary, prove);
  return prove;
}
