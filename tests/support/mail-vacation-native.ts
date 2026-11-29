import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Page } from "@playwright/test";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { accountsServer, kindGrant } from "../../apps/api/src/testing.ts";
import { recipientInbox } from "../../apps/api/src/testing-mail-inbox.ts";
import { connectedListeners, qualifyConnectedImap } from "./connected-imap-native.ts";
import { deferredMail } from "./deferred-mail.ts";
import { qualifyWritingAuthority } from "../../apps/api/src/testing-mail-writing.ts";
import { qualifySharedMailbox } from "../../apps/api/src/testing-mail-shared.ts";
import { qualifyVacation } from "../../apps/api/src/testing-mail-vacation.ts";
import { addMailTest, releaseUrl, STALWART, startMailTest, waitForMailTest } from "../../apps/server/mail.testing.mjs";
import { stalwartClient } from "../../modules/mail/server/providers/stalwart.ts";

const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";
const archive = process.env.WORKSPACE_TEST_STALWART_ARCHIVE;

async function webFixture(root: string, readSigned: (subject: string, text: string) => Promise<void>) {
  const socket = createServer();
  socket.listen(0, "127.0.0.1"); await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  async function signedInPage(origin: string, cookie: string, see: (page: Page) => Promise<void>) {
    const { chromium } = await import("@playwright/test");
    const browser = await chromium.launch({ channel: "chrome" });
    try {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
      const [name, value] = cookie.split("=");
      await page.context().addCookies([{ name, value, url: origin, httpOnly: true }]);
      await see(page);
    } finally { await browser.close(); }
  }
  return {
    root, port: address.port, signedInPage,
    loseReply(origin: string, cookie: string, input: object) {
      return signedInPage(origin, cookie, async page => {
        const path = "/workspace-api/capabilities/mail.message.send";
        await page.goto(origin + "/workspace-api/server");
        let accepted = false;
        await page.route(origin + path, async request => {
          const reply = await request.fetch();
          accepted = reply.status() === 200 && (await reply.json()).state === "partial";
          await request.abort("timedout");
        }, { times: 1 });
        const response = await page.evaluate(async ({ path, input }) => {
          try {
            return (await fetch(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) })).status;
          } catch { return "network error"; }
        }, { path, input });
        assert.equal(response, "network error");
        assert.equal(accepted, true, "the workspace accepted the send before its reply was lost");
      });
    },
    attachments(origin: string, cookie: string, subject: string, link: string, revoke: () => Promise<void>) {
      return signedInPage(origin, cookie, async page => {
        const { expect } = await import("@playwright/test");
        await page.goto(`${origin}/#/mail/${encodeURIComponent(bob)}/inbox`);
        await page.getByRole("list", { name: "Messages" }).getByRole("link", { name: new RegExp(subject) }).click();
        await page.getByRole("button", { name: "Open Help please.eml" }).click();
        const original = page.getByRole("dialog", { name: "Help please" });
        await expect(original.getByText("My sheet will not open.")).toBeVisible();
        await expect(original.getByRole("button", { name: /screen.txt/ })).toBeVisible();
        await original.getByRole("button", { name: "Close", exact: true }).click();
        await page.getByRole("button", { name: "Open part.eml" }).click();
        const rich = page.getByRole("dialog", { name: "Shipped part" });
        const image = rich.frameLocator("iframe").getByAltText("Part label");
        await expect(image).toBeVisible();
        await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(1);
        await rich.getByRole("button", { name: "Close", exact: true }).click();
        const card = page.getByRole("group", { name: "Files in this message" }).getByRole("link", { name: /Support budget/ });
        await expect(card).toHaveAttribute("href", link);
        const popup = page.waitForEvent("popup");
        await card.click();
        const opened = await popup;
        await expect(opened).toHaveURL(link);
        await opened.close();
        await revoke();
        const files = page.getByRole("group", { name: "Files in this message" });
        await expect(files.getByRole("link", { name: /Restricted file/ })).toBeVisible();
        await expect(files).not.toContainText("Support budget");
        await expect(files.locator("img")).toHaveCount(0);
      });
    },
    inspect(origin: string, cookie: string, mailbox: string, deferred: string, missing: string) {
      return signedInPage(origin, cookie, async page => {
        const { expect } = await import("@playwright/test");
        await page.goto(origin + "/#/admin/p/mail.settings");
        const search = page.getByRole("search", { name: "Find sent mail" });
        await search.getByLabel("Recipient", { exact: true }).fill(missing);
        await search.getByRole("button", { name: "Search" }).click();
        const rows = page.getByRole("table", { name: "Delivery of sent mail" }).getByRole("row");
        for (const [recipient, status] of [[bob, "Delivered"], [deferred, "Retrying"], [missing, "Bounced"]]) {
          const row = rows.filter({ has: page.getByRole("cell", { name: recipient, exact: true }) });
          await expect(row).toContainText(mailbox);
          await expect(row).toContainText(status);
        }
        if (process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS) await page.screenshot({ path: join(process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS, "native-delivery-admin.png") });
      });
    },
    qualify(origin: string, cookie: string) {
      return signedInPage(origin, cookie, async page => {
        const { vacationPage } = await import("./vacation-page.ts");
        await vacationPage(page, origin, bob, process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS);
        const { signaturePage } = await import("./signature-page.ts");
        const { subject, message } = await signaturePage(page, origin, bob, alice, process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS);
        await readSigned(subject, message);
      });
    },
  };
}

// The node runner starts a fresh loopback-only native instance for each database and reads Alice's actual Inbox.
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": shared mailbox rights, connected IMAP and SMTP, vacation replies and signatures work on native Stalwart (MAT-02, MAT-08, MAT-16, MAT-17)", {
  skip: !archive || engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL, timeout: 120_000,
}, async t => {
  const scratch = await mkdtemp(join(tmpdir(), "workspace-vacation-"));
  let child: Awaited<ReturnType<typeof startMailTest>>;
  async function stopMail() {
    if (child && child.exitCode === null && !child.signalCode) {
      const stopped = once(child, "exit"); child.kill("SIGTERM"); await stopped;
    }
    child = undefined;
  }
  try {
    const asset = STALWART.assets[process.platform + "-" + process.arch];
    const local = await addMailTest({ data: scratch, log() {}, loadClient: async () => ({ stalwartClient }),
      fetch: async (input: Parameters<typeof fetch>[0], options?: RequestInit) => String(input) === releaseUrl(STALWART.version, asset.file)
        ? new Response(await readFile(archive!)) : fetch(input, options) });
    async function startMail() {
      child = await startMailTest(scratch, {});
      assert.ok(child);
      await waitForMailTest(child, local);
    }
    await startMail();
    const url = "http://127.0.0.1:" + local.port;
    const client = stalwartClient({ url, user: "admin", secret: local.secret });
    assert.ok((await client.domains()).some(domain => domain.name === "openworkspace.test"));
    async function readSigned(subject: string, text: string) {
        await t.waitFor(async () => { assert.ok((await client.list(alice, 30)).some(item => item.subject === subject)); }, { timeout: 15_000 });
        const matches = (await client.list(alice, 30)).filter(item => item.subject === subject);
        assert.equal(matches.length, 1);
        const mail = (await client.thread({ address: alice }, matches[0].id))?.messages.find(item => item.id === matches[0].id);
        assert.equal(mail?.from, bob);
        assert.equal(mail?.text.replace(/\r\n/g, "\n").trimEnd(), text);
    }
    const endpoints = await connectedListeners(scratch, url, local.secret, local.passwords.bob);
    const temporary = await deferredMail(t, url, local.secret);
    // A full settings reload also waits for DNS initialization. Start the persisted SMTP route through normal readiness.
    await stopMail();
    await startMail();
    const web = process.env.WORKSPACE_TEST_MAIL_WEB_ROOT ? await webFixture(process.env.WORKSPACE_TEST_MAIL_WEB_ROOT, readSigned) : undefined;
    const connectedRoot = process.env.WORKSPACE_TEST_IMAP_WEB_ROOT;
    const connectedWeb = connectedRoot ? await webFixture(connectedRoot, readSigned) : undefined;
    const receive = await recipientInbox(url, alice, local.passwords.alice);
    await t.test("MAT-08: connect privately over native IMAP and SMTP and read the independent recipient", subtest => qualifyConnectedImap(subtest, engine, endpoints, client, receive, connectedWeb));
    await t.test("MAIL-023: an independent sender wakes the native recipient's JMAP event stream", async () => {
      const stop = new AbortController();
      const ready = Promise.withResolvers<void>(), arrival = Promise.withResolvers<void>();
      const stream = client.watchInbox({ address: bob }, AbortSignal.any([stop.signal, AbortSignal.timeout(10_000)]), ready.resolve, arrival.resolve);
      const closed = stream.then(() => { throw new Error("The native mail event stream closed early."); });
      try {
        await Promise.race([ready.promise, closed]);
        const messageId = "push-" + engine + "@openworkspace.test";
        const sent = await client.send(alice, { send: messageId, messageId, from: alice, to: [bob], subject: "Independent JMAP arrival", text: "Live delivery" });
        assert.equal(sent.state, "submitted");
        await Promise.race([arrival.promise, closed]);
        assert.ok((await client.list(bob, 10)).some(message => message.messageId === messageId));
      } finally {
        stop.abort();
        await closed.catch(() => {});
      }
    });
    await t.test("writing rechecks a native shared mailbox and the original program grant", subtest => qualifyWritingAuthority(subtest, engine, url, local.secret));
    await t.test("MAT-02, MAT-03, MAT-04: members use the native shared mailbox, read attachments and trace delivery outcomes", subtest => qualifySharedMailbox(subtest, engine, url, local.secret, temporary.address, web));
    assert.ok(temporary.attempts() >= 1, "the native queue tried the loopback receiving server");
    await qualifyVacation(t, engine, { url, secret: local.secret,
      web,
      signed: readSigned, async observe(subject) {
      const message = "vacation-" + engine + "@openworkspace.test";
      const sent = await client.send(alice, { send: message, messageId: message, from: alice, to: [bob], subject: "A question for Bob", text: "When will you return?" });
      assert.equal(sent.state, "submitted");
      await t.waitFor(async () => { assert.ok((await client.list(alice, 30)).some(mail => mail.subject === subject)); }, { timeout: 15_000 });
      const matches = (await client.list(alice, 30)).filter(mail => mail.subject === subject);
      assert.equal(matches.length, 1);
      const thread = await client.thread({ address: alice }, matches[0].id);
      const reply = thread?.messages.find(mail => mail.id === matches[0].id);
      assert.equal(reply?.from, bob);
      assert.match(reply!.text, /Thank you for writing while I am away/);
    } });
    const responder = await client.vacation(bob), current = await responder.get();
    const headers = { authorization: "Basic " + Buffer.from(bob + ":" + local.passwords.bob).toString("base64") };
    const session = await (await fetch(url + "/.well-known/jmap", { headers })).json();
    const sieve = "urn:ietf:params:jmap:sieve", accountId = session.primaryAccounts[sieve];
    assert.ok(accountId);
    async function method(name: string, input: object, using = sieve) {
      const response = await fetch(url + "/jmap/", { method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ using: ["urn:ietf:params:jmap:core", using], methodCalls: [[name, { accountId: session.primaryAccounts[using], ...input }, "result"]] }) });
      const answer = await response.json();
      assert.equal(answer.methodResponses?.[0]?.[0], name);
      return answer.methodResponses[0][1];
    }
    await t.test("GAT-27: preserve the declared languages, sender offset and bytes of a received multipart message", async subtest => {
      const mail = "urn:ietf:params:jmap:mail";
      const account = session.primaryAccounts[mail];
      const receivedAt = "2026-11-26T23:59:42Z";
      const mime = [
        "From: " + alice, "To: " + bob, "Date: Fri, 20 Nov 2026 08:39:00 +0545",
        "Message-ID: <language-sample@openworkspace.test>", "Subject: Release translations",
        "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=whole", "Content-Language: de, ja", "",
        "--whole", "Content-Type: multipart/alternative; boundary=languages", "",
        "--languages", "Content-Type: text/plain; charset=utf-8", "Content-Language: de", "", "Release notes",
        "--languages", "Content-Type: text/html; charset=utf-8", "Content-Language: fr", "", "<p>Notes</p>", "--languages--",
        "--whole", "Content-Type: text/plain", 'Content-Disposition: attachment; filename="extra.txt"', "Content-Language: es", "", "Extra", "--whole--", "",
      ].join("\r\n");
      const path = new URL(session.uploadUrl.replace("{accountId}", encodeURIComponent(account))).pathname;
      const upload = await fetch(url + path, { method: "POST", headers: { ...headers, "content-type": "message/rfc822" }, body: mime });
      assert.ok(upload.ok);
      const { blobId } = await upload.json();
      const boxes = await method("Mailbox/get", { properties: ["id", "role"] }, mail);
      const inbox = boxes.list.find((box: { role: string }) => box.role === "inbox");
      const imported = await method("Email/import", { emails: { sample: { blobId, mailboxIds: { [inbox.id]: true }, receivedAt } } }, mail);
      const id = imported.created?.sample?.id;
      assert.ok(id, JSON.stringify(imported.notCreated));
      const pg = engine === "postgres" ? await startTestPostgres() : undefined;
      const ws = await accountsServer(subtest, { WORKSPACE_MODULES: "organization,authorization,admin,mail",
        ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
      }).finally(() => { if (pg) subtest.after(() => pg.stop()); });
      const admin = await ws.person("owner", "owner"), reader = await ws.person("bob", "member");
      for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", url], ["mail.stalwart.secret", local.secret]]) {
        assert.equal((await ws.capability("admin.setting.change", { key, value, expectedVersion: 0 }, admin)).status, 200);
      }
      assert.equal((await ws.capability("mail.admin.binding.set", { user: "bob", address: bob, bound: true }, admin)).status, 200);
      const input = { mailbox: bob, message: id };
      const thread = await ws.capability("mail.thread.get", input, reader);
      assert.equal(thread.status, 200, JSON.stringify(thread.body));
      const program = await ws.app("Read mail", reader, { items: [kindGrant("mail.thread", "read")] });
      const tool = (await ws.mcp("tools/call", { name: "mail_thread_get", arguments: input }, program.headers)).body.result;
      assert.ok(!tool.isError, tool.content[0].text);
      assert.deepEqual(JSON.parse(tool.content[0].text).messages, thread.body.messages);
      const message = thread.body.messages.find((item: { id: string }) => item.id === id);
      assert.ok(message);
      assert.deepEqual(message.sent, { at: Date.parse("2026-11-20T02:54:00Z"), offset: "+05:45" });
      assert.equal(message.receivedAt, Date.parse(receivedAt));
      assert.deepEqual(Buffer.from((await client.original({ address: bob }, id))!), Buffer.from(mime));
      assert.equal(message.attachments[0]?.name, "extra.txt");
      assert.deepEqual(message.language, ["de", "ja", "fr"]);
    });
    const submission = "urn:ietf:params:jmap:submission";
    const identities = () => method("Identity/get", { ids: null, properties: ["id", "email", "textSignature", "htmlSignature"] }, submission);
    const sender = (await identities()).list.find((row: { email: string }) => row.email === bob);
    assert.ok(sender?.id);
    const signatures = await client.signature(bob), previous = await signatures.get();
    const html = "<p>Set in the other client.</p>";
    await assert.rejects(signatures.set(previous.state, "A stale signature", async () => {
      const changed = await method("Identity/set", { ifInState: previous.state, update: { [sender.id]: { htmlSignature: html } } }, submission);
      assert.ok(Object.hasOwn(changed.updated, sender.id));
    }), { code: "conflict" });
    const currentSignature = await signatures.get();
    assert.equal(currentSignature.text, previous.text);
    const patched = await signatures.set(currentSignature.state, "Plain text for a new draft", async () => {});
    const actual = (await identities()).list.find((row: { id: string }) => row.id === sender.id);
    assert.equal(actual.textSignature, patched.text);
    assert.equal(actual.htmlSignature, html);
    // This valid personal rule becomes active after OWS has read the provider's settings and before its write.
    await assert.rejects(responder.update({ mailbox: bob, enabled: true, expectedState: current.state }, async () => {
      const path = new URL(session.uploadUrl.replace("{accountId}", encodeURIComponent(accountId))).pathname;
      const uploaded = await fetch(url + path, { method: "POST", headers: { ...headers, "content-type": "application/sieve" }, body: "keep;" });
      assert.ok(uploaded.ok);
      const { blobId } = await uploaded.json();
      const changed = await method("SieveScript/set", { create: { mine: { name: "my-personal-filter", blobId } }, onSuccessActivateScript: "#mine" });
      assert.ok(changed.created?.mine);
    }), { code: "conflict" });
    const guarded = await responder.get();
    assert.equal(guarded.restriction, "active_filter");
    await assert.rejects(responder.update({ mailbox: bob, enabled: true, expectedState: guarded.state }, async () => {}), { code: "precondition_failed" });
    const active = await method("SieveScript/get", { ids: null, properties: ["name", "isActive"] });
    assert.deepEqual(active.list.filter((row: { isActive: boolean }) => row.isActive).map((row: { name: string }) => row.name), ["my-personal-filter"]);
  } finally {
    await stopMail();
    await rm(scratch, { recursive: true, force: true });
  }
});
