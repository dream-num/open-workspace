import assert from "node:assert/strict";
import { test } from "node:test";
import type { ImapFlow } from "imapflow";
import { mailClients } from "./testing-mail-clients.ts";
import { ALICE, BOB, nativeMailServer, until } from "./testing-mail-native.ts";

const uid = { uid: true };
const batches = Number(process.env.WORKSPACE_TEST_MAIL_BATCHES ?? 8);
type Password = { secret: string };

function payload(index: number) {
  const size = [1, 57, 58, 511, 1025, 4097, 8192][index % 7];
  return Buffer.from(Array.from({ length: size }, (_, i) => (i + index) % 256));
}

// Predict all identities before the server assigns UIDs. Compare multisets so
// that an extra delivery cannot hide a missing message with a different ID.
function identity(index: number) {
  return "<load-" + index + "@openworkspace.test>";
}

async function inboxUids(client: ImapFlow) {
  await client.mailboxOpen("INBOX");
  const uids = await client.search({ all: true }, uid);
  assert.ok(uids);
  await client.mailboxClose();
  return uids;
}

async function readFolder(client: ImapFlow, folder: string, initial: number[] = []) {
  const { exists, highestModseq } = await client.mailboxOpen(folder);
  assert.ok(highestModseq);
  const messages = exists ? await client.fetchAll("1:*", { uid: true, envelope: true, flags: true, bodyParts: ["2"] }) : [];
  assert.equal(messages.length, exists);
  const rows = messages.filter((m) => !initial.includes(m.uid));
  for (const [i, row] of rows.entries()) {
    assert.ok(!i || row.uid > rows[i - 1].uid, "UID order in " + folder);
    const index = Number(row.envelope?.subject?.split(" ")[1]);
    assert.ok(Number.isInteger(index));
    assert.equal(row.envelope?.messageId, identity(index));
    const encoded = row.bodyParts?.get("2");
    assert.ok(encoded);
    assert.deepEqual(Buffer.from(encoded.toString("ascii"), "base64"), payload(index), "attachment " + index);
  }
  return rows;
}

// Expand Dovecot imaptest's search-flags script into the complete truth
// table for the five advertised writable system flags. Each criterion can
// require a flag, exclude it or leave it unconstrained.
async function checkSearchFlags(writer: ImapFlow, reader: ImapFlow) {
  const folder = "Search flags";
  const keys = ["seen", "answered", "flagged", "draft", "deleted"] as const;
  const flags = ["\\Seen", "\\Answered", "\\Flagged", "\\Draft", "\\Deleted"];
  const ids: number[] = [];
  await writer.mailboxCreate(folder);
  for (let mask = 0; mask < 2 ** keys.length; mask++) {
    const subject = mask ? "Flags " + mask : "=?utf-8?Q?A=00B?=";
    const message = Buffer.from("From: " + ALICE + "\r\nSubject: " + subject + "\r\n\r\nBody\r\n");
    const result = await writer.append(folder, message);
    assert.ok(result && result.uid);
    ids.push(result.uid);
  }
  await writer.mailboxOpen(folder);
  await reader.mailboxOpen(folder);
  const first = await reader.fetchOne(ids[0], { envelope: true, source: true }, uid);
  assert.ok(first && first.source?.includes("=?utf-8?Q?A=00B?="));
  assert.equal(first.envelope?.subject, "A\uFFFDB");
  for (const [bit, flag] of flags.entries()) {
    const selected = ids.filter((_, mask) => mask & (1 << bit));
    assert.ok(await writer.messageFlagsAdd(selected, [flag], uid));
  }
  // Only the reader participates in the 243 searches. On slower hosts they
  // outlast an idle writer's socket timeout.
  await writer.logout();
  for (let code = 0; code < 3 ** keys.length; code++) {
    const query: Partial<Record<typeof keys[number], boolean>> = {};
    let required = 0;
    let excluded = 0;
    for (const [bit, key] of keys.entries()) {
      const state = Math.floor(code / 3 ** bit) % 3;
      if (state === 0) continue;
      query[key] = state === 1;
      if (state === 1) required |= 1 << bit;
      else excluded |= 1 << bit;
    }
    const expected = ids.filter((_, mask) => (mask & required) === required && !(mask & excluded));
    assert.deepEqual(await reader.search(code ? query : { all: true }, uid), expected, JSON.stringify(query));
  }
}

// Adapt Dovecot uidvalidity and uidvalidity-rename to two live clients.
async function checkReusedPath(left: ImapFlow, right: ImapFlow) {
  const path = "Generation";
  const renamed = "Renamed";
  const validity = async (folder: string) => {
    const state = await left.status(folder, { uidValidity: true });
    assert.ok(state && state.uidValidity);
    return state.uidValidity;
  };
  await left.mailboxCreate(path);
  const original = await validity(path);
  await right.mailboxRename(path, renamed);
  assert.equal(await validity(renamed), original);
  await right.mailboxCreate(path);
  const replacement = await validity(path);
  assert.notEqual(replacement, original);
  await left.mailboxDelete(path);
  await right.mailboxCreate(path);
  const recreated = await validity(path);
  assert.notEqual(recreated, original);
  assert.notEqual(recreated, replacement);
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(engine + ": reconcile mixed SMTP and IMAP writers and racing UID moves", { timeout: 300_000 }, async (t) => {
    const fixture = await nativeMailServer(t, engine);
    if (!fixture) return;
    assert.ok(Number.isInteger(batches) && batches > 0 && batches <= 256);
    const { ok, ada, grace } = fixture;
    const alice = await ok<Password>("mail.app.password.create", { name: "Load sender" }, ada);
    const bob = await ok<Password>("mail.app.password.create", { name: "Load reader" }, grace);
    const { imap, smtp } = mailClients(fixture, { user: ALICE, pass: alice.secret });
    const reader = { user: BOB, pass: bob.secret };
    const clients = [imap(t, reader), imap(t, reader, "starttls")];
    const pool = smtp(t, "pool");
    for (const client of clients) await client.connect();

    const [left, right] = clients;
    const sender = imap(t);
    await sender.connect();
    // Snapshot any welcome mail provisioned by the accounts fixture.
    const initialSender = await until(() => inboxUids(sender), (uids) => uids.length > 0);
    const initialReader = await until(() => inboxUids(left), (uids) => uids.length > 0);

    const ids = Array.from({ length: batches * 4 }, (_, i) => i);
    const timings: number[] = [];
    const start = performance.now();
    for (let batch = 0; batch < batches; batch++) {
      const at = performance.now();
      // Four in-flight operations, independent of the total test volume.
      await Promise.all([0, 1, 2, 3].map(async (lane) => {
        const index = batch * 4 + lane;
        const messageId = identity(index);
        const subject = "Load " + index;
        const content = payload(index);
        if (lane < 2) {
          const sent = await pool.sendMail({
            from: ALICE, to: BOB, messageId, subject, text: "SMTP " + index,
            attachments: [{ filename: "test.bin", content }],
          });
          assert.deepEqual(sent.accepted, [BOB]);
        } else {
          const raw = [
            "From: " + ALICE, "To: " + BOB, "Message-ID: " + messageId, "Subject: " + subject,
            "MIME-Version: 1.0", "Content-Type: multipart/mixed; boundary=load", "",
            "--load", "Content-Type: text/plain", "", "IMAP " + index, "--load",
            "Content-Type: application/octet-stream", "Content-Transfer-Encoding: base64",
            "Content-Disposition: attachment; filename=test.bin", "",
            ...content.toString("base64").match(/.{1,76}/g)!, "--load--", "",
          ].join("\r\n");
          const saved = await clients[lane - 2].append("INBOX", Buffer.from(raw));
          assert.ok(saved && saved.uid);
        }
      }));
      timings.push(performance.now() - at);
      // Keep the observer active during long sweeps without raising the socket timeout.
      if ((batch + 1) % 8 === 0) await sender.noop();
    }
    const elapsed = performance.now() - start;
    timings.sort((a, b) => a - b);
    const p95 = timings[Math.ceil(timings.length * 0.95) - 1];
    t.diagnostic(ids.length + " writes in " + elapsed.toFixed() + " ms, four-write batch p95 " + p95.toFixed() + " ms");

    const sent = await readFolder(sender, "Sent");
    assert.deepEqual(sent.map((m) => m.envelope?.messageId).sort(), ids.filter((i) => i % 4 < 2).map(identity).sort());
    assert.deepEqual(await inboxUids(sender), initialSender);
    await sender.logout();
    const inbox = await readFolder(left, "INBOX", initialReader);
    assert.deepEqual(inbox.map((m) => m.envelope?.messageId).sort(), ids.map(identity).sort());
    await right.mailboxOpen("INBOX");
    const source = inbox.map((m) => m.uid);
    const stores = await Promise.all([
      left.messageFlagsAdd(source, ["\\Seen"], uid),
      right.messageFlagsAdd(source, ["\\Flagged"], uid),
    ]);
    assert.deepEqual(stores, [true, true]);
    const targets = ["Archive", "Trash"];
    const clocks: bigint[] = [];
    for (const path of targets) {
      const state = await left.status(path, { highestModseq: true });
      assert.ok(state && state.highestModseq);
      clocks.push(state.highestModseq);
    }

    // Both commands refer to the same snapshot. Each source UID has one owner.
    const moves = await Promise.all(clients.map((client, i) => client.messageMove(source, targets[i], uid)));
    await Promise.all(clients.map((client) => client.logout()));
    const fresh = imap(t, reader);
    await fresh.connect();
    assert.deepEqual(await inboxUids(fresh), initialReader);
    const destinations = [];
    for (const path of targets) destinations.push(await readFolder(fresh, path));
    assert.deepEqual(destinations.flat().map((m) => m.envelope?.messageId).sort(), ids.map(identity).sort());
    const original = Object.fromEntries(inbox.map((m) => [m.envelope!.messageId!, m.uid]));
    for (const [i, rows] of destinations.entries()) {
      const move = moves[i];
      assert.ok(move);
      assert.equal(move.uidMap?.size ?? 0, rows.length);
      for (const row of rows) {
        assert.equal(move.uidMap?.get(original[row.envelope!.messageId!]), row.uid);
        assert.ok(row.flags?.has("\\Seen") && row.flags.has("\\Flagged"));
      }
      if (!rows.length) continue;
      await fresh.mailboxOpen(targets[i]);
      const delta = await fresh.fetchAll("1:*", { uid: true, flags: true }, { changedSince: clocks[i] });
      assert.deepEqual(delta.map((m) => m.uid), rows.map((m) => m.uid), "moved mail missing from incremental sync");
    }
    const writer = imap(t, reader, "starttls");
    await writer.connect();
    await checkReusedPath(writer, fresh);
    await checkSearchFlags(writer, fresh);
  });
}
