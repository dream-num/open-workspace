import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import type { ImapFlow } from "imapflow";
import { mailClients } from "./testing-mail-clients.ts";
import { ALICE, BOB, nativeMailServer, until } from "./testing-mail-native.ts";

const uid = { uid: true };
const writers = Number(process.env.WORKSPACE_TEST_MAIL_WRITERS ?? 4);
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

async function checkPolling(writer: ImapFlow, reader: ImapFlow) {
  const folder = "Polling";
  const append = async (subject: string) => {
    const saved = await writer.append(folder, Buffer.from("From: " + ALICE + "\r\nSubject: " + subject + "\r\n\r\nBody\r\n"));
    assert.ok(saved && saved.uid);
    return saved.uid;
  };
  await writer.mailboxCreate(folder);
  const original = await append("Original");
  await writer.mailboxOpen(folder);
  await reader.mailboxOpen(folder);
  await reader.noop();
  await reader.noop();

  // The count is unchanged but the selected UID has been replaced.
  assert.ok(await writer.messageDelete(original, uid));
  const replacement = await append("Replacement");
  assert.ok(replacement > original);
  await reader.noop();
  assert.deepEqual(await reader.search({ all: true }, uid), [replacement]);
  await writer.mailboxClose();

  // Removing the last label moves the message to Archive without a
  // mailbox clock tick. The reader must observe the newly assigned UID.
  await reader.mailboxOpen("Archive");
  await reader.noop();
  await reader.noop();
  await writer.mailboxDelete(folder);
  await reader.noop();
  const last = await reader.fetchOne("*", { envelope: true });
  assert.ok(last && last.envelope?.subject === "Replacement");
}

// A sleeping client on the second process must see the first process's
// APPEND before the server's 30-second IDLE poll, then read the shared blob.
async function checkCrossNodeSync(writer: ImapFlow, reader: ImapFlow) {
  const folder = "Cross-node";
  await writer.mailboxCreate(folder);
  await reader.mailboxOpen(folder);
  const changed = once(reader, "exists", { signal: AbortSignal.timeout(5_000) });
  const idle = reader.idle();
  const raw = Buffer.from("From: " + ALICE + "\r\nSubject: Cluster\r\n\r\n" + "x".repeat(4096));
  const [[event], added] = await Promise.all([changed, writer.append(folder, raw)]);
  assert.equal(event.count, 1);
  assert.ok(added && added.uid);
  assert.ok(reader.idling);
  const fetched = await reader.fetchOne(added.uid, { source: true }, uid);
  await idle;
  assert.ok(fetched);
  assert.deepEqual(fetched.source, raw);

  // Dovecot imaptest's expunge2 scenario. A stale sequence number must
  // never redirect a UID FETCH or UID STORE to another message.
  const ids = [added.uid];
  for (let i = 2; i <= 6; i++) {
    const source = Buffer.from("From: " + ALICE + "\r\nSubject: Cluster " + i + "\r\n\r\nBody\r\n");
    const saved = await writer.append(folder, source);
    assert.ok(saved && saved.uid);
    ids.push(saved.uid);
  }
  const selected = await reader.mailboxOpen(folder);
  assert.equal(selected.exists, 6);
  assert.ok(selected.highestModseq);
  await writer.mailboxOpen(folder);
  assert.ok(await writer.messageDelete([ids[0], ids[2]], uid));
  const keep = [ids[1], ids[3]];
  assert.ok(await writer.messageFlagsAdd([ids[3], ids[5]], ["\\Flagged"], uid));
  const updates = await reader.fetchAll(keep, { uid: true, flags: true }, { uid: true, changedSince: selected.highestModseq });
  assert.deepEqual(updates.map((m) => m.uid), [ids[3]]);
  assert.ok(updates[0].flags?.has("\\Flagged"));
  // The previous FETCH did not include the last message. Its new flags
  // must still be visible when addressed by sequence number.
  const tail = await reader.fetchOne("*", { uid: true, flags: true });
  assert.ok(tail && tail.uid === ids[5] && tail.flags?.has("\\Flagged"));
  const rows = await reader.fetchAll(keep, { uid: true, envelope: true }, uid);
  assert.deepEqual(rows.map((m) => m.uid), keep);
  assert.deepEqual(rows.map((m) => m.envelope?.subject), ["Cluster 2", "Cluster 4"]);
  await reader.noop();
  assert.ok(await writer.messageDelete(ids[1], uid));
  assert.ok(await reader.messageFlagsAdd(ids[3], ["\\Seen"], uid));
  // NOOP reconciles pending EXPUNGE responses before checking membership.
  await reader.noop();
  assert.deepEqual(await writer.search({ seen: true }, uid), [ids[3]]);
  assert.deepEqual(await reader.search({ all: true }, uid), ids.slice(3));
  await reader.mailboxClose();
  await writer.mailboxClose();
}

for (const mode of ["sqlite", "postgres", "cluster"] as const) {
  test(mode + ": reconcile mixed SMTP and IMAP writers and racing UID moves", { timeout: 300_000 }, async (t) => {
    assert.ok([4, 8, 16].includes(writers));
    assert.ok(Number.isInteger(batches) && batches > 0 && batches <= 256);
    const fixture = await nativeMailServer(t, mode);
    if (!fixture) return;
    const { ok, ada, grace } = fixture;
    const alice = await ok<Password>("mail.app.password.create", { name: "Load sender" }, ada);
    const bob = await ok<Password>("mail.app.password.create", { name: "Load reader" }, grace);
    const credentials = { user: ALICE, pass: alice.secret };
    const primary = mailClients(fixture, credentials);
    const secondary = fixture.secondary ? mailClients(fixture.secondary, credentials) : primary;
    const reader = { user: BOB, pass: bob.secret };
    // Each group has a two-connection SMTP pool and two independent IMAP
    // sessions. Distribute APPENDs across nodes and alternate the SMTP pools.
    const groups = Array.from({ length: writers / 4 }, (_, i) => ({
      pool: (i % 2 ? secondary : primary).smtp(t, "pool"),
      appenders: [primary.imap(t, reader), secondary.imap(t, reader, "starttls")],
    }));
    const appenders = groups.flatMap((group) => group.appenders);
    for (const client of appenders) await client.connect();
    if (fixture.secondary) await checkCrossNodeSync(appenders[0], appenders[1]);

    const sender = primary.imap(t);
    await sender.connect();
    // Snapshot any welcome mail provisioned by the accounts fixture.
    const initialSender = await until(() => inboxUids(sender), (uids) => uids.length > 0);
    const initialReader = await until(() => inboxUids(appenders[0]), (uids) => uids.length > 0);

    const ids = Array.from({ length: batches * writers }, (_, i) => i);
    const lanes = Array.from({ length: writers }, (_, i) => i);
    const timings: number[] = [];
    const submissions: number[] = [];
    const appends: number[] = [];
    const start = performance.now();
    for (let batch = 0; batch < batches; batch++) {
      const at = performance.now();
      await Promise.all(lanes.map(async (lane) => {
        const began = performance.now();
        const group = groups[Math.floor(lane / 4)];
        const index = batch * writers + lane;
        const messageId = identity(index);
        const subject = "Load " + index;
        const content = payload(index);
        if (lane % 4 < 2) {
          const sent = await group.pool.sendMail({
            from: ALICE, to: BOB, messageId, subject, text: "SMTP " + index,
            attachments: [{ filename: "test.bin", content }],
          });
          submissions.push(performance.now() - began);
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
          const saved = await group.appenders[lane % 4 - 2].append("INBOX", Buffer.from(raw));
          appends.push(performance.now() - began);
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
    t.diagnostic(ids.length + " writes in " + elapsed.toFixed() + " ms, " + writers + "-write batch p95 " + p95.toFixed() + " ms");

    for (const [protocol, samples] of [["SMTP", submissions], ["APPEND", appends]] as const) {
      samples.sort((a, b) => a - b);
      const percentiles = [50, 95, 99].map((p) => samples[Math.ceil(samples.length * p / 100) - 1].toFixed(1));
      t.diagnostic(protocol + " p50/p95/p99 " + percentiles.join("/") + " ms");
    }

    await Promise.all(appenders.map((client) => client.logout()));
    for (const group of groups) group.pool.close();
    const sent = await readFolder(sender, "Sent");
    assert.deepEqual(sent.map((m) => m.envelope?.messageId).sort(), ids.filter((i) => i % 4 < 2).map(identity).sort());
    assert.deepEqual(await inboxUids(sender), initialSender);
    await sender.logout();
    const clients = [primary.imap(t, reader), secondary.imap(t, reader, "starttls")];
    const [left, right] = clients;
    await left.connect();
    const inbox = await readFolder(left, "INBOX", initialReader);
    assert.deepEqual(inbox.map((m) => m.envelope?.messageId).sort(), ids.map(identity).sort());
    await right.connect();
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
    await fixture.secondary?.stop();
    const fresh = primary.imap(t, reader);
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
    const writer = primary.imap(t, reader, "starttls");
    await writer.connect();
    await checkReusedPath(writer, fresh);
    await checkPolling(writer, fresh);
    await checkSearchFlags(writer, fresh);
  });
}
