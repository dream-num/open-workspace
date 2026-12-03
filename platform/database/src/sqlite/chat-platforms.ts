import { addressRow, linkRow, linkStatements, speakerKey, type AddressRow, type LinkRow } from "../chat-platform-links.ts";
import type { ChatPlatformRepository } from "@open-workspace/identity-server/chat-platform-repository";
import { messagePairStatements, connectionRow, deliveryRow, deliveryValues, holdConnectionStatement, holdConnectionValues, installationRow, installationValues, setConnectionStatement, setConnectionValues, signatureStatements,
  updateValues, type ConnectionRow, type DeliveryRow, type InstallationRow } from "../chat-platforms.ts";
import { repositoryOf, type SqliteDatabase } from "./database.ts";

export function sqliteChatPlatforms(database: SqliteDatabase): ChatPlatformRepository {
  const list = database.prepare("SELECT * FROM chat_platform_installations WHERE workspace_id = ? ORDER BY platform, installation");
  const one = database.prepare("SELECT * FROM chat_platform_installations WHERE workspace_id = ? AND id = ?");
  const dest = database.prepare("SELECT * FROM chat_platform_installations WHERE platform = ? AND installation = ?");
  const create = database.prepare("INSERT INTO chat_platform_installations (id, workspace_id, platform, installation, bot_user_id, credentials, state, created_by, created_at, updated_at, app_name, verified_at, reason, revoked_at, tenant, private_channel_since) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (platform, installation) DO NOTHING");
  const update = database.prepare("UPDATE chat_platform_installations SET installation = ?, bot_user_id = ?, credentials = ?, state = ?, updated_at = ?, verified_at = ?, reason = ?, revoked_at = ?, tenant = ?, private_channel_since = ? WHERE workspace_id = ? AND id = ?");
  const remove = database.prepare("DELETE FROM chat_platform_installations WHERE workspace_id = ? AND id = ?");
  const pairs = messagePairStatements(() => "?");
  const readOutside = database.prepare(pairs.outside), readNative = database.prepare(pairs.native);
  const retained = database.prepare(pairs.retained);
  const addPair = database.prepare(pairs.add), replies = database.prepare(pairs.replies);
  const claim = database.prepare("INSERT INTO chat_platform_deliveries (installation_id, delivery_id, received_at, outcome, mention, state, private_message, private_parent) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (installation_id, delivery_id) DO NOTHING");
  const delivery = database.prepare("SELECT * FROM chat_platform_deliveries WHERE installation_id = ? AND delivery_id = ?");
  const signatures = signatureStatements(() => "?");
  const takeSignature = database.prepare(signatures.take);
  const orgs = database.prepare(signatures.organizations);
  const purge = database.prepare("DELETE FROM chat_platform_deliveries WHERE received_at < ? AND installation_id IN (SELECT id FROM chat_platform_installations WHERE workspace_id = ?)");
  const purgeSignatures = database.prepare(signatures.purge);
  const connection = database.prepare("SELECT * FROM chat_platform_connections WHERE installation_id = ?");
  const holdConnection = database.prepare(holdConnectionStatement(() => "?"));
  const setConnection = database.prepare(setConnectionStatement(() => "?"));
  const sql = linkStatements(() => "?");
  const createLink = database.prepare(sql.create);
  const listLink = database.prepare(sql.list);
  const ownLink = database.prepare(sql.own);
  const useLink = database.prepare(sql.use);
  const revokeLink = database.prepare(sql.revoke);
  const issueLink = database.prepare(sql.issue);
  const previewLink = database.prepare(sql.preview);
  const takeLink = database.prepare(sql.take);
  return repositoryOf<ChatPlatformRepository>(database, {
    createLink: (org, speaker, account, now) => createLink.run(...speakerKey(org, speaker), account, now).changes === 1,
    links(org, account) {
      const rows = account === undefined ? listLink.all(org) : ownLink.all(org, account);
      return (rows as LinkRow[]).map(linkRow);
    },
    useLink(org, speaker, now) {
      const row = useLink.get(now, now, ...speakerKey(org, speaker)) as LinkRow | undefined;
      return row && linkRow(row);
    },
    revokeLink: (org, speaker, account, now) => revokeLink.run(now, ...speakerKey(org, speaker), account).changes === 1,
    issueLinkAddress: (hash, addr) => issueLink.run(...speakerKey(addr.organization, addr.speaker), hash, addr.expiresAt).changes === 1,
    linkAddress(org, hash, now) {
      const row = previewLink.get(org, hash, now) as AddressRow | undefined;
      return row && addressRow(row);
    },
    takeLinkAddress: (org, speaker, hash, now) => takeLink.run(...speakerKey(org, speaker), hash, now).changes === 1,
    installations: workspace => (list.all(workspace) as InstallationRow[]).map(installationRow),
    installation(workspace, id) {
      const row = one.get(workspace, id) as InstallationRow | undefined;
      return row && installationRow(row);
    },
    destination(platform, installation) {
      const row = dest.get(platform, installation) as InstallationRow | undefined;
      return row && installationRow(row);
    },
    create: row => create.run(...installationValues(row)).changes === 1,
    update: row => void update.run(...updateValues(row)),
    remove: (workspace, id) => void remove.run(workspace, id),
    activeOn(platforms) {
      if (!platforms.length) return [];
      const marks = platforms.map(() => "?").join(", ");
      const rows = database.prepare(`SELECT * FROM chat_platform_installations WHERE state = 'active' AND installation <> ('pending:' || id) AND platform IN (${marks}) ORDER BY workspace_id, id`).all(...platforms);
      return (rows as InstallationRow[]).map(installationRow);
    },
    connection(id) {
      const row = connection.get(id) as ConnectionRow | undefined;
      return row && connectionRow(row);
    },
    holdConnection(id, holder, fence, at) {
      const took = holdConnection.run(...holdConnectionValues(id, holder, fence, at)).changes === 1;
      return took ? connectionRow(connection.get(id) as ConnectionRow) : undefined;
    },
    setConnection: row => setConnection.run(...setConnectionValues(row)).changes === 1,
    pairByOutside: (id, channel, rule, outside) => (readOutside.get(id, channel, rule, outside) as { native_message: string } | undefined)?.native_message,
    pairByNative: (id, channel, rule, native) => (readNative.get(id, channel, rule, native) as { outside_message: string } | undefined)?.outside_message,
    addPair: pair => addPair.run(pair.installation, pair.conversation, pair.rule, pair.outside, pair.native).changes === 1,
    privateReplies: (id, parent, after) => (replies.all(id, parent, after) as { delivery_id: string }[]).map(row => row.delivery_id),
    retainedPrivatePosts: (id, after, limit) => (retained.all(id, after, limit) as { delivery_id: string }[]).map(row => row.delivery_id),
    claim: row => claim.run(...deliveryValues(row)).changes === 1,
    takeSignature: (installation, hash, at) => takeSignature.run(installation, hash, at).changes === 1,
    delivery(installation, id) {
      const row = delivery.get(installation, id) as DeliveryRow | undefined;
      return row && deliveryRow(row);
    },
    workspacesWithDeliveries: () => (orgs.all() as { workspace_id: string }[]).map(row => row.workspace_id),
    purge(workspace, before) {
      purge.run(before, workspace);
      purgeSignatures.run(before, workspace);
    },
  });
}
