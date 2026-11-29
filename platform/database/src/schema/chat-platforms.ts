import type { Migration } from "./migration.ts";

const tables = (time: string) => `
  CREATE TABLE chat_platform_installations (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    installation TEXT NOT NULL,
    bot_user_id TEXT,
    signing_ref TEXT,
    token_ref TEXT,
    state TEXT NOT NULL CHECK (state IN ('pending','active','off')),
    created_by TEXT NOT NULL,
    created_at ${time} NOT NULL,
    updated_at ${time} NOT NULL,
    UNIQUE (platform, installation)
  );
  CREATE INDEX chat_platform_installations_workspace ON chat_platform_installations(workspace_id);
  CREATE TABLE chat_platform_deliveries (
    installation_id TEXT NOT NULL REFERENCES chat_platform_installations(id) ON DELETE CASCADE,
    delivery_id TEXT NOT NULL,
    received_at ${time} NOT NULL,
    outcome TEXT NOT NULL,
    mention TEXT,
    state TEXT NOT NULL CHECK (state IN ('handed','ignored')),
    PRIMARY KEY (installation_id, delivery_id)
  );
  CREATE INDEX chat_platform_deliveries_age ON chat_platform_deliveries(installation_id, received_at);
`;

export const chatPlatformMigration: Migration = {
  id: 240, name: "identity: chat platform installations and durable deliveries", sqlite: tables("INTEGER"), postgres: tables("BIGINT"),
};

const linkTables = (time: string, hashCheck: string) => `
  ALTER TABLE chat_platform_installations ADD COLUMN app_name TEXT NOT NULL DEFAULT 'Open Workspace';
  ALTER TABLE chat_platform_installations ADD COLUMN verified_at ${time};
  ALTER TABLE chat_platform_installations ADD COLUMN reason TEXT CHECK (reason = 'revoked');
  ALTER TABLE chat_platform_installations ADD COLUMN revoked_at ${time};
  CREATE TABLE chat_platform_links (
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    speaker_team TEXT NOT NULL,
    speaker_user TEXT NOT NULL,
    account_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    linked_at ${time} NOT NULL,
    last_used_at ${time},
    revoked_at ${time},
    PRIMARY KEY (workspace_id, platform, speaker_team, speaker_user)
  );
  CREATE INDEX chat_platform_links_account ON chat_platform_links(workspace_id, account_id);
  CREATE TABLE chat_platform_link_addresses (
    token_hash TEXT NOT NULL PRIMARY KEY CHECK (${hashCheck}),
    workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    platform TEXT NOT NULL,
    speaker_team TEXT NOT NULL,
    speaker_user TEXT NOT NULL,
    expires_at ${time} NOT NULL
  );
`;

export const chatPlatformLinksMigration: Migration = {
  id: 241, name: "identity: chat speaker links and single-use addresses",
  sqlite: linkTables("INTEGER", "length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'"),
  postgres: linkTables("BIGINT", "token_hash ~ '^[0-9a-f]{64}$'"),
};

// A connector declares the credentials an installation keeps (AP9), so the two fixed references give way to one
// JSON object by credential id: `{"ref": …}` for a secret in the secret store, `{"value": …}` for what is no secret.
// Nothing was released with the two columns, so what they held is not carried over: the secrets they named, a
// signing secret and a bot token each a reference `secret:<id>` into the secret store, are removed with them, so that
// no credential outlives the only reference to it.
const credentials = `
  ALTER TABLE chat_platform_installations ADD COLUMN credentials TEXT NOT NULL DEFAULT '{}';
  DELETE FROM secrets WHERE id IN (
    SELECT substr(signing_ref, 8) FROM chat_platform_installations WHERE signing_ref LIKE 'secret:%'
    UNION SELECT substr(token_ref, 8) FROM chat_platform_installations WHERE token_ref LIKE 'secret:%'
  );
  ALTER TABLE chat_platform_installations DROP COLUMN signing_ref;
  ALTER TABLE chat_platform_installations DROP COLUMN token_ref;
`;

export const chatPlatformCredentialsMigration: Migration = {
  id: 257, name: "identity: a chat installation's credentials by the ids its connector declares", sqlite: credentials, postgres: credentials,
  // It drops the two columns, which this release no longer reads.
  removes: { since: "0.1.0" },
};

// DingTalk signs a delivery's timestamp and not its body (AP10), so a signature is taken with the first delivery that
// carries it and refuses every other body for as long as it is kept. Its hash is kept, never the signature itself.
const signatures = (time: string) => `
  CREATE TABLE chat_platform_signatures (
    installation_id TEXT NOT NULL REFERENCES chat_platform_installations(id) ON DELETE CASCADE,
    signature_hash TEXT NOT NULL,
    received_at ${time} NOT NULL,
    PRIMARY KEY (installation_id, signature_hash)
  );
  CREATE INDEX chat_platform_signatures_age ON chat_platform_signatures(installation_id, received_at);
`;

export const chatPlatformSignaturesMigration: Migration = {
  id: 268, name: "identity: chat platform signatures taken once, for a platform that signs only its time", sqlite: signatures("INTEGER"), postgres: signatures("BIGINT"),
};

// Such a platform's post also names the organization its robot belongs to (DingTalk's chatbotCorpId), outside what
// the signature covers. The first one a verified post names is kept with the installation, and another is refused.
const tenant = "ALTER TABLE chat_platform_installations ADD COLUMN tenant TEXT;";

export const chatPlatformTenantMigration: Migration = {
  id: 269, name: "identity: the platform organization a chat installation's first verified post named", sqlite: tenant, postgres: tenant,
};

// Where each installation's kept connection stands (BR6, BRG-061): the worker process that holds it and the fence of
// its lease, connected or reconnecting with its reason and since when, what it left to resume from, and what the
// platform said of the app that an administrator should know. Written by its holder alone, under that fence.
const connections = (time: string) => `
  CREATE TABLE chat_platform_connections (
    installation_id TEXT PRIMARY KEY REFERENCES chat_platform_installations(id) ON DELETE CASCADE,
    holder TEXT NOT NULL,
    fence ${time} NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('connected','reconnecting')),
    reason TEXT,
    since ${time} NOT NULL,
    resume TEXT,
    notes TEXT,
    updated_at ${time} NOT NULL
  );
`;

export const chatPlatformConnectionsMigration: Migration = {
  id: 272, name: "identity: the connections the workers keep for chat installations", sqlite: connections("INTEGER"), postgres: connections("BIGINT"),
};

const privateChannelMessages = `
  ALTER TABLE chat_platform_installations ADD COLUMN private_channel_since BIGINT;
  ALTER TABLE chat_platform_deliveries ADD COLUMN private_message TEXT;`;
export const privateChannelMessagesMigration: Migration = {
  id: 297, name: "identity: opt a Slack installation into private channel messages", sqlite: privateChannelMessages, postgres: privateChannelMessages,
};

const privateThreads = `
  CREATE TABLE chat_platform_message_pairs (
    installation_id TEXT NOT NULL REFERENCES chat_platform_installations(id) ON DELETE CASCADE,
    conversation TEXT NOT NULL, rule_id TEXT NOT NULL, outside_message TEXT NOT NULL, native_message TEXT NOT NULL,
    PRIMARY KEY(installation_id, conversation, rule_id, outside_message),
    UNIQUE(installation_id, conversation, rule_id, native_message)
  );
  ALTER TABLE chat_platform_deliveries ADD COLUMN private_parent TEXT;
  CREATE INDEX chat_platform_private_children ON chat_platform_deliveries(installation_id, private_parent, delivery_id) WHERE private_parent IS NOT NULL;`;
export const privateThreadsMigration: Migration = {
  id: 299, name: "identity: pair native and Slack messages within one private receiving rule", sqlite: privateThreads, postgres: privateThreads,
};
