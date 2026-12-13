import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { after, before, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP23 Mail import end-to-end API contract across BOTH SQLite and PostgreSQL, over HTTP and MCP,
 * against a deterministic local fake IMAP server and the native mail stand-in (zero external accounts required).
 */

const NATIVE_SECRET = "bp23-native-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/native-mail-server.mjs", import.meta.url));

async function launchNativeMail(context: TestContext) {
  const child = spawn(process.execPath, [standIn], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: NATIVE_SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface FakeMessage {
  uid: number;
  flags: string[];
  internalDate: string;
  raw: string;
}

interface FakeMailbox {
  password: string;
  folders: Record<string, { flags: string[]; messages: FakeMessage[] }>;
}

async function launchFakeImap(context: TestContext, mailboxes: Record<string, FakeMailbox>) {
  const server = createServer((socket) => {
    let buffer = "";
    let currentUser: string | undefined;
    let currentFolder: string | undefined;
    const write = (line: string) => socket.write(`${line}\r\n`);
    write("* OK BP23 Fake IMAP4rev1 ready");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      while (true) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const space = line.indexOf(" ");
        if (space < 0) continue;
        const tag = line.slice(0, space);
        const rest = line.slice(space + 1).trim();
        const parts = rest.match(/"(?:\\.|[^"])*"|\S+/g) ?? [];
        const cmd = (parts[0] ?? "").toUpperCase();
        const unquote = (v = "") => v.startsWith('"') && v.endsWith('"') ? v.slice(1, -1).replace(/\\(.)/g, "$1") : v;

        if (cmd === "CAPABILITY") {
          write("* CAPABILITY IMAP4rev1 SPECIAL-USE");
          write(`${tag} OK CAPABILITY completed`);
        } else if (cmd === "LOGIN") {
          const user = unquote(parts[1]).toLowerCase();
          const pass = unquote(parts[2]);
          if (mailboxes[user]?.password === pass) {
            currentUser = user;
            write(`${tag} OK LOGIN completed`);
          } else {
            write(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials`);
          }
        } else if (cmd === "LIST") {
          const box = currentUser ? mailboxes[currentUser] : undefined;
          if (!box) { write(`${tag} NO Not authenticated`); continue; }
          for (const [name, meta] of Object.entries(box.folders)) {
            write(`* LIST (${meta.flags.join(" ")}) "/" "${name}"`);
          }
          write(`${tag} OK LIST completed`);
        } else if (cmd === "EXAMINE" || cmd === "SELECT") {
          const folder = unquote(parts[1]);
          const box = currentUser ? mailboxes[currentUser] : undefined;
          if (!box || !box.folders[folder]) { write(`${tag} NO No such folder`); continue; }
          currentFolder = folder;
          write(`* ${box.folders[folder].messages.length} EXISTS`);
          write("* OK [UIDVALIDITY 2001] UIDs valid");
          write(`${tag} OK [READ-ONLY] ${cmd} completed`);
        } else if (cmd === "UID") {
          const sub = (parts[1] ?? "").toUpperCase();
          const box = currentUser && currentFolder ? mailboxes[currentUser]?.folders[currentFolder] : undefined;
          if (!box) { write(`${tag} NO No folder selected`); continue; }
          if (sub === "SEARCH") {
            const uids = box.messages.map((m) => m.uid).join(" ");
            write(`* SEARCH${uids ? ` ${uids}` : ""}`);
            write(`${tag} OK UID SEARCH completed`);
          } else if (sub === "FETCH") {
            const wanted = new Set((parts[2] ?? "").split(",").map(Number));
            for (let i = 0; i < box.messages.length; i++) {
              const msg = box.messages[i];
              if (!wanted.has(msg.uid)) continue;
              const rawBuf = Buffer.from(msg.raw, "utf8");
              socket.write(`* ${i + 1} FETCH (UID ${msg.uid} FLAGS (${msg.flags.join(" ")}) INTERNALDATE "${msg.internalDate}" BODY[] {${rawBuf.byteLength}}\r\n`);
              socket.write(rawBuf);
              socket.write(")\r\n");
            }
            write(`${tag} OK UID FETCH completed`);
          } else {
            write(`${tag} BAD Unknown UID subcommand`);
          }
        } else if (cmd === "LOGOUT") {
          write("* BYE Logging out");
          write(`${tag} OK LOGOUT completed`);
          socket.end();
        } else {
          write(`${tag} OK`);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  context.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  const { port } = server.address() as AddressInfo;
  return { host: "127.0.0.1", port };
}

interface ToolAnswer { isError?: boolean; content: { text: string }[] }

let pgServer: TestPostgres | undefined;
before(async () => { pgServer = await startTestPostgres(); });
after(async () => { await pgServer?.stop(); });

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: BP23 mail import — admin bulk migration, folder preservation, partial errors, idempotent retry, personal IMAP/MBOX/EML import, SSRF blocking, and zero credential leakage over HTTP & MCP`, async (t) => {
    const alicePass = "Alice-Legacy-Secret-4411!";
    const gracePass = "Grace-Legacy-Secret-7722!";
    const fakeBoxes: Record<string, FakeMailbox> = {
      "alice@legacy.example": {
        password: alicePass,
        folders: {
          INBOX: {
            flags: ["\\HasNoChildren"],
            messages: [
              {
                uid: 1, flags: ["\\Seen", "\\Flagged"], internalDate: "01-Dec-2025 09:00:00 +0000",
                raw: "From: partner@legacy.example\r\nTo: alice@legacy.example\r\nSubject: Legacy Contract\r\nDate: Mon, 01 Dec 2025 09:00:00 +0000\r\nMessage-ID: <alice-1@legacy.example>\r\n\r\nSigned contract attached.",
              },
              {
                uid: 2, flags: [], internalDate: "02-Dec-2025 09:00:00 +0000",
                raw: "not-a-valid-rfc5322-message",
              },
            ],
          },
          Sent: {
            flags: ["\\HasNoChildren", "\\Sent"],
            messages: [
              {
                uid: 5, flags: ["\\Seen"], internalDate: "02-Dec-2025 11:00:00 +0000",
                raw: "From: alice@legacy.example\r\nTo: client@legacy.example\r\nSubject: Sent Proposal\r\nDate: Tue, 02 Dec 2025 11:00:00 +0000\r\nMessage-ID: <alice-sent-5@legacy.example>\r\n\r\nHere is our proposal.",
              },
            ],
          },
          OldProjects: {
            flags: ["\\HasNoChildren"],
            messages: [
              {
                uid: 9, flags: ["\\Answered"], internalDate: "03-Dec-2025 14:00:00 +0000",
                raw: "From: pm@legacy.example\r\nTo: alice@legacy.example\r\nSubject: Milestone One\r\nDate: Wed, 03 Dec 2025 14:00:00 +0000\r\nMessage-ID: <alice-proj-9@legacy.example>\r\n\r\nMilestone achieved.",
              },
            ],
          },
        },
      },
      "grace@legacy.example": {
        password: gracePass,
        folders: {
          INBOX: {
            flags: ["\\HasNoChildren"],
            messages: [
              {
                uid: 1, flags: ["\\Seen"], internalDate: "04-Dec-2025 08:00:00 +0000",
                raw: "From: mentor@legacy.example\r\nTo: grace@legacy.example\r\nSubject: Compiler Notes\r\nDate: Thu, 04 Dec 2025 08:00:00 +0000\r\nMessage-ID: <grace-1@legacy.example>\r\n\r\nCOBOL design notes.",
              },
            ],
          },
          Research: {
            flags: ["\\HasNoChildren"],
            messages: [
              {
                uid: 2, flags: ["\\Flagged"], internalDate: "04-Dec-2025 09:00:00 +0000",
                raw: "From: lab@legacy.example\r\nTo: grace@legacy.example\r\nSubject: Nanosecond Wire\r\nDate: Thu, 04 Dec 2025 09:00:00 +0000\r\nMessage-ID: <grace-2@legacy.example>\r\n\r\n30 centimeters of wire.",
              },
            ],
          },
        },
      },
    };

    const nativeUrl = await launchNativeMail(t);
    const imap = await launchFakeImap(t, fakeBoxes);
    const { capability, mcp, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,mail",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
    });
    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");
    const members = (await capability("organization.member.list", {}, ada)).body as { userId: string; name: string }[];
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

    // Connect native mail test stand-in and provision Grace's mailbox.
    await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.url", value: nativeUrl, expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.secret", value: NATIVE_SECRET, expectedVersion: 0 });
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
    await ok("mail.admin.mailbox.create", { user: graceId, address: "grace@openworkspace.test", name: "Grace Hopper" });

    // 1. Non-admin member is refused on all admin bulk import capabilities.
    for (const [cap, input] of [
      ["mail.import.job.list", {}],
      ["mail.import.job.get", { jobId: "any" }],
      ["mail.import.job.create", { host: imap.host, port: imap.port, security: "none", items: [{ sourceAddress: "grace@legacy.example", targetAddress: "grace@openworkspace.test" }] }],
      ["mail.import.job.cancel", { jobId: "any" }],
      ["mail.import.job.retry", { jobId: "any" }],
    ] as const) {
      const refused = await capability(cap, input, grace);
      assert.equal(refused.status, 403, `${cap} should refuse non-admin`);
    }

    // 2. SSRF blocking: cloud metadata, RFC 1918, and IPv6 bypass representations are blocked even in test mode.
    for (const badHost of ["169.254.169.254", "10.0.0.1", "192.168.1.50", "100.100.100.200", "fc00::1", "fd00:ec2::254", "::ffff:a9fe:a9fe", "0:0:0:0:0:ffff:169.254.169.254", "2002:a9fe:a9fe::"]) {
      const blocked = await capability("mail.import.job.create", {
        host: badHost, port: 993, security: "tls",
        items: [{ sourceAddress: "alice@legacy.example", targetAddress: "alice@openworkspace.test", password: alicePass }],
      }, ada);
      assert.equal(blocked.status, 403, `SSRF host ${badHost} must be refused`);
    }

    // 2b. Cross-org / unbound target mailbox isolation: an address not actively bound in this workspace is refused.
    const unboundRefused = await capability("mail.import.job.create", {
      host: imap.host, port: imap.port, security: "none",
      items: [{ sourceAddress: "alice@legacy.example", targetAddress: "unbound@openworkspace.test", password: alicePass }],
      runNow: false,
    }, ada);
    assert.equal(unboundRefused.status, 403, "unbound target mailbox must be refused");

    // 3. Admin bulk migration over HTTP using CSV + folderMap (with partial error on UID 2).
    const created = await ok<{
      id: string; state: string; totalItems: number; messagesCopied: number; messagesSkipped: number; messagesFailed: number;
      items: { id: string; sourceAddress: string; targetAddress: string; state: string; folders: { sourceFolder: string; targetFolder: string; copied: number }[]; errors: { uid?: number; message: string }[] }[];
    }>("mail.import.job.create", {
      name: "Team Migration",
      host: imap.host, port: imap.port, security: "none",
      folderMap: { OldProjects: "Projects" },
      csv: [
        "sourceAddress,targetAddress,sourceUser,password",
        `alice@legacy.example,alice@openworkspace.test,alice@legacy.example,${alicePass}`,
        `grace@legacy.example,grace@openworkspace.test,grace@legacy.example,${gracePass}`,
      ].join("\n"),
    });
    assert.equal(created.state, "completed_with_errors");
    assert.equal(created.totalItems, 2);
    assert.equal(created.messagesCopied, 5); // Alice: 3 valid (INBOX + Sent + OldProjects), Grace: 2 valid (INBOX + Research)
    assert.equal(created.messagesFailed, 1); // Alice INBOX UID 2 malformed
    const aliceItem = created.items.find((i) => i.sourceAddress === "alice@legacy.example")!;
    assert.equal(aliceItem.state, "completed_with_errors");
    assert.equal(aliceItem.errors.length, 1);
    assert.equal(aliceItem.errors[0].uid, 2);
    assert.ok(aliceItem.folders.some((f) => f.sourceFolder === "OldProjects" && f.targetFolder === "Projects" && f.copied === 1));

    // Verify messages landed in the native mail server with custom labels preserved.
    const aliceFolders = await ok<{ labels: { id: string; name: string; total: number }[] }>("mail.folder.list", { mailbox: "alice@openworkspace.test" }, ada);
    assert.ok(aliceFolders.labels.some((l) => l.name === "Projects" && l.total === 1));
    const aliceInbox = await ok<{ messages: { id: string; subject: string }[] }>("mail.message.search", { mailbox: "alice@openworkspace.test", folder: "inbox" }, ada);
    const contract = aliceInbox.messages.find((m) => m.subject === "Legacy Contract");
    assert.ok(contract);
    const original = await ok<{ content: string }>("mail.message.original.get", { mailbox: "alice@openworkspace.test", message: contract.id }, ada);
    assert.deepEqual(Buffer.from(original.content, "base64"), Buffer.from(fakeBoxes["alice@legacy.example"].folders.INBOX.messages[0].raw));
    const aliceSent = await ok<{ messages: { subject: string }[] }>("mail.message.search", { mailbox: "alice@openworkspace.test", folder: "sent" }, ada);
    assert.ok(aliceSent.messages.some((m) => m.subject === "Sent Proposal"));

    // 4. Fix corrupted message and retry via MCP — idempotent resume skips previously copied messages!
    fakeBoxes["alice@legacy.example"].folders.INBOX.messages[1].raw =
      "From: ops@legacy.example\r\nTo: alice@legacy.example\r\nSubject: Recovered Notice\r\nDate: Tue, 02 Dec 2025 10:30:00 +0000\r\nMessage-ID: <alice-2-fixed@legacy.example>\r\n\r\nRecovered successfully.";
    const retried = await tool<{ state: string; messagesCopied: number; messagesSkipped: number; messagesFailed: number }>(
      "mail_import_job_retry", { jobId: created.id }, ada,
    );
    assert.equal(retried.state, "completed");
    assert.equal(retried.messagesCopied, 6);
    assert.equal(retried.messagesSkipped, 3, "Alice's 3 previously copied messages are skipped on retry");
    assert.equal(retried.messagesFailed, 0);

    // 5. Inspect via mail.import.job.list & mail.import.job.get over MCP; queue + cancel another job.
    const listedMcp = await tool<{ jobs: { id: string }[] }>("mail_import_job_list", {}, ada);
    assert.ok(listedMcp.jobs.some((j) => j.id === created.id));
    const fetchedMcp = await tool<{ id: string; state: string }>("mail_import_job_get", { jobId: created.id }, ada);
    assert.equal(fetchedMcp.state, "completed");

    const queued = await ok<{ id: string; state: string }>("mail.import.job.create", {
      name: "Cancelable Job",
      host: imap.host, port: imap.port, security: "none",
      items: [{ sourceAddress: "grace@legacy.example", targetAddress: "grace@openworkspace.test", password: gracePass }],
      runNow: false,
    });
    assert.equal(queued.state, "queued");
    const cancelled = await tool<{ state: string; items: { hasCredentials: boolean }[] }>("mail_import_job_cancel", { jobId: queued.id }, ada);
    assert.equal(cancelled.state, "cancelled");
    assert.equal(cancelled.items[0].hasCredentials, false);

    // 6. Member self-service personal import: disabled by default!
    const disabledList = await ok<{ enabled: boolean; disabledReason?: string; jobs: unknown[] }>("mail.import.personal.job.list", {}, grace);
    assert.equal(disabledList.enabled, false);
    assert.ok(disabledList.disabledReason);
    const blockedStart = await capability("mail.import.personal.job.start", {
      sourceKind: "eml", targetAddress: "grace@openworkspace.test",
      content: "From: x@y.test\r\nTo: grace@openworkspace.test\r\nSubject: Blocked\r\n\r\nShould fail.",
    }, grace);
    assert.equal(blockedStart.status, 403);

    // Enable mail.import.personal in org policy.
    await ok("admin.setting.change", { key: "mail.import.personal", value: true, expectedVersion: 0 });
    const enabledList = await tool<{ enabled: boolean }>("mail_import_personal_job_list", {}, grace);
    assert.equal(enabledList.enabled, true);

    // Member cannot import into another member's mailbox!
    const wrongMailbox = await capability("mail.import.personal.job.start", {
      sourceKind: "eml", targetAddress: "alice@openworkspace.test",
      content: "From: x@y.test\r\nTo: alice@openworkspace.test\r\nSubject: Intrusion\r\n\r\nNope.",
    }, grace);
    assert.equal(wrongMailbox.status, 403);

    // Admin ALSO cannot use personal import to write into another member's bound mailbox or a shared mailbox!
    const adminIntoGrace = await capability("mail.import.personal.job.start", {
      sourceKind: "eml", targetAddress: "grace@openworkspace.test",
      content: "From: x@y.test\r\nTo: grace@openworkspace.test\r\nSubject: Admin Intrusion\r\n\r\nNope.",
    }, ada);
    assert.equal(adminIntoGrace.status, 403, "admin personal import must not target another user's bound mailbox");
    await ok("mail.shared.create", { address: "support@openworkspace.test", name: "Support" }, ada);
    const adminIntoShared = await capability("mail.import.personal.job.start", {
      sourceKind: "eml", targetAddress: "support@openworkspace.test",
      content: "From: x@y.test\r\nTo: support@openworkspace.test\r\nSubject: Shared Intrusion\r\n\r\nNope.",
    }, ada);
    assert.equal(adminIntoShared.status, 403, "personal import must not target a shared mailbox");

    // Member imports MBOX archive over HTTP (and repeats over MCP to prove deduplication!).
    const mboxPayload = [
      "From note@archive.test Fri Dec 05 10:00:00 2025",
      "From: Archive <note@archive.test>",
      "To: grace@openworkspace.test",
      "Subject: MBOX Archived Memo",
      "Date: Fri, 05 Dec 2025 10:00:00 +0000",
      "Message-ID: <mbox-memo-1@archive.test>",
      "Status: R",
      "",
      "Archived memo body.",
    ].join("\r\n");
    const mboxFirst = await ok<{ id: string; state: string; messagesCopied: number; messagesSkipped: number }>("mail.import.personal.job.start", {
      sourceKind: "mbox", targetAddress: "grace@openworkspace.test", targetFolder: "ImportedArchive", content: mboxPayload,
    }, grace);
    assert.equal(mboxFirst.state, "completed");
    assert.equal(mboxFirst.messagesCopied, 1);
    assert.equal(mboxFirst.messagesSkipped, 0);

    const mboxRepeat = await tool<{ state: string; messagesCopied: number; messagesSkipped: number }>("mail_import_personal_job_start", {
      sourceKind: "mbox", targetAddress: "grace@openworkspace.test", targetFolder: "ImportedArchive", content: mboxPayload,
    }, grace);
    assert.equal(mboxRepeat.state, "completed");
    assert.equal(mboxRepeat.messagesCopied, 0);
    assert.equal(mboxRepeat.messagesSkipped, 1, "re-importing same MBOX deduplicates cleanly");

    // Member imports EML via MCP and IMAP via HTTP.
    const eml = [
      "From: team@archive.test", "To: grace@openworkspace.test", "Subject: Single EML Import",
      "Date: Fri, 05 Dec 2025 12:00:00 +0000", "Message-ID: <eml-1@archive.test>",
      "X-Archive: preserve", " this fold", "Content-Type: multipart/mixed; boundary=part",
      "", "--part", "Content-Type: text/plain", "", "Single EML text.",
      "--part", "Content-Type: application/octet-stream", "Content-Disposition: attachment; filename=sample.bin",
      "Content-Transfer-Encoding: base64", "", "AAEC", "/v8=", "--part--", "",
    ].join("\r\n");
    const emlJob = await tool<{ id: string; state: string; messagesCopied: number }>("mail_import_personal_job_start", {
      sourceKind: "eml", targetAddress: "grace@openworkspace.test", targetFolder: "INBOX",
      content: eml,
    }, grace);
    assert.equal(emlJob.state, "completed");
    assert.equal(emlJob.messagesCopied, 1);
    const mailbox = "grace@openworkspace.test";
    const imported = await ok<{ messages: { id: string }[] }>("mail.message.search", { mailbox, subject: "Single EML Import" }, grace);
    assert.equal(imported.messages.length, 1);
    const archive = await tool<{ content: string }>("mail_message_original_get", { mailbox, message: imported.messages[0].id }, grace);
    assert.deepEqual(Buffer.from(archive.content, "base64"), Buffer.from(eml));

    const personalImap = await ok<{ id: string; state: string; messagesCopied: number }>("mail.import.personal.job.start", {
      sourceKind: "imap", targetAddress: "grace@openworkspace.test",
      host: imap.host, port: imap.port, security: "none",
      sourceAddress: "grace@legacy.example", password: gracePass,
    }, grace);
    assert.equal(personalImap.state, "completed");
    assert.equal(personalImap.messagesCopied, 2);

    // Cross-user isolation: Ada cannot read or cancel Grace's personal import job via personal endpoints.
    assert.equal((await capability("mail.import.personal.job.get", { jobId: personalImap.id }, ada)).status, 404);
    assert.equal((await capability("mail.import.personal.job.cancel", { jobId: personalImap.id }, ada)).status, 404);

    // 7. Zero credential leakage across API responses AND audit log!
    const allAdminJobs = await ok<{ jobs: unknown[] }>("mail.import.job.list", {}, ada);
    const allGraceJobs = await ok<{ jobs: unknown[] }>("mail.import.personal.job.list", {}, grace);
    const audit = await ok<{ records: unknown[] }>("admin.audit.list", { limit: 200 }, ada);
    const combined = JSON.stringify({ created, retried, allAdminJobs, allGraceJobs, audit });
    assert.equal(combined.includes(alicePass), false, "Alice IMAP password must never leak");
    assert.equal(combined.includes(gracePass), false, "Grace IMAP password must never leak");
  });
}
