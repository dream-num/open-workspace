import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryAudit } from "@open-workspace/server-core/audit";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { actConditionProblems } from "@open-workspace/core/capability";
import { isGrantAct, isGrantResourceKind } from "@open-workspace/core/grant";
import { createAccounts } from "./accounts.ts";
import { mailCapabilities } from "./capabilities.ts";
import { memoryMail } from "./memory.ts";
import { gmailProvider } from "./providers/gmail.ts";
import { imapProvider } from "./providers/imap.ts";
import { microsoftProvider } from "./providers/microsoft.ts";
import { stalwartProvider } from "./providers/stalwart.ts";
import { createMail } from "./service.ts";
import { mailSettingsOf } from "./settings.ts";

/*
 * The mailboxes people connect (E3; MAIL-007, MAIL-025, MAT-06 to MAT-08), through the service, against the stand-in of
 * tests/support/mail-providers.mjs: Google's OAuth and the Gmail API, Microsoft's and Graph's, and an IMAP and an SMTP
 * server. Not against Google, Microsoft or a mail server of the market.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/mail-providers.mjs", import.meta.url));
const PASSWORD = "imap-app-password";
const GRACE = "grace@imap.test";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", CLIENT_ID: "org-app", CLIENT_SECRET: "org-app-secret" }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return JSON.parse(line.slice(line.indexOf("{"))) as { http: string; imap: number; smtp: number };
}

const as = (id: string, role: "owner" | "member" = "member"): ExecutionContext => ({
  workspace: "default", role, actor: { kind: "person", id, name: id[0].toUpperCase() + id.slice(1) }, scopes: ["read", "write"], channel: "http", requestId: `request-${id}`,
} as unknown as ExecutionContext);

function memorySecrets(): SecretStore & { values: Map<string, string> } {
  const values = new Map<string, string>();
  let next = 0;
  return {
    values,
    async write(value, reference) {
      const id = reference ?? `secret:00000000-0000-0000-0000-${String(++next).padStart(12, "0")}`;
      if (value) values.set(id, value); else values.delete(id);
      return id;
    },
    async read(reference) { return values.get(reference); },
  };
}

test("import consent, exchange and refresh keep the selected endpoints through a configuration change and a token redirect", async t => {
  const stand = await launch(t);
  let changedCalls = 0, redirects = false;
  const changed = createServer((_request, response) => { changedCalls++; response.writeHead(403).end(); });
  changed.listen(0, "127.0.0.1"); await once(changed, "listening");
  t.after(() => new Promise<void>(resolve => changed.close(() => resolve())));
  const changedAt = changed.address(); assert.ok(changedAt && typeof changedAt === "object");
  const alternate = "http://127.0.0.1:" + changedAt.port;
  const approved = createServer(async (request, response) => {
    if (redirects) { response.writeHead(307, { location: alternate }).end(); return; }
    const bytes: Buffer[] = [];
    for await (const part of request) bytes.push(Buffer.from(part));
    const original = await fetch(stand.http + "/google/token", { method: "POST", body: Buffer.concat(bytes), headers: { "content-type": "application/x-www-form-urlencoded" } });
    response.writeHead(original.status, { "content-type": "application/json" }).end(await original.text());
  });
  approved.listen(0, "127.0.0.1"); await once(approved, "listening");
  t.after(() => new Promise<void>(resolve => approved.close(() => resolve())));
  const started = approved.address(); assert.ok(started && typeof started === "object");
  const endpoint = "http://127.0.0.1:" + started.port;
  const { accounts, values, settings } = setUp(stand, { "mail.google.tokenEndpoint": endpoint });
  const person = as("ada"), intent = { id: "import-for-ada", revision: 0, personal: true };
  const read = settings.endpoints.bind(settings);
  const rotateAfterRead = () => t.mock.method(settings, "endpoints", async (workspace: string) => {
    const snapshot = await read(workspace);
    values["mail.google.authorizeEndpoint"] = alternate;
    values["mail.google.tokenEndpoint"] = alternate;
    return snapshot;
  });
  const beforeBrowser = rotateAfterRead();
  const startedConsent = await accounts.importOAuth.begin(person, "gmail", intent, "ada@gmail.test");
  beforeBrowser.mock.restore();
  assert.equal(new URL(startedConsent.authorizationUrl).origin, stand.http);
  const returned = new URL((await fetch(startedConsent.authorizationUrl, { redirect: "manual" })).headers.get("location")!);
  const pending = await accounts.importOAuth.returned(person, returned.searchParams.get("state")!);
  values["mail.google.authorizeEndpoint"] = stand.http + "/google/authorize";
  values["mail.google.tokenEndpoint"] = endpoint;
  const beforePost = rotateAfterRead();
  const grant = await pending.exchange(returned.searchParams.get("code")!);
  beforePost.mock.restore();
  assert.equal(changedCalls, 0);
  await assert.rejects(accounts.importOAuth.refresh("default", "gmail", grant), /changed the source application/);
  values["mail.google.authorizeEndpoint"] = stand.http + "/google/authorize";
  values["mail.google.tokenEndpoint"] = endpoint;
  const beforeRefresh = rotateAfterRead();
  const renewed = await accounts.importOAuth.refresh("default", "gmail", grant);
  beforeRefresh.mock.restore();
  assert.notEqual(renewed.access, grant.access);
  values["mail.google.authorizeEndpoint"] = stand.http + "/google/authorize";
  values["mail.google.tokenEndpoint"] = endpoint;
  redirects = true;
  await assert.rejects(accounts.importOAuth.refresh("default", "gmail", renewed), /does not answer/);
  assert.equal(changedCalls, 0, "neither an authorization code nor a refresh token is posted to the alternate address");
});

function setUp(stand: { http: string }, overrides: Record<string, ConfigValue> = {}, secretValues: Record<string, string> = {}, now?: () => number, watchEveryMs?: number) {
  const values: Record<string, ConfigValue> = {
    "mail.imap.servers": ["127.0.0.1"], "mail.google.clientId": "org-app", "mail.microsoft.clientId": "org-app", "mail.microsoft.tenant": "contoso.test",
    "mail.google.authorizeEndpoint": `${stand.http}/google/authorize`, "mail.google.tokenEndpoint": `${stand.http}/google/token`, "mail.google.apiEndpoint": stand.http,
    "mail.microsoft.loginEndpoint": `${stand.http}/microsoft`, "mail.microsoft.graphEndpoint": stand.http, ...overrides,
  };
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined, secret: async (key) => secretValues[key] ?? (key.endsWith("clientSecret") ? "org-app-secret" : undefined) }, { testing: true });
  const repository = memoryMail();
  const secrets = memorySecrets();
  const audit = memoryAudit();
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const events = { publish: async (_context: unknown, type: string, data: Record<string, unknown>) => { published.push({ type, data }); } } as never;
  let imap: ReturnType<typeof imapProvider> | undefined;
  let microsoft: ReturnType<typeof microsoftProvider> | undefined;
  const accounts = createAccounts({
    settings, repository, secrets, events, audit, origin: () => "http://127.0.0.1:4382", ...(now ? { now } : {}),
    checkImap: (server, secret) => imap!.check(server, secret), probeShared: (workspace, access) => microsoft!.probe(workspace, access),
  });
  imap = imapProvider(accounts.credentials);
  microsoft = microsoftProvider(accounts.credentials);
  const mail = createMail({
    settings, repository, events, audit, accounts, watchEveryMs, provider: stalwartProvider(async () => undefined),
    providers: { gmail: gmailProvider(accounts.credentials), microsoft, imap },
  });
  return { mail, accounts, repository, secrets, audit, published, settings, values };
}

test("every Mail capability declares its grantable acts and resources", () => {
  const { mail, accounts } = setUp({ http: "http://127.0.0.1" });
  const definitions = mailCapabilities(mail, accounts).map(capability => capability.definition);
  assert.deepEqual(definitions.find(entry => entry.id === "mail.admin.connection.test")?.acts,
    [{ act: "test_connection", resource: "mail.server", reaches: ["people", "outside"] }]);
  assert.deepEqual(definitions.find(entry => entry.id === "mail.message.original.get")?.acts,
    [{ act: "export", resource: "mail.message", target: "message", reaches: ["outside"] }]);
  for (const { id, input, acts } of definitions) {
    assert.ok(acts?.length, id);
    assert.deepEqual(actConditionProblems(acts, input), [], id);
    for (const { act, resource, undo } of acts) {
      assert.ok(isGrantAct(act), id);
      assert.ok(isGrantResourceKind(resource), id);
      if (undo) assert.equal(definitions.find(entry => entry.id === undo)?.kind, "command", id);
    }
  }
});

/** Follows the provider's sign-in as the browser would: it sends the person back to the callback with a code. */
async function signIn(url: string) {
  const answer = await fetch(url, { redirect: "manual" });
  const back = new URL(answer.headers.get("location")!);
  assert.equal(back.pathname, "/workspace-api/mail/oauth/callback");
  return { state: back.searchParams.get("state")!, code: back.searchParams.get("code")! };
}
const control = (stand: { http: string }, path: string, body: object) => fetch(`${stand.http}/control/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const imapServer = (stand: { imap: number; smtp: number }) => ({ imap: { host: "127.0.0.1", port: stand.imap, security: "none" as const }, smtp: { host: "127.0.0.1", port: stand.smtp, security: "none" as const } });

async function checkStar(mail: ReturnType<typeof setUp>["mail"], context: ReturnType<typeof as>, mailbox: string, id: string) {
  const before = (await mail.thread(context, { mailbox, message: id })).messages.find(item => item.id === id)!;
  assert.equal(before.starred, false);
  for (const starred of [true, true, false]) {
    assert.deepEqual(await mail.star(context, { mailbox, message: id, starred }), { mailbox, message: id, starred });
    const read = (await mail.thread(context, { mailbox, message: id })).messages.find(item => item.id === id)!;
    assert.deepEqual([read.starred, read.unread, read.labels], [starred, before.unread, before.labels]);
    assert.equal((await mail.search(context, { mailbox, folder: "inbox" })).messages.find(item => item.id === id)?.starred, starred);
  }
}

test("Gmail watches list inbox IDs and read only new messages once", async t => {
  const stand = await launch(t);
  const { mail, accounts, published } = setUp(stand);
  t.after(() => mail.stopWatching());
  const actor = as("ada"), mailbox = "ada@gmail.test";
  await accounts.finish(actor, await signIn((await accounts.connect(actor, { provider: "gmail" })).authorizationUrl));
  const deliver = (subject: string, removeAfterList = false) => control(stand, "deliver", { provider: "gmail", to: mailbox, from: "other@example.test", subject, text: subject, removeAfterList });
  const stats = async () => (await (await fetch(stand.http + "/control/stats")).json()) as { gmailLists: number; gmailMessageReads: number };
  await deliver("Already in the inbox");
  await mail.watch(actor, { mailbox });
  const initial = await stats();
  await mail.watch(actor, { mailbox });
  const idle = await stats();
  assert.equal(idle.gmailLists, initial.gmailLists + 1);
  assert.equal(idle.gmailMessageReads, initial.gmailMessageReads);
  assert.equal(published.some(event => event.type === "mail.message.arrived"), false);
  await deliver("Gone before the individual read", true);
  await deliver("New arrival");
  await mail.watch(actor, { mailbox });
  await mail.watch(actor, { mailbox });
  const arrivals = published.filter(event => event.type === "mail.message.arrived");
  assert.equal(arrivals.length, 1);
  assert.equal((await stats()).gmailMessageReads, idle.gmailMessageReads + 2);
  const [latest] = (await mail.search(actor, { mailbox, subject: "New arrival" })).messages;
  assert.deepEqual(arrivals[0].data.messages, [latest.id]);
});

test("Gmail list IDs download named inline text and unnamed binary parts, omitting embedded images", async t => {
  const stand = await launch(t);
  const { mail, accounts } = setUp(stand);
  const actor = as("ada"), mailbox = "ada@gmail.test";
  await accounts.finish(actor, await signIn((await accounts.connect(actor, { provider: "gmail" })).authorizationUrl));
  const raw = ["From: alice@example.test", "To: " + mailbox, "Subject: MIME parts", 'Content-Type: multipart/mixed; boundary="parts"', "",
    "--parts", "Content-Type: text/plain", "", "The report.",
    "--parts", "Content-Type: text/csv", 'Content-Disposition: inline; filename="totals.csv"', "", "total,21",
    "--parts", "Content-Type: application/pdf", "", "%PDF-1.4",
    "--parts", "Content-Type: image/png", 'Content-Disposition: inline; filename="signature.png"', "Content-ID: <signature>", "", "image",
    "--parts--", ""].join("\r\n");
  await control(stand, "deliver", { provider: "gmail", to: mailbox, raw: Buffer.from(raw).toString("base64") });
  const [message] = (await mail.search(actor, { mailbox })).messages;
  const files = message.attachments!;
  assert.deepEqual(files.map(file => file.name), ["totals.csv", "attachment"]);
  for (const [index, file] of files.entries()) {
    const answer = await mail.attachment(actor, { mailbox, message: message.id, attachment: file.blobId });
    assert.equal(Buffer.from(answer.content, "base64").toString(), ["total,21", "%PDF-1.4"][index]);
  }
});

test("IMAP keeps drafts and their files in the provider and counts its folders", async t => {
  const stand = await launch(t);
  const { mail, accounts } = setUp(stand);
  const grace = as("grace");
  await accounts.addImap(grace, { address: GRACE, password: PASSWORD, ...imapServer(stand) });
  const saved = await mail.draftSave(grace, { mailbox: GRACE, subject: "First", text: "Review", bcc: ["blind@example.com"], attachments: [{ name: "note.txt", type: "text/plain", content: Buffer.from("kept").toString("base64") }] });
  const next = await mail.draftSave(grace, { mailbox: GRACE, draft: saved.draft.id, subject: "Second", text: "Edited", bcc: saved.draft.bcc });
  const read = await mail.draftGet(grace, { mailbox: GRACE, draft: next.draft.id });
  assert.deepEqual(read.draft.bcc, ["blind@example.com"]);
  assert.equal(read.draft.attachments[0].name, "note.txt");
  assert.equal((await mail.search(grace, { mailbox: GRACE, folder: "drafts" })).total, 1);
  assert.equal((await mail.folders(grace, { mailbox: GRACE })).folders.find(f => f.folder === "drafts")?.total, 1);
  await assert.rejects(mail.draftGet(grace, { mailbox: GRACE, draft: saved.draft.id }), { code: "not_found" });
  await control(stand, "deliver", { provider: "imap", to: GRACE, from: "other@example.com", subject: "Keep inbox", text: "Safe" });
  const [inbox] = (await mail.search(grace, { mailbox: GRACE, folder: "inbox" })).messages;
  await assert.rejects(mail.draftDiscard(grace, { mailbox: GRACE, draft: inbox.id }), { code: "not_found" });
  await mail.move(grace, { mailbox: GRACE, messages: [inbox.id], to: "archive" });
  assert.equal((await mail.search(grace, { mailbox: GRACE, folder: "inbox" })).total, 0);
  const [archived] = (await mail.search(grace, { mailbox: GRACE, folder: "all", subject: "Keep inbox" })).messages;
  await mail.move(grace, { mailbox: GRACE, messages: [archived.id], to: "trash" });
  assert.equal((await mail.search(grace, { mailbox: GRACE, folder: "all", subject: "Keep inbox" })).total, 0);
  const [trashed] = (await mail.search(grace, { mailbox: GRACE, folder: "trash" })).messages;
  await mail.move(grace, { mailbox: GRACE, messages: [trashed.id], to: "inbox" });
  assert.equal((await mail.search(grace, { mailbox: GRACE, folder: "inbox" })).messages[0]?.subject, "Keep inbox");
  await mail.draftDiscard(grace, { mailbox: GRACE, draft: next.draft.id });
  assert.equal((await mail.search(grace, { mailbox: GRACE, folder: "drafts" })).total, 0);
});

test("an existing IMAP binding polls until its server features have been discovered", async t => {
  const stand = await launch(t);
  const { mail, accounts, repository } = setUp(stand);
  const grace = as("grace");
  const connect = () => accounts.addImap(grace, { address: GRACE, password: PASSWORD, ...imapServer(stand) });
  await connect();
  const [old] = await repository.bindings("default", grace.actor.id);
  assert.ok(old.server);
  const { features: _unprobed, ...server } = old.server;
  await repository.putBinding({ ...old, server });
  const abilities = (await mail.mailboxes(grace))[0].abilities!;
  for (const name of ["push", "drafts", "archive", "trash"]) {
    assert.equal(abilities.find(a => a.ability === name)?.available, false);
    assert.match(abilities.find(a => a.ability === name)?.reason ?? "", /Add another mailbox/);
  }
  assert.equal(abilities.find(a => a.ability === "counts")?.available, true);
  await assert.rejects(mail.draftSave(grace, { mailbox: GRACE, subject: "Before discovery" }), /Add another mailbox/);
  t.after(() => mail.stopWatching());
  await mail.watch(grace, { mailbox: GRACE });
  const probe = await control(stand, "imap-idle", { enabled: false });
  assert.equal(((await probe.json()) as { listening: number }).listening, 0);
  await connect();
  const discovered = (await mail.mailboxes(grace))[0].abilities!;
  assert.equal(discovered.find(a => a.ability === "push")?.available, false);
  assert.equal(discovered.find(a => a.ability === "drafts")?.available, true);
});

for (const push of [true, false]) test(`IMAP publishes incoming mail with ${push ? "IDLE" : "polling when IDLE is unavailable"}`, async t => {
  const stand = await launch(t);
  await control(stand, "imap-idle", { enabled: push });
  const { mail, accounts, published } = setUp(stand, {}, {}, undefined, push ? 60_000 : 75);
  t.after(() => mail.stopWatching());
  const grace = as("grace");
  await accounts.addImap(grace, { address: GRACE, password: PASSWORD, ...imapServer(stand) });
  assert.equal((await mail.mailboxes(grace))[0].abilities!.find(a => a.ability === "push")?.available, push);
  await mail.watch(grace, { mailbox: GRACE });
  if (push) await t.waitFor(async () => assert.equal(((await (await control(stand, "imap-idle", { enabled: true })).json()) as { listening: number }).listening, 1));
  await control(stand, "deliver", { provider: "imap", to: GRACE, from: "other@example.com", subject: "Watched", text: "Arrived" });
  await t.waitFor(() => assert.equal(published.filter(e => e.type === "mail.message.arrived").length, 1), { timeout: 3000 });
});

test("MAT-08: a mailbox by IMAP and SMTP on an allowed server, read and sent from; a wrong password and a server not allowed are refused, and the password is in no answer", async (t) => {
  const stand = await launch(t);
  const { mail, accounts, repository, secrets, audit, published } = setUp(stand);
  const grace = as("grace");
  await control(stand, "deliver", { provider: "imap", to: GRACE, from: "carol@example.com", subject: "Quarterly plan", text: "The plan for the quarter is attached.", file: { parameters: "filename*0*=UTF-8''%E5%8F%91; filename*1*=%E7%A5%A8.txt", content: "Q1: ship" } });
  await control(stand, "deliver", { provider: "imap", to: GRACE, from: "dave@example.com", subject: "Lunch", text: "Friday?" });

  // A server the organization does not allow is refused before anything is tried.
  await assert.rejects(accounts.addImap(grace, { address: GRACE, password: PASSWORD, imap: { host: "imap.elsewhere.test", port: 993, security: "tls" }, smtp: { host: "127.0.0.1", port: stand.smtp, security: "none" } }),
    (error: WorkspaceError) => error.code === "forbidden" && /does not allow the IMAP server imap\.elsewhere\.test/.test(error.message));
  // A wrong password says so, and nothing is kept.
  await assert.rejects(accounts.addImap(grace, { address: GRACE, password: "wrong-password", ...imapServer(stand) }),
    (error: WorkspaceError) => error.code === "invalid_input" && /refused the user name or the password/.test(error.message) && !error.message.includes("wrong-password"));
  assert.deepEqual(await repository.bindings("default", "grace"), []);
  assert.equal(secrets.values.size, 0);

  const { account } = await accounts.addImap(grace, { address: GRACE, name: "Grace (IMAP)", password: PASSWORD, ...imapServer(stand) });
  assert.equal(account.state, "active");
  assert.ok(!JSON.stringify(account).includes(PASSWORD));
  const [mailbox] = await mail.mailboxes(grace);
  assert.equal(mailbox.address, GRACE);
  assert.equal(mailbox.provider, "imap");
  assert.deepEqual(mailbox.abilities?.find((entry) => entry.ability === "deliveryStatus"), { ability: "deliveryStatus", available: false, reason: "SMTP says only that the server took a message, not what became of it." });
  assert.equal(mailbox.conditions?.find((entry) => entry.condition === "hasAttachment")?.available, false);

  const inbox = await mail.search(grace, { mailbox: GRACE, folder: "inbox" });
  assert.deepEqual(inbox.messages.map((message) => message.subject), ["Lunch", "Quarterly plan"]);
  await checkStar(mail, grace, GRACE, inbox.messages[1].id);
  const stale = Buffer.from("INBOX\nexpired\n1").toString("base64url");
  await assert.rejects(mail.star(grace, { mailbox: GRACE, message: stale, starred: true }), { code: "not_found" });
  assert.equal(inbox.messages[1].hasAttachment, true);
  assert.equal(inbox.messages[1].unread, true);
  // G7: its own Date with the sender's offset, apart from when the server took it in.
  assert.equal(inbox.messages[1].sent?.offset, "+00:00");
  assert.equal(typeof inbox.messages[1].sent?.at, "number");
  const found = await mail.search(grace, { mailbox: GRACE, from: "carol", subject: "plan" });
  assert.deepEqual(found.messages.map((message) => message.subject), ["Quarterly plan"]);
  await assert.rejects(mail.search(grace, { mailbox: GRACE, hasAttachment: true }), (error: WorkspaceError) => error.code === "unsupported" && /IMAP's SEARCH has no condition on attachments/.test(error.message));

  const thread = await mail.thread(grace, { mailbox: GRACE, message: inbox.messages[1].id });
  assert.equal(thread.messages[0].text, "The plan for the quarter is attached.");
  const listedFile = inbox.messages[1].attachments![0];
  assert.equal(listedFile.name, "发票.txt");
  assert.equal(thread.messages[0].attachments[0].name, listedFile.name);
  assert.equal(listedFile.blobId, thread.messages[0].attachments[0].blobId);
  const file = await mail.attachment(grace, { mailbox: GRACE, message: inbox.messages[1].id, attachment: listedFile.blobId });
  assert.equal(Buffer.from(file.content, "base64").toString(), "Q1: ship");
  await mail.mark(grace, { mailbox: GRACE, messages: [inbox.messages[1].id], seen: true });
  assert.equal((await mail.search(grace, { mailbox: GRACE, subject: "plan" })).messages[0].unread, false);

  // Sent by SMTP: each recipient as the server took them, and a copy kept in the sent folder.
  const sent = await mail.reply(grace, { mailbox: GRACE, message: inbox.messages[1].id, send: "imap-send-1", text: "Thanks!", cc: ["nobody@refused.test"] });
  assert.equal(sent.state, "partial");
  assert.deepEqual(sent.recipients.map((recipient) => [recipient.address, recipient.state]), [["carol@example.com", "accepted"], ["nobody@refused.test", "refused"]]);
  assert.match(sent.recipients[1].reply ?? "", /^550/);
  const sentFolder = await mail.search(grace, { mailbox: GRACE, folder: "sent" });
  assert.deepEqual(sentFolder.messages.map((message) => message.subject), ["Re: Quarterly plan"]);
  await assert.rejects(mail.reply(grace, { mailbox: GRACE, message: inbox.messages[1].id, send: "guarded-imap-reply", text: "Another reply", ifUnanswered: true }),
    (error: WorkspaceError) => error.code === "unsupported");
  assert.equal((await mail.search(grace, { mailbox: GRACE, folder: "sent" })).total, 1);
  // The same send again answers the first outcome and sends nothing.
  assert.deepEqual(await mail.reply(grace, { mailbox: GRACE, message: inbox.messages[1].id, send: "imap-send-1", text: "Thanks!", cc: ["nobody@refused.test"] }), sent);
  assert.equal((await mail.search(grace, { mailbox: GRACE, folder: "sent" })).messages.length, 1);

  // No answer, event or audit record holds the password.
  for (const kept of [JSON.stringify(published), JSON.stringify(await audit.list({ workspace: "default" } as never).catch(() => [])), JSON.stringify(await accounts.list(grace)), JSON.stringify(await repository.bindings("default"))]) {
    assert.ok(!kept.includes(PASSWORD), kept);
  }
  assert.deepEqual(published.filter((event) => event.type === "mail.account.changed").map((event) => event.data.state), ["connected"]);

  // A password the server no longer takes makes the mailbox wait to be reconnected, and says so.
  const [binding] = await repository.bindings("default", "grace");
  await secrets.write(JSON.stringify({ password: "changed-since" }), binding.secret);
  await assert.rejects(mail.search(grace, { mailbox: GRACE }), (error: WorkspaceError) => error.code === "precondition_failed" && /Reconnect grace@imap\.test/.test(error.message));
  assert.equal((await mail.mailboxes(grace))[0].state, "reconnect");
  await accounts.addImap(grace, { address: GRACE, password: PASSWORD, ...imapServer(stand) });
  assert.equal((await mail.mailboxes(grace))[0].state, "active");
  // Removed, the credential is forgotten.
  await accounts.remove(grace, { address: GRACE });
  assert.equal(secrets.values.size, 0);
  assert.deepEqual(await mail.mailboxes(grace), []);
});

test("MAT-06: a Gmail mailbox bound through the organization's application, read and sent from; revoked at Google it says reconnect", async (t) => {
  const stand = await launch(t);
  const { mail, accounts, published } = setUp(stand);
  const ada = as("ada");
  // Without the organization's application, Gmail is offered disabled with why.
  const without = setUp(stand, { "mail.google.clientId": "" });
  assert.match((await without.accounts.options("default")).find((option) => option.provider === "gmail")?.reason ?? "", /has not set its application at Google/);
  await assert.rejects(without.accounts.connect(ada, { provider: "gmail" }), (error: WorkspaceError) => error.code === "not_configured");

  const started = await accounts.connect(ada, { provider: "gmail" });
  const address = new URL(started.authorizationUrl);
  assert.equal(address.searchParams.get("redirect_uri"), "http://127.0.0.1:4382/workspace-api/mail/oauth/callback");
  assert.equal(address.searchParams.get("code_challenge_method"), "S256");
  assert.equal(address.searchParams.get("scope"), "https://www.googleapis.com/auth/gmail.modify");
  const back = await signIn(started.authorizationUrl);
  // Someone else cannot finish it, and a finished sign-in cannot be finished again.
  await assert.rejects(accounts.finish(as("grace"), back), (error: WorkspaceError) => error.code === "not_found");
  const again = await signIn((await accounts.connect(ada, { provider: "gmail" })).authorizationUrl);
  const { account } = await accounts.finish(ada, again);
  await assert.rejects(accounts.finish(ada, again), (error: WorkspaceError) => error.code === "not_found");
  assert.equal(account.address, "ada@gmail.test");
  assert.equal(account.provider, "gmail");

  const [mailbox] = await mail.mailboxes(ada);
  assert.equal(mailbox.address, "ada@gmail.test");
  assert.equal(mailbox.abilities?.find((entry) => entry.ability === "deliveryStatus")?.available, false);
  assert.equal(mailbox.conditions?.find((entry) => entry.condition === "body")?.available, false);

  await control(stand, "deliver", { provider: "gmail", to: "ada@gmail.test", from: "carol@example.com", subject: "Welcome to Gmail", text: "Hello Ada", file: { name: "notes.txt", content: "notes" } });
  const inbox = await mail.search(ada, { mailbox: "ada@gmail.test", folder: "inbox" });
  assert.deepEqual(inbox.messages.map((message) => [message.subject, message.from, message.unread]), [["Welcome to Gmail", "carol@example.com", true]]);
  await checkStar(mail, ada, "ada@gmail.test", inbox.messages[0].id);
  assert.equal((await mail.search(ada, { mailbox: "ada@gmail.test", from: "carol", hasAttachment: true })).messages.length, 1);
  const thread = await mail.thread(ada, { mailbox: "ada@gmail.test", message: inbox.messages[0].id });
  assert.equal(thread.messages[0].text, "Hello Ada");
  assert.equal(thread.messages[0].sent?.offset, "+00:00", "G7: Gmail's raw message keeps its Date header's offset");
  assert.equal(thread.messages[0].attachments[0].name, "notes.txt");
  await mail.mark(ada, { mailbox: "ada@gmail.test", messages: [inbox.messages[0].id], seen: true });
  const sent = await mail.reply(ada, { mailbox: "ada@gmail.test", message: inbox.messages[0].id, send: "gmail-1", text: "Hi Carol", bcc: ["boss@gmail.test"] });
  assert.equal(sent.state, "submitted");
  const conversation = await mail.thread(ada, { mailbox: "ada@gmail.test", message: inbox.messages[0].id });
  assert.deepEqual(conversation.messages.map((message) => message.subject), ["Welcome to Gmail", "Re: Welcome to Gmail"]);
  const boss = await (await fetch(`${stand.http}/control/mailbox?provider=gmail&address=boss@gmail.test`)).json() as { bcc?: string }[];
  assert.equal(boss.length, 1);
  assert.equal(boss[0].bcc, undefined, "Gmail took the Bcc off what it delivered");

  // Revoked at Google: the next call finds the grant gone and the mailbox says reconnect.
  await control(stand, "revoke", { provider: "gmail", address: "ada@gmail.test" });
  await assert.rejects(mail.search(ada, { mailbox: "ada@gmail.test" }), (error: WorkspaceError) => error.code === "precondition_failed" && /Reconnect ada@gmail\.test/.test(error.message));
  assert.equal((await mail.mailboxes(ada))[0].state, "reconnect");
  assert.deepEqual(published.filter((event) => event.type === "mail.account.changed").map((event) => event.data.state), ["connected", "reconnect"]);
  // Signing in again reconnects it.
  await accounts.finish(ada, await signIn((await accounts.connect(ada, { provider: "gmail" })).authorizationUrl));
  assert.equal((await mail.mailboxes(ada))[0].state, "active");
  assert.equal((await mail.search(ada, { mailbox: "ada@gmail.test" })).messages.length, 1);
  // A mailbox Gmail delegates is opened only through the organization's service account, which is not set here, and says so.
  await assert.rejects(accounts.addShared(ada, { mailbox: "ada@gmail.test", address: "boss@gmail.test" }), (error: WorkspaceError) => error.code === "not_configured" && /service account/.test(error.message));
});

test("MAT-07: a Microsoft 365 mailbox and a shared mailbox it gives, sent as where Microsoft allows and refused where it does not", async (t) => {
  const stand = await launch(t);
  const { mail, accounts } = setUp(stand);
  const ada = as("ada");
  const started = await accounts.connect(ada, { provider: "microsoft" });
  assert.match(started.authorizationUrl, /\/microsoft\/contoso\.test\/oauth2\/v2\.0\/authorize\?/);
  assert.match(new URL(started.authorizationUrl).searchParams.get("scope") ?? "", /offline_access .*Mail\.Send\.Shared/);
  const { account } = await accounts.finish(ada, await signIn(started.authorizationUrl));
  assert.equal(account.address, "ada@contoso.test");

  // Shared mailboxes Microsoft 365 gives her open; one it does not is refused as Microsoft's answer.
  // Added in the order of their addresses, which also breaks a tie when both are added within one millisecond.
  await accounts.addShared(ada, { mailbox: "ada@contoso.test", address: "board@contoso.test" });
  await accounts.addShared(ada, { mailbox: "ada@contoso.test", address: "team@contoso.test", name: "Team" });
  await assert.rejects(accounts.addShared(ada, { mailbox: "ada@contoso.test", address: "payroll@contoso.test" }), (error: WorkspaceError) => error.code === "forbidden" && /Microsoft 365 does not let you open/.test(error.message));
  assert.deepEqual((await mail.mailboxes(ada)).map((mailbox) => [mailbox.address, mailbox.kind]), [["ada@contoso.test", "personal"], ["board@contoso.test", "shared"], ["team@contoso.test", "shared"]]);

  await control(stand, "deliver", { provider: "microsoft", to: "team@contoso.test", from: "customer@example.com", subject: "Order 42", text: "Where is my order?" });
  const inbox = await mail.search(ada, { mailbox: "team@contoso.test" });
  assert.deepEqual(inbox.messages.map((message) => message.subject), ["Order 42"]);
  await checkStar(mail, ada, "team@contoso.test", inbox.messages[0].id);
  assert.equal((await mail.search(ada, { mailbox: "team@contoso.test", text: "order", from: "customer" })).messages.length, 1);
  const thread = await mail.thread(ada, { mailbox: "team@contoso.test", message: inbox.messages[0].id });
  assert.equal(thread.messages[0].text, "Where is my order?");
  assert.equal(thread.historyComplete, true);
  const paged = microsoftProvider(accounts.credentials, { fetch: async (url, options) => {
    const response = await fetch(url, options);
    if (!new URL(String(url)).searchParams.get("$filter")?.startsWith("conversationId eq ")) return response;
    const page = await response.json() as { value: unknown[] };
    return Response.json({ ...page, "@odata.nextLink": "https://graph.example.test/messages?page=2" });
  } });
  assert.equal((await paged.thread("default", { address: "team@contoso.test", via: "ada@contoso.test", owner: "ada" }, inbox.messages[0].id))?.historyComplete, false);
  // G7: Graph's sent date is an instant only, as Microsoft 365 declares (GLB-054).
  assert.deepEqual([typeof thread.messages[0].sent?.at, thread.messages[0].sent?.offset], ["number", undefined]);
  assert.deepEqual((await mail.mailboxes(ada)).find((entry) => entry.address === "team@contoso.test")?.regional, { sentDate: "instant", receivedDate: true, contentLanguage: false, storage: "provider" });

  // Sent as team@, where she has the right: it is in team@'s sent items.
  const sent = await mail.send(ada, { mailbox: "team@contoso.test", send: "ms-1", to: ["customer@contoso.test"], subject: "Your order", text: "On its way.", attachments: [{ name: "label.txt", content: Buffer.from("label").toString("base64") }] });
  assert.equal(sent.state, "submitted");
  const team = await (await fetch(`${stand.http}/control/mailbox?provider=microsoft&address=team@contoso.test`)).json() as { folder: string; subject: string }[];
  assert.deepEqual(team.filter((message) => message.folder === "sentitems").map((message) => message.subject), ["Your order"]);
  // Tried again after a timeout, the first is found by its send id and not sent again.
  const provider = microsoftProvider(accounts.credentials);
  const retried = await provider.send("default", { address: "team@contoso.test", via: "ada@contoso.test", owner: "ada" }, { send: "ms-1", messageId: "x@y", from: "team@contoso.test", to: ["customer@contoso.test"], subject: "Your order", text: "On its way." }, { retry: true });
  assert.equal(retried.found, true);

  // Sent as board@, where she may only read: Microsoft refuses, and no draft stays behind.
  await assert.rejects(mail.send(ada, { mailbox: "board@contoso.test", to: ["someone@contoso.test"], subject: "Minutes", text: "Attached." }),
    (error: WorkspaceError) => error.code === "forbidden" && /does not let you send as board@contoso\.test/.test(error.message));
  const board = await (await fetch(`${stand.http}/control/mailbox?provider=microsoft&address=board@contoso.test`)).json() as unknown[];
  assert.deepEqual(board, []);

  // Removing her own mailbox removes the shared ones opened through it.
  await accounts.remove(ada, { address: "ada@contoso.test" });
  assert.deepEqual(await mail.mailboxes(ada), []);
});

test("E2: Gmail keeps drafts, labels, archive and the Trash, and counts its folders and labels; IMAP distinguishes Gmail labels from folders", async (t) => {
  const stand = await launch(t);
  const { mail, accounts } = setUp(stand);
  const ada = as("ada");
  const GMAIL = "ada@gmail.test";
  await accounts.finish(ada, await signIn((await accounts.connect(ada, { provider: "gmail" })).authorizationUrl));
  const receivedAt = Date.UTC(2026, 0, 5, 12);
  await control(stand, "deliver", { provider: "gmail", to: GMAIL, receivedAt, from: "carol@example.com", subject: "Budget", text: "Numbers inside." });
  await control(stand, "deliver", { provider: "gmail", to: GMAIL, receivedAt, from: "dave@example.com", subject: "Lunch", text: "Friday?" });
  const { messages } = await mail.search(ada, { mailbox: GMAIL });
  assert.deepEqual(messages.map(message => message.receivedAt), [receivedAt, receivedAt]);
  const budget = messages.find(message => message.subject === "Budget");
  const lunch = messages.find(message => message.subject === "Lunch");
  assert.ok(budget && lunch && budget.id !== lunch.id, "both delivered messages have their own id");
  assert.deepEqual((await mail.folders(ada, { mailbox: GMAIL })).folders.find((entry) => entry.folder === "inbox"), { folder: "inbox", total: 2, unread: 2 });

  // Labels are Gmail's own: made, put on, found by, renamed and deleted with their messages kept.
  const label = (await mail.labelCreate(ada, { mailbox: GMAIL, name: "Finance" })).label;
  await assert.rejects(mail.labelCreate(ada, { mailbox: GMAIL, name: "finance" }), (error: WorkspaceError) => error.code === "conflict");
  await mail.label(ada, { mailbox: GMAIL, messages: [budget.id], add: [label.id] });
  const found = await mail.search(ada, { mailbox: GMAIL, label: label.id });
  assert.deepEqual(found.messages.map((message) => [message.subject, message.labels]), [["Budget", [label.id]]]);
  assert.equal((await mail.labelRename(ada, { mailbox: GMAIL, label: label.id, name: "Money" })).label.name, "Money");
  assert.deepEqual((await mail.folders(ada, { mailbox: GMAIL })).labels.map((entry) => [entry.name, entry.total]), [["Money", 1]]);

  // Archive leaves All Mail; Delete is Gmail's Trash, which Move to Inbox undoes.
  await mail.move(ada, { mailbox: GMAIL, messages: [budget.id], to: "archive" });
  assert.deepEqual((await mail.search(ada, { mailbox: GMAIL })).messages.map((message) => message.subject), ["Lunch"]);
  assert.ok((await mail.search(ada, { mailbox: GMAIL, folder: "all" })).messages.some((message) => message.id === budget.id));
  await mail.move(ada, { mailbox: GMAIL, messages: [lunch.id], to: "trash" });
  assert.deepEqual((await mail.search(ada, { mailbox: GMAIL, folder: "trash" })).messages.map((message) => message.id), [lunch.id]);
  assert.ok(!(await mail.search(ada, { mailbox: GMAIL, folder: "all" })).messages.some((message) => message.id === lunch.id));
  await mail.move(ada, { mailbox: GMAIL, messages: [lunch.id, budget.id], to: "inbox" });
  assert.equal((await mail.search(ada, { mailbox: GMAIL })).total, 2);
  await mail.labelDelete(ada, { mailbox: GMAIL, label: label.id });
  assert.equal((await mail.search(ada, { mailbox: GMAIL, folder: "all" })).total, 2);

  // A draft at Gmail: saved, saved again in its place with its file, reopened and sent once, then gone.
  const first = await mail.draftSave(ada, { mailbox: GMAIL, to: ["carol@example.com"], subject: "Draft", text: "One", messages: [budget.id], attachments: [{ name: "a.txt", type: "text/plain", content: Buffer.from("A").toString("base64") }] });
  const second = await mail.draftSave(ada, { mailbox: GMAIL, draft: first.draft.id, to: ["carol@example.com"], subject: "Draft", text: "One and two" });
  assert.deepEqual((await mail.search(ada, { mailbox: GMAIL, folder: "drafts" })).messages.map((message) => message.id), [second.draft.id]);
  const opened = (await mail.draftGet(ada, { mailbox: GMAIL, draft: second.draft.id })).draft;
  assert.deepEqual([opened.text, opened.attachments.map((file) => file.name)], ["One and two", ["a.txt", "Budget.eml"]]);
  const original = await mail.original(ada, { mailbox: GMAIL, message: budget.id });
  const attached = await mail.attachment(ada, { mailbox: GMAIL, message: opened.id, attachment: opened.attachments[1].blobId });
  assert.equal(attached.content, original.content);
  const sent = await mail.draftSend(ada, { mailbox: GMAIL, draft: second.draft.id, send: "gmail-draft-1" });
  assert.equal(sent.state, "submitted");
  assert.equal((await mail.search(ada, { mailbox: GMAIL, folder: "drafts" })).total, 0);
  assert.deepEqual((await mail.search(ada, { mailbox: GMAIL, folder: "sent" })).messages.map((message) => message.subject), ["Draft"]);
  const scrap = await mail.draftSave(ada, { mailbox: GMAIL, subject: "Scrap" });
  await mail.draftDiscard(ada, { mailbox: GMAIL, draft: scrap.draft.id });
  assert.equal((await mail.search(ada, { mailbox: GMAIL, folder: "drafts" })).total, 0);

  // IMAP folders cannot be used as Gmail labels.
  const grace = as("grace");
  await accounts.addImap(grace, { address: GRACE, password: PASSWORD, ...imapServer(stand) });
  const imapBox = (await mail.mailboxes(grace)).find((mailbox) => mailbox.address === GRACE)!;
  assert.match(imapBox.abilities!.find((entry) => entry.ability === "labels")!.reason!, /one folder at a time/);
  await assert.rejects(mail.labelCreate(grace, { mailbox: GRACE, name: "Work" }), (error: WorkspaceError) => error.code === "unsupported" && /one folder at a time/.test(error.message));
  await assert.rejects(mail.search(grace, { mailbox: GRACE, label: "x" }), (error: WorkspaceError) => error.code === "unsupported");
  assert.equal(imapBox.abilities!.find(entry => entry.ability === "drafts")?.available, true);
});

test("E2: Microsoft 365 counts its folders, archives, deletes and restores, and keeps drafts; it has no labels here", async (t) => {
  const stand = await launch(t);
  const { mail, accounts } = setUp(stand);
  const ada = as("ada");
  const OUTLOOK = "ada@contoso.test";
  await accounts.finish(ada, await signIn((await accounts.connect(ada, { provider: "microsoft" })).authorizationUrl));
  await control(stand, "deliver", { provider: "microsoft", to: OUTLOOK, from: "carol@example.com", subject: "Report", text: "Please review.", attachments: [
    { "@odata.type": "#microsoft.graph.fileAttachment", id: "notes", name: "notes.txt", contentType: "text/plain", size: 1, contentBytes: "Qg==" },
    { "@odata.type": "#microsoft.graph.itemAttachment", id: "invite", name: "Calendar invitation" },
    { "@odata.type": "#microsoft.graph.referenceAttachment", id: "link", name: "Remote attachment" },
  ] });
  const [report] = (await mail.search(ada, { mailbox: OUTLOOK })).messages;
  assert.deepEqual(report.attachments?.map(file => file.name), ["notes.txt"]);
  assert.deepEqual((await mail.folders(ada, { mailbox: OUTLOOK })).folders.find((entry) => entry.folder === "inbox"), { folder: "inbox", total: 1, unread: 1 });

  await mail.move(ada, { mailbox: OUTLOOK, messages: [report.id], to: "trash" });
  assert.equal((await mail.search(ada, { mailbox: OUTLOOK })).total, 0);
  assert.equal((await mail.folders(ada, { mailbox: OUTLOOK })).folders.find((entry) => entry.folder === "trash")?.total, 1);
  await mail.move(ada, { mailbox: OUTLOOK, messages: [report.id], to: "inbox" });
  assert.equal((await mail.search(ada, { mailbox: OUTLOOK })).total, 1);
  await mail.move(ada, { mailbox: OUTLOOK, messages: [report.id], to: "archive" });
  assert.equal((await mail.search(ada, { mailbox: OUTLOOK })).total, 0);

  await assert.rejects(mail.labelCreate(ada, { mailbox: OUTLOOK, name: "Work" }), (error: WorkspaceError) => error.code === "unsupported" && /categories/.test(error.message));

  const draft = await mail.draftSave(ada, { mailbox: OUTLOOK, to: ["carol@example.com"], subject: "Answer", text: "Soon", attachments: [{ name: "b.txt", type: "text/plain", content: Buffer.from("B").toString("base64") }] });
  const again = await mail.draftSave(ada, { mailbox: OUTLOOK, draft: draft.draft.id, to: ["carol@example.com"], subject: "Answer", text: "Now" });
  const draftRows = (await mail.search(ada, { mailbox: OUTLOOK, folder: "drafts" })).messages;
  assert.deepEqual(draftRows.map(message => message.id), [again.draft.id]);
  const listedAttachment = draftRows[0].attachments![0];
  assert.equal(listedAttachment.name, "b.txt");
  const downloaded = await mail.attachment(ada, { mailbox: OUTLOOK, message: again.draft.id, attachment: listedAttachment.blobId });
  assert.equal(Buffer.from(downloaded.content, "base64").toString(), "B");
  assert.deepEqual(again.draft.attachments.map((file) => file.name), ["b.txt"]);
  await mail.draftSend(ada, { mailbox: OUTLOOK, draft: again.draft.id, send: "outlook-draft-1" });
  assert.equal((await mail.search(ada, { mailbox: OUTLOOK, folder: "drafts" })).total, 0);
  assert.deepEqual((await mail.search(ada, { mailbox: OUTLOOK, folder: "sent" })).messages.map((message) => message.subject), ["Answer"]);
});

// --- E3's second part: OAuth for IMAP, Gmail's delegated mailboxes, Microsoft 365's shared mailboxes found -----------

const imapOAuth = (stand: { http: string }) => ({
  "mail.imap.oauth.authorizeEndpoint": `${stand.http}/imap-oauth/authorize`, "mail.imap.oauth.tokenEndpoint": `${stand.http}/imap-oauth/token`,
  "mail.imap.oauth.clientId": "org-app", "mail.imap.oauth.scope": "imap smtp offline_access",
});

test("MAIL-007: a mailbox on an allowed IMAP server connected by OAuth, signed in to by OAUTHBEARER and XOAUTH2; a token for another account and one taken back are refused", async (t) => {
  const stand = await launch(t);
  // Without the organization's application for its IMAP servers, a password is the only way, and the page is told.
  const plain = setUp(stand);
  assert.equal((await plain.accounts.options("default")).find((option) => option.provider === "imap")?.oauth, undefined);
  await assert.rejects(plain.accounts.connectImap(as("grace"), { address: GRACE, ...imapServer(stand) }), (error: WorkspaceError) => error.code === "not_configured" && /client id is not set/.test(error.message));
  // An address that is not HTTPS, other than this machine's, is not an application.
  const insecure = setUp(stand, { ...imapOAuth(stand), "mail.imap.oauth.tokenEndpoint": "http://sso.example.com/token" });
  assert.equal((await insecure.accounts.options("default")).find((option) => option.provider === "imap")?.oauth, undefined);

  const { mail, accounts, secrets, published, repository } = setUp(stand, imapOAuth(stand));
  const grace = as("grace");
  assert.equal((await accounts.options("default")).find((option) => option.provider === "imap")?.oauth, true);
  // A server the organization does not allow is refused before anyone signs in.
  await assert.rejects(accounts.connectImap(grace, { address: GRACE, ...imapServer(stand), imap: { host: "imap.elsewhere.test", port: 993, security: "tls" } }), (error: WorkspaceError) => error.code === "forbidden");

  // The person signs in at the servers' sign-in service, with PKCE and the account to sign in as offered first.
  const started = await accounts.connectImap(grace, { address: GRACE, name: "Grace (OAuth)", ...imapServer(stand) });
  const asked = new URL(started.authorizationUrl);
  assert.equal(`${asked.origin}${asked.pathname}`, `${stand.http}/imap-oauth/authorize`);
  assert.deepEqual([asked.searchParams.get("scope"), asked.searchParams.get("login_hint"), asked.searchParams.get("code_challenge_method")], ["imap smtp offline_access", GRACE, "S256"]);
  const { account } = await accounts.finish(grace, await signIn(started.authorizationUrl));
  assert.deepEqual([account.address, account.provider, account.auth, account.name], [GRACE, "imap", "oauth", "Grace (OAuth)"]);

  // Read by IMAP (OAUTHBEARER) and sent by SMTP (XOAUTH2, the only one it offers), with the sent copy kept.
  await control(stand, "deliver", { provider: "imap", to: GRACE, from: "carol@example.com", subject: "By OAuth", text: "Signed in with a token." });
  assert.deepEqual((await mail.search(grace, { mailbox: GRACE })).messages.map((message) => message.subject), ["By OAuth"]);
  const sent = await mail.send(grace, { mailbox: GRACE, to: ["carol@imap.test"], subject: "Token mail", text: "Sent with XOAUTH2." });
  assert.equal(sent.state, "submitted");
  const kept = await (await fetch(`${stand.http}/control/mailbox?provider=imap&address=${GRACE}`)).json() as { folder: string; subject: string }[];
  assert.deepEqual(kept.filter((message) => message.folder === "Sent").map((message) => message.subject), ["Token mail"]);

  // The token is sealed and in no answer or event.
  const binding = (await repository.bindings("default", "grace"))[0];
  const grant = JSON.parse(secrets.values.get(binding.secret!)!) as { access: string; refresh: string };
  for (const said of [JSON.stringify(await accounts.list(grace)), JSON.stringify(published), JSON.stringify(binding)]) {
    assert.ok(!said.includes(grant.access) && !said.includes(grant.refresh));
  }

  // A sign-in as another account is refused by the servers, and nothing is kept for it.
  await control(stand, "next", { provider: "imap", address: "carol@imap.test" });
  const other = await accounts.connectImap(grace, { address: "grace2@imap.test", user: "grace2@imap.test", ...imapServer(stand) });
  await assert.rejects(accounts.finish(grace, await signIn(other.authorizationUrl)), (error: WorkspaceError) => error.code === "precondition_failed" && /refused the sign-in/.test(error.message));
  assert.deepEqual((await repository.bindings("default", "grace")).map((entry) => entry.address), [GRACE]);

  // Taken back at the sign-in service: the server refuses the token, it cannot be renewed, and the mailbox says reconnect.
  await control(stand, "revoke", { provider: "imap", address: GRACE });
  await assert.rejects(mail.search(grace, { mailbox: GRACE }), (error: WorkspaceError) => error.code === "precondition_failed" && /no longer accepts the sign-in/.test(error.message));
  assert.equal((await mail.mailboxes(grace))[0].state, "reconnect");
  assert.ok(published.some((event) => event.type === "mail.account.changed" && event.data.state === "reconnect" && event.data.address === GRACE));
  // Signing in again brings it back.
  await control(stand, "next", { provider: "imap", address: GRACE });
  const again = await accounts.connectImap(grace, { address: GRACE, ...imapServer(stand) });
  await accounts.finish(grace, await signIn(again.authorizationUrl));
  assert.equal((await mail.mailboxes(grace))[0].state, "active");
  assert.equal((await mail.search(grace, { mailbox: GRACE, subject: "By OAuth" })).messages.length, 1);
});

test("MAIL-025: a Gmail mailbox delegated to the person, opened through the organization's service account only while Google says the delegation is accepted", async (t) => {
  const stand = await launch(t);
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serviceKey = JSON.stringify({ type: "service_account", client_email: "mail@org.iam.gserviceaccount.test", private_key_id: "key-1", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) });
  const secretValues: Record<string, string> = {};
  let clock = Date.now();
  const { mail, accounts, audit, published } = setUp(stand, {}, secretValues, () => clock);
  const ada = as("ada");
  const started = await accounts.connect(ada, { provider: "gmail" });
  await accounts.finish(ada, await signIn(started.authorizationUrl));
  const open = (address: string) => accounts.addShared(ada, { mailbox: "ada@gmail.test", address });

  // Gmail's API opens only the signed-in person's own mailbox: without the organization's service account, none is offered.
  await assert.rejects(open("boss@gmail.test"), (error: WorkspaceError) => error.code === "not_configured" && /service account/.test(error.message));
  // A key Google does not know is refused with Google's answer.
  secretValues["mail.google.serviceAccount"] = serviceKey;
  await assert.rejects(open("boss@gmail.test"), (error: WorkspaceError) => error.code === "forbidden" && /invalid_grant/.test(error.message));
  await control(stand, "service-account", { clientEmail: "mail@org.iam.gserviceaccount.test", publicKey: publicKey.export({ type: "spki", format: "pem" }) });

  // Google says whether the mailbox's owner delegated it to her and she accepted.
  await assert.rejects(open("ceo@gmail.test"), (error: WorkspaceError) => error.code === "forbidden" && /has not accepted yet/.test(error.message));
  await assert.rejects(open("dave@gmail.test"), (error: WorkspaceError) => error.code === "forbidden" && /does not delegate their mailbox to ada@gmail\.test/.test(error.message));
  const { account } = await open("boss@gmail.test");
  assert.deepEqual([account.kind, account.via, account.provider], ["delegated", "ada@gmail.test", "gmail"]);
  const delegated = (await mail.mailboxes(ada)).find((mailbox) => mailbox.address === "boss@gmail.test");
  assert.deepEqual([delegated?.kind, delegated?.rights], ["delegated", { read: true, sendAs: true, manage: false }]);

  // She reads it and sends from it; her own address is the message's Sender, and the audit names her.
  await control(stand, "deliver", { provider: "gmail", to: "boss@gmail.test", from: "client@example.com", subject: "Contract", text: "Please sign." });
  const inbox = await mail.search(ada, { mailbox: "boss@gmail.test" });
  assert.deepEqual(inbox.messages.map((message) => message.subject), ["Contract"]);
  assert.equal((await mail.thread(ada, { mailbox: "boss@gmail.test", message: inbox.messages[0].id })).messages[0].text, "Please sign.");
  assert.equal((await mail.send(ada, { mailbox: "boss@gmail.test", send: "delegated-1", to: ["client@example.com"], subject: "Signed", text: "Done." })).state, "submitted");
  const boss = await (await fetch(`${stand.http}/control/mailbox?provider=gmail&address=boss@gmail.test`)).json() as { labels: string[]; subject: string; from: string; sender?: string }[];
  assert.deepEqual(boss.filter((message) => message.labels.includes("SENT")).map((message) => [message.from, message.sender, message.subject]), [["boss@gmail.test", "ada@gmail.test", "Signed"]]);
  assert.ok((await audit.list({ workspace: "default" } as never)).some((entry) => entry.operation?.onBehalfOf === "boss@gmail.test" && entry.actor.id === "ada"));
  // Gmail's search of it is hers to use; Microsoft's finding of shared mailboxes is not Gmail's.
  await assert.rejects(accounts.findShared(ada, { mailbox: "ada@gmail.test" }), (error: WorkspaceError) => error.code === "unsupported");

  // Taken back in Gmail: within the hour of its token nothing is asked; the next token asks Google, and the mailbox waits with why.
  await control(stand, "delegate", { delegator: "boss@gmail.test", delegate: "ada@gmail.test", status: null });
  clock += 2 * 60 * 60_000;
  await assert.rejects(mail.search(ada, { mailbox: "boss@gmail.test" }), (error: WorkspaceError) => error.code === "precondition_failed" && /does not delegate their mailbox to ada@gmail\.test/.test(error.message));
  assert.equal((await mail.mailboxes(ada)).find((mailbox) => mailbox.address === "boss@gmail.test")?.state, "reconnect");
  assert.ok(published.some((event) => event.type === "mail.account.changed" && event.data.address === "boss@gmail.test" && event.data.kind === "delegated" && event.data.state === "reconnect"));
  // Delegated again and opened again, it works; removing her own Gmail takes it away with it.
  await control(stand, "delegate", { delegator: "boss@gmail.test", delegate: "ada@gmail.test", status: "accepted" });
  await open("boss@gmail.test");
  assert.equal((await mail.search(ada, { mailbox: "boss@gmail.test" })).messages.length, 1);
  await accounts.remove(ada, { address: "ada@gmail.test" });
  assert.deepEqual(await mail.mailboxes(ada), []);
});

test("MAIL-025: the shared mailboxes Microsoft 365 lets a person open are found among those the organization's administrators named, without typing an address", async (t) => {
  const stand = await launch(t);
  const { accounts, mail } = setUp(stand, { "mail.microsoft.sharedMailboxes": ["Team <team@contoso.test>", "board@contoso.test", "payroll@contoso.test", "ada@contoso.test", "not an address"] });
  const ada = as("ada");
  const started = await accounts.connect(ada, { provider: "microsoft" });
  await accounts.finish(ada, await signIn(started.authorizationUrl));

  // Microsoft is asked about each with her own sign-in: payroll@ is not hers, her own is not a shared one.
  const found = await accounts.findShared(ada, { mailbox: "ada@contoso.test" });
  assert.deepEqual(found, { mailbox: "ada@contoso.test", mailboxes: [{ address: "team@contoso.test", name: "Team", opened: false }, { address: "board@contoso.test", opened: false }], asked: 3, named: 3 });
  // Opened from what was found, it takes the name the administrators gave it, and is found as opened.
  assert.equal((await accounts.addShared(ada, { mailbox: "ada@contoso.test", address: "team@contoso.test" })).account.name, "Team");
  assert.deepEqual((await accounts.findShared(ada, { mailbox: "ada@contoso.test" })).mailboxes.map((entry) => [entry.address, entry.opened]), [["team@contoso.test", true], ["board@contoso.test", false]]);
  assert.deepEqual((await mail.mailboxes(ada)).map((mailbox) => mailbox.address), ["ada@contoso.test", "team@contoso.test"]);
  // Not through a mailbox that is not hers.
  await assert.rejects(accounts.findShared(as("grace"), { mailbox: "ada@contoso.test" }), (error: WorkspaceError) => error.code === "forbidden");
  // Her sign-in taken back at Microsoft: finding says reconnect rather than finding nothing.
  await control(stand, "revoke", { provider: "microsoft", address: "ada@contoso.test" });
  await assert.rejects(accounts.findShared(ada, { mailbox: "ada@contoso.test" }), (error: WorkspaceError) => error.code === "precondition_failed" && /Reconnect ada@contoso\.test/.test(error.message));
});

test("an organization sending grant reserves the address against employee connections and discards the rejected credential", async t => {
  const stand = await launch(t);
  const { accounts, repository, secrets } = setUp(stand);
  const grace = as("grace");
  await repository.putBinding({ workspace: grace.workspace, user: "operations", address: GRACE, provider: "stalwart", kind: "organization-sender", senderGrant: "current-grant", state: "active", createdAt: 1 });
  const connect = () => accounts.addImap(grace, { address: GRACE, password: PASSWORD, ...imapServer(stand) });
  await assert.rejects(connect(), { code: "conflict" });
  assert.deepEqual(await repository.bindings(grace.workspace, grace.actor.id), []);
  assert.equal(secrets.values.size, 0);
  await repository.removeBinding(grace.workspace, "operations", GRACE);
  assert.equal((await connect()).account.address, GRACE);
  assert.equal(secrets.values.size, 1);
});

test("BP40: Microsoft Graph rejects cross-origin @odata.nextLink without sending bearer token", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    seenUrls.push(url);
    return new Response(JSON.stringify({
      value: [{ id: "m1", subject: "First", receivedDateTime: "2026-12-05T00:00:00Z", from: { emailAddress: { address: "a@contoso.test" } }, toRecipients: [] }],
      "@odata.nextLink": "https://evil.example/v1.0/me/messages?$skiptoken=leak",
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const creds: import("./accounts.ts").MailCredentials = {
    endpoints: async () => ({
      googleAuthorize: "https://accounts.google.com/o/oauth2/v2/auth",
      googleToken: "https://oauth2.googleapis.com/token",
      googleRevoke: "https://oauth2.googleapis.com/revoke",
      gmail: "https://gmail.googleapis.com",
      microsoftLogin: "https://login.microsoftonline.com",
      graph: "https://graph.microsoft.com",
    }),
    binding: async () => ({ workspace: "default", user: "ada", address: "ada@contoso.test", provider: "microsoft", state: "active", createdAt: 1 }),
    oauth: async () => ({ token: "secret-bearer-token-do-not-leak", renew: async () => "secret-bearer-token-do-not-leak" }),
    imap: async () => { throw new Error("unused"); },
    lapse: async () => new WorkspaceError("precondition_failed", "reconnect"),
  };
  const provider = microsoftProvider(creds, { fetch: fakeFetch });
  await assert.rejects(
    () => provider.search("default", { address: "ada@contoso.test", owner: "ada" }, { folder: "inbox", text: "First", limit: 10 }),
    (error: WorkspaceError) => error.code === "forbidden" && (error.toBody().detail as { reason?: string } | undefined)?.reason === "PROVIDER_ENDPOINT_FORBIDDEN",
  );
  assert.equal(seenUrls.length, 1);
  assert.ok(seenUrls.every((url) => url.startsWith("https://graph.microsoft.com/")));
});
