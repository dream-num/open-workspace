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
import { accountsServer } from "./testing.ts";

/*
 * Bringing old mail in (E8, MAT-11 to MAT-15) through the server's ways in: from the stand-in IMAP server of
 * tests/support into a mailbox of the local test, whose Stalwart is the stand-in too, as a task of the workspace's
 * queues. The source's state is read from the stand-in before and after, to show it was only read.
 */

const support = (name: string) => fileURLToPath(new URL(`../../../tests/support/${name}`, import.meta.url));
let old: { imap: number; smtp: number; control: number; stop(): void };
before(async () => {
  const child = spawn(process.execPath, [support("imap-standin.mjs")], { stdio: ["ignore", "pipe", "inherit"] });
  old = { ...JSON.parse(await new Promise<string>((done) => createInterface({ input: child.stdout! }).once("line", done))), stop: () => child.kill() };
});
after(() => old.stop());
const stub = (path: string, input?: object) => fetch(`http://127.0.0.1:${old.control}/stub/${path}`, {
  method: input ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined,
}).then((answer) => answer.json());

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAAJJRU5ErkJggg==";
const plain = (id: string, subject: string, from = "Grace <grace@old.example>") =>
  `From: ${from}\r\nTo: Ada <ada@old.example>\r\nSubject: ${subject}\r\nMessage-ID: <${id}@old.example>\r\nDate: Mon, 02 Mar 2026 10:00:00 +0000\r\n\r\n${subject}, the body.`;
const rich = [
  "From: Grace <grace@old.example>", "To: Ada <ada@old.example>", "Subject: Quarterly report", "Message-ID: <report@old.example>", "Date: Tue, 03 Mar 2026 09:00:00 +0000",
  "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="outer"', "", "--outer", 'Content-Type: multipart/related; boundary="inner"', "", "--inner",
  "Content-Type: text/html; charset=utf-8", "", '<p>The report, with our logo <img src="cid:logo@old"></p>', "--inner", "Content-Type: image/png", "Content-ID: <logo@old>",
  "Content-Transfer-Encoding: base64", "Content-Disposition: inline", "", PIXEL, "--inner--", "--outer", "Content-Type: text/csv; name=figures.csv",
  "Content-Disposition: attachment; filename=figures.csv", "", "a,b", "--outer--", "",
].join("\r\n");
const day = (text: string) => Date.parse(text);

async function server(context: TestContext) {
  const data = mkdtempSync(join(tmpdir(), "workspace-mail-import-"));
  const composed = await compose(readConfig({
    WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_MAIL_STALWART_COMMAND: `"${process.execPath}" "${support("stalwart-standin.mjs")}"`,
  }));
  context.after(async () => { await composed.close(); rmSync(data, { recursive: true, force: true }); });
  const seen: string[] = [];
  const capability = async (id: string, input: object = {}) => {
    const response = await composed.app.inject({ method: "POST", url: `/workspace-api/capabilities/${id}`, payload: input });
    seen.push(response.body);
    return { status: response.statusCode, body: response.json() };
  };
  const waited = async (task: string) => {
    for (let tries = 0; tries < 400; tries++) {
      const state = (await capability("workspace.task.get", { id: task })).body.state;
      if (["done", "failed", "cancelled"].includes(state)) return state;
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error("The task did not end.");
  };
  assert.equal(await waited((await capability("mail.test.start")).body.id), "done");
  const instance = (await capability("mail.instance.get")).body as { address: string };
  const [alice] = (await capability("mail.mailbox.list")).body as { id: string; address: string }[];
  const target = (address: string) => fetch(`${instance.address}/stub/emails?address=${address}`).then((answer) => answer.json()) as Promise<{ subject: string; messageId: string; folders: string[]; receivedAt: string; keywords: Record<string, boolean>; attachments: number }[]>;
  const imported = async (id: string) => {
    const view = (await capability("mail.import.get", { id })).body;
    if (view.task) await waited(view.task);
    return (await capability("mail.import.get", { id })).body;
  };
  return { capability, waited, imported, target, alice, seen };
}

async function oldMailbox() {
  await stub("reset", {});
  await stub("account", {
    address: "ada@old.example", password: "old-app-password", folders: [
      { name: "INBOX", messages: [{ raw: plain("hello", "Hello"), flags: ["\\Seen"], date: day("2026-03-02T10:00:00Z") }, { raw: rich, date: day("2026-03-03T09:00:00Z") }, { raw: plain("twice", "In two folders"), flags: ["\\Flagged"], date: day("2026-03-04T08:00:00Z") }] },
      { name: "Sent", specialUse: "\\Sent", messages: [{ raw: plain("reply", "Re: Hello", "Ada <ada@old.example>"), flags: ["\\Seen", "\\Answered"], date: day("2026-03-02T11:00:00Z") }] },
      { name: "Projects/2026", messages: [{ raw: plain("twice", "In two folders"), flags: ["\\Flagged"], date: day("2026-03-04T08:00:00Z") }] },
      { name: "[Gmail]/All Mail", specialUse: "\\All", messages: [{ raw: plain("hello", "Hello"), flags: ["\\Seen"], date: day("2026-03-02T10:00:00Z") }] },
    ],
  });
}
const source = { address: "ada@old.example", host: "127.0.0.1", port: 0, security: "none", password: "old-app-password" };

test("MAT-11 and MAT-15: old mail arrives once, whole, with its dates, marks and folders, one message in two folders; the source is as before, and the mail is found", async (context) => {
  await oldMailbox();
  const { capability, imported, target, alice, seen } = await server(context);
  const before = await stub("state?address=ada@old.example");
  const made = await capability("mail.import.create", { source: { ...source, port: old.imap }, target: alice.id });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const planned = Object.fromEntries(made.body.folders.map((folder: { folder: string; target: string; source: number }) => [folder.folder, [folder.target, folder.source]]));
  // Gmail's All Mail is a view, not a folder of its own: it is left out.
  assert.deepEqual(planned, { INBOX: ["inbox", 3], Sent: ["sent", 1], Drafts: ["drafts", 0], Trash: ["trash", 0], "Projects/2026": ["Projects/2026", 1] });
  await capability("mail.import.start", { id: made.body.id });
  const done = await imported(made.body.id);
  assert.equal(done.state, "done", JSON.stringify(done));
  assert.deepEqual(done.totals, { source: 5, copied: 4, skipped: 1, failed: 0 });
  assert.equal(done.indexed, true);

  const emails = (await target("alice@openworkspace.test")).filter((email) => email.messageId?.endsWith("@old.example"));
  assert.deepEqual(emails.map((email) => email.subject).sort(), ["Hello", "In two folders", "Quarterly report", "Re: Hello"]);
  const twice = emails.find((email) => email.subject === "In two folders")!;
  assert.deepEqual(twice.folders.sort(), ["2026", "Inbox"]);
  assert.deepEqual(twice.keywords, { $flagged: true });
  assert.equal(emails.find((email) => email.subject === "Hello")!.receivedAt, "2026-03-02T10:00:00.000Z");
  assert.deepEqual(emails.find((email) => email.subject === "Re: Hello")!.folders, ["Sent"]);
  assert.deepEqual(emails.find((email) => email.subject === "Re: Hello")!.keywords, { $seen: true, $answered: true });
  assert.equal(emails.find((email) => email.subject === "Quarterly report")!.attachments, 2);
  // The source has the same messages, folders and marks as before.
  assert.deepEqual(await stub("state?address=ada@old.example"), before);
  // The person was told, in their mailbox.
  assert.ok((await target("alice@openworkspace.test")).some((email) => email.subject === "Your old mail has been copied"));

  // Found by sender, a range of dates and attachments together (MAT-15).
  const found = (await capability("mail.thread.list", { mailbox: alice.id, from: "grace", hasAttachment: true, after: day("2026-03-01"), before: day("2026-03-05") })).body;
  assert.deepEqual(found.threads.map((thread: { subject: string }) => thread.subject), ["Quarterly report"]);
  const [report] = (await capability("mail.thread.get", { mailbox: alice.id, thread: found.threads[0].threadId })).body.messages;
  assert.match(report.html, /src="\/workspace-api\/mail\/mailboxes\/[^"]+\/blobs\/[^"]+\?type=image%2Fpng"/);
  assert.deepEqual(report.attachments.filter((attachment: { inline: boolean }) => !attachment.inline).map((attachment: { name: string }) => attachment.name), ["figures.csv"]);
  // In a shared mailbox, only its own messages are found.
  const shared = (await capability("mail.account.create", { address: "archive@openworkspace.test", kind: "shared" })).body;
  const [me] = (await capability("organization.member.list")).body as { userId: string }[];
  assert.equal((await capability("mail.member.set", { mailbox: shared.id, user: me.userId, read: true })).status, 200);
  assert.deepEqual((await capability("mail.thread.list", { mailbox: shared.id, from: "grace" })).body.threads, []);
  for (const text of seen) assert.doesNotMatch(text, /old-app-password/);
});

test("MAT-12 and MAT-13: stopped and run again, nothing is copied twice and the counts add up; a forced failure is retried alone; what came later is copied next time", async (context) => {
  await oldMailbox();
  const { capability, imported, target, alice, waited } = await server(context);
  const made = (await capability("mail.import.create", { source: { ...source, port: old.imap }, target: alice.id })).body;
  // The first fetch is held long enough to stop the import while it waits: that message is still copied, and no
  // other is. Stopping is checked before each message, so this does not depend on how fast the machine is.
  await stub("hold", { ms: 1_500 });
  const before = (await stub("fetches") as { fetches: number }).fetches;
  const started = (await capability("mail.import.start", { id: made.id })).body;
  for (let tries = 0; tries < 400 && (await stub("fetches") as { fetches: number }).fetches === before; tries++) await new Promise((done) => setTimeout(done, 25));
  const stopped = (await capability("mail.import.stop", { id: made.id })).body;
  assert.equal(stopped.state, "stopped");
  await waited(started.task);
  const middle = (await capability("mail.import.get", { id: made.id })).body;
  assert.deepEqual([middle.state, middle.totals.copied], ["stopped", 1], "stopped in the middle");
  await stub("hold", { ms: 0 });
  await capability("mail.import.start", { id: made.id });
  const resumed = await imported(made.id);
  assert.equal(resumed.state, "done", JSON.stringify(resumed));
  assert.equal(resumed.totals.copied + resumed.totals.skipped + resumed.totals.failed, resumed.totals.source);
  const subjects = () => target("alice@openworkspace.test").then((emails) => emails.filter((email) => email.messageId?.endsWith("@old.example")).map((email) => email.subject).sort());
  assert.deepEqual(await subjects(), ["Hello", "In two folders", "Quarterly report", "Re: Hello"]);

  // A message the source fails to give is reported without its content, and retried alone.
  const { uid } = await stub("add", { address: "ada@old.example", folder: "INBOX", raw: plain("broken", "Broken"), date: day("2026-03-05T08:00:00Z") }) as { uid: number };
  await stub("fail", { folder: "INBOX", uid, times: 1 });
  await capability("mail.import.start", { id: made.id });
  const first = await imported(made.id);
  assert.deepEqual(first.failures.map((failure: { folder: string; uid: number }) => [failure.folder, failure.uid]), [["INBOX", uid]]);
  assert.doesNotMatch(JSON.stringify(first.failures), /Broken|Grace|body/);
  await capability("mail.import.start", { id: made.id, onlyFailed: true });
  const retried = await imported(made.id);
  assert.deepEqual([retried.state, retried.failures], ["done", []]);
  assert.deepEqual(await subjects(), ["Broken", "Hello", "In two folders", "Quarterly report", "Re: Hello"]);

  // A message delivered to the old mailbox afterwards comes with the next run; the others stay once.
  await stub("add", { address: "ada@old.example", folder: "INBOX", raw: plain("later", "Later"), date: day("2026-03-06T08:00:00Z") });
  await capability("mail.import.start", { id: made.id });
  await imported(made.id);
  assert.deepEqual(await subjects(), ["Broken", "Hello", "In two folders", "Later", "Quarterly report", "Re: Hello"]);
});

test("MAT-14: an expired source credential stops the import with why; ending it erases its credential; nothing answers a password, a subject or a body", async (context) => {
  await oldMailbox();
  const { capability, imported, alice, seen } = await server(context);
  const made = (await capability("mail.import.create", { source: { ...source, port: old.imap }, target: alice.id })).body;
  assert.equal(made.source.credential, "given");
  await stub("password", { address: "ada@old.example", password: "changed" });
  await capability("mail.import.start", { id: made.id });
  const failed = await imported(made.id);
  assert.equal(failed.state, "failed");
  assert.match(failed.reason, /^The source refused its credential: reconnect the source/);
  const ended = (await capability("mail.import.end", { id: made.id })).body;
  assert.deepEqual([ended.state, ended.source.credential], ["ended", "erased"]);
  assert.equal((await capability("mail.import.start", { id: made.id })).status, 409);
  for (const text of seen) assert.doesNotMatch(text, /old-app-password|changed|the body/);
});

test("MAT-14: a person who does not administer cannot bring mail in or read another's import", async (context) => {
  const { person, capability } = await accountsServer(context);
  const ada = await person("ada", "member");
  for (const [id, input] of [["mail.import.list", {}], ["mail.import.create", { source: { ...source, port: 1 }, target: "x" }], ["mail.import.start", { id: "x" }], ["mail.import.get", { id: "x" }]] as const) {
    assert.equal((await capability(id, input, ada)).status, 403, id);
  }
});
