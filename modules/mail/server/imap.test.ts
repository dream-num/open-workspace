import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { imapProvider } from "./providers/imap.ts";
import type { ProviderAccount } from "./providers/provider.ts";
import { uploadStore } from "./uploads.ts";

/*
 * The IMAP and SMTP provider against the stand-in of tests/support (MAIL-001, MAT-08): folders by their special use,
 * a search on the server, reading without marking, marks and moves when asked, sending over SMTP with a copy in Sent,
 * and a wrong password said as such.
 */

const STANDIN = fileURLToPath(new URL("../../../tests/support/imap-standin.mjs", import.meta.url));
let ports: { imap: number; smtp: number; control: number };
let child: ReturnType<typeof spawn>;
const directory = mkdtempSync(join(tmpdir(), "mail-imap-"));
before(async () => {
  child = spawn(process.execPath, [STANDIN], { stdio: ["ignore", "pipe", "inherit"] });
  ports = JSON.parse(await new Promise<string>((done) => createInterface({ input: child.stdout! }).once("line", done)));
});
after(() => { child.kill(); rmSync(directory, { recursive: true, force: true }); });
const stub = (path: string, input?: object) => fetch(`http://127.0.0.1:${ports.control}/stub/${path}`, {
  method: input ? "POST" : "GET", headers: { "Content-Type": "application/json" }, body: input ? JSON.stringify(input) : undefined,
}).then((answer) => answer.json());

const account = (address: string, password: string): ProviderAccount => ({
  mailbox: {
    workspace: "default", id: address, provider: "imap", kind: "personal", address, name: address, login: address, state: "ok", createdAt: 0, createdBy: "ada",
    settings: { imapHost: "127.0.0.1", imapPort: ports.imap, imapSecurity: "none", smtpHost: "127.0.0.1", smtpPort: ports.smtp, smtpSecurity: "none" },
  },
  credential: password,
});
const raw = (subject: string, from: string, body: string, extra = "") => [`From: ${from}`, "To: ada@old.example", `Subject: ${subject}`, `Message-ID: <${subject.replace(/\W/g, "")}@old.example>`,
  "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", extra, "", body].filter((line, index) => line || index === 7).join("\r\n");

test("an IMAP mailbox is read without marking it, searched on the server, changed when asked, and sends over SMTP (MAT-08)", async () => {
  await stub("reset", {});
  await stub("account", {
    address: "ada@old.example", password: "app-password", folders: [
      { name: "INBOX", messages: [{ raw: raw("Plans", "Grace <grace@old.example>", "The plan for spring."), date: Date.parse("2026-03-01") }, { raw: raw("Lunch", "Bob <bob@old.example>", "Noon?"), flags: ["\\Seen"], date: Date.parse("2026-04-01") }] },
      { name: "Projects/2026", messages: [{ raw: raw("Budget", "Grace <grace@old.example>", "Numbers."), date: Date.parse("2026-02-01") }] },
    ],
  });
  await stub("account", { address: "grace@old.example", password: "grace-password" });
  const provider = imapProvider({ uploads: uploadStore(async () => directory) });
  const ada = account("ada@old.example", "app-password");
  await provider.test(ada);
  await assert.rejects(provider.test(account("ada@old.example", "wrong")), { code: "precondition_failed", name: "CredentialRefused" });

  const folders = await provider.folders(ada);
  assert.deepEqual(folders.map((folder) => [folder.name, folder.role ?? "", folder.total, folder.unread]), [
    ["INBOX", "inbox", 2, 1], ["Sent", "sent", 0, 0], ["Drafts", "drafts", 0, 0], ["Trash", "trash", 0, 0], ["Projects/2026", "", 1, 1],
  ]);
  const inbox = folders[0].id;
  const page = await provider.threads(ada, { mailbox: ada.mailbox.id, folder: inbox });
  assert.deepEqual(page.threads.map((thread) => [thread.subject, thread.unread, thread.from[0].email]), [["Lunch", false, "bob@old.example"], ["Plans", true, "grace@old.example"]]);
  // The whole mailbox, searched on the server: sender and words in the body together.
  assert.deepEqual((await provider.threads(ada, { mailbox: ada.mailbox.id, from: "grace", body: "numbers" })).threads.map((thread) => thread.subject), ["Budget"]);
  assert.deepEqual((await provider.threads(ada, { mailbox: ada.mailbox.id, after: Date.parse("2026-03-15") })).threads.map((thread) => thread.subject), ["Lunch"]);

  // Reading leaves the mark as it was.
  const plans = page.threads[1];
  assert.equal((await provider.message(ada, plans.id)).text?.trim(), "The plan for spring.");
  const before = await stub("state?address=ada@old.example") as { name: string; messages: { subject: string; flags: string[] }[] }[];
  assert.deepEqual(before[0].messages.find((message) => message.subject === "Plans")!.flags, []);
  await provider.update(ada, [plans.id], { unread: false, starred: true });
  const marked = await stub("state?address=ada@old.example") as typeof before;
  assert.deepEqual(marked[0].messages.find((message) => message.subject === "Plans")!.flags, ["\\Flagged", "\\Seen"]);

  // Sending: the recipient gets it, and Sent keeps it with the Message-ID the workspace made.
  const file = await provider.upload(ada, new TextEncoder().encode("a,b"), "text/csv");
  const sent = await provider.send(ada, {
    from: { email: "ada@old.example" }, to: [{ email: "grace@old.example" }], cc: [], bcc: [], subject: "Figures", text: "Attached.",
    attachments: [{ blobId: file, name: "figures.csv", type: "text/csv", size: 3 }], files: [], messageId: "figures-1@old.example",
  }, AbortSignal.timeout(10_000));
  assert.ok(sent.emailId);
  assert.deepEqual(await provider.findSent(ada, "figures-1@old.example"), { emailId: sent.emailId });
  const grace = await stub("state?address=grace@old.example") as typeof before;
  assert.deepEqual(grace[0].messages.map((message) => message.subject), ["Figures"]);
  const copy = await provider.message(ada, sent.emailId!);
  assert.deepEqual(copy.attachments.map((attachment) => attachment.name), ["figures.csv"]);
  assert.equal(new TextDecoder().decode((await provider.blob(ada, copy.attachments[0].blobId)).bytes), "a,b");

  await provider.update(ada, [plans.id], { trash: true });
  assert.deepEqual((await stub("state?address=ada@old.example") as typeof before).find((folder) => folder.name === "Trash")!.messages.map((message) => message.subject), ["Plans"]);
});
