import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * The mailboxes people connect (E3; MAIL-007, MAIL-025; MAT-06 to MAT-08) through the server's ways in, on both
 * databases: a mailbox by IMAP and SMTP added over HTTP and MCP with a password for applications, which no answer, audit
 * record or row holds, a wrong password and a server not allowed refused; Gmail bound through the organization's
 * application by the workspace's own callback address, revoked at Google and reconnected; a Microsoft 365 shared mailbox
 * sent as where Microsoft allows and refused where it does not; an administrator ending a person's connections. E3's
 * second part: a mailbox by IMAP connected by OAuth through the callback, the shared mailboxes Microsoft 365 gives found
 * among those administrators named, a mailbox delegated in Gmail opened through the organization's service account. The
 * providers are the stand-in of tests/support/mail-providers.mjs, not Google, Microsoft or a mail server of the market.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/mail-providers.mjs", import.meta.url));
const PASSWORD = "imap-app-password";
const APP_SECRET = "org-app-secret";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", CLIENT_ID: "org-app", CLIENT_SECRET: APP_SECRET }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return JSON.parse(line.slice(line.indexOf("{"))) as { http: string; imap: number; smtp: number };
}
const control = (stand: { http: string }, path: string, body: object) => fetch(`${stand.http}/control/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
interface ToolAnswer { isError?: boolean; content: { text: string }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: people connect Gmail, Microsoft 365 and IMAP mailboxes over HTTP and MCP, with their credentials sealed (MAT-06 to MAT-08)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const stand = await launch(t);
    const { capability, mcp, person, call, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      WORKSPACE_MAIL_GOOGLE_AUTHORIZE_ENDPOINT: `${stand.http}/google/authorize`, WORKSPACE_MAIL_GOOGLE_TOKEN_ENDPOINT: `${stand.http}/google/token`,
      WORKSPACE_MAIL_GOOGLE_API_ENDPOINT: stand.http, WORKSPACE_MAIL_MICROSOFT_LOGIN_ENDPOINT: `${stand.http}/microsoft`, WORKSPACE_MAIL_MICROSOFT_GRAPH_ENDPOINT: stand.http,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const hedy = await person("hedy", "owner");
    const grace = await person("grace", "member");
    const ada = await person("ada", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async (name: string, input: object, actor: Headers) => (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
    const setting = async (key: string, value: unknown) => {
      const settings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, hedy) as unknown as { key: string; own?: { version: number } }[];
      await ok("admin.setting.change", { key, value, expectedVersion: settings.find((entry) => entry.key === key)?.own?.version ?? 0 }, hedy);
    };
    const servers = { imap: { host: "127.0.0.1", port: stand.imap, security: "none" }, smtp: { host: "127.0.0.1", port: stand.smtp, security: "none" } };

    // Nothing is offered until the organization allows servers and sets its applications, and the page is told why.
    const before = await ok<{ connect: { provider: string; available: boolean; reason?: string }[] }>("mail.status.get", {}, grace);
    assert.deepEqual(before.connect.map((option) => [option.provider, option.available]), [["gmail", false], ["microsoft", false], ["imap", false]]);
    await setting("mail.imap.servers", ["127.0.0.1"]);
    await setting("mail.google.clientId", "org-app");
    await setting("mail.google.clientSecret", APP_SECRET);
    await setting("mail.microsoft.clientId", "org-app");
    await setting("mail.microsoft.clientSecret", APP_SECRET);
    await setting("mail.microsoft.tenant", "contoso.test");
    assert.ok((await ok<{ connect: { available: boolean }[] }>("mail.status.get", {}, grace)).connect.every((option) => option.available));

    // MAT-08: a server not allowed, then a wrong password, refused; neither answer holds what was given.
    const elsewhere = await capability("mail.account.imap.add", { address: "grace@imap.test", password: PASSWORD, ...servers, imap: { host: "imap.elsewhere.test", port: 993, security: "tls" } }, grace);
    assert.equal(elsewhere.status, 403);
    const wrong = await capability("mail.account.imap.add", { address: "grace@imap.test", password: "not-the-password", ...servers }, grace);
    assert.equal(wrong.status, 400);
    assert.match(wrong.body.message, /refused the user name or the password/);
    assert.ok(!JSON.stringify(wrong.body).includes("not-the-password"));
    // Added over MCP with the password for applications.
    const added = await tool("mail_account_imap_add", { address: "grace@imap.test", password: PASSWORD, ...servers }, grace);
    assert.ok(!added.isError, added.content[0]?.text);
    assert.ok(!added.content[0].text.includes(PASSWORD));
    await control(stand, "deliver", { provider: "imap", to: "grace@imap.test", from: "carol@example.com", subject: "Hello Grace", text: "By IMAP." });
    const found = JSON.parse((await tool("mail_message_search", { mailbox: "grace@imap.test", from: "carol" }, grace)).content[0].text) as { messages: { subject: string }[] };
    assert.deepEqual(found.messages.map((message) => message.subject), ["Hello Grace"]);
    const sent = await ok<{ state: string }>("mail.message.send", { mailbox: "grace@imap.test", to: ["carol@example.com"], subject: "From Grace", text: "Sent by SMTP." }, grace);
    assert.equal(sent.state, "submitted");
    // Another person reaches none of it: to them it is no mailbox of theirs, and the organization has no mail server.
    const other = await capability("mail.message.search", { mailbox: "grace@imap.test" }, ada);
    assert.notEqual(other.status, 200);
    assert.equal(other.body.code, "not_configured");
    // No answer, audit record or row holds the password.
    const audit = await ok("admin.audit.list", {}, hedy);
    const rows = await database.mail.bindings("default");
    for (const kept of [JSON.stringify(audit), JSON.stringify(rows), JSON.stringify(await ok("mail.account.list", {}, grace)), JSON.stringify(await ok("mail.admin.overview.get", {}, hedy))]) {
      assert.ok(!kept.includes(PASSWORD));
    }
    assert.match(rows.find((row) => row.address === "grace@imap.test")?.secret ?? "", /^secret:/);

    // MAT-06: Gmail through the organization's application, by the workspace's own callback address.
    await control(stand, "next", { provider: "gmail", address: "grace@gmail.test" });
    const started = await ok<{ authorizationUrl: string }>("mail.account.connect", { provider: "gmail" }, grace);
    const signedIn = await fetch(started.authorizationUrl, { redirect: "manual" });
    const back = new URL(signedIn.headers.get("location")!);
    assert.equal(back.pathname, "/workspace-api/mail/oauth/callback");
    // Someone else who reaches the address with their own session binds nothing.
    const stolen = await call("GET", `${back.pathname}${back.search}`, undefined, { cookie: ada.cookie });
    assert.equal(stolen.status, 303);
    assert.equal(stolen.headers.location, "/#/mail?connect=unknown");
    const again = new URL((await fetch((await ok<{ authorizationUrl: string }>("mail.account.connect", { provider: "gmail" }, grace)).authorizationUrl, { redirect: "manual" })).headers.get("location")!);
    const finished = await call("GET", `${again.pathname}${again.search}`, undefined, { cookie: grace.cookie });
    assert.equal(finished.status, 303);
    assert.equal(finished.headers.location, "/#/mail/grace%40gmail.test/inbox");
    // Finishing is the callback's alone: no tool for it.
    const names = ((await mcp("tools/list", {}, grace)).body.result as { tools: { name: string }[] }).tools.map((entry) => entry.name);
    assert.ok(names.includes("mail_account_connect") && !names.includes("mail_account_finish"));
    const listed = await ok<{ mailboxes: { address: string; provider: string; state?: string; abilities: { ability: string; available: boolean }[] }[] }>("mail.mailbox.list", {}, grace);
    assert.deepEqual(listed.mailboxes.map((mailbox) => [mailbox.address, mailbox.provider]), [["grace@imap.test", "imap"], ["grace@gmail.test", "gmail"]]);
    assert.equal(listed.mailboxes[1].abilities.find((entry) => entry.ability === "deliveryStatus")?.available, false);
    await control(stand, "deliver", { provider: "gmail", to: "grace@gmail.test", from: "dave@example.com", subject: "In Gmail", text: "Hello" });
    assert.equal((await ok<{ messages: unknown[] }>("mail.message.search", { mailbox: "grace@gmail.test" }, grace)).messages.length, 1);
    // Revoked at Google: the call says reconnect, and so does the menu.
    await control(stand, "revoke", { provider: "gmail", address: "grace@gmail.test" });
    const revoked = await capability("mail.message.search", { mailbox: "grace@gmail.test" }, grace);
    assert.equal(revoked.status, 412);
    assert.match(revoked.body.message, /Reconnect grace@gmail\.test/);
    assert.equal((await ok<{ mailboxes: { address: string; state?: string }[] }>("mail.mailbox.list", {}, grace)).mailboxes[1].state, "reconnect");

    // MAT-07: Ada's Microsoft 365 mailbox, the shared one it gives her, sending as it where allowed and refused where not.
    const microsoft = new URL((await fetch((await ok<{ authorizationUrl: string }>("mail.account.connect", { provider: "microsoft" }, ada)).authorizationUrl, { redirect: "manual" })).headers.get("location")!);
    assert.equal((await call("GET", `${microsoft.pathname}${microsoft.search}`, undefined, { cookie: ada.cookie })).headers.location, "/#/mail/ada%40contoso.test/inbox");
    await ok("mail.account.shared.add", { mailbox: "ada@contoso.test", address: "team@contoso.test" }, ada);
    const board = await tool("mail_account_shared_add", { mailbox: "ada@contoso.test", address: "board@contoso.test" }, ada);
    assert.ok(!board.isError, board.content[0]?.text);
    assert.equal((await capability("mail.account.shared.add", { mailbox: "ada@contoso.test", address: "payroll@contoso.test" }, ada)).status, 403);
    assert.equal((await ok<{ state: string }>("mail.message.send", { mailbox: "team@contoso.test", to: ["customer@contoso.test"], subject: "Hello from the team", text: "Hi" }, ada)).state, "submitted");
    const refused = await capability("mail.message.send", { mailbox: "board@contoso.test", to: ["customer@contoso.test"], subject: "Minutes", text: "Hi" }, ada);
    assert.equal(refused.status, 403);
    assert.match(refused.body.message, /does not let you send as board@contoso\.test/);

    // An administrator ends every connection of a person; a member may not.
    assert.equal((await capability("mail.admin.account.end", { user: "grace" }, ada)).status, 403);
    const ended = await ok<{ ended: string[] }>("mail.admin.account.end", { user: "grace" }, hedy);
    assert.deepEqual(ended.ended.sort(), ["grace@gmail.test", "grace@imap.test"]);
    assert.deepEqual((await ok<{ mailboxes: unknown[] }>("mail.mailbox.list", {}, grace)).mailboxes, []);
    assert.deepEqual((await database.mail.bindings("default", "grace")), []);
  });

  test(`${engine}: a mailbox by IMAP connected by OAuth, shared mailboxes of Microsoft 365 found and a Gmail mailbox delegated, over HTTP and MCP (MAIL-007, MAIL-025)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const stand = await launch(t);
    const { capability, mcp, person, call, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      WORKSPACE_MAIL_GOOGLE_AUTHORIZE_ENDPOINT: `${stand.http}/google/authorize`, WORKSPACE_MAIL_GOOGLE_TOKEN_ENDPOINT: `${stand.http}/google/token`,
      WORKSPACE_MAIL_GOOGLE_API_ENDPOINT: stand.http, WORKSPACE_MAIL_MICROSOFT_LOGIN_ENDPOINT: `${stand.http}/microsoft`, WORKSPACE_MAIL_MICROSOFT_GRAPH_ENDPOINT: stand.http,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const hedy = await person("hedy", "owner");
    const grace = await person("grace", "member");
    const ada = await person("ada", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async (name: string, input: object, actor: Headers) => (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
    const setting = async (key: string, value: unknown) => {
      const settings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, hedy) as unknown as { key: string; own?: { version: number } }[];
      await ok("admin.setting.change", { key, value, expectedVersion: settings.find((entry) => entry.key === key)?.own?.version ?? 0 }, hedy);
    };
    const finishAt = async (url: string, actor: Headers) => {
      const back = new URL((await fetch(url, { redirect: "manual" })).headers.get("location")!);
      return (await call("GET", `${back.pathname}${back.search}`, undefined, { cookie: actor.cookie })).headers.location;
    };
    const servers = { imap: { host: "127.0.0.1", port: stand.imap, security: "none" }, smtp: { host: "127.0.0.1", port: stand.smtp, security: "none" } };
    await setting("mail.imap.servers", ["127.0.0.1"]);
    for (const prefix of ["mail.google", "mail.microsoft"]) {
      await setting(`${prefix}.clientId`, "org-app");
      await setting(`${prefix}.clientSecret`, APP_SECRET);
    }
    await setting("mail.microsoft.tenant", "contoso.test");

    // OAuth for IMAP: offered only once the organization set its servers' sign-in service, then over MCP through the callback.
    const option = async () => (await ok<{ connect: { provider: string; oauth?: boolean }[] }>("mail.status.get", {}, grace)).connect.find((entry) => entry.provider === "imap");
    assert.equal((await option())?.oauth, undefined);
    assert.equal((await capability("mail.account.imap.connect", { address: "grace@imap.test", ...servers }, grace)).status, 503);
    await setting("mail.imap.oauth.authorizeEndpoint", `${stand.http}/imap-oauth/authorize`);
    await setting("mail.imap.oauth.tokenEndpoint", `${stand.http}/imap-oauth/token`);
    await setting("mail.imap.oauth.clientId", "org-app");
    await setting("mail.imap.oauth.clientSecret", APP_SECRET);
    await setting("mail.imap.oauth.scope", "imap smtp offline_access");
    assert.equal((await option())?.oauth, true);
    const started = await tool("mail_account_imap_connect", { address: "grace@imap.test", ...servers }, grace);
    assert.ok(!started.isError, started.content[0]?.text);
    assert.equal(await finishAt((JSON.parse(started.content[0].text) as { authorizationUrl: string }).authorizationUrl, grace), "/#/mail/grace%40imap.test/inbox");
    assert.deepEqual((await ok<{ accounts: { address: string; auth?: string }[] }>("mail.account.list", {}, grace)).accounts.map((account) => [account.address, account.auth]), [["grace@imap.test", "oauth"]]);
    await control(stand, "deliver", { provider: "imap", to: "grace@imap.test", from: "carol@example.com", subject: "By token", text: "Read by OAUTHBEARER." });
    const read = JSON.parse((await tool("mail_message_search", { mailbox: "grace@imap.test" }, grace)).content[0].text) as { messages: { subject: string }[] };
    assert.deepEqual(read.messages.map((message) => message.subject), ["By token"]);
    assert.equal((await ok<{ state: string }>("mail.message.send", { mailbox: "grace@imap.test", to: ["carol@example.com"], subject: "By XOAUTH2", text: "Hi" }, grace)).state, "submitted");
    assert.ok(!JSON.stringify(await database.mail.bindings("default")).includes("access"));

    // Microsoft 365's shared mailboxes found among those the administrators named, over HTTP and MCP.
    await setting("mail.microsoft.sharedMailboxes", ["Team <team@contoso.test>", "board@contoso.test", "payroll@contoso.test"]);
    assert.equal(await finishAt((await ok<{ authorizationUrl: string }>("mail.account.connect", { provider: "microsoft" }, ada)).authorizationUrl, ada), "/#/mail/ada%40contoso.test/inbox");
    const found = await ok<{ mailboxes: { address: string; opened: boolean }[]; asked: number }>("mail.account.shared.find", { mailbox: "ada@contoso.test" }, ada);
    assert.deepEqual([found.mailboxes.map((entry) => entry.address), found.asked], [["team@contoso.test", "board@contoso.test"], 3]);
    await ok("mail.account.shared.add", { mailbox: "ada@contoso.test", address: "team@contoso.test" }, ada);
    const overMcp = JSON.parse((await tool("mail_account_shared_find", { mailbox: "ada@contoso.test" }, ada)).content[0].text) as { mailboxes: { address: string; name?: string; opened: boolean }[] };
    assert.deepEqual(overMcp.mailboxes[0], { address: "team@contoso.test", name: "Team", opened: true });

    // A mailbox delegated in Gmail, through the organization's service account once Google says the delegation is accepted.
    assert.equal(await finishAt((await ok<{ authorizationUrl: string }>("mail.account.connect", { provider: "gmail" }, ada)).authorizationUrl, ada), "/#/mail/ada%40gmail.test/inbox");
    const before = await capability("mail.account.shared.add", { mailbox: "ada@gmail.test", address: "boss@gmail.test" }, ada);
    assert.equal(before.body.code, "not_configured");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    await control(stand, "service-account", { clientEmail: "mail@org.iam.gserviceaccount.test", publicKey: publicKey.export({ type: "spki", format: "pem" }) });
    await setting("mail.google.serviceAccount", JSON.stringify({ type: "service_account", client_email: "mail@org.iam.gserviceaccount.test", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
    assert.equal((await ok<{ account: { kind: string } }>("mail.account.shared.add", { mailbox: "ada@gmail.test", address: "boss@gmail.test" }, ada)).account.kind, "delegated");
    const pending = await tool("mail_account_shared_add", { mailbox: "ada@gmail.test", address: "ceo@gmail.test" }, ada);
    assert.ok(pending.isError);
    assert.match(pending.content[0].text, /has not accepted yet/);
    await control(stand, "deliver", { provider: "gmail", to: "boss@gmail.test", from: "client@example.com", subject: "Contract", text: "Please sign." });
    const sent = JSON.parse((await tool("mail_message_send", { mailbox: "boss@gmail.test", to: ["client@example.com"], subject: "Signed", text: "Done." }, ada)).content[0].text) as { state: string };
    assert.equal(sent.state, "submitted");
    assert.deepEqual((await ok<{ mailboxes: { address: string; kind: string }[] }>("mail.mailbox.list", {}, ada)).mailboxes.map((mailbox) => [mailbox.address, mailbox.kind]),
      [["ada@contoso.test", "personal"], ["team@contoso.test", "shared"], ["ada@gmail.test", "personal"], ["boss@gmail.test", "delegated"]]);
    // Gmail's delegations are not found the way Microsoft's shared mailboxes are, and the service account's key is in no answer.
    assert.equal((await capability("mail.account.shared.find", { mailbox: "ada@gmail.test" }, ada)).body.code, "unsupported");
    const audit = await ok("admin.audit.list", {}, hedy);
    assert.ok(!JSON.stringify(audit).includes("PRIVATE KEY") && !JSON.stringify(await ok("admin.setting.list", { scope: "organization" }, hedy)).includes("PRIVATE KEY"));
  });

  test(`${engine}: each outside mail provider says where it keeps the organization's mail, and its residency policy is checked before a mailbox is connected or mail sent there (G7, GLB-054)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const stand = await launch(t);
    const { capability, mcp, person, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,region,mail", WORKSPACE_REGION_ID: "eu-central",
      WORKSPACE_MAIL_GOOGLE_AUTHORIZE_ENDPOINT: `${stand.http}/google/authorize`, WORKSPACE_MAIL_GOOGLE_TOKEN_ENDPOINT: `${stand.http}/google/token`, WORKSPACE_MAIL_GOOGLE_API_ENDPOINT: stand.http,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const hedy = await person("hedy", "owner");
    await database.accounts.addAdministrator("olga@example.com", Date.now());
    const olga = await person("olga", "admin");
    await database.accounts.claimAdministrator("olga@example.com", "olga");
    const grace = await person("grace", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const setting = async (key: string, value: unknown) => {
      const settings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, hedy) as unknown as { key: string; own?: { version: number } }[];
      await ok("admin.setting.change", { key, value, expectedVersion: settings.find((entry) => entry.key === key)?.own?.version ?? 0 }, hedy);
    };
    type Option = { provider: string; available: boolean; reason?: string; region?: string };
    type Listed = { mailboxes: { address: string; regional?: { storage: string; region?: string; residency?: { allowed: boolean; reason?: string } } }[] };
    const options = async () => (await ok<{ connect: Option[] }>("mail.status.get", {}, grace)).connect;
    const servers = { imap: { host: "127.0.0.1", port: stand.imap, security: "none" }, smtp: { host: "127.0.0.1", port: stand.smtp, security: "none" } };
    for (const id of ["eu-west", "us-east"]) await ok("region.region.register", { id, name: `Region ${id}`, expectedVersion: 0 }, olga);
    await setting("mail.imap.servers", ["127.0.0.1"]);
    await setting("mail.google.clientId", "org-app");
    await setting("mail.google.clientSecret", APP_SECRET);

    // While nothing limits where the organization's data is kept, every provider is offered, its region unsaid.
    assert.deepEqual((await options()).filter((option) => option.provider !== "microsoft").map((option) => [option.provider, option.available, option.region]), [["gmail", true, undefined], ["imap", true, undefined]]);
    await ok("mail.account.imap.add", { address: "grace@imap.test", password: PASSWORD, ...servers }, grace);
    const send = (subject: string) => capability("mail.message.send", { mailbox: "grace@imap.test", to: ["carol@example.com"], subject, text: "Kept at the IMAP server." }, grace);
    assert.equal((await send("Before a policy")).status, 200);
    assert.deepEqual((await ok<Listed>("mail.mailbox.list", {}, grace)).mailboxes[0].regional,
      { sentDate: "offset", receivedDate: true, contentLanguage: true, storage: "provider", residency: { allowed: true } });

    // The organization keeps its data in its own region and eu-west: a provider whose region is not declared is not offered.
    await setting("region.storeRegions", ["eu-west"]);
    const limited = await options();
    for (const option of limited.filter((entry) => entry.provider !== "microsoft")) {
      assert.equal(option.available, false, option.provider);
      assert.match(option.reason ?? "", /is not declared, and your organization limits where its data may be kept/);
    }
    const refusedAdd = await capability("mail.account.imap.add", { address: "grace2@imap.test", password: PASSWORD, ...servers }, grace);
    assert.equal(refusedAdd.status, 403);
    const undeclared = await send("Undeclared");
    assert.equal(undeclared.status, 403);
    assert.match(undeclared.body.message, /IMAP servers keeps the organization's mail is not declared/);
    assert.equal((await ok<Listed>("mail.mailbox.list", {}, grace)).mailboxes[0].regional?.residency?.allowed, false);

    // Declared in a region the policy does not allow: refused before anything leaves, and the refusal recorded.
    await setting("mail.imap.region", "us-east");
    const listed = (await ok<Listed>("mail.mailbox.list", {}, grace)).mailboxes[0].regional;
    assert.deepEqual([listed?.region, listed?.residency?.allowed], ["us-east", false]);
    assert.match(listed?.residency?.reason ?? "", /may not be stored in region us-east/);
    const outside = await send("To the US");
    assert.equal(outside.status, 403);
    assert.match(outside.body.message, /may not be stored in region us-east/);
    const audit = await ok<{ operation?: { residency?: { action: string; region?: string } } }[]>("admin.audit.list", {}, hedy);
    assert.ok(audit.some((entry) => entry.operation?.residency?.action === "store" && entry.operation.residency.region === "us-east"), "the refusal is in the audit log");
    assert.equal((await options()).find((option) => option.provider === "imap")?.region, "us-east");

    // Declared where the policy allows: shown with its region, over MCP as over HTTP, and mail goes.
    await setting("mail.imap.region", "eu-west");
    const overMcp = JSON.parse((await mcp("tools/call", { name: "mail_mailbox_list", arguments: {} }, grace)).body.result.content[0].text) as Listed;
    assert.deepEqual([overMcp.mailboxes[0].regional?.region, overMcp.mailboxes[0].regional?.residency], ["eu-west", { allowed: true }]);
    assert.equal((await send("To Europe")).status, 200);
    assert.deepEqual((await options()).find((option) => option.provider === "imap"), { provider: "imap", available: true, region: "eu-west" });
  });
}
