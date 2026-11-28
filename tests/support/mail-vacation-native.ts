import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { qualifySharedMailbox } from "../../apps/api/src/testing-mail-shared.ts";
import { qualifyVacation } from "../../apps/api/src/testing-mail-vacation.ts";
import { addMailTest, releaseUrl, STALWART, startMailTest, waitForMailTest } from "../../apps/server/bin/mail.mjs";
import { stalwartClient } from "../../modules/mail/server/providers/stalwart.ts";

const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";
const archive = process.env.WORKSPACE_TEST_STALWART_ARCHIVE;

async function webFixture(root: string, readSigned: (subject: string, text: string) => Promise<void>) {
  const socket = createServer();
  socket.listen(0, "127.0.0.1"); await once(socket, "listening");
  const address = socket.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve, reject) => socket.close(error => error ? reject(error) : resolve()));
  return { root, port: address.port, async qualify(origin: string, cookie: string) {
    const { chromium } = await import("@playwright/test"), { vacationPage } = await import("./vacation-page.ts");
    const browser = await chromium.launch({ channel: "chrome" });
    try {
      const page = await browser.newPage();
      const [name, value] = cookie.split("=");
      await page.context().addCookies([{ name, value, url: origin, httpOnly: true }]);
      await vacationPage(page, origin, bob, process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS);
      const { signaturePage } = await import("./signature-page.ts");
      const { subject, message } = await signaturePage(page, origin, bob, alice, process.env.WORKSPACE_TEST_MAIL_SCREENSHOTS);
      await readSigned(subject, message);
    } finally { await browser.close(); }
  } };
}

// The node runner starts a fresh loopback-only native instance for each database and reads Alice's actual Inbox.
for (const engine of ["sqlite", "postgres"] as const) test(engine + ": shared mailbox rights, personal vacation replies and signatures work on native Stalwart (MAT-02, MAT-16, MAT-17)", {
  skip: !archive || engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL, timeout: 120_000,
}, async t => {
  const scratch = await mkdtemp(join(tmpdir(), "workspace-vacation-"));
  let child: Awaited<ReturnType<typeof startMailTest>>;
  try {
    const asset = STALWART.assets[process.platform + "-" + process.arch];
    const local = await addMailTest({ data: scratch, log() {}, loadClient: async () => ({ stalwartClient }),
      fetch: async (input: Parameters<typeof fetch>[0], options?: RequestInit) => String(input) === releaseUrl(STALWART.version, asset.file)
        ? new Response(await readFile(archive!)) : fetch(input, options) });
    child = await startMailTest(scratch, {});
    assert.ok(child);
    const url = "http://127.0.0.1:" + local.port;
    const client = stalwartClient({ url, user: "admin", secret: local.secret });
    await waitForMailTest(child, local);
    assert.ok((await client.domains()).some(domain => domain.name === "openworkspace.test"));
    async function readSigned(subject: string, text: string) {
        await t.waitFor(async () => { assert.ok((await client.list(alice, 30)).some(item => item.subject === subject)); }, { timeout: 15_000 });
        const matches = (await client.list(alice, 30)).filter(item => item.subject === subject);
        assert.equal(matches.length, 1);
        const mail = (await client.thread({ address: alice }, matches[0].id))?.messages.find(item => item.id === matches[0].id);
        assert.equal(mail?.from, bob);
        assert.equal(mail?.text.replace(/\r\n/g, "\n").trimEnd(), text);
    }
    await t.test("MAT-02: members send, read and lose access to the native shared mailbox", subtest => qualifySharedMailbox(subtest, engine, url, local.secret));
    await qualifyVacation(t, engine, { url, secret: local.secret,
      ...(process.env.WORKSPACE_TEST_MAIL_WEB_ROOT && { web: await webFixture(process.env.WORKSPACE_TEST_MAIL_WEB_ROOT, readSigned) }),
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
    if (child && child.exitCode === null && !child.signalCode) {
      const stopped = once(child, "exit"); child.kill("SIGTERM"); await stopped;
    }
    await rm(scratch, { recursive: true, force: true });
  }
});
