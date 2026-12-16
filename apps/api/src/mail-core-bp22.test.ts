import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

const EICAR_TEST_SIGNATURE = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const GTUBE_SPAM_SIGNATURE = "XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X";
const MAIL_OUTBOUND_ATTACHMENT_LIMIT = 25 * 1024 * 1024;
const MAIL_INBOUND_ATTACHMENT_LIMIT = 50 * 1024 * 1024;

/*
 * BP22 Mail core on native mail end-to-end API contract across BOTH SQLite and PostgreSQL, over HTTP and MCP,
 * against local native mail and SMTP stand-ins (zero external accounts required).
 */

const SECRET = "bp22-mail-api-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));

async function launchNativeMail(context: TestContext) {
  const child = spawn(process.execPath, [standIn], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface CapturedSmtp { from: string; to: string[]; data: string }

/** Minimal loopback SMTP relay stand-in for testing mail.gateway.{set,test} and outgoing relay routing. */
async function launchSmtpGateway(context: TestContext) {
  const received: CapturedSmtp[] = [];
  let loseReply = false;
  const server = createServer((socket) => {
    let buffer = "";
    let inData = false;
    let current: CapturedSmtp = { from: "", to: [], data: "" };
    socket.write("220 relay.local ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end === -1) break;
          current.data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          received.push(current);
          if (loseReply) {
            loseReply = false;
            socket.destroy();
            return;
          }
          current = { from: "", to: [], data: "" };
          inData = false;
          socket.write("250 2.0.0 queued\r\n");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-relay.local\r\n250-AUTH PLAIN\r\n250 OK\r\n");
        } else if (upper.startsWith("AUTH ")) {
          socket.write("235 2.7.0 Authentication successful\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          current.from = line.slice(10).trim().replace(/^<|>$/g, "");
          socket.write("250 2.1.0 OK\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          current.to.push(line.slice(8).trim().replace(/^<|>$/g, ""));
          socket.write("250 2.1.5 OK\r\n");
        } else if (upper === "DATA") {
          inData = true;
          socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 OK\r\n");
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  context.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  const { port } = server.address() as AddressInfo;
  return { host: "127.0.0.1", port, received, loseNextReply() { loseReply = true; } };
}

interface ToolAnswer { isError?: boolean; content: { text: string }[] }

let pgServer: TestPostgres | undefined;
before(async () => { pgServer = await startTestPostgres(); });
after(async () => { await pgServer?.stop(); });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP22 mail core — aliases, POP/IMAP controls, spam/virus, org rules, gateway, legal footer, sender block, mail merge, attachment limits, calendar invite`, async (t) => {
    const nativeUrl = await launchNativeMail(t);
    const smtp = await launchSmtpGateway(t);
    const { capability, mcp, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "100",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
    });
    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");
    const graceSession = await capability("organization.member.list", {}, ada);
    const members = graceSession.body as { userId: string; name: string }[];
    const graceId = members.find((m) => /grace/i.test(m.name))!.userId;

    const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async <T = Record<string, unknown>>(name: string, input: object = {}, actor: Headers = ada) => {
      const answer = (await mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
      assert.ok(!answer.isError, `${name}: ${answer.content[0]?.text}`);
      return JSON.parse(answer.content[0].text) as T;
    };

    // Connect native mail test stand-in.
    await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.url", value: nativeUrl, expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.secret", value: SECRET, expectedVersion: 0 });

    // 1. Ad-free status, default attachment limits (25 MB out / 50 MB in), verified domain overview & mailbox provisioning.
    const status = await ok<{ ready: boolean; adFree: boolean; limits: { outboundAttachmentBytes: number; inboundAttachmentBytes: number } }>("mail.status.get");
    assert.equal(status.ready, true);
    assert.equal(status.adFree, true);
    assert.equal(status.limits.outboundAttachmentBytes, MAIL_OUTBOUND_ATTACHMENT_LIMIT);
    assert.equal(status.limits.inboundAttachmentBytes, MAIL_INBOUND_ATTACHMENT_LIMIT);

    const overview = await ok<{ verifiedDomains: { domain: string; verified: boolean; onMailServer: boolean }[] }>("mail.admin.overview.get");
    assert.ok(overview.verifiedDomains.some((d) => d.domain === "openworkspace.test" && d.onMailServer));

    const unverifiedRefused = await capability("mail.admin.mailbox.create", {
      user: graceId, address: "grace@openworkspace.test", requireVerifiedDomain: true,
    }, ada);
    assert.equal(unverifiedRefused.status, 412, JSON.stringify(unverifiedRefused.body));

    const createdMailbox = await ok<{ address: string; bound: boolean }>("mail.admin.mailbox.create", {
      user: graceId, address: "grace@openworkspace.test", name: "Grace Hopper",
    });
    assert.equal(createdMailbox.address, "grace@openworkspace.test");
    assert.equal(createdMailbox.bound, true);
    const graceMailboxes = await ok<{ mailboxes: { address: string }[] }>("mail.mailbox.list", {}, grace);
    assert.deepEqual(graceMailboxes.mailboxes.map((m) => m.address), ["grace@openworkspace.test"]);

    // Non-admin member is refused on all BP22 administrative capabilities (with valid inputs so auth gate runs).
    const adminChecks: [string, object][] = [
      ["mail.alias.add", { alias: "x@openworkspace.test", mailbox: "bob@openworkspace.test" }],
      ["mail.alias.remove", { alias: "x@openworkspace.test" }],
      ["mail.access.policy.set", { imapEnabled: false }],
      ["mail.security.policy.set", { spamThreshold: 6 }],
      ["mail.org.rule.list", {}],
      ["mail.org.rule.create", { name: "r", direction: "both", conditions: { subjectContains: "x" }, action: { type: "quarantine" } }],
      ["mail.org.rule.update", { id: "r1", enabled: false }],
      ["mail.org.rule.delete", { id: "r1" }],
      ["mail.gateway.get", {}],
      ["mail.gateway.set", { enabled: false }],
      ["mail.gateway.test", {}],
      ["mail.admin.mailbox.create", { user: graceId, address: "x@openworkspace.test" }],
      ["mail.inbound.receive", { from: "a@b.example", to: "bob@openworkspace.test", subject: "s", text: "t" }],
    ];
    for (const [adminCap, payload] of adminChecks) {
      const denied = await capability(adminCap, payload, grace);
      assert.equal(denied.status, 403, `${adminCap} should be 403 for member: ${JSON.stringify(denied.body)}`);
    }

    // 2. Alias addresses for a single mailbox (add, list via HTTP & MCP, send to alias -> arrives in primary inbox, remove).
    const addedAlias = await ok<{ alias: { alias: string; mailbox: string } }>("mail.alias.add", {
      alias: "sales@openworkspace.test", mailbox: "bob@openworkspace.test",
    });
    assert.equal(addedAlias.alias.alias, "sales@openworkspace.test");
    const listedAliasesHttp = await ok<{ aliases: { alias: string; mailbox: string }[] }>("mail.alias.list", { mailbox: "bob@openworkspace.test" });
    assert.equal(listedAliasesHttp.aliases.length, 1);
    const listedAliasesMcp = await tool<{ aliases: { alias: string; mailbox: string }[] }>("mail_alias_list", { mailbox: "bob@openworkspace.test" }, ada);
    assert.equal(listedAliasesMcp.aliases[0].alias, "sales@openworkspace.test");

    await ok("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["sales@openworkspace.test"], subject: "Alias delivery check", text: "Hello via alias!",
    });
    const bobInboxAfterAlias = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: "bob@openworkspace.test", folder: "inbox" });
    assert.ok(bobInboxAfterAlias.messages.some((m) => m.subject === "Alias delivery check"), JSON.stringify(bobInboxAfterAlias));

    // Also verify inbound hook resolves alias to primary mailbox.
    const aliasInbound = await ok<{ accepted: boolean; mailbox: string; resolvedFromAlias?: string }>("mail.inbound.receive", {
      from: "partner@outside.example", to: "sales@openworkspace.test", subject: "Inbound to alias", text: "Direct inbound test.",
    });
    assert.equal(aliasInbound.accepted, true);
    assert.equal(aliasInbound.mailbox, "bob@openworkspace.test");
    assert.equal(aliasInbound.resolvedFromAlias, "sales@openworkspace.test");

    await ok("mail.alias.remove", { alias: "sales@openworkspace.test" });
    assert.equal((await ok<{ aliases: unknown[] }>("mail.alias.list", { mailbox: "bob@openworkspace.test" })).aliases.length, 0);

    // 3. External POP/IMAP clients + administrator controls over POP and IMAP access.
    const defaultAccess = await tool<{ imapEnabled: boolean; popEnabled: boolean; imap: { port: number; security: string }; pop: { port: number }; smtp: { port: number } }>(
      "mail_access_policy_get", { mailbox: "grace@openworkspace.test" }, grace,
    );
    assert.equal(defaultAccess.imapEnabled, true);
    assert.equal(defaultAccess.popEnabled, false);
    assert.equal(defaultAccess.imap.port, 993);
    assert.equal(defaultAccess.pop.port, 995);
    assert.equal(defaultAccess.smtp.port, 587);

    // POP is disabled by default -> enforce returns 403 POP_DISABLED.
    const popBlocked = await capability("mail.access.policy.get", { protocol: "pop", enforce: true }, grace);
    assert.equal(popBlocked.status, 403);
    assert.equal((popBlocked.body.detail as { reason?: string })?.reason, "POP_DISABLED");

    // Admin disables IMAP and enables POP.
    await ok("mail.access.policy.set", { imapEnabled: false, popEnabled: true });
    const imapBlocked = await capability("mail.access.policy.get", { protocol: "imap", enforce: true }, grace);
    assert.equal(imapBlocked.status, 403);
    assert.equal((imapBlocked.body.detail as { reason?: string })?.reason, "IMAP_DISABLED");
    // Adding an external IMAP account is refused while IMAP is disabled.
    const imapAddBlocked = await capability("mail.account.imap.add", {
      address: "ext@example.com", password: "secret",
      imap: { host: "127.0.0.1", port: 993, security: "tls" },
      smtp: { host: "127.0.0.1", port: 587, security: "starttls" },
    }, grace);
    assert.equal(imapAddBlocked.status, 403);
    // POP now passes enforcement.
    const popAllowed = await ok<{ popEnabled: boolean }>("mail.access.policy.get", { protocol: "pop", enforce: true }, grace);
    assert.equal(popAllowed.popEnabled, true);
    // Re-enable IMAP for clean state.
    await ok("mail.access.policy.set", { imapEnabled: true, popEnabled: true });

    // 4. Mandatory legal signatures in outgoing mail + 5. Spam & infected mail filtering + 6. Attachment size limits.
    const legalFooter = "CONFIDENTIAL — Acme Legal Notice 2026.";
    const secPolicy = await ok<{ legalSignature: string; maxOutboundAttachmentBytes: number; maxInboundAttachmentBytes: number }>("mail.security.policy.set", {
      spamFilterEnabled: true, spamThreshold: 5, spamAction: "spam",
      virusScanEnabled: true, blockExecutableAttachments: true,
      maxOutboundAttachmentBytes: 2 * 1024 * 1024, // lower temporarily to 2 MB so boundary test runs quickly in RAM
      maxInboundAttachmentBytes: 3 * 1024 * 1024,
      legalSignature: legalFooter,
    });
    assert.equal(secPolicy.legalSignature, legalFooter);
    const secPolicyMcp = await tool<{ legalSignature: string }>("mail_security_policy_get", {}, grace);
    assert.equal(secPolicyMcp.legalSignature, legalFooter);

    // Send a clean message and verify legal signature was automatically appended on the server.
    await ok("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Legal footer check", text: "Quarterly numbers attached.",
    });
    const bobLegalSearch = await ok<{ messages: { id: string; subject: string }[] }>("mail.message.search", { mailbox: "bob@openworkspace.test", folder: "inbox" });
    const legalMsg = bobLegalSearch.messages.find((m) => m.subject === "Legal footer check")!;
    assert.ok(legalMsg);
    const legalThread = await ok<{ messages: { text: string }[] }>("mail.thread.get", { mailbox: "bob@openworkspace.test", message: legalMsg.id });
    assert.ok(legalThread.messages[0].text.includes(legalFooter), `Expected legal footer in body: ${legalThread.messages[0].text}`);

    // Malware / EICAR blocked on outbound send AND inbound receive.
    const eicarBase64 = Buffer.from(EICAR_TEST_SIGNATURE, "utf8").toString("base64");
    const eicarOut = await capability("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "EICAR out", text: "Testing AV",
      attachments: [{ name: "eicar.txt", type: "text/plain", content: eicarBase64 }],
    }, ada);
    assert.equal(eicarOut.status, 400, JSON.stringify(eicarOut.body));
    assert.equal((eicarOut.body.detail as { reason?: string })?.reason, "INFECTED_ATTACHMENT");

    const exeOut = await capability("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "EXE out", text: "Blocked executable",
      attachments: [{ name: "installer.exe", type: "application/octet-stream", content: Buffer.from("MZ").toString("base64") }],
    }, ada);
    assert.equal(exeOut.status, 400, JSON.stringify(exeOut.body));
    assert.equal((exeOut.body.detail as { reason?: string })?.reason, "EXECUTABLE_ATTACHMENT_BLOCKED");

    const eicarIn = await capability("mail.inbound.receive", {
      from: "bad@outside.example", to: "bob@openworkspace.test", subject: "EICAR in", text: "Infected inbound",
      attachments: [{ name: "payload.txt", type: "text/plain", content: eicarBase64 }],
    }, ada);
    assert.equal(eicarIn.status, 400, JSON.stringify(eicarIn.body));
    assert.equal((eicarIn.body.detail as { reason?: string })?.reason, "INFECTED_ATTACHMENT");

    // GTUBE spam routed to Spam folder.
    const gtubeIn = await ok<{ accepted: boolean; folder: string; spamScore: number }>("mail.inbound.receive", {
      from: "spammer@promo.example", to: "bob@openworkspace.test", subject: "Free prize", text: `Click here ${GTUBE_SPAM_SIGNATURE}`,
    });
    assert.equal(gtubeIn.accepted, true);
    assert.equal(gtubeIn.folder, "spam");
    assert.ok(gtubeIn.spamScore >= 5);
    const bobSpam = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: "bob@openworkspace.test", folder: "spam" });
    assert.ok(bobSpam.messages.some((m) => m.subject === "Free prize"));

    // Outbound attachment limit enforcement (ATTACHMENT_TOO_LARGE).
    const tooBigOut = Buffer.alloc(2 * 1024 * 1024 + 64, 65).toString("base64");
    const overOut = await capability("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Too big out", text: "Big file",
      attachments: [{ name: "big.bin", type: "application/octet-stream", content: tooBigOut }],
    }, ada);
    assert.equal(overOut.status, 400);
    assert.equal((overOut.body.detail as { reason?: string })?.reason, "ATTACHMENT_TOO_LARGE");

    // Inbound attachment limit enforcement (ATTACHMENT_TOO_LARGE) — supports metadata size check for 50 MB without huge payload.
    const overIn = await capability("mail.inbound.receive", {
      from: "sender@outside.example", to: "bob@openworkspace.test", subject: "Too big in", text: "Huge attachment",
      attachments: [{ name: "archive.zip", type: "application/zip", size: 3 * 1024 * 1024 + 1 }],
    }, ada);
    assert.equal(overIn.status, 400);
    assert.equal((overIn.body.detail as { reason?: string })?.reason, "ATTACHMENT_TOO_LARGE");

    // Restore default 25 MB / 50 MB limits.
    await ok("mail.security.policy.set", {
      maxOutboundAttachmentBytes: MAIL_OUTBOUND_ATTACHMENT_LIMIT,
      maxInboundAttachmentBytes: MAIL_INBOUND_ATTACHMENT_LIMIT,
    });
    const over50In = await capability("mail.inbound.receive", {
      from: "sender@outside.example", to: "bob@openworkspace.test", subject: "Over 50MB in", text: "51 MB file",
      attachments: [{ name: "video.mp4", type: "video/mp4", size: 51 * 1024 * 1024 }],
    }, ada);
    assert.equal(over50In.status, 400);
    assert.equal((over50In.body.detail as { reason?: string })?.reason, "ATTACHMENT_TOO_LARGE");

    // 7. Organization mail filtering rules (create, list, update, enforce reject/tag/quarantine/route, delete).
    const rejectRule = await ok<{ rule: { id: string } }>("mail.org.rule.create", {
      name: "Block secret project leaks", direction: "outbound", priority: 10,
      conditions: { subjectContains: "TOP-SECRET-LEAK" },
      action: { type: "reject", reason: "Blocked by DLP policy." },
    });
    const blockedSend = await capability("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Re: TOP-SECRET-LEAK", text: "Oops",
    }, ada);
    assert.equal(blockedSend.status, 403);
    assert.equal((blockedSend.body.detail as { reason?: string })?.reason, "ORG_RULE_REJECTED");

    const tagRule = await ok<{ rule: { id: string } }>("mail.org.rule.create", {
      name: "Tag vendor mail", direction: "inbound", priority: 20,
      conditions: { senderDomain: "vendor.example" },
      action: { type: "tag", tag: "[VENDOR]" },
    });
    const taggedInbound = await ok<{ accepted: boolean; id: string; matchedRules: string[] }>("mail.inbound.receive", {
      from: "billing@vendor.example", to: "bob@openworkspace.test", subject: "Invoice #42", text: "Please pay.",
    });
    assert.equal(taggedInbound.accepted, true);
    assert.ok(taggedInbound.matchedRules.includes(tagRule.rule.id));
    const taggedThread = await ok<{ subject: string }>("mail.thread.get", { mailbox: "bob@openworkspace.test", message: taggedInbound.id });
    assert.ok(taggedThread.subject.startsWith("[VENDOR] "), taggedThread.subject);

    await ok("mail.org.rule.update", { id: rejectRule.rule.id, enabled: false });
    assert.equal((await ok<{ rules: unknown[] }>("mail.org.rule.list")).rules.length, 2);
    await ok("mail.org.rule.delete", { id: rejectRule.rule.id });
    await ok("mail.org.rule.delete", { id: tagRule.rule.id });

    // 8. Personal sender blocking (block, list via HTTP & MCP, inbound auto-routed to spam, unblock).
    await tool("mail_sender_block", { sender: "annoying@noise.example", action: "spam" }, grace);
    const blockedList = await tool<{ senders: { sender: string; action: string }[] }>("mail_sender_list", {}, grace);
    assert.equal(blockedList.senders.length, 1);
    assert.equal(blockedList.senders[0].sender, "annoying@noise.example");

    const blockedIn = await ok<{ accepted: boolean; folder: string }>("mail.inbound.receive", {
      from: "annoying@noise.example", to: "grace@openworkspace.test", subject: "Cold pitch", text: "Buy now",
    });
    assert.equal(blockedIn.accepted, true);
    assert.equal(blockedIn.folder, "spam");

    await tool("mail_sender_unblock", { sender: "annoying@noise.example" }, grace);
    const unblockedIn = await ok<{ accepted: boolean; folder: string }>("mail.inbound.receive", {
      from: "annoying@noise.example", to: "grace@openworkspace.test", subject: "Allowed now", text: "Hello again",
    });
    assert.equal(unblockedIn.folder, "inbox");

    // 9. Personalized bulk email (mail merge) over MCP: individual messages, no cross-recipient leakage, legal signature included.
    const attachment = { name: "brief.txt", type: "text/plain", content: Buffer.from("Mail merge brief").toString("base64") };
    const { draft: template } = await ok<{ draft: { id: string; attachments: { blobId: string }[] } }>("mail.draft.save", {
      mailbox: "alice@openworkspace.test",
      subject: "Template",
      attachments: [attachment, { ...attachment, name: "omitted.txt", content: Buffer.from("Omitted brief").toString("base64") }],
    });
    const bulk = await tool<{ batchId: string; total: number; sent: number; failed: number; results: { address: string; subject: string; status: string }[] }>(
      "mail_bulk_send",
      {
        mailbox: "alice@openworkspace.test",
        draft: template.id, keep: [template.attachments[0].blobId],
        subject: "Welcome {{name}} from {{company}}",
        text: "Hi {{name}}, your {{company}} workspace is ready.",
        textSuffix: "\n\nNotes for {{name}}\nhttps://workspace.example/#/file/notes",
        recipients: [
          { address: "bob@openworkspace.test", fields: { name: "Bob", company: "Northwind" } },
          { address: "grace@openworkspace.test", fields: { name: "Grace", company: "Contoso" } },
        ],
      },
      ada,
    );
    assert.equal(bulk.total, 2);
    assert.equal(bulk.sent, 2);
    assert.equal(bulk.failed, 0);

    const bobBulk = (await ok<{ messages: { id: string; subject: string; to: string[] }[] }>("mail.message.search", { mailbox: "bob@openworkspace.test", folder: "inbox" }))
      .messages.find((m) => m.subject === "Welcome Bob from Northwind")!;
    assert.ok(bobBulk);
    assert.deepEqual(bobBulk.to, ["bob@openworkspace.test"]);
    const bobBulkThread = await ok<{ messages: { text: string; to: string[]; attachments: { name: string; blobId: string }[] }[] }>("mail.thread.get", { mailbox: "bob@openworkspace.test", message: bobBulk.id });
    assert.ok(bobBulkThread.messages[0].text.includes("Hi Bob, your Northwind workspace is ready."));
    assert.ok(bobBulkThread.messages[0].text.includes("Notes for {{name}}\nhttps://workspace.example/#/file/notes"));
    assert.ok(bobBulkThread.messages[0].text.includes(legalFooter));
    assert.ok(!bobBulkThread.messages[0].text.includes("Grace"));
    assert.deepEqual(bobBulkThread.messages[0].to, ["bob@openworkspace.test"]);
    assert.deepEqual(bobBulkThread.messages[0].attachments.map(file => file.name), [attachment.name]);
    const downloaded = await ok<{ content: string }>("mail.attachment.get", { mailbox: "bob@openworkspace.test", message: bobBulk.id, attachment: bobBulkThread.messages[0].attachments[0].blobId });
    assert.equal(downloaded.content, attachment.content);
    await ok("mail.draft.discard", { mailbox: "alice@openworkspace.test", draft: template.id });

    const graceBulk = (await ok<{ messages: { id: string; subject: string; to: string[] }[] }>("mail.message.search", { mailbox: "grace@openworkspace.test", folder: "inbox" }))
      .messages.find((m) => m.subject === "Welcome Grace from Contoso")!;
    assert.ok(graceBulk);
    assert.deepEqual(graceBulk.to, ["grace@openworkspace.test"]);

    // 10. Organization-wide outgoing mail gateway: configure, test, and verify external email relays through SMTP stand-in.
    const gwSaved = await ok<{ enabled: boolean; ready: boolean; host: string; port: number }>("mail.gateway.set", {
      enabled: true, host: smtp.host, port: smtp.port, security: "none", user: "relay-user", secret: "relay-pass",
    });
    assert.equal(gwSaved.enabled, true);
    assert.equal(gwSaved.ready, true);
    const gwTest = await ok<{ ok: boolean; detail: string }>("mail.gateway.test");
    assert.equal(gwTest.ok, true, gwTest.detail);

    const externalSent = await ok<{ state: string; recipients: { address: string; state: string }[] }>("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["client@outside.example"], subject: "Via gateway", text: "Routed through SMTP relay.",
    });
    assert.equal(externalSent.state, "submitted");
    assert.equal(smtp.received.length, 1);
    assert.equal(smtp.received[0].from, "alice@openworkspace.test");
    assert.deepEqual(smtp.received[0].to, ["client@outside.example"]);
    const rawData = smtp.received[0].data;
    const decodedBody = rawData.includes("Content-Transfer-Encoding: base64")
      ? Buffer.from(rawData.slice(rawData.indexOf("\r\n\r\n") + 4).replace(/\s+/g, ""), "base64").toString("utf8")
      : rawData;
    assert.ok(decodedBody.includes("Routed through SMTP relay."), rawData);
    assert.ok(decodedBody.includes(legalFooter), rawData);
    const aliceSent = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: "alice@openworkspace.test", folder: "sent" });
    assert.ok(aliceSent.messages.some((m) => m.subject === "Via gateway"), "gateway-routed external mail is kept in Sent");

    // 10b. Verified gateway sender address + display name override MAIL FROM, From header, and Message-ID domain.
    const gwOverride = await ok<{ from?: string; fromName?: string }>("mail.gateway.set", {
      from: "no-reply@verified.example", fromName: "Acme Workspace",
    });
    assert.equal(gwOverride.from, "no-reply@verified.example");
    assert.equal(gwOverride.fromName, "Acme Workspace");
    const overrideSent = await ok<{ state: string }>("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["client@outside.example"], subject: "Via verified sender", text: "Hello external recipient.",
    });
    assert.equal(overrideSent.state, "submitted");
    assert.equal(smtp.received.length, 2);
    assert.equal(smtp.received[1].from, "no-reply@verified.example");
    assert.match(smtp.received[1].data, /^From: Acme Workspace <no-reply@verified\.example>\r?$/m);
    assert.match(smtp.received[1].data, /^Message-ID: <[^>@]+@verified\.example>\r?$/m);
    assert.doesNotMatch(smtp.received[1].data, /^Reply-To:.*openworkspace\.test/mi, "non-routable .test addresses are not leaked in Reply-To");
    await ok("mail.gateway.set", { from: "", fromName: "" });

    // 11. Inline calendar invitation parsing on incoming invite email.
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "METHOD:REQUEST",
      "BEGIN:VEVENT",
      "UID:bp22-invite-001@openworkspace.test",
      "SUMMARY:Architecture Sync",
      "DTSTART:20261210T100000Z",
      "DTEND:20261210T110000Z",
      "LOCATION:Room 4B",
      "ORGANIZER:mailto:alice@openworkspace.test",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const inviteIn = await ok<{ accepted: boolean; id: string }>("mail.inbound.receive", {
      from: "alice@openworkspace.test", to: "bob@openworkspace.test", subject: "Invitation: Architecture Sync", text: "Please join our sync.",
      attachments: [{ name: "invite.ics", type: "text/calendar", content: Buffer.from(ics, "utf8").toString("base64") }],
    });
    assert.equal(inviteIn.accepted, true);
    const inviteThread = await ok<{ messages: { calendarInvite?: { uid: string; summary: string; location?: string; organizer?: string } }[] }>(
      "mail.thread.get", { mailbox: "bob@openworkspace.test", message: inviteIn.id },
    );
    assert.equal(inviteThread.messages[0].calendarInvite?.uid, "bp22-invite-001@openworkspace.test");
    assert.equal(inviteThread.messages[0].calendarInvite?.summary, "Architecture Sync");
    assert.equal(inviteThread.messages[0].calendarInvite?.location, "Room 4B");
    assert.equal(inviteThread.messages[0].calendarInvite?.organizer, "alice@openworkspace.test");

    // --- Security & correctness regression tests (PR #1164 review) ---

    // R1: SSRF & host validation on mail.gateway.set + sanitized error on gateway.test.
    for (const badHost of ["169.254.169.254", "10.0.0.1", "0.0.0.0", "http://evil.example/path"]) {
      const refused = await capability("mail.gateway.set", { enabled: true, host: badHost, port: 587, security: "starttls" }, ada);
      assert.ok(refused.status === 400 || refused.status === 403, `Expected SSRF refusal for ${badHost}, got ${refused.status}: ${JSON.stringify(refused.body)}`);
    }
    // Unreachable loopback port returns sanitized detail without leaking raw socket/banner strings.
    await ok("mail.gateway.set", { enabled: true, host: "127.0.0.1", port: 9, security: "none" });
    const badGwTest = await ok<{ ok: boolean; detail: string }>("mail.gateway.test");
    assert.equal(badGwTest.ok, false);
    assert.ok(!badGwTest.detail.includes("ECONNREFUSED"), badGwTest.detail);
    // Restore working loopback gateway for mixed-send test below.
    await ok("mail.gateway.set", { enabled: true, host: smtp.host, port: smtp.port, security: "none", user: "relay-user", secret: "relay-pass" });

    // R2: Inbound 50 MB / maxInboundAttachmentBytes cannot be bypassed by setting size: 0 with large base64 content.
    await ok("mail.security.policy.set", { maxInboundAttachmentBytes: 1024 * 1024 });
    const bigBase64 = Buffer.alloc(1024 * 1024 + 128, 66).toString("base64");
    const sizeZeroBypass = await capability("mail.inbound.receive", {
      from: "sender@outside.example", to: "bob@openworkspace.test", subject: "Size zero bypass", text: "Attempt",
      attachments: [{ name: "huge.bin", type: "application/octet-stream", size: 0, content: bigBase64 }],
    }, ada);
    assert.equal(sizeZeroBypass.status, 400, JSON.stringify(sizeZeroBypass.body));
    assert.equal((sizeZeroBypass.body.detail as { reason?: string })?.reason, "ATTACHMENT_TOO_LARGE");
    await ok("mail.security.policy.set", { maxInboundAttachmentBytes: MAIL_INBOUND_ATTACHMENT_LIMIT });

    // R3: Malware & executable scanning on draft.save, filename normalization (payload.exe.), and forwarded blobId attachments.
    const badDraftExe = await capability("mail.draft.save", {
      mailbox: "alice@openworkspace.test", subject: "Bad draft", text: "Hi",
      attachments: [{ name: "payload.exe.", type: "application/octet-stream", content: Buffer.from("MZ").toString("base64") }],
    }, ada);
    assert.equal(badDraftExe.status, 400);
    assert.equal((badDraftExe.body.detail as { reason?: string })?.reason, "EXECUTABLE_ATTACHMENT_BLOCKED");

    const badDraftEicar = await capability("mail.draft.save", {
      mailbox: "alice@openworkspace.test", subject: "Eicar draft", text: "Hi",
      attachments: [{ name: "note.txt", type: "text/plain", content: eicarBase64 }],
    }, ada);
    assert.equal(badDraftEicar.status, 400);
    assert.equal((badDraftEicar.body.detail as { reason?: string })?.reason, "INFECTED_ATTACHMENT");

    // Deliver an EICAR attachment while virus scanning is temporarily disabled, then re-enable and verify forwarding it is blocked!
    await ok("mail.security.policy.set", { virusScanEnabled: false });
    const dormantInfected = await ok<{ id: string }>("mail.inbound.receive", {
      from: "old@outside.example", to: "alice@openworkspace.test", subject: "Dormant file", text: "Stored earlier",
      attachments: [{ name: "legacy.txt", type: "text/plain", content: eicarBase64 }],
    });
    await ok("mail.security.policy.set", { virusScanEnabled: true });
    const forwardBlocked = await capability("mail.message.forward", {
      mailbox: "alice@openworkspace.test", message: dormantInfected.id, to: ["bob@openworkspace.test"], text: "Forwarding",
    }, ada);
    assert.equal(forwardBlocked.status, 400, JSON.stringify(forwardBlocked.body));
    assert.equal((forwardBlocked.body.detail as { reason?: string })?.reason, "INFECTED_ATTACHMENT");

    // R4: Personal sender blocking never mutates shared mailboxes and never leaks admin's blocklist onto another member's mailbox.
    const adaId = members.find((m) => /ada/i.test(m.name))!.userId;
    await ok("mail.admin.binding.set", { user: adaId, address: "alice@openworkspace.test", bound: true });
    await ok("mail.shared.create", { address: "support@openworkspace.test", name: "Support" });
    await ok("mail.shared.member.set", { mailbox: "support@openworkspace.test", user: adaId, read: true, sendAs: true, manage: true });
    await ok("mail.message.send", { mailbox: "bob@openworkspace.test", to: ["support@openworkspace.test"], subject: "Shared ticket", text: "Help please" });
    const blockOnShared = await ok<{ moved: number }>("mail.sender.block", { sender: "bob@openworkspace.test", action: "spam", mailbox: "support@openworkspace.test" });
    assert.equal(blockOnShared.moved, 0);
    const sharedInbox = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: "support@openworkspace.test", folder: "inbox" });
    assert.ok(sharedInbox.messages.some((m) => m.subject === "Shared ticket"), "Shared mailbox inbox must not be mutated by personal block");
    await ok("mail.sender.unblock", { sender: "bob@openworkspace.test" });

    await ok("mail.sender.block", { sender: "only-ada-blocks@noise.example", action: "spam" });
    const graceReceivesAdaBlocked = await ok<{ folder: string }>("mail.inbound.receive", {
      from: "only-ada-blocks@noise.example", to: "grace@openworkspace.test", subject: "For Grace only", text: "Should reach Grace inbox",
    });
    assert.equal(graceReceivesAdaBlocked.folder, "inbox");

    // R6: Outbound quarantine rule refuses delivery (ORG_RULE_QUARANTINED) + mixed local+external gateway send delivers once with blobId attachments.
    const qRule = await ok<{ rule: { id: string } }>("mail.org.rule.create", {
      name: "Quarantine sensitive outbound", direction: "outbound", priority: 5,
      conditions: { subjectContains: "QUARANTINE-OUT" },
      action: { type: "quarantine", reason: "Held by outbound quarantine rule." },
    });
    const qBlocked = await capability("mail.message.send", {
      mailbox: "alice@openworkspace.test", to: ["bob@openworkspace.test"], subject: "Re: QUARANTINE-OUT", text: "Blocked",
    }, ada);
    assert.equal(qBlocked.status, 403, JSON.stringify(qBlocked.body));
    assert.equal((qBlocked.body.detail as { reason?: string })?.reason, "ORG_RULE_QUARANTINED");
    await ok("mail.org.rule.delete", { id: qRule.rule.id });

    // Mixed local + external send forwarding a clean blobId attachment: Bob gets 1 local copy, SMTP gateway gets ONLY the external recipient + attachment bytes.
    const cleanOrig = await ok<{ id: string }>("mail.inbound.receive", {
      from: "colleague@outside.example", to: "alice@openworkspace.test", subject: "Clean doc", text: "See attached",
      attachments: [{ name: "brief.txt", type: "text/plain", content: Buffer.from("BRIEF-PAYLOAD-BYTES", "utf8").toString("base64") }],
    });
    const smtpBefore = smtp.received.length;
    const mixedOutcome = await ok<{ state: string; recipients: { address: string; state: string }[] }>("mail.message.forward", {
      mailbox: "alice@openworkspace.test", message: cleanOrig.id, to: ["bob@openworkspace.test", "mixed-ext@outside.example"], text: "Sharing with both",
    });
    assert.equal(mixedOutcome.state, "submitted");
    assert.equal(smtp.received.length, smtpBefore + 1);
    assert.deepEqual(smtp.received[smtp.received.length - 1].to, ["mixed-ext@outside.example"]);
    assert.ok(smtp.received[smtp.received.length - 1].data.includes("brief.txt"), "Gateway MIME must include downloaded blobId attachment");

    await t.test("checking delivery after the gateway loses its final reply never submits the message twice", async () => {
      const submission = { mailbox: "alice@openworkspace.test", send: "lost-gateway-reply" };
      const recipient = "lost-reply@outside.example";
      smtp.loseNextReply();
      await ok("mail.message.send", { ...submission, to: [recipient], subject: "One submission", undo: true });
      const uncertain = async () => {
        const status = await ok<{ uncertain?: boolean }>("mail.outbox.get", submission);
        assert.equal(status.uncertain, true);
      };
      await t.waitFor(uncertain, { timeout: 40_000, interval: 200 });
      assert.equal(smtp.received.filter(message => message.to.includes(recipient)).length, 1);
      await ok("mail.outbox.retry", submission);
      await t.waitFor(uncertain, { timeout: 20_000, interval: 200 });
      assert.equal(smtp.received.filter(message => message.to.includes(recipient)).length, 1);
    });
  });
}
