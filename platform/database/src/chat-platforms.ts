import type { StoredChatDelivery, StoredInstallation } from "@open-workspace/identity-server/chat-platform-repository";

interface InstallationRow {
  id: string; platform: string; installation: string; workspace_id: string; bot_user_id: string | null;
  credentials: string; state: StoredInstallation["state"];
  app_name: string; verified_at: number | string | null; reason: "revoked" | null; revoked_at: number | string | null;
  created_by: string; created_at: number | string; updated_at: number | string; tenant: string | null;
}
interface DeliveryRow {
  installation_id: string; delivery_id: string; received_at: number | string;
  outcome: StoredChatDelivery["outcome"]; mention: string | null; state: StoredChatDelivery["state"];
}

export const installationRow = (r: InstallationRow): StoredInstallation => ({
  id: r.id, platform: r.platform, installation: r.installation, workspace: r.workspace_id, botUserId: r.bot_user_id ?? undefined,
  credentials: JSON.parse(r.credentials), state: r.state,
  appName: r.app_name, verifiedAt: r.verified_at === null ? undefined : Number(r.verified_at),
  reason: r.reason ?? undefined, revokedAt: r.revoked_at === null ? undefined : Number(r.revoked_at),
  createdBy: r.created_by, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), ...(r.tenant === null ? {} : { tenant: r.tenant }),
});
export const deliveryRow = (r: DeliveryRow): StoredChatDelivery => ({
  installationId: r.installation_id, deliveryId: r.delivery_id, receivedAt: Number(r.received_at),
  outcome: r.outcome, ...(r.mention === null ? {} : { mention: JSON.parse(r.mention) }), state: r.state,
});
export const installationValues = (r: StoredInstallation) => [r.id, r.workspace, r.platform, r.installation, r.botUserId ?? null,
  JSON.stringify(r.credentials), r.state, r.createdBy, r.createdAt, r.updatedAt, r.appName, r.verifiedAt ?? null, r.reason ?? null, r.revokedAt ?? null, r.tenant ?? null];
export const updateValues = (r: StoredInstallation) => [r.installation, r.botUserId ?? null, JSON.stringify(r.credentials), r.state, r.updatedAt,
  r.verifiedAt ?? null, r.reason ?? null, r.revokedAt ?? null, r.tenant ?? null, r.workspace, r.id];
export const deliveryValues = (r: StoredChatDelivery) => [r.installationId, r.deliveryId, r.receivedAt, r.outcome, r.mention ? JSON.stringify(r.mention) : null, r.state];
export type { DeliveryRow, InstallationRow };

/** A signature that covers its time and not the body (DingTalk's) is taken once per installation, by its hash. */
export function signatureStatements(slot: (index: number) => string) {
  return {
    take: `INSERT INTO chat_platform_signatures (installation_id, signature_hash, received_at) VALUES (${slot(1)}, ${slot(2)}, ${slot(3)}) ON CONFLICT (installation_id, signature_hash) DO NOTHING`,
    purge: `DELETE FROM chat_platform_signatures WHERE received_at < ${slot(1)} AND installation_id IN (SELECT id FROM chat_platform_installations WHERE workspace_id = ${slot(2)})`,
    organizations: `SELECT DISTINCT i.workspace_id FROM chat_platform_installations i WHERE EXISTS (SELECT 1 FROM chat_platform_deliveries d WHERE d.installation_id = i.id)
      OR EXISTS (SELECT 1 FROM chat_platform_signatures s WHERE s.installation_id = i.id)`,
  };
}
