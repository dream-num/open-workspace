import { privateParentKey } from "@open-workspace/identity-server/chat-platform-repository";
import type { StoredChatDelivery, StoredConnection, StoredInstallation } from "@open-workspace/identity-server/chat-platform-repository";

interface InstallationRow {
  id: string; platform: string; installation: string; workspace_id: string; bot_user_id: string | null;
  private_channel_since: number | string | null; credentials: string; state: StoredInstallation["state"];
  app_name: string; verified_at: number | string | null; reason: "revoked" | null; revoked_at: number | string | null;
  created_by: string; created_at: number | string; updated_at: number | string; tenant: string | null;
}
interface DeliveryRow {
  installation_id: string; delivery_id: string; received_at: number | string;
  private_message: string | null; outcome: StoredChatDelivery["outcome"]; mention: string | null; state: StoredChatDelivery["state"];
}

export const installationRow = (r: InstallationRow): StoredInstallation => ({
  id: r.id, platform: r.platform, installation: r.installation, workspace: r.workspace_id, botUserId: r.bot_user_id ?? undefined,
  ...(r.private_channel_since != null && { privateChannelMessages: true, privateChannelSince: Number(r.private_channel_since) }), credentials: JSON.parse(r.credentials), state: r.state,
  appName: r.app_name, verifiedAt: r.verified_at === null ? undefined : Number(r.verified_at),
  reason: r.reason ?? undefined, revokedAt: r.revoked_at === null ? undefined : Number(r.revoked_at),
  createdBy: r.created_by, createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), ...(r.tenant === null ? {} : { tenant: r.tenant }),
});
export const deliveryRow = (r: DeliveryRow): StoredChatDelivery => ({
  installationId: r.installation_id, deliveryId: r.delivery_id, receivedAt: Number(r.received_at),
  ...(r.private_message && { privateMessage: JSON.parse(r.private_message) }), outcome: r.outcome, ...(r.mention === null ? {} : { mention: JSON.parse(r.mention) }), state: r.state,
});
export const installationValues = (r: StoredInstallation) => [r.id, r.workspace, r.platform, r.installation, r.botUserId ?? null,
  JSON.stringify(r.credentials), r.state, r.createdBy, r.createdAt, r.updatedAt, r.appName, r.verifiedAt ?? null, r.reason ?? null, r.revokedAt ?? null, r.tenant ?? null, r.privateChannelSince ?? null];
export const updateValues = (r: StoredInstallation) => [r.installation, r.botUserId ?? null, JSON.stringify(r.credentials), r.state, r.updatedAt,
  r.verifiedAt ?? null, r.reason ?? null, r.revokedAt ?? null, r.tenant ?? null, r.privateChannelSince ?? null, r.workspace, r.id];
export function deliveryValues(r: StoredChatDelivery) {
  const post = r.privateMessage;
  const parent = post?.message.change ? post.message.message : post?.message.thread;
  return [r.installationId, r.deliveryId, r.receivedAt, r.outcome, r.mention ? JSON.stringify(r.mention) : null, r.state,
    post ? JSON.stringify(post) : null, post && parent ? privateParentKey(post.rule, post.message.conversation, parent) : null];
}

/** A signature that covers its time and not the body (DingTalk's) is taken once per installation, by its hash. */
export function signatureStatements(slot: (index: number) => string) {
  return {
    take: `INSERT INTO chat_platform_signatures (installation_id, signature_hash, received_at) VALUES (${slot(1)}, ${slot(2)}, ${slot(3)}) ON CONFLICT (installation_id, signature_hash) DO NOTHING`,
    purge: `DELETE FROM chat_platform_signatures WHERE received_at < ${slot(1)} AND installation_id IN (SELECT id FROM chat_platform_installations WHERE workspace_id = ${slot(2)})`,
    organizations: `SELECT DISTINCT i.workspace_id FROM chat_platform_installations i WHERE EXISTS (SELECT 1 FROM chat_platform_deliveries d WHERE d.installation_id = i.id)
      OR EXISTS (SELECT 1 FROM chat_platform_signatures s WHERE s.installation_id = i.id)`,
  };
}
interface ConnectionRow {
  installation_id: string; holder: string; fence: number | string; state: StoredConnection["state"]; reason: string | null; since: number | string;
  resume: string | null; notes: string | null; updated_at: number | string;
}
export const connectionRow = (r: ConnectionRow): StoredConnection => ({
  installationId: r.installation_id, holder: r.holder, fence: Number(r.fence), state: r.state, ...(r.reason === null ? {} : { reason: r.reason }), since: Number(r.since),
  ...(r.resume === null ? {} : { resume: r.resume }), ...(r.notes === null ? {} : { notes: JSON.parse(r.notes) as string[] }), updatedAt: Number(r.updated_at),
});
/** The holder becomes `holder` under `fence`, starting, unless a later fence holds it; what the last one left to resume from stays. */
export const holdConnectionStatement = (mark: (index: number) => string) => `
  INSERT INTO chat_platform_connections (installation_id, holder, fence, state, reason, since, resume, notes, updated_at)
  VALUES (${mark(1)}, ${mark(2)}, ${mark(3)}, 'reconnecting', 'starting', ${mark(4)}, NULL, NULL, ${mark(5)})
  ON CONFLICT (installation_id) DO UPDATE SET holder = excluded.holder, fence = excluded.fence, state = excluded.state, reason = excluded.reason,
    since = excluded.since, updated_at = excluded.updated_at
  WHERE chat_platform_connections.fence <= excluded.fence`;
export const holdConnectionValues = (id: string, holder: string, fence: number, at: number) => [id, holder, fence, at, at];
export const setConnectionStatement = (mark: (index: number) => string) =>
  `UPDATE chat_platform_connections SET state = ${mark(1)}, reason = ${mark(2)}, since = ${mark(3)}, resume = ${mark(4)}, notes = ${mark(5)}, updated_at = ${mark(6)} WHERE installation_id = ${mark(7)} AND holder = ${mark(8)} AND fence = ${mark(9)}`;
export const setConnectionValues = (r: StoredConnection) => [r.state, r.reason ?? null, r.since, r.resume ?? null, r.notes?.length ? JSON.stringify(r.notes) : null, r.updatedAt, r.installationId, r.holder, r.fence];
export type { ConnectionRow, DeliveryRow, InstallationRow };

export function messagePairStatements(slot: (index: number) => string) {
  const where = `installation_id = ${slot(1)} AND conversation = ${slot(2)} AND rule_id = ${slot(3)}`;
  return {
    retained: `SELECT d.delivery_id FROM chat_platform_deliveries d
      WHERE d.installation_id = ${slot(1)} AND d.delivery_id > ${slot(2)} AND d.private_message IS NOT NULL
      ORDER BY d.delivery_id LIMIT ${slot(3)}`,
    outside: `SELECT native_message FROM chat_platform_message_pairs WHERE ${where} AND outside_message = ${slot(4)}`,
    native: `SELECT outside_message FROM chat_platform_message_pairs WHERE ${where} AND native_message = ${slot(4)}`,
    add: `INSERT INTO chat_platform_message_pairs(installation_id, conversation, rule_id, outside_message, native_message)
      VALUES (${[1, 2, 3, 4, 5].map(slot).join(", ")}) ON CONFLICT DO NOTHING`,
    replies: `SELECT delivery_id FROM chat_platform_deliveries WHERE installation_id = ${slot(1)} AND private_parent = ${slot(2)}
      AND delivery_id > ${slot(3)} ORDER BY delivery_id LIMIT 100`,
  };
}
