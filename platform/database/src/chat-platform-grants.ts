import type { PlatformGrantRepository } from "@open-workspace/identity-server/chat-platform-grants-repository";

export interface PlatformGrantStore extends Omit<PlatformGrantRepository, "withTransactionReads"> {
  atomically<T>(change: (store: PlatformGrantStore) => Promise<T>): Promise<T>;
}

/** Only these AP1 operations participate in Identity's chat installation and consent transactions. */
export const platformAppMethods = ["putClient", "grantOf", "putGrant", "putGrantItem", "revokeGrant", "grantItems",
  "grant", "client", "ssoApp", "serviceAccount", "policy", "policyRules", "noteSignIn", "lastSignInOf"] as const;

export function platformGrantStatements(mark: (index: number) => string) {
  const [a, b, c, d, e, f] = [1, 2, 3, 4, 5, 6].map(mark);
  return {
    bindAddress: `UPDATE chat_platform_link_addresses SET installation_id = ${a} WHERE token_hash = ${b}`,
    addressInstallation: `SELECT installation_id FROM chat_platform_link_addresses WHERE workspace_id = ${a} AND token_hash = ${b}`,
    bindLink: `INSERT INTO chat_platform_link_grants (workspace_id, platform, speaker_team, speaker_user, grant_id, reply_item)
      VALUES (${a}, ${b}, ${c}, ${d}, ${e}, ${f}) ON CONFLICT (workspace_id, platform, speaker_team, speaker_user, grant_id)
      DO UPDATE SET reply_item = excluded.reply_item`,
    linkedGrant: `SELECT g.user_id AS account, g.id AS "grant", l.reply_item AS item FROM chat_platform_link_grants l JOIN chat_platform_links s USING (workspace_id, platform, speaker_team, speaker_user)
      JOIN oauth_grants g ON g.id = l.grant_id AND g.workspace_id = l.workspace_id
      WHERE l.workspace_id = ${a} AND l.platform = ${b} AND l.speaker_team = ${c} AND l.speaker_user = ${d} AND g.client_id = ${e} AND g.revoked_at IS NULL AND s.revoked_at IS NULL AND s.account_id = g.user_id`,
    unbindLink: `DELETE FROM chat_platform_link_grants WHERE grant_id IN
      (SELECT grant_id FROM chat_platform_link_grants WHERE workspace_id = ${a} AND platform = ${b} AND speaker_team = ${c} AND speaker_user = ${d})
      RETURNING grant_id`,
    bindDelivery: `UPDATE chat_platform_deliveries SET reply_item = ${a} WHERE installation_id = ${b} AND delivery_id = ${c}`,
    deliveryItem: `SELECT i.* FROM chat_platform_deliveries d JOIN oauth_grant_items i ON i.id = d.reply_item
      WHERE d.installation_id = ${a} AND d.delivery_id = ${b}`,
    claimLapseNotice: `UPDATE chat_platform_deliveries SET lapse_notified = 1 WHERE installation_id = ${a} AND delivery_id = ${b} AND lapse_notified = 0`,
    choosePost: `UPDATE chat_platform_deliveries SET post_chosen_at = ${a} WHERE installation_id = ${b} AND delivery_id = ${c} AND post_chosen_at IS NULL`,
    postChosen: `SELECT post_chosen_at FROM chat_platform_deliveries WHERE installation_id = ${a} AND delivery_id = ${b}`,
  };
}
