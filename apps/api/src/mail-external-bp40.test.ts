import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { assertProviderEndpoint } from "@open-workspace/mail-server/settings";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { launchMailProviders as launch, providerFixtureSecret as APP_SECRET } from "./testing-mail-providers.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP40 — External mail accounts (E3: Gmail & Microsoft 365 against deterministic local fakes; MAIL-EXT-001 to
 * MAIL-EXT-004, MAT-EXT-01). Verifies SSRF endpoint pinning, OAuth 2.0 + PKCE + CSRF state binding, sealed token
 * storage with zero leakage, automatic access-token refresh on 401, folder/search/read/send/reply/archive/delete,
 * explicit external sync persisted in `mail_external_sync` (migration 545), org-level external accounts policy
 * (`mail.externalAccounts.allowed` & provider allowlist), cross-user and cross-org isolation, revocation->reconnect,
 * and clean disconnect with provider token revocation, secret wipe, sync metadata purge, and declared events on both
 * SQLite and PostgreSQL over HTTP and MCP.
 */

const control = (stand: { http: string }, path: string, body?: object) =>
  fetch(`${stand.http}/control/${path}`, body
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    : { method: "GET" });

interface ToolAnswer { isError?: boolean; content: { text: string }[] }

test("BP40 SSRF hardening pins official Google and Microsoft endpoints outside WORKSPACE_TESTING", async (t) => {
  // Official HTTPS hosts pass in production mode.
  assert.equal(assertProviderEndpoint("googleAuthorize", "https://accounts.google.com/o/oauth2/v2/auth", { allowTestEndpoints: false }), "https://accounts.google.com/o/oauth2/v2/auth");
  assert.equal(assertProviderEndpoint("googleToken", "https://oauth2.googleapis.com/token", { allowTestEndpoints: false }), "https://oauth2.googleapis.com/token");
  assert.equal(assertProviderEndpoint("googleRevoke", "https://oauth2.googleapis.com/revoke", { allowTestEndpoints: false }), "https://oauth2.googleapis.com/revoke");
  assert.equal(assertProviderEndpoint("gmail", "https://gmail.googleapis.com", { allowTestEndpoints: false }), "https://gmail.googleapis.com");
  assert.equal(assertProviderEndpoint("microsoftLogin", "https://login.microsoftonline.com", { allowTestEndpoints: false }), "https://login.microsoftonline.com");
  assert.equal(assertProviderEndpoint("graph", "https://graph.microsoft.com", { allowTestEndpoints: false }), "https://graph.microsoft.com");

  // Non-official, plain HTTP, non-default port, lookalike suffix, loopback, private IP, metadata IP, and credential-bearing URLs are refused in production.
  for (const [kind, bad] of [
    ["googleToken", "http://127.0.0.1:4000/google/token"],
    ["googleToken", "http://oauth2.googleapis.com/token"],
    ["googleToken", "https://oauth2.googleapis.com:8443/token"],
    ["graph", "https://graph.microsoft.com:8443"],
    ["microsoftLogin", "https://login.microsoftonline.com.evil.com"],
    ["graph", "https://graph.microsoft.evil.com"],
    ["gmail", "http://169.254.169.254/latest/meta-data/"],
    ["graph", "https://192.168.1.10/v1.0"],
    ["microsoftLogin", "https://evil.example/microsoft"],
    ["googleAuthorize", "https://user:pass@accounts.google.com/o/oauth2/v2/auth"],
    ["googleRevoke", "not-a-url"],
  ] as const) {
    assert.throws(() => assertProviderEndpoint(kind, bad, { allowTestEndpoints: false }), (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === "forbidden"
      && ((error as { toBody?: () => { detail?: { reason?: string } } }).toBody?.().detail?.reason === "PROVIDER_ENDPOINT_FORBIDDEN"), `expected SSRF refusal for ${kind} -> ${bad}`);
  }

  // Test mode allows loopback fakes while still blocking metadata/private/external attacker hosts.
  assert.equal(assertProviderEndpoint("googleToken", "http://127.0.0.1:12345/google/token", { allowTestEndpoints: true }), "http://127.0.0.1:12345/google/token");
  assert.throws(() => assertProviderEndpoint("gmail", "http://169.254.169.254/latest/meta-data/", { allowTestEndpoints: true }), /not an allowed official host/);
  assert.throws(() => assertProviderEndpoint("graph", "https://evil.example/v1.0", { allowTestEndpoints: true }), /not an allowed official host/);

  // Real server without WORKSPACE_TESTING=1 refuses loopback endpoint override on connect.
  const stand = await launch(t);
  const { capability, person } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,mail",
    WORKSPACE_MAIL_GOOGLE_AUTHORIZE_ENDPOINT: `${stand.http}/google/authorize`,
    WORKSPACE_MAIL_GOOGLE_TOKEN_ENDPOINT: `${stand.http}/google/token`,
    WORKSPACE_MAIL_GOOGLE_API_ENDPOINT: stand.http,
  });
  const hedy = await person("hedy", "owner");
  const grace = await person("grace", "member");
  const list = await capability("admin.setting.list", { scope: "organization" }, hedy);
  const versionOf = (key: string) => (list.body as { key: string; own?: { version: number } }[]).find((entry) => entry.key === key)?.own?.version ?? 0;
  await capability("admin.setting.change", { key: "mail.google.clientId", value: "org-app", expectedVersion: versionOf("mail.google.clientId") }, hedy);
  await capability("admin.setting.change", { key: "mail.google.clientSecret", value: APP_SECRET, expectedVersion: versionOf("mail.google.clientSecret") }, hedy);
  const blocked = await capability("mail.account.connect", { provider: "gmail" }, grace);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.detail?.reason, "PROVIDER_ENDPOINT_FORBIDDEN");
});

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: MAT-EXT-01 end-to-end Gmail & Microsoft 365 OAuth+PKCE, refresh, sync, org policy, isolation, and disconnect with revocation/purge`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const stand = await launch(t);
    const secretKey = randomBytes(32);
    const { capability, mcp, person, organization, call, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      WORKSPACE_TESTING: "1",
      WORKSPACE_SECRET_KEY: secretKey.toString("base64"),
      WORKSPACE_MAIL_GOOGLE_AUTHORIZE_ENDPOINT: `${stand.http}/google/authorize`,
      WORKSPACE_MAIL_GOOGLE_TOKEN_ENDPOINT: `${stand.http}/google/token`,
      WORKSPACE_MAIL_GOOGLE_REVOKE_ENDPOINT: `${stand.http}/google/revoke`,
      WORKSPACE_MAIL_GOOGLE_API_ENDPOINT: stand.http,
      WORKSPACE_MAIL_MICROSOFT_LOGIN_ENDPOINT: `${stand.http}/microsoft`,
      WORKSPACE_MAIL_MICROSOFT_GRAPH_ENDPOINT: stand.http,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });

    await organization("other-org", "Other Org");
    const hedy = await person("hedy", "owner", "default");
    const grace = await person("grace", "member", "default");
    const ada = await person("ada", "member", "default");
    const bob = await person("bob", "owner", "other-org");

    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async (name: string, input: object, actor: Headers) =>
      (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
    const setting = async (key: string, value: unknown, actor: Headers = hedy) => {
      const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, actor);
      await ok("admin.setting.change", { key, value, expectedVersion: list.find((entry) => entry.key === key)?.own?.version ?? 0 }, actor);
    };

    // 1. Before OAuth apps are configured, external policy shows disabled reasons cleanly.
    const initialPolicy = await ok<{ allowed: boolean; providers: string[]; options: { provider: string; available: boolean; reason?: string }[] }>("mail.external.policy.get", {}, grace);
    assert.equal(initialPolicy.allowed, true);
    assert.equal(initialPolicy.options.find((o) => o.provider === "gmail")?.available, false);
    assert.match(initialPolicy.options.find((o) => o.provider === "gmail")?.reason ?? "", /Google/);
    assert.equal(initialPolicy.options.find((o) => o.provider === "microsoft")?.available, false);
    assert.match(initialPolicy.options.find((o) => o.provider === "microsoft")?.reason ?? "", /Microsoft/);

    // Configure Google & Microsoft OAuth apps on default org (and Google on other-org for isolation test).
    for (const prefix of ["mail.google", "mail.microsoft"]) {
      await setting(`${prefix}.clientId`, "org-app");
      await setting(`${prefix}.clientSecret`, APP_SECRET);
    }
    await setting("mail.microsoft.tenant", "contoso.test");
    await setting("mail.google.clientId", "org-app", bob);
    await setting("mail.google.clientSecret", APP_SECRET, bob);

    // 2. Gmail OAuth 2.0 + PKCE + CSRF state enforcement (tampered, cross-user, replay refused).
    await control(stand, "next", { provider: "gmail", address: "grace@gmail.test" });
    const gmailStart = await ok<{ provider: string; authorizationUrl: string }>("mail.account.connect", { provider: "gmail" }, grace);
    const gmailAuthUrl = new URL(gmailStart.authorizationUrl);
    assert.equal(gmailAuthUrl.searchParams.get("code_challenge_method"), "S256");
    assert.ok((gmailAuthUrl.searchParams.get("code_challenge") ?? "").length >= 40);
    assert.equal(gmailAuthUrl.searchParams.get("access_type"), "offline");
    const gmailRedirect = await fetch(gmailStart.authorizationUrl, { redirect: "manual" });
    const gmailCallback = new URL(gmailRedirect.headers.get("location")!);
    assert.equal(gmailCallback.pathname, "/workspace-api/mail/oauth/callback");

    // Tampered state is rejected.
    const tampered = new URL(gmailCallback.toString());
    tampered.searchParams.set("state", "tampered-csrf-state");
    const tamperedRes = await call("GET", `${tampered.pathname}${tampered.search}`, undefined, { cookie: grace.cookie });
    assert.equal(tamperedRes.status, 303);
    assert.equal(tamperedRes.headers.location, "/#/mail?connect=unknown");

    // Cross-user callback attempt (Ada tries Grace's valid state+code) is rejected and does not bind Ada.
    const crossUserRes = await call("GET", `${gmailCallback.pathname}${gmailCallback.search}`, undefined, { cookie: ada.cookie });
    assert.equal(crossUserRes.status, 303);
    assert.equal(crossUserRes.headers.location, "/#/mail?connect=unknown");
    assert.deepEqual((await ok<{ accounts: unknown[] }>("mail.account.list", {}, ada)).accounts, []);

    // Grace completes callback cleanly, and replaying the same state+code is rejected.
    const gmailFinish = await call("GET", `${gmailCallback.pathname}${gmailCallback.search}`, undefined, { cookie: grace.cookie });
    assert.equal(gmailFinish.status, 303);
    assert.equal(gmailFinish.headers.location, "/#/mail/grace%40gmail.test/inbox");
    const replay = await call("GET", `${gmailCallback.pathname}${gmailCallback.search}`, undefined, { cookie: grace.cookie });
    assert.equal(replay.status, 303);
    assert.equal(replay.headers.location, "/#/mail?connect=unknown");

    // 3. Microsoft 365 OAuth 2.0 + PKCE connect started over MCP.
    await control(stand, "next", { provider: "microsoft", address: "grace@contoso.test" });
    const m365McpStart = await tool("mail_account_connect", { provider: "microsoft" }, grace);
    assert.ok(!m365McpStart.isError, m365McpStart.content[0]?.text);
    const m365AuthUrl = (JSON.parse(m365McpStart.content[0].text) as { authorizationUrl: string }).authorizationUrl;
    const m365Callback = new URL((await fetch(m365AuthUrl, { redirect: "manual" })).headers.get("location")!);
    const m365Finish = await call("GET", `${m365Callback.pathname}${m365Callback.search}`, undefined, { cookie: grace.cookie });
    assert.equal(m365Finish.status, 303);
    assert.equal(m365Finish.headers.location, "/#/mail/grace%40contoso.test/inbox");

    // 4. Verify sealed credentials in DB and zero token leakage in API/DB/audit.
    const bindings = await database.mail.bindings("default", "grace");
    assert.equal(bindings.length, 2);
    for (const row of bindings) {
      assert.match(row.secret ?? "", /^secret:/);
    }
    const secretRefs = bindings.map((row) => row.secret!);
    const leakSurfaces = JSON.stringify([
      bindings,
      await ok("mail.account.list", {}, grace),
      await ok("mail.mailbox.list", {}, grace),
      await ok("mail.admin.overview.get", {}, hedy),
      await ok("admin.audit.list", {}, hedy),
    ]);
    assert.ok(!leakSurfaces.includes("access_token") && !leakSurfaces.includes("refresh_token") && !leakSurfaces.includes(APP_SECRET));

    // 5. Deliver messages to Gmail & M365, force 401 access-token expiry, verify automatic refresh on sync & read/send/reply/archive/delete.
    await control(stand, "deliver", { provider: "gmail", to: "grace@gmail.test", from: "partner@external.test", subject: "Gmail Contract", text: "Please review Q4 contract." });
    await control(stand, "deliver", { provider: "microsoft", to: "grace@contoso.test", from: "vendor@contoso.test", subject: "M365 Invoice", text: "Invoice #404 attached." });
    await control(stand, "expire", { provider: "gmail", address: "grace@gmail.test" });
    await control(stand, "expire", { provider: "microsoft", address: "grace@contoso.test" });

    const gmailSync = await ok<{ mailbox: string; status: string; inboxTotal: number; inboxUnread: number; folderCount: number; messages: { id: string; subject: string }[] }>(
      "mail.external.sync", { mailbox: "grace@gmail.test" }, grace,
    );
    assert.equal(gmailSync.status, "synced");
    assert.equal(gmailSync.inboxTotal, 1);
    assert.equal(gmailSync.inboxUnread, 1);
    assert.ok(gmailSync.folderCount >= 1);
    assert.equal(gmailSync.messages[0]?.subject, "Gmail Contract");

    const m365SyncTool = await tool("mail_external_sync", { mailbox: "grace@contoso.test" }, grace);
    assert.ok(!m365SyncTool.isError, m365SyncTool.content[0]?.text);
    const m365Sync = JSON.parse(m365SyncTool.content[0].text) as { status: string; inboxTotal: number; messages: { id: string; subject: string }[] };
    assert.equal(m365Sync.status, "synced");
    assert.equal(m365Sync.inboxTotal, 1);
    assert.equal(m365Sync.messages[0]?.subject, "M365 Invoice");

    // Verify fake server recorded automatic token refreshes for both expired tokens.
    const statsAfterRefresh = await (await control(stand, "stats")).json() as { refreshCalls: number; revokeCalls: number };
    assert.ok(statsAfterRefresh.refreshCalls >= 2, `expected >= 2 automatic token refreshes, got ${statsAfterRefresh.refreshCalls}`);

    // Verify persisted `mail_external_sync` rows on SQLite / PostgreSQL.
    const persistedSyncs = await database.mail.externalSyncs("default", "grace");
    assert.equal(persistedSyncs.length, 2);
    assert.equal(persistedSyncs.find((s) => s.address === "grace@gmail.test")?.status, "synced");
    assert.equal(persistedSyncs.find((s) => s.address === "grace@contoso.test")?.status, "synced");

    // Folders, thread read, reply, send, archive, and trash on both providers.
    const gmailFolders = await ok<{ folders: { folder: string }[] }>("mail.folder.list", { mailbox: "grace@gmail.test" }, grace);
    assert.ok(gmailFolders.folders.some((f) => f.folder === "inbox"));
    const m365Folders = await ok<{ folders: { folder: string }[] }>("mail.folder.list", { mailbox: "grace@contoso.test" }, grace);
    assert.ok(m365Folders.folders.some((f) => f.folder === "inbox"));

    const gmailMsgId = gmailSync.messages[0].id;
    const gmailThread = await ok<{ messages: { subject: string }[] }>("mail.thread.get", { mailbox: "grace@gmail.test", message: gmailMsgId }, grace);
    assert.equal(gmailThread.messages[0]?.subject, "Gmail Contract");
    assert.equal((await ok<{ state: string }>("mail.message.reply", { mailbox: "grace@gmail.test", message: gmailMsgId, text: "Reviewed and approved." }, grace)).state, "submitted");
    await ok("mail.message.move", { mailbox: "grace@gmail.test", messages: [gmailMsgId], to: "archive" }, grace);
    assert.equal((await ok<{ messages: unknown[] }>("mail.message.search", { mailbox: "grace@gmail.test", folder: "inbox" }, grace)).messages.length, 0);

    const m365MsgId = m365Sync.messages[0].id;
    assert.equal((await ok<{ state: string }>("mail.message.send", { mailbox: "grace@contoso.test", to: ["vendor@contoso.test"], subject: "M365 Paid", text: "Paid." }, grace)).state, "submitted");
    await ok("mail.message.move", { mailbox: "grace@contoso.test", messages: [m365MsgId], to: "trash" }, grace);
    assert.equal((await ok<{ messages: unknown[] }>("mail.message.search", { mailbox: "grace@contoso.test", folder: "inbox" }, grace)).messages.length, 0);

    // 6. Org policy enforcement: unauthenticated 401 and non-admin 403 refused; admin disables external accounts -> connect/sync/read/send refused.
    assert.equal((await capability("mail.external.policy.set", { allowed: false }, {})).status, 401);
    assert.equal((await capability("mail.external.policy.set", { allowed: false }, ada)).status, 403);
    const disabledPolicy = await ok<{ allowed: boolean; options: { available: boolean; reason?: string }[] }>("mail.external.policy.set", { allowed: false }, hedy);
    assert.equal(disabledPolicy.allowed, false);
    assert.ok(disabledPolicy.options.every((o) => !o.available && /disabled by your organization administrator/.test(o.reason ?? "")));

    const connectBlocked = await capability("mail.account.connect", { provider: "gmail" }, ada);
    assert.equal(connectBlocked.status, 403);
    assert.equal(connectBlocked.body.detail?.reason, "EXTERNAL_ACCOUNTS_DISABLED");

    const syncBlocked = await capability("mail.external.sync", { mailbox: "grace@gmail.test" }, grace);
    assert.equal(syncBlocked.status, 403);
    assert.equal(syncBlocked.body.detail?.reason, "EXTERNAL_ACCOUNTS_DISABLED");

    const searchBlocked = await capability("mail.message.search", { mailbox: "grace@gmail.test" }, grace);
    assert.equal(searchBlocked.status, 403);
    assert.equal(searchBlocked.body.detail?.reason, "EXTERNAL_ACCOUNTS_DISABLED");

    const sendBlocked = await capability("mail.message.send", { mailbox: "grace@gmail.test", to: ["partner@external.test"], subject: "Blocked", text: "No" }, grace);
    assert.equal(sendBlocked.status, 403);
    assert.equal(sendBlocked.body.detail?.reason, "EXTERNAL_ACCOUNTS_DISABLED");

    // Cross-org isolation: default org disabling external accounts does NOT affect other-org.
    const otherPolicy = await ok<{ allowed: boolean; options: { provider: string; available: boolean }[] }>("mail.external.policy.get", {}, bob);
    assert.equal(otherPolicy.allowed, true);
    assert.equal(otherPolicy.options.find((o) => o.provider === "gmail")?.available, true);

    // Listing remains available when disabled so users can still disconnect.
    assert.equal((await ok<{ accounts: unknown[] }>("mail.account.list", {}, grace)).accounts.length, 2);

    // Provider allowlist enforcement: allow only gmail -> microsoft refused, gmail works.
    await ok("mail.external.policy.set", { allowed: true, providers: ["gmail"] }, hedy);
    assert.equal((await capability("mail.external.sync", { mailbox: "grace@contoso.test" }, grace)).status, 403);
    assert.equal((await capability("mail.external.sync", { mailbox: "grace@gmail.test" }, grace)).status, 200);
    await ok("mail.external.policy.set", { allowed: true, providers: ["gmail", "microsoft", "imap"] }, hedy);

    // 7. Cross-user & cross-org isolation on external mailboxes.
    assert.notEqual((await capability("mail.external.sync", { mailbox: "grace@gmail.test" }, ada)).status, 200);
    assert.equal((await capability("mail.account.remove", { address: "grace@gmail.test" }, ada)).status, 404);
    assert.notEqual((await capability("mail.external.sync", { mailbox: "grace@gmail.test" }, bob)).status, 200);
    assert.deepEqual(await database.mail.externalSyncs("other-org"), []);

    // 8. Provider revocation -> reconnect state persisted in both binding and sync state.
    await control(stand, "revoke", { provider: "microsoft", address: "grace@contoso.test" });
    const lapsedSync = await capability("mail.external.sync", { mailbox: "grace@contoso.test" }, grace);
    assert.equal(lapsedSync.status, 412);
    assert.equal((await database.mail.externalSync("default", "grace", "grace@contoso.test"))?.status, "reconnect");

    // Org policy takes precedence over reconnect state: disabling external accounts returns 403 forbidden, not 412 reconnect.
    await ok("mail.external.policy.set", { allowed: false }, hedy);
    const policyOverReconnectSync = await capability("mail.external.sync", { mailbox: "grace@contoso.test" }, grace);
    assert.equal(policyOverReconnectSync.status, 403);
    assert.equal(policyOverReconnectSync.body.detail?.reason, "EXTERNAL_ACCOUNTS_DISABLED");
    const policyOverReconnectSearch = await capability("mail.message.search", { mailbox: "grace@contoso.test" }, grace);
    assert.equal(policyOverReconnectSearch.status, 403);
    assert.equal(policyOverReconnectSearch.body.detail?.reason, "EXTERNAL_ACCOUNTS_DISABLED");
    await ok("mail.external.policy.set", { allowed: true, providers: ["gmail", "microsoft", "imap"] }, hedy);

    // 9. Clean disconnect: Gmail via mail.account.remove (triggers /google/revoke), M365 via mail.admin.account.end.
    await ok("mail.account.remove", { address: "grace@gmail.test" }, grace);
    const statsAfterDisconnect = await (await control(stand, "stats")).json() as { revokeCalls: number; revokedCount: number };
    assert.ok(statsAfterDisconnect.revokeCalls >= 1 && statsAfterDisconnect.revokedCount >= 1, "expected Google OAuth token revocation call on disconnect");
    assert.equal(await database.mail.externalSync("default", "grace", "grace@gmail.test"), undefined);

    const ended = await ok<{ ended: string[] }>("mail.admin.account.end", { user: "grace" }, hedy);
    assert.deepEqual(ended.ended, ["grace@contoso.test"]);
    assert.deepEqual(await database.mail.bindings("default", "grace"), []);
    assert.deepEqual(await database.mail.externalSyncs("default", "grace"), []);

    // Verify wiped secrets decrypt to empty string after disconnect.
    const secretStore = sealedSecrets(database.config, secretKey);
    for (const ref of secretRefs) {
      const value = await secretStore.read(ref);
      assert.equal(value, "", `expected secret ${ref} to be wiped to empty string after disconnect`);
    }

    // 10. Verify declared events were published to outbox without leaking secrets.
    const outbox = await database.work.outbox.list({ workspace: "default", limit: 100 });
    const eventTypes = new Set(outbox.map((entry) => entry.type));
    assert.ok(eventTypes.has("mail.external.connected"), "missing mail.external.connected event");
    assert.ok(eventTypes.has("mail.external.synced"), "missing mail.external.synced event");
    assert.ok(eventTypes.has("mail.external.policy.changed"), "missing mail.external.policy.changed event");
    assert.ok(eventTypes.has("mail.external.disconnected"), "missing mail.external.disconnected event");
    assert.ok(!JSON.stringify(outbox).includes(APP_SECRET));
  });
}
