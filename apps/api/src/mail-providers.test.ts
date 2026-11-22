import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test, type TestContext } from "node:test";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * Mailboxes people bring (E3): Gmail and Microsoft 365 bound through the organization's application, with consent at
 * the stand-ins of tests/support for Google's and Microsoft's sign-in and APIs, and a mailbox by IMAP and SMTP on the
 * stand-in mail server. Every call goes through the server's HTTP and MCP ways in; no real provider is reached, and no
 * response carries a credential.
 */

const support = (name: string) => fileURLToPath(new URL(`../../../tests/support/${name}`, import.meta.url));
const PAGE = "http://127.0.0.1:4999";
let apis: { port: number; stop(): void };
let mail: { imap: number; smtp: number; control: number; stop(): void };
async function started(file: string) {
  const child = spawn(process.execPath, [support(file)], { stdio: ["ignore", "pipe", "inherit"] });
  const line = await new Promise<string>((done) => createInterface({ input: child.stdout! }).once("line", done));
  return { ...JSON.parse(line), stop: () => child.kill() };
}
before(async () => { apis = await started("mail-apis-standin.mjs"); mail = await started("imap-standin.mjs"); });
after(() => { apis.stop(); mail.stop(); });
const stub = (port: number, path: string, input?: object) => fetch(`http://127.0.0.1:${port}/stub/${path}`, {
  method: input ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined,
}).then((answer) => answer.json());

async function server(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-mail-providers-"));
  const at = `http://127.0.0.1:${apis.port}`;
  const composed = await compose(readConfig({
    WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "off", WORKSPACE_MAIL_GOOGLE_AUTHORIZE_URL: `${at}/google/authorize`, WORKSPACE_MAIL_GOOGLE_TOKEN_URL: `${at}/google/token`,
    WORKSPACE_MAIL_GMAIL_API_URL: at, WORKSPACE_MAIL_MICROSOFT_LOGIN_URL: `${at}/microsoft`, WORKSPACE_MAIL_GRAPH_API_URL: `${at}/graph/v1.0`,
  }));
  context.after(async () => { await composed.close(); rmSync(data, { recursive: true, force: true }); });
  const seen: string[] = [];
  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await composed.app.inject({ method, url, payload, headers: { host: "127.0.0.1:4999" } });
    seen.push(response.body, JSON.stringify(response.headers));
    return { status: response.statusCode, headers: response.headers, body: response.body.startsWith("{") || response.body.startsWith("[") ? JSON.parse(response.body) : response.body };
  };
  const capability = (id: string, input: object = {}) => call("POST", `/workspace-api/capabilities/${id}`, input);
  const mcp = async (name: string, input: object) => {
    const response = await composed.app.inject({ method: "POST", url: "/workspace-api/mcp", payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } }, headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" } });
    seen.push(response.body);
    return response.json().result as { isError?: boolean; content: { text: string }[] };
  };
  /** Consents at the stand-in as `email`, and comes back through the workspace's callback, as a browser would. */
  async function bind(provider: "gmail" | "microsoft") {
    const { authorizeUrl } = (await capability("mail.binding.start", { provider, origin: PAGE })).body as { authorizeUrl: string };
    const consent = await fetch(authorizeUrl, { redirect: "manual" });
    const back = new URL(consent.headers.get("location")!);
    assert.equal(back.origin, PAGE);
    const landed = await call("GET", `${back.pathname}${back.search}`);
    assert.equal(landed.status, 302, JSON.stringify(landed.body));
    return String(landed.headers.location);
  }
  return { capability, mcp, bind, seen };
}

test("MAT-06: a Gmail mailbox bound through the organization's application reads and sends, has no delivery to show, and asks to reconnect once revoked", async (context) => {
  await stub(apis.port, "reset", {});
  await stub(apis.port, "user", { provider: "gmail", email: "ada@gmail.test", name: "Ada" });
  await stub(apis.port, "user", { provider: "gmail", email: "grace@gmail.test", name: "Grace" });
  const { capability, bind, seen } = await server(context);
  // Not set up: people may not bind Gmail yet.
  assert.equal((await capability("mail.binding.start", { provider: "gmail", origin: PAGE })).status, 403);
  const set = await capability("mail.provider.set", { provider: "gmail", enabled: true, clientId: "workspace-app", clientSecret: "app-secret", expectedVersion: 0 });
  assert.deepEqual([set.body.enabled, set.body.secretSet, "clientSecret" in set.body], [true, true, false]);

  await stub(apis.port, "consent", { provider: "gmail", email: "ada@gmail.test" });
  const landed = await bind("gmail");
  assert.match(landed, /^\/#\/mail\/mb[0-9a-f]+\/inbox$/);
  const [ada] = (await capability("mail.mailbox.list")).body as { id: string; address: string; provider: string; abilities: { deliveryStatus: boolean; search: string[]; unsupported: Record<string, string> } }[];
  assert.deepEqual([ada.address, ada.provider, ada.abilities.deliveryStatus, ada.abilities.search.includes("body")], ["ada@gmail.test", "gmail", false, false]);
  assert.match(ada.abilities.unsupported.body, /not in its body alone/);

  const sent = (await capability("mail.message.send", { mailbox: ada.id, sendId: "gmail-send-01", to: [{ email: "grace@gmail.test" }], subject: "From Gmail", text: "Hello from Gmail." })).body;
  assert.equal(sent.state, "submitted", JSON.stringify(sent));
  assert.deepEqual(sent.delivery, [{ recipient: "grace@gmail.test", status: "unavailable" }]);
  const graces = await stub(apis.port, "messages?provider=gmail&email=grace@gmail.test") as { subject: string }[];
  assert.deepEqual(graces.map((message) => message.subject), ["From Gmail"]);
  const sentFolder = ((await capability("mail.folder.list", { mailbox: ada.id })).body as { id: string; role?: string }[]).find((folder) => folder.role === "sent")!;
  const listed = (await capability("mail.thread.list", { mailbox: ada.id, folder: sentFolder.id, subject: "Gmail" })).body;
  assert.deepEqual(listed.threads.map((thread: { subject: string }) => thread.subject), ["From Gmail"]);
  const [message] = (await capability("mail.thread.get", { mailbox: ada.id, thread: listed.threads[0].threadId })).body.messages;
  assert.equal(message.text.trim(), "Hello from Gmail.");
  // A condition Gmail cannot answer is refused with the reason.
  assert.equal((await capability("mail.thread.list", { mailbox: ada.id, body: "hello" })).status, 501);

  // Revoked at Google: the next call says so, and the menu asks to connect again.
  await stub(apis.port, "revoke", { provider: "gmail", email: "ada@gmail.test" });
  assert.equal((await capability("mail.folder.list", { mailbox: ada.id })).status, 401);
  assert.equal(((await capability("mail.mailbox.list")).body as { state: string }[])[0].state, "reconnect");
  // Binding it again makes it work again, as the same mailbox.
  await stub(apis.port, "user", { provider: "gmail", email: "ada@gmail.test" });
  await bind("gmail");
  assert.deepEqual(((await capability("mail.mailbox.list")).body as { id: string; state: string }[]).map((entry) => [entry.id, entry.state]), [[ada.id, "ok"]]);
  for (const text of seen) assert.doesNotMatch(text, /app-secret|refresh_token|access_token/);
});

test("MAT-07: a Microsoft 365 mailbox brings the shared mailboxes Microsoft gives, sending as one where allowed and refused where not", async (context) => {
  await stub(apis.port, "reset", {});
  await stub(apis.port, "user", { provider: "microsoft", email: "ada@contoso.test", name: "Ada" });
  await stub(apis.port, "user", { provider: "microsoft", email: "bob@contoso.test", name: "Bob" });
  await stub(apis.port, "shared", { address: "support@contoso.test", members: { "ada@contoso.test": { sendAs: true } } });
  await stub(apis.port, "shared", { address: "sales@contoso.test", members: { "ada@contoso.test": { sendAs: false } } });
  await stub(apis.port, "shared", { address: "board@contoso.test", members: { "bob@contoso.test": { sendAs: true } } });
  const { capability, mcp, bind } = await server(context);
  await capability("mail.provider.set", { provider: "microsoft", enabled: true, clientId: "workspace-app", clientSecret: "app-secret", tenant: "contoso", expectedVersion: 0 });
  await stub(apis.port, "consent", { provider: "microsoft", email: "ada@contoso.test" });
  await bind("microsoft");
  const [ada] = (await capability("mail.mailbox.list")).body as { id: string }[];
  // Through MCP as well as HTTP: the same capability.
  assert.ok(ada, JSON.stringify(await capability("mail.mailbox.list")));
  const supportBound = await mcp("mail_binding_shared", { mailbox: ada.id, address: "support@contoso.test" });
  assert.ok(!supportBound.isError, supportBound.content[0].text);
  const sales = (await capability("mail.binding.shared", { mailbox: ada.id, address: "sales@contoso.test" })).body.mailbox as string;
  // A shared mailbox Microsoft does not give Ada is refused.
  assert.equal((await capability("mail.binding.shared", { mailbox: ada.id, address: "board@contoso.test" })).status, 403);
  const listed = (await capability("mail.mailbox.list")).body as { id: string; address: string; kind: string }[];
  assert.deepEqual(listed.map((entry) => [entry.address, entry.kind]), [["ada@contoso.test", "personal"], ["sales@contoso.test", "shared"], ["support@contoso.test", "shared"]]);
  const support = listed.find((entry) => entry.address === "support@contoso.test")!.id;
  const answered = (await capability("mail.message.send", { mailbox: support, sendId: "ms-support-01", to: [{ email: "bob@contoso.test" }], subject: "Ticket", text: "Solved." })).body;
  assert.deepEqual([answered.state, answered.from, answered.delivery[0].status], ["submitted", "support@contoso.test", "unavailable"]);
  const refused = await capability("mail.message.send", { mailbox: sales, sendId: "ms-sales-01", to: [{ email: "bob@contoso.test" }], subject: "Offer", text: "No." });
  assert.equal(refused.status, 403);
  assert.match(refused.body.message, /does not let you send as sales@contoso\.test/);
  const bobs = await stub(apis.port, "messages?provider=microsoft&email=bob@contoso.test") as { subject: string }[];
  assert.deepEqual(bobs.map((message) => message.subject), ["Ticket"]);
  // The search runs at Microsoft, with the body among its conditions.
  const found = (await capability("mail.thread.list", { mailbox: support, body: "solved" })).body;
  assert.ok(found.threads, JSON.stringify(found));
  assert.deepEqual(found.threads.map((thread: { subject: string }) => thread.subject), ["Ticket"]);
});

test("MAT-08: a mailbox by IMAP and SMTP on an allowed server, with a password for applications; a wrong password says so, another server is refused, and nothing answers the password", async (context) => {
  await stub(mail.control, "reset", {});
  await stub(mail.control, "account", { address: "ada@old.example", password: "app-password-1", folders: [{ name: "INBOX", messages: [{ raw: "From: Grace <grace@old.example>\r\nTo: ada@old.example\r\nSubject: Welcome\r\nMessage-ID: <welcome@old.example>\r\n\r\nWelcome aboard." }] }] });
  await stub(mail.control, "account", { address: "grace@old.example", password: "grace-password" });
  const { capability, seen } = await server(context);
  const mailbox = { address: "ada@old.example", imapHost: "127.0.0.1", imapPort: mail.imap, imapSecurity: "none", smtpHost: "127.0.0.1", smtpPort: mail.smtp, smtpSecurity: "none" };
  assert.equal((await capability("mail.binding.imap", { ...mailbox, password: "app-password-1" })).status, 403, "not until the organization allows IMAP");
  await capability("mail.provider.set", { provider: "imap", enabled: true, servers: ["127.0.0.1"], expectedVersion: 0 });
  const wrong = await capability("mail.binding.imap", { ...mailbox, password: "wrong-password" });
  assert.equal(wrong.status, 401);
  assert.match(wrong.body.message, /refused the user name or the password/);
  const elsewhere = await capability("mail.binding.imap", { ...mailbox, imapHost: "localhost", password: "app-password-1" });
  assert.equal(elsewhere.status, 403);
  assert.match(elsewhere.body.message, /does not allow mail on localhost/);
  const bound = await capability("mail.binding.imap", { ...mailbox, password: "app-password-1" });
  assert.equal(bound.status, 200, JSON.stringify(bound.body));
  const id = bound.body.mailbox as string;
  const inbox = ((await capability("mail.folder.list", { mailbox: id })).body as { id: string; role?: string }[]).find((folder) => folder.role === "inbox")!;
  const listed = (await capability("mail.thread.list", { mailbox: id, folder: inbox.id })).body;
  assert.deepEqual(listed.threads.map((thread: { subject: string }) => thread.subject), ["Welcome"]);
  // Attachments cannot be asked about over IMAP: said, not imitated.
  assert.equal((await capability("mail.thread.list", { mailbox: id, hasAttachment: true })).status, 501);
  const sent = (await capability("mail.message.send", { mailbox: id, sendId: "imap-send-01", to: [{ email: "grace@old.example" }], subject: "Thanks", text: "Glad to be here.", replyTo: listed.threads[0].id })).body;
  assert.deepEqual([sent.state, sent.delivery[0].status], ["submitted", "unavailable"]);
  const graces = await stub(mail.control, "state?address=grace@old.example") as { name: string; messages: { subject: string }[] }[];
  assert.deepEqual(graces[0].messages.map((message) => message.subject), ["Thanks"]);
  const adas = await stub(mail.control, "state?address=ada@old.example") as typeof graces;
  assert.deepEqual(adas.find((folder) => folder.name === "Sent")!.messages.map((message) => message.subject), ["Thanks"]);

  // Unbound: gone from the menu, and its password forgotten.
  assert.equal((await capability("mail.binding.remove", { mailbox: id })).status, 200);
  assert.deepEqual((await capability("mail.mailbox.list")).body, []);
  for (const text of seen) assert.doesNotMatch(text, /app-password-1|wrong-password/);
});
