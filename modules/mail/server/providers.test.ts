import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigValue } from "@open-workspace/core/configuration";
import { WorkspaceError } from "@open-workspace/core/errors";
import { memoryAudit } from "@open-workspace/server-core/audit";
import type { SecretStore } from "@open-workspace/server-core/config/secrets";
import { createAccounts } from "./accounts.ts";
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

function setUp(stand: { http: string }, overrides: Record<string, ConfigValue> = {}) {
  const values: Record<string, ConfigValue> = {
    "mail.imap.servers": ["127.0.0.1"], "mail.google.clientId": "org-app", "mail.microsoft.clientId": "org-app", "mail.microsoft.tenant": "contoso.test",
    "mail.google.authorizeEndpoint": `${stand.http}/google/authorize`, "mail.google.tokenEndpoint": `${stand.http}/google/token`, "mail.google.apiEndpoint": stand.http,
    "mail.microsoft.loginEndpoint": `${stand.http}/microsoft`, "mail.microsoft.graphEndpoint": stand.http, ...overrides,
  };
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined, secret: async (key) => key.endsWith("clientSecret") ? "org-app-secret" : undefined });
  const repository = memoryMail();
  const secrets = memorySecrets();
  const audit = memoryAudit();
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const events = { publish: async (_context: unknown, type: string, data: Record<string, unknown>) => { published.push({ type, data }); } } as never;
  let imap: ReturnType<typeof imapProvider> | undefined;
  let microsoft: ReturnType<typeof microsoftProvider> | undefined;
  const accounts = createAccounts({
    settings, repository, secrets, events, audit, origin: () => "http://127.0.0.1:4382",
    checkImap: (server, password) => imap!.check(server, password), probeShared: (workspace, access) => microsoft!.probe(workspace, access),
  });
  imap = imapProvider(accounts.credentials);
  microsoft = microsoftProvider(accounts.credentials);
  const mail = createMail({
    settings, repository, events, audit, accounts, provider: stalwartProvider(async () => undefined),
    providers: { gmail: gmailProvider(accounts.credentials), microsoft, imap },
  });
  return { mail, accounts, repository, secrets, audit, published };
}

/** Follows the provider's sign-in as the browser would: it sends the person back to the callback with a code. */
async function signIn(url: string) {
  const answer = await fetch(url, { redirect: "manual" });
  const back = new URL(answer.headers.get("location")!);
  assert.equal(back.pathname, "/workspace-api/mail/oauth/callback");
  return { state: back.searchParams.get("state")!, code: back.searchParams.get("code")! };
}
const control = (stand: { http: string }, path: string, body: object) => fetch(`${stand.http}/control/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const imapServer = (stand: { imap: number; smtp: number }) => ({ imap: { host: "127.0.0.1", port: stand.imap, security: "none" as const }, smtp: { host: "127.0.0.1", port: stand.smtp, security: "none" as const } });

test("MAT-08: a mailbox by IMAP and SMTP on an allowed server, read and sent from; a wrong password and a server not allowed are refused, and the password is in no answer", async (t) => {
  const stand = await launch(t);
  const { mail, accounts, repository, secrets, audit, published } = setUp(stand);
  const grace = as("grace");
  await control(stand, "deliver", { provider: "imap", to: GRACE, from: "carol@example.com", subject: "Quarterly plan", text: "The plan for the quarter is attached.", file: { name: "plan.txt", content: "Q1: ship" } });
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
  const file = await mail.attachment(grace, { mailbox: GRACE, message: inbox.messages[1].id, attachment: thread.messages[0].attachments[0].blobId });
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
  // A mailbox Gmail delegates cannot be opened through its API, and says why.
  await assert.rejects(accounts.addShared(ada, { mailbox: "ada@gmail.test", address: "boss@gmail.test" }), (error: WorkspaceError) => error.code === "unsupported");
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
  assert.equal((await mail.search(ada, { mailbox: "team@contoso.test", text: "order", from: "customer" })).messages.length, 1);
  const thread = await mail.thread(ada, { mailbox: "team@contoso.test", message: inbox.messages[0].id });
  assert.equal(thread.messages[0].text, "Where is my order?");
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

test("E2: Gmail keeps drafts, labels, archive and the Trash, and counts its folders and labels; IMAP says what it does not do", async (t) => {
  const stand = await launch(t);
  const { mail, accounts } = setUp(stand);
  const ada = as("ada");
  const GMAIL = "ada@gmail.test";
  await accounts.finish(ada, await signIn((await accounts.connect(ada, { provider: "gmail" })).authorizationUrl));
  await control(stand, "deliver", { provider: "gmail", to: GMAIL, from: "carol@example.com", subject: "Budget", text: "Numbers inside." });
  await control(stand, "deliver", { provider: "gmail", to: GMAIL, from: "dave@example.com", subject: "Lunch", text: "Friday?" });
  const [lunch, budget] = (await mail.search(ada, { mailbox: GMAIL })).messages;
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
  const first = await mail.draftSave(ada, { mailbox: GMAIL, to: ["carol@example.com"], subject: "Draft", text: "One", attachments: [{ name: "a.txt", type: "text/plain", content: Buffer.from("A").toString("base64") }] });
  const second = await mail.draftSave(ada, { mailbox: GMAIL, draft: first.draft.id, to: ["carol@example.com"], subject: "Draft", text: "One and two" });
  assert.deepEqual((await mail.search(ada, { mailbox: GMAIL, folder: "drafts" })).messages.map((message) => message.id), [second.draft.id]);
  const opened = (await mail.draftGet(ada, { mailbox: GMAIL, draft: second.draft.id })).draft;
  assert.deepEqual([opened.text, opened.attachments.map((file) => file.name)], ["One and two", ["a.txt"]]);
  const sent = await mail.draftSend(ada, { mailbox: GMAIL, draft: second.draft.id, send: "gmail-draft-1" });
  assert.equal(sent.state, "submitted");
  assert.equal((await mail.search(ada, { mailbox: GMAIL, folder: "drafts" })).total, 0);
  assert.deepEqual((await mail.search(ada, { mailbox: GMAIL, folder: "sent" })).messages.map((message) => message.subject), ["Draft"]);
  const scrap = await mail.draftSave(ada, { mailbox: GMAIL, subject: "Scrap" });
  await mail.draftDiscard(ada, { mailbox: GMAIL, draft: scrap.draft.id });
  assert.equal((await mail.search(ada, { mailbox: GMAIL, folder: "drafts" })).total, 0);

  // IMAP has no labels, and says so; what is not built for it yet says that too.
  const grace = as("grace");
  await accounts.addImap(grace, { address: GRACE, password: PASSWORD, ...imapServer(stand) });
  const imapBox = (await mail.mailboxes(grace)).find((mailbox) => mailbox.address === GRACE)!;
  assert.match(imapBox.abilities!.find((entry) => entry.ability === "labels")!.reason!, /one folder at a time/);
  await assert.rejects(mail.labelCreate(grace, { mailbox: GRACE, name: "Work" }), (error: WorkspaceError) => error.code === "unsupported" && /one folder at a time/.test(error.message));
  await assert.rejects(mail.search(grace, { mailbox: GRACE, label: "x" }), (error: WorkspaceError) => error.code === "unsupported");
  await assert.rejects(mail.draftSave(grace, { mailbox: GRACE, subject: "Draft" }), (error: WorkspaceError) => error.code === "unsupported");
});

test("E2: Microsoft 365 counts its folders, archives, deletes and restores, and keeps drafts; it has no labels here", async (t) => {
  const stand = await launch(t);
  const { mail, accounts } = setUp(stand);
  const ada = as("ada");
  const OUTLOOK = "ada@contoso.test";
  await accounts.finish(ada, await signIn((await accounts.connect(ada, { provider: "microsoft" })).authorizationUrl));
  await control(stand, "deliver", { provider: "microsoft", to: OUTLOOK, from: "carol@example.com", subject: "Report", text: "Attached soon." });
  const [report] = (await mail.search(ada, { mailbox: OUTLOOK })).messages;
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
  assert.deepEqual((await mail.search(ada, { mailbox: OUTLOOK, folder: "drafts" })).messages.map((message) => message.id), [again.draft.id]);
  assert.deepEqual(again.draft.attachments.map((file) => file.name), ["b.txt"]);
  await mail.draftSend(ada, { mailbox: OUTLOOK, draft: again.draft.id, send: "outlook-draft-1" });
  assert.equal((await mail.search(ada, { mailbox: OUTLOOK, folder: "drafts" })).total, 0);
  assert.deepEqual((await mail.search(ada, { mailbox: OUTLOOK, folder: "sent" })).messages.map((message) => message.subject), ["Answer"]);
});
