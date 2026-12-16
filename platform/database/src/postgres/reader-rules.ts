import type { AccessRepository } from "@open-workspace/authorization-server/repository";
import { grantRow, settingRow, type GrantDbRow, type SettingDbRow } from "../schema/access.ts";
import { authorizationRevisions } from "./authorization-revisions.ts";
import { primaryBatch } from "./credential-reads.ts";
import type { Queryable } from "./database.ts";

type Rules = Awaited<ReturnType<NonNullable<AccessRepository["readerRules"]>>>;
type Snapshot = { revision: string; rules: Rules };
type Result = { id: string; revision: string; body: string | null };

// Validate the exact workspace and slot on every lookup. A collision only
// invalidates another snapshot. PostgreSQL skips both row aggregates on a hit.
const statement = `SELECT r.id, coalesce(v.revision::text, '-') AS revision,
    CASE WHEN r.known <> coalesce(v.revision::text, '-') THEN json_build_array(
      (SELECT json_agg(g ORDER BY g.granted_at, g.subject_kind, g.subject_id)
       FROM grants g WHERE g.workspace_id = $1 AND g.resource_type = $2 AND g.resource_id = r.id),
      (SELECT json_agg(s ORDER BY s.key)
       FROM resource_settings s WHERE s.workspace_id = $1 AND s.resource_type = $2 AND s.resource_id = r.id)
    )::text END AS body
  FROM unnest($3::text[], $4::text[]) AS r(id, known)
  LEFT JOIN authorization_revisions v ON v.workspace_id = $1 AND v.kind = 'rules'
    AND v.slot = left(md5(r.id), 2)`;

/** Cache only resource inputs. The caller still evaluates the current policy,
 * identity, membership and subject for every principal and every action. */
export function readerRules(primary: Queryable) {
  const entries = new Map<string, Snapshot>();
  const prove = authorizationRevisions(primary);
  const load = primaryBatch(primary, async (on, partition, requests: string[][]) => {
    const [workspace, type] = JSON.parse(partition) as [string, string];
    const ids = [...new Set(requests.flat())];
    const keys = ids.map(id => JSON.stringify([workspace, type, id]));
    const known = new Map(ids.map((id, index) => [id, on === primary ? entries.get(keys[index]) : undefined]));
    const { rows } = await on.query<Result>(statement, [workspace, type, ids, ids.map(id => known.get(id)?.revision ?? "")]);
    const results = new Map<string, Rules>();
    for (const { id, revision, body } of rows) {
      const previous = known.get(id);
      if (previous && previous.revision === revision) {
        results.set(id, previous.rules);
        continue;
      }
      if (body === null) throw new Error("Missing authorization snapshot.");
      const [grants, settings]: [GrantDbRow[] | null, SettingDbRow[] | null] = JSON.parse(body);
      const rules = { grants: (grants ?? []).map(grantRow), settings: (settings ?? []).map(settingRow) };
      results.set(id, rules);
      if (on !== primary || (revision === "-" && (grants || settings))) continue;
      const key = JSON.stringify([workspace, type, id]);
      entries.delete(key);
      if (key.length + body.length > 4096) continue;
      if (entries.size >= 1024) entries.delete(entries.keys().next().value!);
      entries.set(key, { revision, rules });
    }
    return results;
  }, ids => ids.length);
  return async (on: Queryable, workspace: string, type: string, ids: string[]) => {
    const result: Rules = { grants: [], settings: [] };
    if (!ids.length) return result;
    // A single live resource can share the membership proof, even across
    // repositories. A missing marker represents an empty, untouched slot.
    if (on === primary && ids.length === 1) {
      const cached = entries.get(JSON.stringify([workspace, type, ids[0]]));
      if (cached && (await prove(workspace, "rules", ids[0]) ?? "-") === cached.revision) {
        return cached.rules.grants.length || cached.rules.settings.length ? structuredClone(cached.rules) : result;
      }
    }
    const snapshots = await load(on, JSON.stringify([workspace, type]), ids);
    for (const id of new Set(ids)) {
      const rules = snapshots.get(id);
      if (!rules) throw new Error("No authorization snapshot for the requested resource.");
      for (const grant of rules.grants) result.grants.push(grant);
      for (const setting of rules.settings) result.settings.push(setting);
    }
    return result.grants.length || result.settings.length ? structuredClone(result) : result;
  };
}
