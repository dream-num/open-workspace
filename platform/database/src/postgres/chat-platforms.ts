import { addressRow, linkRow, linkStatements, speakerKey, type AddressRow, type LinkRow } from "../chat-platform-links.ts";
import type { ChatPlatformRepository } from "@open-workspace/identity-server/chat-platform-repository";
import { messagePairStatements, connectionRow, deliveryRow, deliveryValues, holdConnectionStatement, holdConnectionValues, installationRow, installationValues, setConnectionStatement, setConnectionValues, signatureStatements,
  updateValues, type ConnectionRow, type DeliveryRow, type InstallationRow } from "../chat-platforms.ts";
import { repositoryOf, type PostgresDatabase } from "./database.ts";

export function postgresChatPlatforms(database: PostgresDatabase): ChatPlatformRepository {
  const sql = linkStatements(index => "$" + index);
  const pairs = messagePairStatements(index => "$" + index);
  const signatures = signatureStatements(index => "$" + index);
  return repositoryOf<ChatPlatformRepository>(database, {
    async createLink(on, org, speaker, account, now) {
      return (await on.query(sql.create, [...speakerKey(org, speaker), account, now])).rowCount === 1;
    },
    async links(on, org, account) {
      const result = account === undefined ? await on.query<LinkRow>(sql.list, [org]) : await on.query<LinkRow>(sql.own, [org, account]);
      return result.rows.map(linkRow);
    },
    async useLink(on, org, speaker, now) {
      const [row] = (await on.query<LinkRow>(sql.use, [now, now, ...speakerKey(org, speaker)])).rows;
      return row && linkRow(row);
    },
    async revokeLink(on, org, speaker, account, now) {
      return (await on.query(sql.revoke, [now, ...speakerKey(org, speaker), account])).rowCount === 1;
    },
    async issueLinkAddress(on, hash, addr) {
      return (await on.query(sql.issue, [...speakerKey(addr.organization, addr.speaker), hash, addr.expiresAt])).rowCount === 1;
    },
    async linkAddress(on, org, hash, now) {
      const [row] = (await on.query<AddressRow>(sql.preview, [org, hash, now])).rows;
      return row && addressRow(row);
    },
    async takeLinkAddress(on, org, speaker, hash, now) {
      return (await on.query(sql.take, [...speakerKey(org, speaker), hash, now])).rowCount === 1;
    },
    async installations(on, workspace) {
      return (await on.query<InstallationRow>("SELECT * FROM chat_platform_installations WHERE workspace_id = $1 ORDER BY platform, installation", [workspace])).rows.map(installationRow);
    },
    async installation(on, workspace, id) {
      const row = (await on.query<InstallationRow>("SELECT * FROM chat_platform_installations WHERE workspace_id = $1 AND id = $2", [workspace, id])).rows[0];
      return row && installationRow(row);
    },
    async destination(on, platform, installation) {
      const row = (await on.query<InstallationRow>("SELECT * FROM chat_platform_installations WHERE platform = $1 AND installation = $2", [platform, installation])).rows[0];
      return row && installationRow(row);
    },
    async create(on, row) {
      return (await on.query("INSERT INTO chat_platform_installations (id, workspace_id, platform, installation, bot_user_id, credentials, state, created_by, created_at, updated_at, app_name, verified_at, reason, revoked_at, tenant, private_channel_since) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16) ON CONFLICT (platform, installation) DO NOTHING", installationValues(row))).rowCount === 1;
    },
    async update(on, row) { await on.query("UPDATE chat_platform_installations SET installation = $1, bot_user_id = $2, credentials = $3, state = $4, updated_at = $5, verified_at = $6, reason = $7, revoked_at = $8, tenant = $9, private_channel_since = $10 WHERE workspace_id = $11 AND id = $12", updateValues(row)); },
    async remove(on, workspace, id) { await on.query("DELETE FROM chat_platform_installations WHERE workspace_id = $1 AND id = $2", [workspace, id]); },
    async activeOn(on, platforms) {
      return (await on.query<InstallationRow>("SELECT * FROM chat_platform_installations WHERE state = 'active' AND installation <> ('pending:' || id) AND platform = ANY($1) ORDER BY workspace_id, id",
        [[...platforms]])).rows.map(installationRow);
    },
    async connection(on, id) {
      const row = (await on.query<ConnectionRow>("SELECT * FROM chat_platform_connections WHERE installation_id = $1", [id])).rows[0];
      return row && connectionRow(row);
    },
    async holdConnection(on, id, holder, fence, at) {
      const took = (await on.query(holdConnectionStatement(index => "$" + index), holdConnectionValues(id, holder, fence, at))).rowCount === 1;
      return took ? connectionRow((await on.query<ConnectionRow>("SELECT * FROM chat_platform_connections WHERE installation_id = $1", [id])).rows[0]) : undefined;
    },
    async setConnection(on, row) {
      return (await on.query(setConnectionStatement(index => "$" + index), setConnectionValues(row))).rowCount === 1;
    },
    async pairByOutside(on, id, channel, rule, outside) {
      return (await on.query<{ native_message: string }>(pairs.outside, [id, channel, rule, outside])).rows[0]?.native_message;
    },
    async pairByNative(on, id, channel, rule, native) {
      return (await on.query<{ outside_message: string }>(pairs.native, [id, channel, rule, native])).rows[0]?.outside_message;
    },
    async addPair(on, pair) {
      return (await on.query(pairs.add, [pair.installation, pair.conversation, pair.rule, pair.outside, pair.native])).rowCount === 1;
    },
    async privateReplies(on, id, parent, after) {
      return (await on.query<{ delivery_id: string }>(pairs.replies, [id, parent, after])).rows.map(row => row.delivery_id);
    },
    async retainedPrivatePosts(on, id, after, limit) {
      return (await on.query<{ delivery_id: string }>(pairs.retained, [id, after, limit])).rows.map(row => row.delivery_id);
    },
    async claim(on, row) {
      return (await on.query("INSERT INTO chat_platform_deliveries (installation_id, delivery_id, received_at, outcome, mention, state, private_message, private_parent) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (installation_id, delivery_id) DO NOTHING", deliveryValues(row))).rowCount === 1;
    },
    async takeSignature(on, installation, hash, at) {
      return (await on.query(signatures.take, [installation, hash, at])).rowCount === 1;
    },
    async delivery(on, installation, id) {
      const row = (await on.query<DeliveryRow>("SELECT * FROM chat_platform_deliveries WHERE installation_id = $1 AND delivery_id = $2", [installation, id])).rows[0];
      return row && deliveryRow(row);
    },
    async workspacesWithDeliveries(on) {
      return (await on.query<{ workspace_id: string }>(signatures.organizations)).rows.map(row => row.workspace_id);
    },
    async purge(on, workspace, before) {
      await on.query("DELETE FROM chat_platform_deliveries WHERE received_at < $1 AND installation_id IN (SELECT id FROM chat_platform_installations WHERE workspace_id = $2)", [before, workspace]);
      await on.query(signatures.purge, [before, workspace]);
    },
  }, { lock: "chat_platform_installations" });
}
