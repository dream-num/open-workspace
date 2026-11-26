import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";

export interface PlatformGrantStore extends Omit<PlatformGrantRepository, "withTransactionReads"> {
  atomically<T>(change: (store: PlatformGrantStore) => Promise<T>): Promise<T>;
}

/** Only these AP1 operations participate in Identity's chat installation and consent transactions. */
export const platformAppMethods = ["putClient", "grantOf", "putGrant", "putGrantItem", "revokeGrant", "grantItems",
  "grant", "client", "ssoApp", "serviceAccount", "policy"] as const;

export function platformGrantStatements(mark: (index: number) => string) {
  const [a, b, c, d, e] = [1, 2, 3, 4, 5].map(mark);
  return {
    setDetails: `UPDATE chat_platform_installations SET grant_details = ${a} WHERE id = ${b}`,
    details: `SELECT grant_details FROM chat_platform_installations WHERE workspace_id = ${a} AND id = ${b}`,
    bindAddress: `UPDATE chat_platform_link_addresses SET installation_id = ${a} WHERE token_hash = ${b}`,
    addressInstallation: `SELECT installation_id FROM chat_platform_link_addresses WHERE workspace_id = ${a} AND token_hash = ${b}`,
    bindLink: `INSERT INTO chat_platform_link_grants (workspace_id, platform, speaker_team, speaker_user, grant_id)
      VALUES (${a}, ${b}, ${c}, ${d}, ${e}) ON CONFLICT DO NOTHING`,
    linkedGrant: `SELECT g.user_id AS account, g.id AS "grant" FROM chat_platform_link_grants l JOIN chat_platform_links s USING (workspace_id, platform, speaker_team, speaker_user)
      JOIN oauth_grants g ON g.id = l.grant_id AND g.workspace_id = l.workspace_id
      WHERE l.workspace_id = ${a} AND l.platform = ${b} AND l.speaker_team = ${c} AND l.speaker_user = ${d} AND g.client_id = ${e} AND g.revoked_at IS NULL AND s.revoked_at IS NULL AND s.account_id = g.user_id`,
    unbindLink: `DELETE FROM chat_platform_link_grants WHERE grant_id IN
      (SELECT grant_id FROM chat_platform_link_grants WHERE workspace_id = ${a} AND platform = ${b} AND speaker_team = ${c} AND speaker_user = ${d})
      RETURNING grant_id`,
    bindDelivery: `UPDATE chat_platform_deliveries SET grant_id = ${a} WHERE installation_id = ${b} AND delivery_id = ${c}`,
    deliveryGrant: `SELECT grant_id FROM chat_platform_deliveries WHERE installation_id = ${a} AND delivery_id = ${b}`,
  };
}
