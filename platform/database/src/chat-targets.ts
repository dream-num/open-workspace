import type { StoredTarget } from "@open-workspace/identity-server/chat-targets-repository";

export interface TargetRow {
  id: string; workspace_id: string; platform: string; connection: StoredTarget["connection"]; kind: StoredTarget["kind"];
  installation_id: string | null; conversation: string | null; workspace_name: string | null; name: string; shown: string;
  paired_write: string | null; secrets: string; address_key: string | null; audience: string; tested: string | null; created_by: string; created_at: number | string; updated_at: number | string;
}

export const targetOf = (r: TargetRow): StoredTarget => ({
  ...(r.paired_write && { write: JSON.parse(r.paired_write) }),
  id: r.id, workspace: r.workspace_id, platform: r.platform, connection: r.connection, kind: r.kind,
  ...(r.installation_id === null ? {} : { installation: r.installation_id }), ...(r.conversation === null ? {} : { conversation: r.conversation }),
  ...(r.workspace_name === null ? {} : { workspaceName: r.workspace_name }), name: r.name,
  secrets: JSON.parse(r.secrets), ...(r.address_key === null ? {} : { addressKey: r.address_key }), audience: JSON.parse(r.audience), ...(r.tested === null ? {} : { tested: JSON.parse(r.tested) }),
  createdBy: r.created_by, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at),
});

export function targetStatements(p: (index: number) => string) {
  const columns = "id, workspace_id, platform, connection, kind, installation_id, conversation, workspace_name, name, shown, secrets, address_key, audience, tested, created_by, created_at, updated_at, paired_write";
  const values = Array.from({ length: 18 }, (_, index) => p(index + 1)).join(", ");
  return {
    list: `SELECT * FROM chat_targets WHERE workspace_id = ${p(1)} ORDER BY shown`,
    get: `SELECT * FROM chat_targets WHERE workspace_id = ${p(1)} AND id = ${p(2)}`,
    // A row whose installation is in another organization is not written: an app's target belongs to its installation's.
    create: `INSERT INTO chat_targets (${columns}) SELECT ${values}
      WHERE CAST(${p(6)} AS TEXT) IS NULL OR EXISTS (SELECT 1 FROM chat_platform_installations i WHERE i.id = CAST(${p(6)} AS TEXT) AND i.workspace_id = CAST(${p(2)} AS TEXT))
      ON CONFLICT DO NOTHING`,
    taken: `SELECT 1 FROM chat_targets WHERE workspace_id = ${p(1)} AND (shown = ${p(2)} OR address_key = ${p(4)}) AND id <> ${p(3)}`,
    update: `UPDATE chat_targets SET workspace_name = ${p(1)}, name = ${p(2)}, shown = ${p(3)}, secrets = ${p(4)}, address_key = ${p(5)}, audience = ${p(6)}, tested = ${p(7)}, updated_at = ${p(8)}, paired_write = ${p(11)}
      WHERE workspace_id = ${p(9)} AND id = ${p(10)}`,
    remove: `DELETE FROM chat_targets WHERE workspace_id = ${p(1)} AND id = ${p(2)}`,
  };
}

/** `taken` asks for the organization, the name shown, the row and its address key. */
export const takenParameters = (r: StoredTarget, shown: string) => [r.workspace, shown, r.id, r.addressKey ?? null];
export const createParameters = (r: StoredTarget, shown: string) => [r.id, r.workspace, r.platform, r.connection, r.kind, r.installation ?? null, r.conversation ?? null,
  r.workspaceName ?? null, r.name, shown, JSON.stringify(r.secrets), r.addressKey ?? null, JSON.stringify(r.audience), r.tested ? JSON.stringify(r.tested) : null, r.createdBy, r.createdAt, r.updatedAt, r.write ? JSON.stringify(r.write) : null];
export const updateParameters = (r: StoredTarget, shown: string) => [r.workspaceName ?? null, r.name, shown, JSON.stringify(r.secrets), r.addressKey ?? null, JSON.stringify(r.audience),
  r.tested ? JSON.stringify(r.tested) : null, r.updatedAt, r.workspace, r.id, r.write ? JSON.stringify(r.write) : null];
