import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { buffer } from "node:stream/consumers";
import { test } from "node:test";
import type { ImapFlow } from "imapflow";
import { mailClients } from "./testing-mail-clients.ts";
import { ALICE, BOB, SUPPORT, nativeMailServer, until } from "./testing-mail-native.ts";

type AppPassword = { appPassword: { id: string }; secret: string };
const uid = { uid: true };

async function append(client: ImapFlow, path: string, subject: string, body = "Hello", from = ALICE) {
  const source = Buffer.from(`From: ${from}\r\nTo: ${BOB}\r\nSubject: ${subject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`);
  const result = await client.append(path, source);
  assert.ok(result && result.uid && result.uidValidity);
  return result.uid;
}

test("Node clients against open-workspace-mail", { timeout: 120_000 }, async (t) => {
  const server = await nativeMailServer(t, "sqlite");
  if (!server) return;
  const { ok, ada, grace, peer } = server;
  await ok("mail.shared.create", { address: SUPPORT, name: "Support" });
  await ok("mail.shared.member.set", { mailbox: SUPPORT, user: "grace", read: true, sendAs: false, manage: false });
  const sender = await ok<AppPassword>("mail.app.password.create", { name: "Node sender" }, ada);
  const reader = await ok<AppPassword>("mail.app.password.create", { name: "Node reader" }, grace);
  const bob = { user: BOB, pass: reader.secret };
  const { imap, smtp } = mailClients(server, { user: ALICE, pass: sender.secret });

  await t.test("NC-01: discover namespaces, extensions and special folders over both TLS modes", async (t) => {
    for (const mode of ["tls", "starttls"] as const) {
      const client = imap(t, bob, mode);
      await client.connect();
      assert.ok(client.secureConnection);
      assert.equal(client.serverInfo?.name, "open-workspace-mail");
      for (const name of ["IDLE", "CONDSTORE", "UIDPLUS", "MOVE", "NAMESPACE", "SPECIAL-USE", "LITERAL+"]) {
        assert.ok(client.capabilities.has(name), name);
      }
      assert.deepEqual(client.namespaces?.personal, [{ prefix: "", delimiter: "/" }]);
      assert.deepEqual(client.namespaces?.shared, [{ prefix: "Shared/", delimiter: "/" }]);
      const folders = await client.list();
      for (const folder of ["Sent", "Drafts", "Trash", "Junk", "Archive"]) {
        assert.equal(folders.find((item) => item.path === (folder === "Junk" ? "Spam" : folder))?.specialUse, `\\${folder}`);
      }
      assert.equal(await smtp(t, mode).verify(), true);
    }
  });

  await t.test("NC-02: refuse cleartext login and submission before STARTTLS", async (t) => {
    const client = imap(t, bob, "plain");
    await assert.rejects(client.connect(), /Login is disabled/);
    assert.ok(client.capabilities.has("LOGINDISABLED"));
    await assert.rejects(smtp(t, "plain").verify(), { responseCode: 530, command: "AUTH PLAIN" });
    await assert.rejects(smtp(t, "plain", null).sendMail({ from: ALICE, to: BOB, text: "Reject" }),
      { responseCode: 530, command: "MAIL FROM" });
  });

  await t.test("NC-03: deliver multipart mail, inline image, UTF-8 attachment and a blind copy", async (t) => {
    const subject = "季度报表 2026";
    const filename = "季度报表-2026.pdf";
    const pdf = Buffer.from("%PDF-1.4\n%\x80\x81\xfe\xff\n%%EOF", "latin1");
    const logo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    const sent = await smtp(t).sendMail({
      from: ALICE, to: BOB, bcc: SUPPORT, subject, text: "Report", html: '<p>Report</p><img src="cid:logo">',
      attachments: [{ filename: "logo.png", cid: "logo", content: logo }, { filename, content: pdf }],
    });
    assert.deepEqual(sent.accepted.sort(), [BOB, SUPPORT]);
    const client = imap(t, bob);
    await client.connect();
    await client.mailboxOpen("INBOX");
    const message = await client.fetchOne("*", { envelope: true, bodyStructure: true, source: true });
    assert.ok(message && message.source);
    assert.equal(message.envelope?.subject, subject);
    assert.equal(message.envelope?.from?.[0].address, ALICE);
    assert.doesNotMatch(message.source.toString(), /^bcc:/im);
    assert.equal(message.bodyStructure?.type, "multipart/mixed");
    const [alternative, attachment] = message.bodyStructure.childNodes!;
    assert.equal(alternative.type, "multipart/alternative");
    const [plain, related] = alternative.childNodes!;
    assert.equal(plain.type, "text/plain");
    assert.equal(related.type, "multipart/related");
    const [html, inline] = related.childNodes!;
    assert.equal(html.type, "text/html");
    assert.equal(inline.id, "logo");
    assert.equal(attachment.dispositionParameters?.filename, filename);
    for (const [part, bytes] of [[inline, logo], [attachment, pdf]] as const) {
      assert.ok(part.part);
      const download = await client.download(message.uid, part.part, uid);
      assert.ok(download.content);
      assert.deepEqual(await buffer(download.content), bytes);
    }
    await client.mailboxOpen("Shared/" + SUPPORT + "/INBOX");
    const blind = await client.fetchOne("*", { envelope: true });
    assert.ok(blind && blind.envelope?.messageId === sent.messageId);
    const alice = imap(t);
    await alice.connect();
    await alice.mailboxOpen("Sent");
    const copy = await alice.fetchOne("*", { envelope: true });
    assert.ok(copy && copy.envelope?.messageId === sent.messageId);
  });

  await t.test("NC-04: reuse a two-connection SMTPS pool and preserve signed outbound mail", async (t) => {
    const transport = smtp(t, "pool");
    const to = "peer@remote-peer.test";
    const messages = await Promise.all([1, 2, 3].map(async (n) => {
      const subject = "NC-04 pooled " + n;
      const text = ".line\r\n..second\r\n" + String(n).repeat(900);
      const { messageId } = await transport.sendMail({ from: ALICE, to, subject, text, textEncoding: "quoted-printable" });
      return { messageId, subject, text };
    }));
    const delivered = await until(async () => peer.received.filter((m) => m.rcptTo.includes(to)), (list) => list.length >= 3);
    assert.equal(delivered.length, 3);
    const client = imap(t);
    await client.connect();
    await client.mailboxOpen("Sent");
    const copies = await client.fetchAll("1:*", { envelope: true });
    for (const { messageId, subject, text } of messages) {
      const wire = delivered.find((entry) => entry.data.includes(messageId));
      assert.ok(wire);
      assert.equal(wire.mailFrom, ALICE);
      const header = wire.data.split("\r\n\r\n")[0].replace(/\r\n[ \t]+/g, " ");
      assert.match(header, /^DKIM-Signature: .*d=openworkspace\.test;.*b=[A-Za-z0-9+/]/im);
      assert.ok(header.includes("Subject: " + subject));
      const body = wire.data.slice(wire.data.indexOf("\r\n\r\n") + 4);
      assert.match(body, /^\.\.line\r\n\.\.\.second\r\n/);
      // DKIM covers the encoded MIME body after SMTP dot unstuffing, before decoding soft breaks.
      const encoded = body.replace(/^\.\./gm, ".").replace(/\r\n$/, "");
      const digest = createHash("sha256").update(encoded + "\r\n").digest("base64");
      assert.equal(/\bbh=([^;]+)/.exec(header)?.[1].replace(/\s/g, ""), digest);
      assert.equal(encoded.replace(/=\r\n/g, ""), text);
      assert.equal(copies.filter((m) => m.envelope?.messageId === messageId).length, 1);
    }
  });

  await t.test("NC-05: deny a forged sender and invalid application passwords", async (t) => {
    await assert.rejects(smtp(t).sendMail({ from: BOB, to: ALICE, subject: "Unauthorized", text: "Reject" }),
      { responseCode: 553, command: "MAIL FROM" });
    const invalid = { user: ALICE, pass: "invalid-app-password" };
    await assert.rejects(imap(t, invalid).connect(), { authenticationFailed: true });
    await assert.rejects(smtp(t, "starttls", invalid).verify(), { responseCode: 535 });
  });

  await t.test("NC-06: IDLE wakes within five seconds and FETCH resumes the session", async (t) => {
    const client = imap(t, bob);
    await client.connect();
    const { exists } = await client.mailboxOpen("INBOX");
    const changed = once(client, "exists", { signal: AbortSignal.timeout(5_000) });
    const idle = client.idle();
    const subject = "NC-06 live notification";
    const [[event]] = await Promise.all([changed, smtp(t).sendMail({ from: ALICE, to: BOB, subject, text: "Wake up" })]);
    assert.equal(event.count, exists + 1);
    assert.ok(client.idling);
    const message = await client.fetchOne(event.count, { envelope: true });
    await idle;
    assert.ok(message && message.envelope?.subject === subject);
  });

  await t.test("NC-07: append a large literal, copy and move by UID, rename and delete a folder", async (t) => {
    const client = imap(t);
    await client.connect();
    const folder = "Projects/Q4";
    await client.mailboxCreate(folder);
    const body = "x".repeat(128 * 1024);
    const original = await append(client, "INBOX", "Large literal", body);
    await client.mailboxOpen("INBOX");
    const copy = await client.messageCopy(original, "Archive", uid);
    assert.ok(copy && copy.uidMap?.get(original));
    const move = await client.messageMove(original, folder, uid);
    assert.ok(move && move.uidMap?.get(original));
    assert.deepEqual(await client.search({ uid: String(original) }, uid), []);
    for (const [path, result] of [["Archive", copy], [folder, move]] as const) {
      await client.mailboxOpen(path);
      const saved = await client.fetchOne(result.uidMap!.get(original)!, { source: true }, uid);
      assert.ok(saved && saved.source?.includes(body));
    }
    await client.mailboxClose();
    await client.mailboxRename(folder, "Projects/Done");
    assert.equal((await client.mailboxOpen("Projects/Done")).exists, 1);
    await client.mailboxDelete("Projects/Done");
    assert.ok(!(await client.list()).some((item) => item.path.startsWith("Projects/")));
    await assert.rejects(client.mailboxDelete("INBOX"), { serverResponseCode: "NOPERM" });
  });

  await t.test("NC-08: CONDSTORE returns only changed UIDs and UID EXPUNGE preserves other deleted mail", async (t) => {
    const client = imap(t);
    await client.connect();
    const path = "Sync";
    await client.mailboxCreate(path);
    const first = await append(client, path, "First");
    const second = await append(client, path, "Second");
    const { highestModseq } = await client.mailboxOpen(path);
    assert.ok(highestModseq && client.enabled.has("CONDSTORE"));
    assert.ok(await client.messageFlagsAdd(second, ["\\Seen", "\\Flagged"], uid));
    const changed = await client.fetchAll("1:*", { flags: true, uid: true }, { uid: true, changedSince: highestModseq });
    assert.deepEqual(changed.map((m) => m.uid), [second]);
    assert.ok(changed[0].modseq && changed[0].modseq > highestModseq);
    assert.ok(changed[0].flags?.has("\\Seen") && changed[0].flags.has("\\Flagged"));
    assert.ok(await client.messageFlagsRemove(second, ["\\Seen"], uid));
    assert.deepEqual(await client.search({ seen: false, flagged: true }, uid), [second]);
    assert.ok(await client.messageFlagsSet(first, ["\\Deleted"], uid));
    assert.ok(await client.messageDelete(second, uid));
    assert.deepEqual(await client.search({ all: true }, uid), [first]);
    assert.deepEqual(await client.search({ deleted: true }, uid), [first]);
  });

  await t.test("NC-09: combine UTF-8 subject and body, sender, flags and size in SEARCH", async (t) => {
    const client = imap(t);
    await client.connect();
    const path = "Search";
    await client.mailboxCreate(path);
    const first = await append(client, path, "季度报告", "东京预算");
    const second = await append(client, path, "季度预测", "东京预算 " + "x".repeat(2048));
    const third = await append(client, path, "Meeting", "东京会议", BOB);
    await client.mailboxOpen(path);
    assert.ok(await client.messageFlagsSet(second, ["\\Seen", "\\Flagged"], uid));
    assert.deepEqual(await client.search({ subject: "季度", body: "预算" }, uid), [first, second]);
    assert.deepEqual(await client.search({ body: "东京", seen: false }, uid), [first, third]);
    const query = { seen: true, flagged: true, from: ALICE, subject: "季度", body: "预算", larger: 1024 };
    assert.deepEqual(await client.search(query, uid), [second]);
    assert.deepEqual(await client.search({ ...query, from: BOB }, uid), []);
    assert.deepEqual(await client.search({ ...query, larger: 4096 }, uid), []);
  });

  await t.test("NC-10: read shared mail, deny writes and reject the revoked password on reconnect", async (t) => {
    const path = "Shared/" + SUPPORT + "/INBOX";
    const { messageId } = await smtp(t).sendMail({ from: ALICE, to: SUPPORT, subject: "Ticket", text: "Help" });
    const client = imap(t, bob);
    await client.connect();
    await client.mailboxOpen(path);
    const message = await client.fetchOne("*", { envelope: true });
    assert.ok(message && message.envelope?.messageId === messageId);
    await assert.rejects(append(client, path, "Forbidden"), { serverResponseCode: "NOPERM" });
    const revoked = await ok("mail.app.password.revoke", { id: reader.appPassword.id }, grace);
    assert.equal(revoked.revoked, true);
    await assert.rejects(imap(t, bob).connect(), { authenticationFailed: true });
  });
});
