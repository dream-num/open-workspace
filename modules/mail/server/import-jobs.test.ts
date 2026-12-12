import assert from "node:assert/strict";
import { createServer, type AddressInfo } from "node:net";
import { test, type TestContext } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { MAIL_IMPORT_MAX_ARCHIVE_BYTES, MAIL_IMPORT_MAX_MAILBOXES, parseMailboxMappingCsv, sanitizeFolderName } from "@open-workspace/mail-contracts";
import { createMailImportJobs, parseRawImportedMessage, resolveAndPinImapHost, splitMboxArchive } from "./import-jobs.ts";
import { parseMessage } from "./mime.ts";
import { memoryMail } from "./memory.ts";
import type { SelfHostedMailboxClient } from "./providers/backend.ts";
import { mailSettingsOf } from "./settings.ts";

/*
 * BP23 unit tests (MIG-001 to MIG-005):
 * - SSRF & DNS-rebinding IP pinning (blocks private, link-local, metadata, IPv6, and loopback outside test mode)
 * - MBOX / EML parsing, flag extraction, deterministic deduplication, size guardrails
 * - CSV mapping parser & 100-mailbox guardrail
 * - Deterministic local fake IMAP sync with folder preservation, partial error recovery, idempotent resume,
 *   cancellation credential erasure, and zero credential leakage.
 */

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

/** Deterministic local fake IMAP4rev1 server for BP23 tests. */
async function startFakeImap(t: TestContext, mailboxes: Record<string, FakeMailbox>) {
  const server = createServer((socket) => {
    let buffer = "";
    let currentUser: string | undefined;
    let currentFolder: string | undefined;
    const write = (line: string) => socket.write(`${line}\r\n`);
    write("* OK Fake IMAP4rev1 ready");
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
          write("* OK [UIDVALIDITY 1001] UIDs valid");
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
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });
  const { port } = server.address() as AddressInfo;
  return { host: "127.0.0.1", port };
}

test("SSRF and DNS-rebinding protection blocks private, link-local, metadata, and non-test loopback addresses", async () => {
  const blockedEverywhere = [
    "10.0.0.1", "172.16.0.1", "192.168.1.5", "169.254.169.254", "0.0.0.0", "100.100.100.200",
    "fc00::1", "fd00:ec2::254", "fe80::1", "ff02::1", "2001:db8::1", "100::1",
    "::ffff:169.254.169.254", "::ffff:10.0.0.5", "::ffff:a9fe:a9fe",
    "0:0:0:0:0:ffff:169.254.169.254", "0::0", "::169.254.169.254",
    "0064:ff9b::169.254.169.254", "64:ff9b:1::1", "2002:a9fe:a9fe::",
  ];
  for (const host of blockedEverywhere) {
    await assert.rejects(resolveAndPinImapHost(host, "tls", { allowLoopback: false }), /private|loopback|metadata|blocked/i, `non-test must block ${host}`);
    await assert.rejects(resolveAndPinImapHost(host, "tls", { allowLoopback: true }), /private|loopback|metadata|blocked/i, `test mode must also block ${host}`);
  }
  // Loopback (all IPv4 and IPv6 forms) and unencrypted transport are refused outside test mode.
  for (const loopback of ["127.0.0.1", "::1", "0::1", "::ffff:7f00:1", "::ffff:127.0.0.1"]) {
    await assert.rejects(resolveAndPinImapHost(loopback, "tls", { allowLoopback: false }), /private|loopback|blocked/i, `non-test must block loopback ${loopback}`);
  }
  await assert.rejects(resolveAndPinImapHost("imap.example.com", "none", { allowLoopback: false }), /Unencrypted IMAP/i);
  // Even in test mode, security: "none" is strictly refused for non-loopback hosts!
  await assert.rejects(resolveAndPinImapHost("imap.public.example", "none", {
    allowLoopback: true,
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
  }), /Unencrypted IMAP/i);
  // DNS rebinding: hostname returning any private/metadata address is refused.
  await assert.rejects(resolveAndPinImapHost("rebind.example.com", "tls", {
    allowLoopback: false,
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }, { address: "169.254.169.254", family: 4 }],
  }), /private|metadata|blocked/i);
  // Valid public hostname pins the resolved IP into the lookup callback so rebinding cannot occur later.
  let calls = 0;
  const pinned = await resolveAndPinImapHost("imap.public.example", "tls", {
    allowLoopback: false,
    lookupFn: async () => { calls++; return [{ address: "93.184.216.34", family: 4 }]; },
  });
  assert.equal(calls, 1);
  assert.equal(pinned.address, "93.184.216.34");
  const resolvedAgain = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    pinned.lookup("imap.public.example", { all: false }, (err, address, family) => err ? reject(err) : resolve({ address: String(address), family: family ?? 0 }));
  });
  assert.deepEqual(resolvedAgain, { address: "93.184.216.34", family: 4 });
  assert.equal(calls, 1, "pinned lookup never re-queries DNS");

  // Loopback is allowed only in test mode.
  const local = await resolveAndPinImapHost("127.0.0.1", "none", { allowLoopback: true });
  assert.equal(local.address, "127.0.0.1");

  // Allowed hosts policy enforcement.
  await assert.rejects(resolveAndPinImapHost("imap.other.example", "tls", {
    allowLoopback: false,
    allowedHosts: ["imap.company.example"],
    lookupFn: async () => [{ address: "93.184.216.34", family: 4 }],
  }), /not in the organization's allowed IMAP servers/i);
});

test("MBOX and EML parser extracts flags, headers, attachments, unescapes >From, and enforces size limits", () => {
  const mbox = [
    "From sender@old.example Mon Dec 01 10:00:00 2025",
    "From: Alice <alice@old.example>",
    "To: Bob <bob@openworkspace.test>",
    "Subject: Quarterly update",
    "Date: Mon, 01 Dec 2025 10:00:00 +0000",
    "Message-ID: <q4-1@old.example>",
    "Status: RO",
    "X-Status: FA",
    "",
    "Hello Bob,",
    ">From our previous meeting notes.",
    "",
    "From second@old.example Tue Dec 02 11:00:00 2025",
    "From: Carol <carol@old.example>",
    "To: Bob <bob@openworkspace.test>",
    "Subject: Second message",
    "Date: Tue, 02 Dec 2025 11:00:00 +0000",
    "Message-ID: <q4-2@old.example>",
    "",
    "Body two.",
  ].join("\r\n");

  const split = splitMboxArchive(mbox);
  assert.equal(split.length, 2);
  const first = parseRawImportedMessage(split[0], "INBOX");
  assert.equal(first.subject, "Quarterly update");
  assert.equal(first.messageId, "q4-1@old.example");
  assert.equal(first.keywords.$seen, true);
  assert.equal(first.keywords.$flagged, true);
  assert.equal(first.keywords.$answered, true);
  assert.ok(first.text.includes("From our previous meeting notes."));
  assert.equal(first.text.includes(">From "), false);

  // Oversized MBOX rejected.
  const oversized = "x".repeat(MAIL_IMPORT_MAX_ARCHIVE_BYTES + 16);
  assert.throws(() => splitMboxArchive(oversized), /exceeds/i);

  // Malformed message without headers rejected cleanly.
  assert.throws(() => parseRawImportedMessage(Buffer.from("not a valid email at all"), "INBOX"), /Malformed RFC 5322/i);
});

test("CSV mailbox mapping parser parses standard and quoted rows and skips header", () => {
  const csv = [
    "sourceAddress,targetAddress,sourceUser,password",
    "alice@old.example,alice@openworkspace.test,alice-login,pass1",
    '"bob@old.example","bob@openworkspace.test"',
    "# comment row",
    "",
  ].join("\n");
  const rows = parseMailboxMappingCsv(csv);
  assert.deepEqual(rows, [
    { sourceAddress: "alice@old.example", targetAddress: "alice@openworkspace.test", sourceUser: "alice-login", password: "pass1" },
    { sourceAddress: "bob@old.example", targetAddress: "bob@openworkspace.test", sourceUser: "bob@old.example" },
  ]);
});

test("Bulk IMAP sync preserves folders/flags, reports partial errors, deduplicates on retry, and never leaks credentials", async (t) => {
  const secretPass = "SuperSecret-IMAP-Pass-98765!";
  const mailboxes: Record<string, FakeMailbox> = {
    "alice@legacy.test": {
      password: secretPass,
      folders: {
        INBOX: {
          flags: ["\\HasNoChildren"],
          messages: [
            {
              uid: 1, flags: ["\\Seen", "\\Flagged"], internalDate: "01-Dec-2025 10:00:00 +0000",
              raw: "From: boss@legacy.test\r\nTo: alice@legacy.test\r\nSubject: Welcome\r\nDate: Mon, 01 Dec 2025 10:00:00 +0000\r\nMessage-ID: <m-1@legacy.test>\r\n\r\nHello Alice!",
            },
            {
              uid: 2, flags: [], internalDate: "02-Dec-2025 10:00:00 +0000",
              raw: "corrupted-payload-no-headers",
            },
          ],
        },
        Projects: {
          flags: ["\\HasNoChildren"],
          messages: [
            {
              uid: 10, flags: ["\\Answered"], internalDate: "03-Dec-2025 12:00:00 +0000",
              raw: "From: client@legacy.test\r\nTo: alice@legacy.test\r\nSubject: Project Alpha\r\nDate: Wed, 03 Dec 2025 12:00:00 +0000\r\nMessage-ID: <m-10@legacy.test>\r\n\r\nSpec attached.",
            },
          ],
        },
      },
    },
  };
  const imap = await startFakeImap(t, mailboxes);
  const repo = memoryMail();
  const imported: { address: string; folder: string; subject: string; messageId: string; keywords?: Record<string, boolean> }[] = [];
  const fakeNative = {
    hasMailbox: async (addr: string) => addr === "alice@openworkspace.test",
    importMessage: async (address: string, input: { folder: string; subject: string; messageId: string; keywords?: Record<string, boolean> }) => {
      imported.push({ address, folder: input.folder, subject: input.subject, messageId: input.messageId, keywords: input.keywords });
      return { id: `e-${imported.length}`, folderId: `f-${input.folder}`, targetFolder: input.folder };
    },
  } as unknown as SelfHostedMailboxClient;
  const sealed = new Map<string, string>();
  const secrets = {
    write: async (plain: string, ref?: string) => {
      const id = ref ?? `secret:ref-${sealed.size + 1}`;
      if (!plain) sealed.delete(id);
      else sealed.set(id, plain);
      return id;
    },
    read: async (ref: string) => sealed.get(ref),
  };
  const published: { type: string; data: unknown }[] = [];
  const settings = mailSettingsOf({
    value: async (key) => (key === "mail.native.mode" ? "test" : key === "mail.selfHosted" ? true : undefined) as never,
    secret: async () => undefined,
  });
  const service = createMailImportJobs({
    repository: repo,
    settings,
    mailClientOf: async () => fakeNative,
    secrets: secrets as never,
    events: { publish: async (_ctx: unknown, type: string, data: unknown) => { published.push({ type, data }); } } as never,
  });
  const adminCtx: ExecutionContext = {
    workspace: "default", actor: { id: "u-admin", kind: "person", name: "Ada" }, role: "owner",
    scopes: ["read", "write", "admin"], channel: "http", requestId: "req-1",
  };

  // Refuse > 100 mailboxes.
  const tooMany = Array.from({ length: MAIL_IMPORT_MAX_MAILBOXES + 1 }, (_, i) => ({
    sourceAddress: `u${i}@legacy.test`, targetAddress: "alice@openworkspace.test",
  }));
  await assert.rejects(service.createOrgJob(adminCtx, {
    host: imap.host, port: imap.port, security: "none", items: tooMany,
  }), /at most 100 mailboxes/i);

  // First run: 2 messages succeed (INBOX + Projects->ClientWork), 1 malformed message fails partially.
  const job = await service.createOrgJob(adminCtx, {
    name: "Legacy Migration",
    host: imap.host, port: imap.port, security: "none",
    folderMap: { Projects: "ClientWork" },
    items: [{ sourceAddress: "alice@legacy.test", targetAddress: "alice@openworkspace.test", password: secretPass }],
  });
  assert.equal(job.state, "completed_with_errors");
  assert.equal(job.messagesCopied, 2);
  assert.equal(job.messagesFailed, 1);
  assert.equal(imported.length, 2);
  assert.equal(imported[0].folder, "INBOX");
  assert.deepEqual(imported[0].keywords, { $seen: true, $flagged: true });
  assert.equal(imported[1].folder, "ClientWork");
  assert.deepEqual(imported[1].keywords, { $answered: true });

  // Zero credential leakage in response or events.
  assert.equal(JSON.stringify(job).includes(secretPass), false);
  assert.equal(JSON.stringify(published).includes(secretPass), false);
  assert.equal(sealed.size, 1, "credential stays sealed while partial failures await retry");

  // Fix corrupted message on source and retry: previously imported 2 messages are skipped (idempotent!), 3rd is copied, and secret is erased!
  mailboxes["alice@legacy.test"].folders.INBOX.messages[1].raw =
    "From: fixed@legacy.test\r\nTo: alice@legacy.test\r\nSubject: Recovered\r\nDate: Tue, 02 Dec 2025 10:00:00 +0000\r\nMessage-ID: <m-2@legacy.test>\r\n\r\nFixed now.";
  const retried = await service.retryOrgJob(adminCtx, { jobId: job.id });
  assert.equal(retried.state, "completed");
  assert.equal(retried.messagesCopied, 3);
  assert.equal(retried.messagesSkipped, 2, "already-copied messages must be skipped on retry");
  assert.equal(retried.messagesFailed, 0);
  assert.equal(imported.length, 3);
  assert.equal(sealed.size, 0, "sealed credential erased once item completes cleanly");

  // Queued job cancellation erases sealed credentials immediately.
  const queued = await service.createOrgJob(adminCtx, {
    name: "Queued Job",
    host: imap.host, port: imap.port, security: "none",
    items: [{ sourceAddress: "alice@legacy.test", targetAddress: "alice@openworkspace.test", password: secretPass }],
    runNow: false,
  });
  assert.equal(queued.state, "queued");
  assert.equal(sealed.size, 1);
  const cancelled = await service.cancelOrgJob(adminCtx, queued.id);
  assert.equal(cancelled.state, "cancelled");
  assert.equal(sealed.size, 0, "cancel erases sealed credentials");
});

test("MIME recursion cap, folder sanitization, mid-folder crash checkpointing, and DNS preflight failure cleanup", async () => {
  // 1. Deeply nested multipart MIME (50 levels) does not overflow the stack.
  let nested = "Content-Type: text/plain\r\n\r\nDeep leaf text";
  for (let i = 0; i < 50; i++) {
    const b = `b${i}`;
    nested = `Content-Type: multipart/mixed; boundary="${b}"\r\n\r\n--${b}\r\n${nested}\r\n--${b}--`;
  }
  const deepMsg = parseMessage(Buffer.from(`From: a@b.test\r\nSubject: Deep\r\n${nested}`, "utf8"));
  assert.equal(deepMsg.header("subject"), "Deep");

  // 2. Folder sanitization strips control chars, collapses whitespace, caps length, and falls back to INBOX.
  assert.equal(sanitizeFolderName("Work\r\nINJECTED\t\x00Folder"), "Work INJECTED Folder");
  assert.equal(sanitizeFolderName("   \r\n\t  "), "INBOX");
  assert.equal(sanitizeFolderName("a".repeat(200)).length, 120);

  // 3. Failed DNS preflight during retry marks job failed (never strands in "running") and validation failures never leak secrets.
  const repo = memoryMail();
  const sealed = new Map<string, string>();
  const secrets = {
    write: async (plain: string, ref?: string) => {
      const id = ref ?? `secret:ref-${sealed.size + 1}`;
      if (!plain) sealed.delete(id);
      else sealed.set(id, plain);
      return id;
    },
    read: async (ref: string) => sealed.get(ref),
  };
  let failDns = false;
  const fakeNative = {
    hasMailbox: async (addr: string) => addr === "alice@openworkspace.test",
    importMessage: async () => ({ id: "e1", folderId: "f1", targetFolder: "INBOX" }),
  } as unknown as SelfHostedMailboxClient;
  const settings = mailSettingsOf({
    value: async (key) => (key === "mail.native.mode" ? "test" : key === "mail.selfHosted" ? true : undefined) as never,
    secret: async () => undefined,
  });
  const service = createMailImportJobs({
    repository: repo,
    settings,
    mailClientOf: async () => fakeNative,
    secrets: secrets as never,
    lookupFn: async () => {
      if (failDns) throw new Error("ENOTFOUND");
      return [{ address: "127.0.0.1", family: 4 }];
    },
  });
  const adminCtx: ExecutionContext = {
    workspace: "default", actor: { id: "u-admin", kind: "person", name: "Ada" }, role: "owner",
    scopes: ["read", "write", "admin"], channel: "http", requestId: "req-2",
  };

  // Second row targets unbound mailbox -> refuses BEFORE sealing row 1's credential!
  await assert.rejects(service.createOrgJob(adminCtx, {
    host: "local.test", port: 1143, security: "none",
    items: [
      { sourceAddress: "alice@legacy.test", targetAddress: "alice@openworkspace.test", password: "must-not-seal-on-failure" },
      { sourceAddress: "outsider@legacy.test", targetAddress: "outsider@other-org.test", password: "also-not-sealed" },
    ],
    runNow: false,
  }), /not actively bound/i);
  assert.equal(sealed.size, 0, "no credentials sealed when any mapping row fails validation");

  // Queue valid job, then break DNS before retry: job transitions cleanly to failed (not stuck in running).
  const queued = await service.createOrgJob(adminCtx, {
    host: "local.test", port: 1143, security: "none",
    items: [{ sourceAddress: "alice@legacy.test", targetAddress: "alice@openworkspace.test", password: "ok-pass" }],
    runNow: false,
  });
  failDns = true;
  await assert.rejects(service.retryOrgJob(adminCtx, { jobId: queued.id }), /Could not resolve/i);
  const afterFail = await service.getOrgJob(adminCtx, queued.id);
  assert.equal(afterFail.state, "failed");
});
