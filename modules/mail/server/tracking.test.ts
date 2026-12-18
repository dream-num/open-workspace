import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { ConfigValue } from "@open-workspace/core/configuration";
import type { Documents } from "@open-workspace/server-core/documents";
import { memoryMail } from "./memory.ts";
import { parseMessage } from "./mime.ts";
import { writeMsg } from "./msg-fixture.ts";
import { REMOTE_USER_AGENT, remoteFetcher, testRemoteHosts } from "./remote.ts";
import { nativeProvider } from "./providers/native.ts";
import { createMail } from "./service.ts";
import { mailSettingsOf } from "./settings.ts";

/*
 * E4 against the native mail stand-in of tests/support: each recipient's delivery and the Admin
 * search, with a success, a temporary and a permanent failure, and a retry after a timeout that sends once (MAT-03);
 * a message as an .eml, attached whole and opened in place with its inline picture and its file, an Outlook .msg passed
 * on as it is and opened in place the same way, a damaged one refused with why, and a sheet card drawn for each reader with nothing of the sheet in the message (MAT-04, MAT-09); remote
 * pictures held back and fetched by the workspace on request (MAT-10); what the native mail server's queue says of a recipient
 * (MAIL-031). What a person sees is in tests/mail.spec.ts.
 */

const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));
const SECRET = "stand-in-admin-secret";
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test";
const ORIGIN = "https://workspace.example";

async function launch(context: TestContext, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET, ...env }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

const as = (id: string, role: "owner" | "admin" | "member" = "member"): ExecutionContext => ({
  workspace: "default", role, actor: { kind: "person", id, name: id[0].toUpperCase() + id.slice(1) }, scopes: ["read", "write"], channel: "http", requestId: `request-${id}`,
} as unknown as ExecutionContext);

/** Drive as the port answers it: Hedy and Ada may open the sheet, Hedy may share it, nobody else may. */
const sheet = { id: "sheet-1", name: "Budget 2027", kind: "sheet" };
const documents = {
  find: async (caller: { user: string }, id: string) => id === sheet.id && ["hedy", "ada"].includes(caller.user) ? sheet : undefined,
  allowed: async (caller: { user: string }, id: string, action: string) => id === sheet.id && (caller.user === "hedy" || (caller.user === "ada" && action === "read")),
} as unknown as Documents;

function setUp(url: string, options: { timeoutMs?: number; fetch?: typeof fetch; fetchRemote?: Parameters<typeof createMail>[0]["fetchRemote"]; directory?: Parameters<typeof createMail>[0]["directory"] } = {}) {
  const values: Record<string, ConfigValue> = { "mail.native.mode": "test", "mail.native.url": url };
  const settings = mailSettingsOf({ value: async <T extends ConfigValue>(key: string) => values[key] as T | undefined, secret: async () => SECRET });
  const published: { type: string; data: Record<string, unknown> }[] = [];
  const repository = memoryMail();
  const people = ["ada", "grace", "hedy"].map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) }));
  const mail = createMail({
    settings, repository, provider: nativeProvider((workspace) => settings.nativeConnection(workspace), { timeoutMs: options.timeoutMs, ...(options.fetch ? { fetch: options.fetch } : {}) }),
    events: { publish: async (_context: unknown, type: string, data: Record<string, unknown>) => { published.push({ type, data }); } } as never,
    people: async (_workspace, ids) => people.filter((person) => ids.includes(person.id)), wait: async () => {},
    documents, directory: options.directory, origin: () => ORIGIN, ...(options.fetchRemote ? { fetchRemote: options.fetchRemote } : {}),
  });
  return { mail, published, repository };
}

/** Puts a message with HTML, an inline picture and a file straight into a mailbox, as another mail program's would arrive. */
async function seed(url: string, address: string, message: { from: string; subject: string; text: string; html?: string; picture?: string; file?: { name: string; type: string; bytes: Buffer } }) {
  const headers = { authorization: `Bearer ${SECRET}`, "x-workspace-id": "default", "content-type": "application/json" };
  const mbxList = (await (await fetch(`${url}/internal/v1/mailboxes?workspaceId=default&address=${encodeURIComponent(address)}`, { headers })).json()) as { mailboxes: { id: string }[] };
  const mailboxId = mbxList.mailboxes[0].id;
  const crlf = "\r\n";
  const b64 = (buf: Buffer | string) => Buffer.from(buf).toString("base64");
  const mix = "seed-mix-track";
  const alt = "seed-alt-track";
  const parts: string[] = [];
  if (message.html) {
    parts.push([
      `Content-Type: multipart/alternative; boundary="${alt}"`, "",
      `--${alt}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(message.text),
      `--${alt}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(message.html),
      `--${alt}--`,
    ].join(crlf));
  } else {
    parts.push(["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(message.text)].join(crlf));
  }
  if (message.picture) {
    parts.push([
      "Content-Type: image/png",
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: inline; filename="logo.png"',
      "Content-ID: <logo@sender>",
      "",
      b64(message.picture),
    ].join(crlf));
  }
  if (message.file) {
    parts.push([
      `Content-Type: ${message.file.type}`,
      "Content-Transfer-Encoding: base64",
      `Content-Disposition: attachment; filename="${message.file.name}"`,
      "",
      b64(message.file.bytes),
    ].join(crlf));
  }
  const raw = [
    `From: ${message.from}`,
    `To: ${address}`,
    `Subject: ${message.subject}`,
    `Message-ID: <${message.subject.replace(/\W+/g, "-")}@sender.example>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${mix}"`,
    "",
    ...parts.map((p) => `--${mix}${crlf}${p}`),
    `--${mix}--`,
    "",
  ].join(crlf);
  const res = (await (await fetch(`${url}/internal/v1/mailboxes/${encodeURIComponent(mailboxId)}/import`, {
    method: "POST",
    headers,
    body: JSON.stringify({ folderRole: "inbox", rawBytesBase64: Buffer.from(raw, "utf8").toString("base64"), flags: [] }),
  })).json()) as { messageId: string };
  return res.messageId;
}

test("MAT-03: each recipient's delivery is kept and found by administrators, and a retry after a timeout sends once", async (t) => {
  const url = await launch(t, { NATIVE_MAIL_SLOW_SUBMISSION_MS: "1500" });
  const { mail, published, repository } = setUp(url, { timeoutMs: 400 });
  const hedy = as("hedy", "owner");

  // The first submission is answered too late: the send stays, and the same id tried again finds it and sends nothing.
  const retryMessage = { mailbox: ALICE, send: "tracked-retry-1", to: [BOB], subject: "Quarterly retry", text: "Only once." };
  await assert.rejects(mail.send(hedy, retryMessage), { code: "unavailable" });
  const retried = await mail.send(hedy, retryMessage);
  assert.equal(retried.found, true);
  assert.equal((await mail.search(hedy, { mailbox: BOB, subject: "Quarterly retry" })).total, 1, "Bob has one copy");

  // Mixed recipients: delivered, retrying, bounced (expired), and refused are tracked per recipient.
  const message = { mailbox: ALICE, send: "tracked-1", to: [BOB, "defer@openworkspace.test", "expire@openworkspace.test", "nobody@openworkspace.test"], subject: "Quarterly figures", text: "See the sheet." };
  const outcome = await mail.send(hedy, message);
  assert.deepEqual(outcome.recipients.map((recipient) => [recipient.address, recipient.state, recipient.status ?? ""]), [
    [BOB, "accepted", "delivered"],
    ["defer@openworkspace.test", "accepted", "retrying"],
    ["expire@openworkspace.test", "accepted", "queued"],
    ["nobody@openworkspace.test", "refused", "bounced"],
  ]);
  assert.equal((await mail.search(hedy, { mailbox: BOB, subject: "Quarterly figures" })).total, 1, "Bob has one copy");

  // A person sees the delivery of what they sent, per recipient, with the server's answer for a failure.
  const [sent] = (await mail.search(hedy, { mailbox: ALICE, folder: "sent", subject: "Quarterly figures" })).messages;
  const delivery = await mail.delivery(hedy, { mailbox: ALICE, message: sent.id });
  assert.equal(delivery.available, true);
  assert.deepEqual(delivery.recipients.map((record) => [record.recipient, record.status, record.reason ?? ""]), [
    [BOB, "delivered", ""],
    ["defer@openworkspace.test", "retrying", "451 4.4.1 Temporary failure"],
    ["expire@openworkspace.test", "bounced", "550 5.4.7 Delivery time expired"],
    ["nobody@openworkspace.test", "bounced", "550 5.1.1 Recipient address rejected"],
  ]);
  const attemptsBefore = delivery.recipients[1].attempts;
  // Asked again while one is still retrying, the server is asked again and nothing new is counted.
  assert.equal((await mail.delivery(hedy, { mailbox: ALICE, message: sent.id })).recipients[1].attempts, attemptsBefore);
  assert.ok(published.every((event) => !JSON.stringify(event.data).includes("Quarterly")), "no event carries the subject");

  // Administrators find it by sender, recipient, time or Message-ID; a member may not search.
  const found = await mail.deliverySearch(hedy, { recipient: "defer" });
  assert.deepEqual(found.sends.map((entry) => [entry.send, entry.mailbox, entry.recipients.length]), [["tracked-1", ALICE, 4]]);
  assert.equal(found.keptDays, 90);
  assert.equal((await mail.deliverySearch(hedy, { messageId: `<${found.sends[0].messageId}>` })).sends.length, 1);
  assert.equal((await mail.deliverySearch(hedy, { from: "bob@" })).sends.length, 0);
  assert.equal((await mail.deliverySearch(hedy, { after: Date.now() + 60_000 })).sends.length, 0);
  await assert.rejects(mail.deliverySearch(as("grace"), {}), { code: "forbidden" });
  // Nothing of the message is kept: the records hold addresses, states and the server's answers.
  assert.doesNotMatch(JSON.stringify(await repository.deliveries("default", "tracked-1")), /Quarterly|See the sheet/);
});

test("MAIL-031: the native mail queue adds its tries, its next try and its answer, joined to the send by its envelope id", async (t) => {
  const url = await launch(t);
  const { mail, published, repository } = setUp(url);
  const hedy = as("hedy", "owner");
  const DEFER = "defer@openworkspace.test", EXPIRE = "expire@openworkspace.test";
  const before = Date.now();
  const outcome = await mail.send(hedy, { mailbox: ALICE, send: "queued-1", to: [BOB, DEFER, EXPIRE], subject: "Queue", text: "Through the queue." });
  assert.deepEqual(outcome.recipients.map((recipient) => [recipient.address, recipient.status]), [[BOB, "delivered"], [DEFER, "retrying"], [EXPIRE, "queued"]]);
  assert.equal(outcome.envId, "queued-1");
  assert.equal((await repository.send("default", "queued-1"))?.outcome?.envId, outcome.envId);

  const [sent] = (await mail.search(hedy, { mailbox: ALICE, folder: "sent" })).messages;
  const delivery = await mail.delivery(hedy, { mailbox: ALICE, message: sent.id });
  const byRecipient = Object.fromEntries(delivery.recipients.map((record) => [record.recipient, record]));
  // The queue tried the deferred one twice and says when it tries next; the answer is the same, so no new attempt.
  const deferred = byRecipient[DEFER];
  assert.deepEqual([deferred.status, deferred.reason, deferred.tries, deferred.host, deferred.attempts], ["retrying", "451 4.4.1 Temporary failure", 2, "mx.openworkspace.test", 1]);
  assert.ok(deferred.nextAt! >= before + 4 * 60_000, "the next try is the queue's");
  assert.match(deferred.queue ?? "", /^q-/);
  // The queue knows the other one failed for good, which the submission did not say yet.
  const expired = byRecipient[EXPIRE];
  assert.deepEqual([expired.status, expired.reason, expired.tries, expired.nextAt, expired.attempts], ["bounced", "550 5.4.7 Delivery time expired", 5, undefined, 2]);
  assert.deepEqual(published.filter((event) => event.type === "mail.delivery.changed" && event.data.recipient === EXPIRE).map((event) => event.data.status), ["queued", "bounced"]);
  // Kept as the records are, without content; the administrator's search shows it too.
  assert.equal((await repository.deliveries("default", "queued-1")).find((record) => record.recipient === DEFER)?.tries, 2);
  const [found] = (await mail.deliverySearch(hedy, { recipient: "expire" })).sends;
  assert.equal(found.recipients.find((record) => record.recipient === EXPIRE)?.tries, 5);

  // Two messages from the same sender to the same people at once are told apart by their send/envelope ids.
  const second = randomUUID();
  assert.equal((await mail.send(hedy, { mailbox: ALICE, send: second, to: [DEFER], subject: "Twin one", text: "One." })).envId, second);
  await mail.send(hedy, { mailbox: ALICE, send: "queued-3", to: [DEFER], subject: "Twin two", text: "Two." });
  const twins = [];
  for (const subject of ["Twin one", "Twin two"]) {
    const [twin] = (await mail.search(hedy, { mailbox: ALICE, folder: "sent", subject })).messages;
    twins.push((await mail.delivery(hedy, { mailbox: ALICE, message: twin.id })).recipients[0]);
  }
  assert.deepEqual(twins.map((record) => [record.status, record.tries]), [["retrying", 2], ["retrying", 2]]);
  assert.ok(twins[0].queue && twins[1].queue && twins[0].queue !== twins[1].queue, "each twin has its own queue entry");
});

test("MAIL-031: a stored send without envId still joins its queue entry via its submission id", async (t) => {
  const url = await launch(t);
  const { mail, repository } = setUp(url);
  const hedy = as("hedy", "owner");
  const DEFER = "defer@openworkspace.test";
  await mail.send(hedy, { mailbox: ALICE, send: "old-1", to: [DEFER], subject: "Sent before", text: "Sent before" });
  const kept = (await repository.send("default", "old-1"))!;
  const { envId: _envId, ...outcome } = kept.outcome!;
  await repository.updateSend({ ...kept, outcome });
  const [sent] = (await mail.search(hedy, { mailbox: ALICE, folder: "sent", subject: "Sent before" })).messages;
  const joined = (await mail.delivery(hedy, { mailbox: ALICE, message: sent.id })).recipients[0];
  assert.deepEqual([joined.status, joined.tries], ["retrying", 2]);
  assert.match(joined.queue ?? "", /^q-/);
});

test("MAT-04, MAT-09: a message as an .eml or an Outlook .msg, attached whole and opened in place, and a sheet card for each reader", async (t) => {
  const url = await launch(t);
  // Remote pictures are fetched by a stand-in here: MAT-10 below fetches them for real.
  const fetched: string[] = [];
  const { mail } = setUp(url, { fetchRemote: async (address) => { fetched.push(address); return { type: "image/gif", bytes: Buffer.from("gif") }; } });
  const hedy = as("hedy", "owner");
  await mail.bind(hedy, { user: "ada", address: ALICE, bound: true });
  await mail.bind(hedy, { user: "grace", address: BOB, bound: true });
  const ada = as("ada"), grace = as("grace");

  // An earlier message in Alice's inbox, with HTML, an inline picture and a file.
  const earlier = await seed(url, ALICE, {
    from: "carol@sender.example", subject: "Logo and notes", text: "The logo and the notes.", picture: "png-bytes",
    html: "<p>The <b>logo</b>: <img src=\"cid:logo@sender\" alt=\"logo\"></p><script>alert(1)</script>", file: { name: "notes.txt", type: "text/plain", bytes: Buffer.from("step one") },
  });
  const original = await mail.original(ada, { mailbox: ALICE, message: earlier });
  assert.equal(original.name, "Logo and notes.eml");
  assert.equal(original.type, "message/rfc822");
  assert.equal(parseMessage(Buffer.from(original.content, "base64")).header("subject"), "Logo and notes");
  await assert.rejects(mail.original(grace, { mailbox: ALICE, message: earlier }), { code: "forbidden" });

  // Alice attaches it whole, with an Outlook .msg file, a damaged one and a sheet card; Bob reads it.
  const msg = Buffer.from(await writeMsg({
    subject: "Outlook plan", from: { name: "Dan", address: "Dan@outlook.example" }, to: [ALICE], cc: ["erin@outlook.example"], date: new Date("2026-11-20T10:00:00Z"),
    text: "The plan, from Outlook.", html: "<p>The <b>plan</b> <img src=\"cid:chart@outlook\" alt=\"chart\"><img src=\"https://tracker.example/pixel.gif\"></p><script>alert(1)</script>",
    files: [{ name: "plan.txt", type: "text/plain", bytes: Buffer.from("step two") }, { name: "chart.png", type: "image/png", bytes: Buffer.from("chart-bytes"), cid: "chart@outlook" }],
  }));
  const broken = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1, 2, 3]);
  const link = `${ORIGIN}/#/file/${sheet.id}`;
  await mail.send(ada, {
    mailbox: ALICE, to: [BOB], subject: "Forwarded with the budget", text: `Here it is.\n\n${sheet.name}\n${link}\n`, messages: [earlier],
    attachments: [{ name: "Outlook note.msg", type: "application/vnd.ms-outlook", content: msg.toString("base64") }, { name: "Broken.msg", type: "application/vnd.ms-outlook", content: broken.toString("base64") }],
  });
  const [received] = (await mail.search(grace, { mailbox: BOB })).messages;
  const [message] = (await mail.thread(grace, { mailbox: BOB, message: received.id })).messages;
  assert.deepEqual(message.attachments.map((file) => [file.name, file.type]), [["Outlook note.msg", "application/vnd.ms-outlook"], ["Broken.msg", "application/vnd.ms-outlook"], ["Logo and notes.eml", "message/rfc822"]]);
  assert.equal(message.protection, "ordinary");

  const [outlook, damaged, eml] = message.attachments;
  const preview = await mail.preview(grace, { mailbox: BOB, message: message.id, attachment: eml.blobId });
  assert.equal(preview.from, "carol@sender.example");
  assert.equal(preview.subject, "Logo and notes");
  assert.match(preview.html!, /<p>The <b>logo<\/b>: <img alt="logo" src="data:image\/png;base64,/);
  assert.doesNotMatch(preview.html!, /script|alert/);
  assert.deepEqual(preview.attachments.map((file) => file.name), ["notes.txt"]);
  const inner = await mail.attachment(grace, { mailbox: BOB, message: message.id, attachment: eml.blobId, part: preview.attachments[0].part });
  assert.equal(Buffer.from(inner.content, "base64").toString(), "step one");
  // The .msg goes on as it is, and is opened in place as the .eml is: its people, date, text, cleaned HTML with its
  // inline picture in place and its remote picture held back, and its own file.
  const passed = await mail.attachment(grace, { mailbox: BOB, message: message.id, attachment: outlook.blobId });
  assert.deepEqual(Buffer.from(passed.content, "base64"), msg);
  const opened = await mail.preview(grace, { mailbox: BOB, message: message.id, attachment: outlook.blobId });
  assert.deepEqual([opened.from, opened.to, opened.cc, opened.subject, opened.date, opened.text], [
    "dan@outlook.example", [ALICE], ["erin@outlook.example"], "Outlook plan", Date.parse("2026-11-20T10:00:00Z"), "The plan, from Outlook.",
  ]);
  assert.match(opened.html!, /<p>The <b>plan<\/b> <img alt="chart" src="data:image\/png;base64,/);
  assert.doesNotMatch(opened.html!, /script|alert|tracker\.example/);
  assert.equal(opened.remote, 1);
  assert.equal(fetched.length, 0, "nothing is fetched until asked");
  assert.deepEqual(await mail.remote(grace, { mailbox: BOB, message: message.id, attachment: outlook.blobId }), { mailbox: BOB, images: [{ index: 0, type: "image/gif", content: Buffer.from("gif").toString("base64") }] });
  assert.deepEqual(fetched, ["https://tracker.example/pixel.gif"]);
  assert.deepEqual(opened.attachments.map((file) => [file.name, file.type, file.size]), [["plan.txt", "text/plain", 8]]);
  const plan = await mail.attachment(grace, { mailbox: BOB, message: message.id, attachment: outlook.blobId, part: opened.attachments[0].part });
  assert.deepEqual([plan.name, Buffer.from(plan.content, "base64").toString()], ["plan.txt", "step two"]);
  // A damaged one is passed on as it is too, and its preview is refused with why.
  assert.deepEqual(Buffer.from((await mail.attachment(grace, { mailbox: BOB, message: message.id, attachment: damaged.blobId })).content, "base64"), broken);
  await assert.rejects(mail.preview(grace, { mailbox: BOB, message: message.id, attachment: damaged.blobId }), { code: "unsupported", message: /Outlook \.msg .*not an Outlook message/ });
  await assert.rejects(mail.preview(ada, { mailbox: BOB, message: message.id, attachment: outlook.blobId }), { code: "forbidden" });

  // The card is the sheet as each reader may see it: Grace may not open it, Hedy may.
  assert.deepEqual(message.cards, [{ file: sheet.id, link, access: "restricted" }]);
  const [asHedy] = (await mail.thread(hedy, { mailbox: BOB, message: received.id })).messages;
  assert.deepEqual(asHedy.cards, [{ file: sheet.id, link, access: "open", name: sheet.name, kind: "sheet" }]);
  // The message itself holds only the title and the link: no picture and nothing else of the sheet.
  const source = Buffer.from((await mail.original(grace, { mailbox: BOB, message: received.id })).content, "base64");
  const read = parseMessage(source);
  assert.match(read.text, new RegExp(`${sheet.name}\\n${link.replace(/[.?/]/g, "\\$&")}`));
  assert.ok(!read.attachments.some((file) => file.type.startsWith("image/")), "no picture of the sheet");

  // Before sending, the composer learns who cannot open it: Bob's person may not, an outside address is outside.
  const check = await mail.cardCheck(hedy, { mailbox: ALICE, file: sheet.id, recipients: [ALICE, BOB, "carol@sender.example", "someone@openworkspace.test"] });
  assert.equal(check.share, true);
  assert.deepEqual(check.recipients.map((recipient) => [recipient.address, recipient.access, recipient.user ?? ""]), [
    [ALICE, "open", "ada"], [BOB, "no_access", "grace"], ["carol@sender.example", "outside", ""], ["someone@openworkspace.test", "unknown", ""],
  ]);
  await assert.rejects(mail.cardCheck(grace, { mailbox: BOB, file: sheet.id, recipients: [ALICE] }), { code: "not_found" });
});

test("MAIL-050: bound mailboxes take precedence and only visible directory members resolve for unbound addresses", async (t) => {
  const hedy = as("hedy", "owner");
  const checked: string[][] = [];
  const { mail } = setUp(await launch(t), { directory: () => ({
    async membersByEmail(context, emails) {
      assert.equal(context, hedy);
      checked.push(emails);
      const result = new Map<string, { userId: string; name: string; email: string }>();
      for (const email of emails) {
        if (email === "ada@example.com") result.set(email, { userId: "ada", name: "Ada", email });
        if (email === "grace@openworkspace.test") result.set(email, { userId: "grace", name: "Grace", email });
      }
      return result;
    },
  }) });
  await mail.bind(hedy, { user: "ada", address: ALICE, bound: true });
  const input = { mailbox: ALICE, file: sheet.id };
  await mail.cardCheck(hedy, { ...input, recipients: [ALICE] });
  assert.deepEqual(checked, []);
  const recipients = [ALICE, "Ada@Example.com", "grace@openworkspace.test", "hidden@openworkspace.test", "other@outside.example"];
  const check = await mail.cardCheck(hedy, { ...input, recipients });
  assert.deepEqual(checked, [["ada@example.com", "grace@openworkspace.test", "hidden@openworkspace.test", "other@outside.example"]]);
  assert.deepEqual(check.recipients.map(person => [person.access, person.user]), [
    ["open", "ada"], ["open", "ada"], ["no_access", "grace"], ["unknown", undefined], ["outside", undefined],
  ]);
});

test("MAT-10: remote pictures and a tracking pixel are held back, and fetched by the workspace only when asked", async (t) => {
  const seen: { url: string; headers: IncomingHttpHeaders }[] = [];
  const sender = createServer((request, response) => {
    seen.push({ url: request.url ?? "", headers: request.headers });
    if (request.url === "/page.html") { response.writeHead(200, { "content-type": "text/html" }); response.end("<p>not a picture</p>"); return; }
    response.writeHead(200, { "content-type": request.url === "/pixel.gif" ? "image/gif" : "image/png" });
    response.end(Buffer.from(request.url ?? ""));
  });
  sender.listen(0, "127.0.0.1");
  await once(sender, "listening");
  t.after(() => sender.close());
  const base = `http://127.0.0.1:${(sender.address() as AddressInfo).port}`;
  const url = await launch(t);
  const { mail } = setUp(url, { fetchRemote: remoteFetcher({ allowHosts: () => testRemoteHosts }) });
  const hedy = as("hedy", "owner");
  const id = await seed(url, BOB, {
    from: "news@sender.example", subject: "Our news", text: "News.",
    html: `<p>News <img src="${base}/logo.png" alt="Logo"></p><img src="${base}/pixel.gif" width="1" height="1"><img src="${base}/page.html"><div style="background:url(${base}/background.png)">x</div>`,
  });

  // Read: the HTML names no address of the sender's server, and the server has seen nothing.
  const [message] = (await mail.thread(hedy, { mailbox: BOB, message: id })).messages;
  assert.equal(message.remote, 3);
  assert.doesNotMatch(message.html!, /127\.0\.0\.1/);
  assert.match(message.html!, /<img alt="Logo" data-remote="0">/);
  assert.equal(seen.length, 0);

  // A server on this machine or a private network is never reached for a message, unless the tests allow it.
  const refused = await mail.remote(hedy, { mailbox: BOB, message: id });
  assert.ok(refused.images.every((image) => "problem" in image && /private network/.test(image.problem)));
  assert.equal(seen.length, 0);

  // Asked for, the workspace fetches them as itself: the sender sees its request, not the reader's browser.
  testRemoteHosts.push("127.0.0.1");
  t.after(() => { testRemoteHosts.length = 0; });
  const shown = await mail.remote(hedy, { mailbox: BOB, message: id });
  assert.deepEqual(shown.images.map((image) => "content" in image ? [image.index, image.type, Buffer.from(image.content, "base64").toString()] : [image.index, image.problem]), [
    [0, "image/png", "/logo.png"], [1, "image/gif", "/pixel.gif"], [2, "The sender's server did not answer with a picture."],
  ]);
  assert.deepEqual(seen.map((request) => request.url).sort(), ["/logo.png", "/page.html", "/pixel.gif"]);
  for (const request of seen) {
    assert.equal(request.headers["user-agent"], REMOTE_USER_AGENT);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.referer, undefined);
  }
  // Only what the message names is fetched: another person's mailbox, or no picture, gives nothing.
  await assert.rejects(mail.remote(as("grace"), { mailbox: BOB, message: id }), { code: "forbidden" });
});
