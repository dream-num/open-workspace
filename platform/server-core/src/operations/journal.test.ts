import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { EventEnvelope } from "@open-workspace/core/event";
import { isRevocation, type JournalEntry } from "@open-workspace/core/operations";
import type { AuditRecord } from "../audit.ts";
import { memoryBlobStores } from "../storage.memory.ts";
import { checkJournal, createJournal, directoryTarget, JOURNAL_FILE, journalKey, readJournalExport, storeTarget, syslogTarget } from "./journal.ts";

/*
 * The journal of revocations outside the machine (EN3; ENT-042): what goes into it, its numbers and signatures, a gap
 * or a changed entry reported, and each of its targets.
 */

const key = journalKey(Buffer.alloc(32, 7));
let clock = 1_000;
const now = () => clock++;

function event(type: string, data: Record<string, unknown>, request = "request-1"): EventEnvelope {
  return {
    specversion: "1.0", id: `event-${clock}`, source: "/workspaces/acme/modules/test", type, subject: "file-1", time: new Date(clock).toISOString(), datacontenttype: "application/json",
    data, typeversion: 1, workspace: "acme", module: type.split(".")[0]!, actorid: "ada", actorkind: "person", requestid: request, correlationid: request,
  };
}
const audit = (request: string): AuditRecord => ({
  id: `audit-${request}`, workspace: "acme", at: clock, actor: { id: "ada", name: "Ada", kind: "person" }, channel: "http", capability: "drive.access.revoke", outcome: "done", requestId: request,
});

function temporary(t: { after(fn: () => void): void }) {
  const directory = mkdtempSync(join(tmpdir(), "journal-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("a revocation is an event that removes, suspends or revokes; nothing else is", () => {
  assert.equal(isRevocation({ type: "authorization.access.changed", data: { removed: true } }), true);
  assert.equal(isRevocation({ type: "authorization.access.changed", data: { role: "viewer" } }), false);
  assert.equal(isRevocation({ type: "organization.member.changed", data: { userId: "ada", state: "suspended" } }), true);
  assert.equal(isRevocation({ type: "organization.member.changed", data: { userId: "ada", state: "active" } }), false);
  assert.equal(isRevocation({ type: "drive.drive.member.removed", data: { id: "d", userId: "ada" } }), true);
  assert.equal(isRevocation({ type: "identity.grant.revoked", data: {} }), true);
  assert.equal(isRevocation({ type: "drive.file.created", data: {} }), false);
});

test("each revocation and the audit record of its call are numbered, signed and chained, in a directory", async (t) => {
  const directory = temporary(t);
  const journal = createJournal({ target: directoryTarget(directory), key, now });
  journal.observe(event("drive.file.created", {}));
  journal.observe(event("authorization.access.changed", { type: "drive.file", resource: "file-1", subject: { kind: "user", id: "grace" }, removed: true }, "r1"));
  journal.audited(audit("r1"));
  // The audit record may come first: it waits for its event.
  journal.audited(audit("r2"));
  journal.observe(event("organization.member.changed", { userId: "grace", state: "suspended" }, "r2"));
  journal.audited(audit("unrelated"));
  await journal.flush();

  const lines = readFileSync(join(directory, JOURNAL_FILE), "utf8").trim().split("\n");
  const entries = lines.map((line) => JSON.parse(line) as JournalEntry);
  assert.deepEqual(entries.map((entry) => [entry.seq, entry.kind, entry.event?.type ?? entry.audit?.requestId]), [
    [1, "revocation", "authorization.access.changed"], [2, "audit", "r1"], [3, "revocation", "organization.member.changed"], [4, "audit", "r2"],
  ]);
  assert.equal(entries[0]!.previous, "");
  assert.equal(entries[1]!.previous, entries[0]!.signature);
  const checked = await journal.check();
  assert.deepEqual(checked, { target: directory, readable: true, entries: 4, last: { seq: 4, at: entries[3]!.at }, problems: [] });

  // A second writer, as after a restart, goes on from the last number.
  const again = createJournal({ target: directoryTarget(directory), key, now });
  again.observe(event("identity.grant.revoked", { grant: "g1" }, "r3"));
  await again.flush();
  assert.equal((await again.last())?.seq, 5);
  assert.deepEqual((await again.check()).problems, []);
});

test("a missing entry, a changed one and one from another deployment are reported", async (t) => {
  const directory = temporary(t);
  const journal = createJournal({ target: directoryTarget(directory), key, now });
  for (const request of ["a", "b", "c", "d"]) journal.observe(event("identity.grant.revoked", { grant: request }, request));
  await journal.flush();
  const lines = readFileSync(join(directory, JOURNAL_FILE), "utf8").trim().split("\n");

  const gap = checkJournal(key, [lines[0]!, lines[2]!, lines[3]!]);
  assert.deepEqual(gap.problems.map((problem) => [problem.kind, problem.from, problem.to]), [["gap", 2, 2]]);

  const changed = JSON.parse(lines[1]!) as JournalEntry;
  changed.event!.data = { grant: "someone else's" };
  assert.deepEqual(checkJournal(key, [lines[0]!, JSON.stringify(changed), lines[2]!]).problems.map((problem) => [problem.kind, problem.seq]), [["signature", 2], ["gap", undefined]]);

  const foreign = checkJournal(journalKey(Buffer.alloc(32, 9)), lines);
  assert.equal(foreign.problems.filter((problem) => problem.kind === "signature").length, 4);
  assert.deepEqual(checkJournal(key, ["not an entry", ...lines]).problems.map((problem) => problem.kind), ["unreadable"]);

  // A restore keeps what came after its backup, and checks the chain from there.
  const newer = checkJournal(key, lines, { after: 2 });
  assert.deepEqual(newer.entries.map((entry) => entry.seq), [3, 4]);
  assert.deepEqual(newer.problems, []);
});

test("in a bucket, one object per entry, read back in order", async () => {
  const store = memoryBlobStores().area("journal");
  const journal = createJournal({ target: storeTarget(store, "s3://audit/journal"), key, now });
  for (const request of ["a", "b"]) journal.observe(event("identity.grant.revoked", { grant: request }, request));
  await journal.flush();
  const keys: string[] = [];
  for await (const { key: name } of store.list()) keys.push(name);
  assert.deepEqual(keys.sort(), ["000000000001.json", "000000000002.json"]);
  assert.deepEqual(await journal.check(), { target: "s3://audit/journal", readable: true, entries: 2, last: { seq: 2, at: (await journal.last())!.at }, problems: [] });
});

test("to syslog over UDP, as RFC 5424 messages, with the numbers kept beside the data", async (t) => {
  const directory = temporary(t);
  const collector = createSocket("udp4");
  const received: string[] = [];
  collector.on("message", (message) => received.push(message.toString("utf8")));
  await new Promise<void>((done) => collector.bind(0, "127.0.0.1", done));
  t.after(() => collector.close());
  const address = `syslog://127.0.0.1:${collector.address().port}`;
  const state = join(directory, "journal.syslog.json");
  const journal = createJournal({ target: syslogTarget(address, state), key, now });
  journal.observe(event("identity.grant.revoked", { grant: "a" }, "a"));
  await journal.flush();
  for (let wait = 0; received.length < 1 && wait < 50; wait++) await new Promise((done) => setTimeout(done, 20));
  assert.match(received[0]!, /^<85>1 \S+ \S+ open-workspace - journal - \{/);
  assert.equal((await journal.check()).readable, false);

  // A restart goes on from the number kept; the collector's file is what a restore reads.
  const again = createJournal({ target: syslogTarget(address, state), key, now });
  again.observe(event("identity.grant.revoked", { grant: "b" }, "b"));
  await again.flush();
  for (let wait = 0; received.length < 2 && wait < 50; wait++) await new Promise((done) => setTimeout(done, 20));
  const exported = join(directory, "collected.log");
  writeFileSync(exported, received.join("\n"));
  const read = checkJournal(key, await readJournalExport(exported));
  assert.deepEqual(read.entries.map((entry) => entry.seq), [1, 2]);
  assert.deepEqual(read.problems, []);
});

test("a target that fails loses no number: the entry is written with the next", async () => {
  const lines: string[] = [];
  let failing = true;
  const errors: unknown[] = [];
  const journal = createJournal({
    key, now, onError: (error) => errors.push(error),
    target: {
      where: "flaky",
      async append(line) {
        if (failing) throw new Error("down");
        lines.push(line);
      },
      async read() { return lines; },
    },
  });
  journal.observe(event("identity.grant.revoked", { grant: "a" }, "a"));
  await journal.flush();
  assert.equal(errors.length, 1);
  failing = false;
  journal.observe(event("identity.grant.revoked", { grant: "b" }, "b"));
  await journal.flush();
  assert.deepEqual(lines.map((line) => (JSON.parse(line) as JournalEntry).seq), [1, 2]);
  assert.deepEqual(checkJournal(key, lines).problems, []);
});
