import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import tls from "node:tls";
import { promisify } from "node:util";
import type { Page } from "@playwright/test";
import { createLogger } from "../../apps/api/src/logs.ts";
import { accountsServer } from "../../apps/api/src/testing.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { nativeClient } from "../../modules/mail/server/providers/native.ts";

const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";

export interface NativeInboxMessage {
  id: string;
  subject: string;
  from: string;
  to: string[];
  text: string;
}

/** Reserve loopback-only TLS IMAPS/SMTPS listeners and generate a local CA certificate for `open-workspace-mail`. */
export async function connectedListeners(directory: string, url: string, secret: string) {
  const reservations = [createServer(), createServer()];
  const bind = async (server: ReturnType<typeof createServer>) => {
    server.listen(0, "127.0.0.1"); await once(server, "listening");
    const address = server.address(); assert.ok(address && typeof address === "object");
    return address.port;
  };
  try {
    const [imap, smtp] = await Promise.all(reservations.map(bind));
    const cert = join(directory, "imap-smtp.crt"), key = join(directory, "imap-smtp.key"), config = join(directory, "imap-smtp.cnf");
    await writeFile(config, "[req]\ndistinguished_name=dn\nx509_extensions=ext\nprompt=no\n[dn]\nCN=localhost\n[ext]\nsubjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n");
    await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-config", config, "-keyout", key, "-out", cert]);
    return {
      imap,
      smtp,
      url,
      adminSecret: secret,
      certificate: await readFile(cert, "utf8"),
      childEnv: {
        WORKSPACE_MAIL_IMAP_BIND: `127.0.0.1:${imap}`,
        WORKSPACE_MAIL_SUBMISSION_BIND: `127.0.0.1:${smtp}`,
        WORKSPACE_MAIL_TLS_CERT: cert,
        WORKSPACE_MAIL_TLS_KEY: key,
      },
    };
  } finally {
    await Promise.all(reservations.map(socket => new Promise<void>(resolve => socket.close(() => resolve()))));
  }
}

type Listeners = Awaited<ReturnType<typeof connectedListeners>>;
type Web = { root: string; port: number; signedInPage(origin: string, cookie: string, inspect: (page: Page) => Promise<void>): Promise<void> };

export async function qualifyConnectedImap(
  t: TestContext,
  engine: "sqlite" | "postgres",
  native: Listeners,
  client: ReturnType<typeof nativeClient>,
  receive: () => Promise<NativeInboxMessage[]>,
  web?: Web,
) {
  assert.equal(typeof tls.setDefaultCACertificates, "function", "the private native certificate fixture requires Node.js 24.5 or later");
  const ca = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...ca, native.certificate]);
  t.after(() => tls.setDefaultCACertificates(ca));
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const logs: string[] = [];
  const logger = createLogger({ format: "json", level: "debug", write: line => logs.push(line) });
  const site = await accountsServer(t, { WORKSPACE_MODULES: "organization,authorization,admin,mail",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    ...(web && { WORKSPACE_WEB_ROOT: web.root, WORKSPACE_URL: "http://127.0.0.1:" + web.port }),
  }, undefined, { log: logger }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const admin = await site.person("admin", "owner"), owner = await site.person("workspace-user", "member", "default", 180_000);
  const other = await site.person("another-member", "member");
  const appPasswords = nativeClient({ url: native.url, secret: native.adminSecret }, { repository: site.database.mail }).appPasswords!("workspace-user");
  const issued = await appPasswords.create("Web Mail qualification");
  const password = issued.secret;
  assert.ok(typeof password === "string" && password.length > 0, "the native mail server issued an application password for Bob");
  const setup = await site.capability("admin.setting.change", { key: "mail.imap.servers", value: ["localhost"], expectedVersion: 0 }, admin);
  assert.equal(setup.status, 200);
  const endpoint = (port: number) => ({ host: "localhost", port, security: "tls" });
  const input = { address: bob, imap: endpoint(native.imap), smtp: endpoint(native.smtp), password };
  const add = (data: object) => site.capability("mail.account.imap.add", data, owner);
  for (const name of ["imap", "smtp"] as const) {
    const refused = await add({ ...input, [name]: { ...input[name], host: "unlisted.invalid" } });
    assert.equal(refused.status, 403, `the organization refused the ${name} host`);
    assert.ok(!JSON.stringify(refused.body).includes(password));
  }
  const wrong = randomUUID(), bad = await add({ ...input, password: wrong });
  assert.equal(bad.status, 400); assert.match(bad.body.message, /refused the user name or the password/);
  assert.ok(!JSON.stringify(bad.body).includes(wrong));
  const topic = "Connected IMAP " + randomUUID(), reply = "Re: " + topic;
  const text = "Received through the private IMAP server.", answer = "Received through its authenticated SMTP submission.";
  const messageId = randomUUID() + "@openworkspace.test";
  const seeded = await client.send(alice, { send: messageId, messageId, from: alice, to: [bob], subject: topic, text });
  assert.equal(seeded.state, "submitted");
  if (web) {
    const origin = await site.server.app.listen({ port: web.port, host: "127.0.0.1" });
    await web.signedInPage(origin, owner.cookie, async page => {
      const { expect } = await import("@playwright/test");
      await page.goto(origin + "/#/mail");
      await page.getByRole("button", { name: "Add another mailbox" }).click();
      const modal = page.getByRole("dialog", { name: "Add a mailbox" });
      await modal.getByRole("button", { name: "Other mail (IMAP)" }).click();
      await modal.getByLabel("Email address").fill(bob);
      await modal.getByLabel("Password for apps").fill(wrong);
      for (const [name, port] of [["Incoming mail (IMAP)", native.imap], ["Outgoing mail (SMTP)", native.smtp]] as const) {
        const group = modal.getByRole("group", { name });
        await group.getByLabel("Security").selectOption("tls");
        await group.getByLabel("Server").fill("localhost"); await group.getByLabel("Port").fill(String(port));
      }
      const submit = modal.getByRole("button", { name: "Add mailbox" });
      await submit.click();
      await expect(modal.getByRole("alert")).toContainText("refused the user name or the password");
      await expect(modal.getByRole("alert")).not.toContainText(wrong);
      await modal.getByLabel("Password for apps").fill(password);
      const connected = page.waitForResponse(response => response.url().endsWith("/capabilities/mail.account.imap.add"));
      await submit.click();
      const response = await connected;
      assert.equal(response.status(), 200);
      assert.ok(!(await response.text()).includes(password));
      await expect(modal).toBeHidden();
      await page.getByRole("link", { name: new RegExp(topic) }).click();
      await expect(page.getByText(text, { exact: true })).toBeVisible();
      if (process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS, engine + "-connected-imap.png") });
      await page.getByRole("button", { name: "Reply", exact: true }).click();
      const composer = page.getByRole("dialog", { name: reply });
      await composer.getByRole("textbox", { name: "Message" }).fill(answer);
      await composer.getByRole("button", { name: "Send", exact: true }).click();
      await expect(composer).toBeHidden();
      await page.getByRole("link", { name: /^Inbox\b/ }).click();
      const immediate = "IDLE arrival " + randomUUID();
      const sent = await client.send(alice, { send: immediate, messageId: randomUUID() + "@openworkspace.test", from: alice, to: [bob], subject: immediate, text: "Delivered independently." });
      assert.equal(sent.state, "submitted");
      await expect(page.getByRole("link", { name: new RegExp(immediate) })).toBeVisible({ timeout: 8000 });
      await page.getByRole("button", { name: "Compose", exact: true }).click();
      const writing = page.getByRole("dialog");
      const draftSubject = "Attached native draft " + randomUUID();
      await writing.getByPlaceholder("Subject").fill(draftSubject);
      const save = () => page.waitForResponse(response => response.url().endsWith("/capabilities/mail.draft.save") && response.ok());
      const attached = save();
      await writing.locator('input[type="file"]').setInputFiles({ name: "retained.txt", mimeType: "text/plain", buffer: Buffer.from("Test attachment") });
      await attached;
      // Replacing an IMAP message changes the provider IDs of files already in it.
      for (const revision of ["Second revision", "Third revision"]) {
        const saved = save();
        await writing.getByRole("textbox", { name: "Message", exact: true }).fill(revision);
        const result = await (await saved).json();
        assert.deepEqual(result.draft.attachments.map((file: { name: string }) => file.name), ["retained.txt"]);
      }
      await writing.getByRole("button", { name: "Save & close" }).click();
      await page.getByRole("link", { name: /^Drafts/ }).click();
      await page.getByRole("link", { name: new RegExp(draftSubject) }).click();
      await expect(writing.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("Third revision");
      await expect(writing.getByText("retained.txt", { exact: true })).toBeVisible();
      await writing.getByRole("button", { name: "Discard draft" }).click();
    });
  } else {
    const added = await add(input);
    assert.equal(added.status, 200, added.body.message);
    assert.ok(!JSON.stringify(added.body).includes(password));
    const sent = await site.capability("mail.message.send", { mailbox: bob, to: [alice], subject: reply, text: answer }, owner);
    assert.equal(sent.status, 200, sent.body.message); assert.equal(sent.body.state, "submitted");
  }
  const helper = await site.app("Read connected mail", owner, "read");
  const read = () => site.mcp("tools/call", { name: "mail_message_search", arguments: { mailbox: bob, subject: topic } }, helper.headers);
  await t.waitFor(async () => {
    const result = (await read()).body.result;
    assert.ok(!result.isError, result.content[0]?.text);
    const { messages } = JSON.parse(result.content[0].text);
    assert.ok(messages.some((m: { subject: string }) => m.subject === topic));
  }, { timeout: 10_000 });
  await t.waitFor(async () => {
    const delivered = (await receive()).filter(m => m.subject === reply);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].from, bob);
    assert.deepEqual(delivered[0].to, [alice]);
    const body = delivered[0].text.replace(/\r\n/g, "\n").trimEnd();
    if (web) {
      const [authored, original] = body.split("\n\n");
      assert.equal(authored, answer);
      assert.ok(original.includes(alice) && original.endsWith("> " + text));
    } else { assert.equal(body, answer); }
  }, { timeout: 12_000 });
  // Native mail exposes the same flag through IMAP and the internal native API, with independent message IDs.
  const viaImap = (await site.capability("mail.message.search", { mailbox: bob, subject: topic }, owner)).body.messages.find((m: { subject: string }) => m.subject === topic);
  const viaNative = async () => (await client.search({ address: bob }, { subject: topic, limit: 10 })).messages.find(m => m.subject === topic);
  const before = await viaNative();
  assert.ok(before && viaImap && !before.starred);
  const flagged = await site.capability("mail.message.star", { mailbox: bob, message: viaImap.id, starred: true }, owner);
  assert.equal(flagged.status, 200, flagged.body.message);
  const after = await viaNative();
  assert.deepEqual([after?.starred, after?.unread], [true, before.unread]);
  await client.star({ address: bob }, before.id, async (current, set) => { assert.equal(current, true); await set(false); });
  const cleared = (await site.capability("mail.thread.get", { mailbox: bob, message: viaImap.id }, owner)).body.messages[0];
  assert.deepEqual([cleared.starred, cleared.unread], [false, before.unread]);
  // IMAP and an independently signed-in native client must agree about the same native Drafts folder.
  const draftTitle = "Native draft " + randomUUID();
  const created = await site.capability("mail.draft.save", { mailbox: bob, bcc: [alice], subject: draftTitle, text: "First version",
    attachments: [{ name: "note.txt", type: "text/plain", content: Buffer.from("retained attachment").toString("base64") }] }, owner);
  assert.equal(created.status, 200, created.body.message);
  const revised = await site.capability("mail.draft.save", { mailbox: bob, draft: created.body.draft.id, bcc: [alice], subject: draftTitle, text: "Second version" }, owner);
  assert.equal(revised.status, 200, revised.body.message);
  assert.deepEqual(revised.body.draft.attachments.map((f: { name: string }) => f.name), ["note.txt"]);
  const independentDrafts = async () => (await client.search({ address: bob }, { folder: "drafts", limit: 10 })).messages.filter(m => m.subject === draftTitle);
  const found = await independentDrafts();
  assert.equal(found.length, 1);
  const nativeDraft = (await client.thread({ address: bob }, found[0].id))?.messages.find(m => m.id === found[0].id);
  assert.equal(nativeDraft?.text.trim(), "Second version");
  assert.deepEqual(nativeDraft?.bcc, [alice]);
  const counted = await site.mcp("tools/call", { name: "mail_folder_list", arguments: { mailbox: bob } }, helper.headers);
  assert.ok(!counted.body.result.isError, counted.body.result.content[0]?.text);
  const counts = JSON.parse(counted.body.result.content[0].text).folders;
  assert.ok(counts.some((f: { folder: string; total: number }) => f.folder === "drafts" && f.total >= 1));
  const removed = await site.capability("mail.draft.discard", { mailbox: bob, draft: revised.body.draft.id }, owner);
  assert.equal(removed.status, 200, removed.body.message);
  assert.deepEqual(await independentDrafts(), []);
  // With the organization's own server also online, an unrelated member still has no grant to Bob's personal mailbox.
  for (const [key, value] of [["mail.native.url", native.url], ["mail.native.secret", native.adminSecret], ["mail.native.mode", "connected"]]) {
    const changed = await site.capability("admin.setting.change", { key, value, expectedVersion: 0 }, admin);
    assert.equal(changed.status, 200);
  }
  const outsider = await site.capability("mail.message.search", { mailbox: bob, subject: topic }, other);
  assert.equal(outsider.status, 403);
  await appPasswords.revoke(issued.id);
  const revoked = await site.capability("mail.message.search", { mailbox: bob, subject: topic }, owner);
  assert.equal(revoked.status, 412);
  assert.match(revoked.body.message, /Reconnect bob@openworkspace\.test/);
  const menu = await site.capability("mail.mailbox.list", {}, owner);
  assert.equal(menu.status, 200);
  assert.equal(menu.body.mailboxes.find((box: { address: string }) => box.address === bob)?.state, "reconnect");
  assert.ok(!JSON.stringify(revoked.body).includes(password));
  const audit = await site.capability("admin.audit.list", {}, admin);
  assert.equal(audit.status, 200);
  const bindings = await site.database.mail.bindings("default");
  assert.match(bindings.find(row => row.address === bob)?.secret ?? "", /^secret:/);
  assert.ok(logs.length > 0, "the workspace actually logged the requests");
  for (const kept of [logs, audit.body, bindings, (await site.capability("mail.account.list", {}, owner)).body, (await site.capability("mail.admin.overview.get", {}, admin)).body]) {
    const serialized = JSON.stringify(kept);
    assert.ok(!serialized.includes(password) && !serialized.includes(wrong));
  }
}
