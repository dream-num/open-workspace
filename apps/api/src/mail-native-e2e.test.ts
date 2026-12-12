import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { connect, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import tls from "node:tls";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { nativeClient } from "@open-workspace/mail-server";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Full-stack Native Rust Mail (`open-workspace-mail`) E2E Matrix (MAT-01..22) across BOTH SQLite
 * and PostgreSQL, over HTTP, MCP, real IMAPS (:993), and real SMTP Submission (:587 STARTTLS),
 * plus loopback peer SMTP delivery for 250 / 451 retry / 550 bounce.
 */

const ALICE = "alice@openworkspace.test";
const BOB = "bob@openworkspace.test";
const SUPPORT = "support@openworkspace.test";
const SALES_ALIAS = "sales@openworkspace.test";
const LEAVER = "leaver@openworkspace.test";

const EICAR_TEST_SIGNATURE = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const GTUBE_SPAM_SIGNATURE = "XJS*C4JDBQADN1.NSBN3*2IDNEN*GTUBE-STANDARD-ANTI-UBE-TEST-EMAIL*C.34X";

interface ToolAnswer {
  isError?: boolean;
  content: { text: string }[];
  structuredContent?: unknown;
}

interface Summary {
  id: string;
  from: string;
  subject: string;
  unread: boolean;
  starred?: boolean;
  hasAttachment?: boolean;
}

async function freePort(): Promise<number> {
  const srv = createNetServer();
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  const { port } = srv.address() as AddressInfo;
  srv.close();
  await once(srv, "close");
  return port;
}

async function until<T>(fn: () => Promise<T>, pred: (val: T) => boolean, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T;
  for (;;) {
    last = await fn();
    if (pred(last)) return last;
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms; last=${JSON.stringify(last)}`);
    }
    await new Promise((r) => setTimeout(r, 120));
  }
}

interface PeerCaptured {
  mailFrom: string;
  rcptTo: string[];
  data: string;
}

async function startPeerSmtp(context: TestContext) {
  const received: PeerCaptured[] = [];
  const sockets = new Set<Socket>();
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = "";
    let inData = false;
    let mailFrom = "";
    let rcptTo: string[] = [];
    let acceptedAny = false;
    socket.write("220 peer.remote.test ESMTP ready\r\n");
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) break;
          const data = buffer.slice(0, end);
          buffer = buffer.slice(end + 5);
          received.push({ mailFrom, rcptTo: [...rcptTo], data });
          inData = false;
          mailFrom = "";
          rcptTo = [];
          acceptedAny = false;
          socket.write("250 2.0.0 Ok: queued\r\n");
          continue;
        }
        const nl = buffer.indexOf("\r\n");
        if (nl < 0) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith("EHLO") || upper.startsWith("HELO")) {
          socket.write("250-peer.remote.test\r\n250 OK\r\n");
        } else if (upper.startsWith("MAIL FROM:")) {
          mailFrom = line.slice(10).trim().replace(/^<|>$/g, "").toLowerCase();
          rcptTo = [];
          acceptedAny = false;
          socket.write("250 2.1.0 Ok\r\n");
        } else if (upper.startsWith("RCPT TO:")) {
          const addr = line.slice(8).trim().replace(/^<|>$/g, "").toLowerCase();
          if (addr.startsWith("defer@")) {
            socket.write("451 4.3.2 Temporary local problem - please try later\r\n");
          } else if (addr.startsWith("nobody@")) {
            socket.write("550 5.1.1 User unknown\r\n");
          } else {
            rcptTo.push(addr);
            acceptedAny = true;
            socket.write("250 2.1.5 Ok\r\n");
          }
        } else if (upper === "DATA") {
          if (!acceptedAny) {
            socket.write("554 5.5.1 Error: no valid recipients\r\n");
          } else {
            inData = true;
            socket.write("354 End data with <CR><LF>.<CR><LF>\r\n");
          }
        } else if (upper === "RSET") {
          mailFrom = "";
          rcptTo = [];
          acceptedAny = false;
          socket.write("250 2.0.0 Ok\r\n");
        } else if (upper === "QUIT") {
          socket.write("221 2.0.0 Bye\r\n");
          socket.end();
        } else {
          socket.write("250 2.0.0 Ok\r\n");
        }
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(async () => {
    for (const socket of sockets) socket.destroy();
    server.close();
    await once(server, "close");
  });
  const { port } = server.address() as AddressInfo;
  return { host: "127.0.0.1", port, received };
}

class LineSocket {
  private readonly socket: import("node:net").Socket | tls.TLSSocket;
  private buffer = "";
  private waiters: ((line: string | null) => void)[] = [];
  private closed = false;

  constructor(socket: import("node:net").Socket | tls.TLSSocket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      this.flush();
    });
    socket.on("close", () => {
      this.closed = true;
      this.flush();
    });
    socket.on("error", () => {
      this.closed = true;
      this.flush();
    });
  }

  private flush() {
    while (this.waiters.length > 0) {
      const idx = this.buffer.indexOf("\r\n");
      if (idx >= 0) {
        const line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 2);
        this.waiters.shift()!(line);
      } else if (this.closed) {
        this.waiters.shift()!(null);
      } else {
        break;
      }
    }
  }

  readLine(timeoutMs = 8000): Promise<string | null> {
    const idx = this.buffer.indexOf("\r\n");
    if (idx >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      return Promise.resolve(line);
    }
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Socket readLine timeout")), timeoutMs);
      this.waiters.push((val) => {
        clearTimeout(timer);
        resolve(val);
      });
    });
  }

  async readUntilTag(tag: string): Promise<string[]> {
    const lines: string[] = [];
    for (;;) {
      const line = await this.readLine();
      if (line === null) throw new Error(`Connection closed before ${tag}`);
      lines.push(line);
      if (line.startsWith(`${tag} `)) return lines;
    }
  }

  write(text: string) {
    this.socket.write(text);
  }

  rawSocket() {
    return this.socket;
  }

  end() {
    this.socket.end();
  }
}

async function connectImaps(port: number) {
  const sock = tls.connect({ host: "127.0.0.1", port, rejectUnauthorized: false });
  await once(sock, "secureConnect");
  const reader = new LineSocket(sock);
  const greeting = await reader.readLine();
  assert.ok(greeting?.startsWith("* OK"), `Unexpected IMAPS greeting: ${greeting}`);
  return reader;
}

async function submitViaStarttls(port: number, user: string, pass: string, from: string, to: string, subject: string, body: string) {
  const tcp = connect({ host: "127.0.0.1", port });
  await once(tcp, "connect");
  let io = new LineSocket(tcp);
  const banner = await io.readLine();
  assert.ok(banner?.startsWith("220 "), `Submission banner: ${banner}`);

  const readMulti = async () => {
    const lines: string[] = [];
    for (;;) {
      const l = await io.readLine();
      assert.ok(l !== null, "Submission EOF");
      lines.push(l);
      if (l.length >= 4 && l[3] === " ") return lines;
    }
  };

  io.write("EHLO client.openworkspace.test\r\n");
  await readMulti();
  io.write("STARTTLS\r\n");
  const tlsReady = await io.readLine();
  assert.ok(tlsReady?.startsWith("220 "), `STARTTLS reply: ${tlsReady}`);

  tcp.removeAllListeners("data");
  tcp.removeAllListeners("close");
  tcp.removeAllListeners("error");
  const tlsSock = tls.connect({ socket: tcp, rejectUnauthorized: false });
  await once(tlsSock, "secureConnect");
  io = new LineSocket(tlsSock);

  io.write("EHLO client.openworkspace.test\r\n");
  await readMulti();

  const sasl = Buffer.from(`\0${user}\0${pass}`, "utf8").toString("base64");
  io.write(`AUTH PLAIN ${sasl}\r\n`);
  const authRes = await io.readLine();
  assert.ok(authRes?.startsWith("235 "), `Submission AUTH failed: ${authRes}`);

  io.write(`MAIL FROM:<${from}>\r\n`);
  assert.ok((await io.readLine())?.startsWith("250 "));
  io.write(`RCPT TO:<${to}>\r\n`);
  assert.ok((await io.readLine())?.startsWith("250 "));
  io.write("DATA\r\n");
  assert.ok((await io.readLine())?.startsWith("354 "));
  const mid = `<sub-${randomUUID()}@openworkspace.test>`;
  io.write(
    `From: ${from}\r\nTo: ${to}\r\nSubject: ${subject}\r\nMessage-ID: ${mid}\r\n\r\n${body}\r\n.\r\n`,
  );
  const dataRes = await io.readLine();
  assert.ok(dataRes?.startsWith("250 "), `Submission DATA failed: ${dataRes}`);
  io.write("QUIT\r\n");
  await io.readLine();
  io.end();
  return mid;
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: Full-Stack Native Mail E2E Matrix (MAT-01..22) against open-workspace-mail`, {
    timeout: 180_000,
  }, async (t) => {
    const { discoverMailBinary, waitForNativeMailTest } = await import(new URL("../../server/bin/mail.mjs", import.meta.url).href) as {
      discoverMailBinary: () => Promise<string | undefined>;
      waitForNativeMailTest: (child: ChildProcess, connection: { endpoint: string; port?: number; secret: string }) => Promise<unknown>;
    };
    const bin = await discoverMailBinary();
    if (!bin && !process.env.WORKSPACE_TEST_REQUIRE_MAIL) {
      t.skip("Build services/mail (pnpm build:engines) to exercise native mail E2E.");
      return;
    }
    assert.ok(bin, "open-workspace-mail binary must be built in services/mail");

    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    const dataDir = mkdtempSync(join(tmpdir(), `ow-native-e2e-${engine}-`));
    t.after(() => rm(dataDir, { recursive: true, force: true }));

    const pgUrl = pg ? await pg.database() : undefined;
    const internalSecret = `e2e-native-secret-${randomBytes(8).toString("hex")}`;
    const peer = await startPeerSmtp(t);

    const srv = await accountsServer(t, {
      WORKSPACE_DATA: dataDir,
      WORKSPACE_TESTING: "1",
      WORKSPACE_MODULES: "organization,authorization,admin,localization,notifications,outbound,calendar,todos,rtc,meet,files,drive,mail",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "80",
      WORKSPACE_MAIL_ENGINE: "native",
      WORKSPACE_MAIL_INTERNAL_SECRET: internalSecret,
      ...(pgUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: pgUrl } : {}),
    });

    const gatewayOrigin = await srv.server.app.listen({ port: 0, host: "127.0.0.1" });
    const nativePort = await freePort();
    const imapPort = await freePort();
    const subPort = await freePort();
    const smtpPort = await freePort();
    const nativeEndpoint = `http://127.0.0.1:${nativePort}`;

    const daemon: ChildProcess = spawn(bin, ["--mode", "standalone", "--test"], {
      env: {
        ...process.env,
        WORKSPACE_DATA: dataDir,
        WORKSPACE_DATABASE: engine,
        WORKSPACE_DATABASE_URL: pgUrl ?? join(dataDir, "workspace.sqlite"),
        WORKSPACE_STORAGE: "local",
        WORKSPACE_MAIL_ENDPOINT: nativeEndpoint,
        WORKSPACE_MAIL_INTERNAL_SECRET: internalSecret,
        WORKSPACE_MAIL_GATEWAY_URL: gatewayOrigin,
        WORKSPACE_MAIL_SMTP_BIND: `127.0.0.1:${smtpPort}`,
        WORKSPACE_MAIL_SUBMISSION_BIND: `127.0.0.1:${subPort}`,
        WORKSPACE_MAIL_IMAP_BIND: `127.0.0.1:${imapPort}`,
        WORKSPACE_MAIL_TEST_PEER_ADDR: `${peer.host}:${peer.port}`,
        WORKSPACE_TESTING: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    t.after(async () => {
      if (daemon.exitCode === null && daemon.signalCode === null) {
        const exited = once(daemon, "exit");
        daemon.kill("SIGTERM");
        await exited;
      }
    });
    await waitForNativeMailTest(daemon, { endpoint: nativeEndpoint, port: nativePort, secret: internalSecret });

    const hedy = await srv.person("hedy", "owner");
    const ada = await srv.person("ada", "member");
    const grace = await srv.person("grace", "member");
    const leaver = await srv.person("leaver", "member");

    const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = hedy) => {
      const ans = await srv.capability(id, input, actor);
      assert.equal(ans.status, 200, `${id}: ${JSON.stringify(ans.body)}`);
      return ans.body as T;
    };
    const tool = async <T = Record<string, unknown>>(name: string, input: object = {}, actor: Headers = ada) => {
      const res = (await srv.mcp("tools/call", { name, arguments: input }, actor)).body.result as ToolAnswer;
      assert.ok(!res.isError, `${name}: ${res.content[0]?.text}`);
      return JSON.parse(res.content[0].text) as T;
    };

    // -----------------------------------------------------------------------
    // MAT-01: Unconfigured -> Admin connects Native Engine -> Alice <-> Bob < 5s & outside refused
    // -----------------------------------------------------------------------
    assert.equal((await ok<{ mode: string; configured: boolean }>("mail.status.get", {}, grace)).configured, false);
    assert.equal((await srv.capability("mail.admin.overview.get", {}, grace)).status, 403);

    await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.url", value: nativeEndpoint, expectedVersion: 0 });
    await ok("admin.setting.change", { key: "mail.native.secret", value: internalSecret, expectedVersion: 0 });

    const nativeAdmin = nativeClient({ url: nativeEndpoint, secret: internalSecret });
    await nativeAdmin.ensureDomain("openworkspace.test");
    await nativeAdmin.createUserMailbox(ALICE, "Alice");
    await nativeAdmin.createUserMailbox(BOB, "Bob");

    const connTest = await ok<{ ok: boolean; checks: { step: string; ok: boolean }[] }>("mail.admin.connection.test");
    assert.equal(connTest.ok, true, JSON.stringify(connTest));
    assert.deepEqual(connTest.checks.map((c) => c.step), ["session", "domains", "send", "receive", "outside"]);

    const records = await ok<{ records: { purpose: string; type: string; value: string }[] }>("mail.deliverability.records", {
      domain: "openworkspace.test",
      mailHost: "mail.openworkspace.test",
    });
    assert.ok(records.records.some((r) => r.purpose === "dkim" && r.value.includes("v=DKIM1")));

    await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true });
    await ok("mail.admin.binding.set", { user: "grace", address: BOB, bound: true });

    // Fast Alice -> Bob local delivery (< 5s)
    const fastStart = Date.now();
    await ok("mail.message.send", { mailbox: ALICE, to: [BOB], subject: "MAT-01 Fast Local", text: "Hello Bob!" }, ada);
    const bobInbox = await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, folder: "inbox" }, grace),
      (p) => p.messages.some((m) => m.subject === "MAT-01 Fast Local"),
      5_000,
    );
    assert.ok(bobInbox.messages.some((m) => m.subject === "MAT-01 Fast Local"));
    assert.ok(Date.now() - fastStart < 5_000);
    const fastMsgs = await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "MAT-01 Fast Local" }, grace);
    assert.equal(fastMsgs.messages.length, 1, `Expected mail.message.search with hyphenated subject to return 1 item, got ${fastMsgs.messages.length}`);

    // -----------------------------------------------------------------------
    // MAT-02 / MAT-04: Shared mailboxes (read-only vs sendAs) over HTTP + MCP
    // -----------------------------------------------------------------------
    await ok("mail.shared.create", { address: SUPPORT, name: "Support" });
    await ok("mail.shared.member.set", { mailbox: SUPPORT, user: "ada", read: true, sendAs: true, manage: false });
    await ok("mail.shared.member.set", { mailbox: SUPPORT, user: "grace", read: true, sendAs: false, manage: false });

    const attBytes = Buffer.from("diagnostic-log-data").toString("base64");
    await tool("mail_message_send", {
      mailbox: BOB,
      to: [SUPPORT],
      subject: "Need support",
      text: "Please check attached log.",
      attachments: [{ name: "diag.log", type: "text/plain", content: attBytes }],
    }, grace);

    const supportInbox = await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: SUPPORT, from: "bob", hasAttachment: true }, ada),
      (p) => p.messages.length > 0,
    );
    const supportMsgId = supportInbox.messages[0]!.id;
    const supportThread = await ok<{ messages: { attachments: { blobId: string }[] }[] }>("mail.thread.get", {
      mailbox: SUPPORT,
      message: supportMsgId,
    }, ada);
    const downloadedAtt = await tool<{ content: string }>("mail_attachment_get", {
      mailbox: SUPPORT,
      message: supportMsgId,
      attachment: supportThread.messages[0]!.attachments[0]!.blobId,
    }, ada);
    assert.equal(downloadedAtt.content, attBytes);

    // Ada replies as support@; Grace cannot send as support@
    const replyRes = await tool<{ state: string }>("mail_message_reply", {
      mailbox: SUPPORT,
      message: supportMsgId,
      text: "We received your log.",
    }, ada);
    assert.equal(replyRes.state, "submitted");
    assert.equal((await srv.capability("mail.message.send", { mailbox: SUPPORT, to: [ALICE], subject: "Spoof", text: "x" }, grace)).status, 403);
    assert.equal(((await srv.mcp("tools/call", { name: "mail_message_reply", arguments: { mailbox: SUPPORT, message: supportMsgId, text: "x" } }, grace)).body.result as ToolAnswer).isError, true);

    // -----------------------------------------------------------------------
    // MAT-18 / MAT-19: App Password Argon2id + IMAPS :993 + Submission :587 + Revocation
    // -----------------------------------------------------------------------
    const adaAp = await ok<{ appPassword: { id: string; prefix: string }; secret: string }>("mail.app.password.create", { name: "Thunderbird" }, ada);
    const graceAp = await ok<{ appPassword: { id: string; prefix: string }; secret: string }>("mail.app.password.create", { name: "Apple Mail" }, grace);
    assert.ok(adaAp.secret.startsWith("owap_"));

    // Grace over IMAPS :993 reads shared mailbox & is refused NO [NOPERM] on write (APPEND)
    const graceImap = await connectImaps(imapPort);
    graceImap.write(`G1 LOGIN ${BOB} ${graceAp.secret}\r\n`);
    const gLogin = await graceImap.readUntilTag("G1");
    assert.ok(gLogin.at(-1)?.startsWith("G1 OK"), gLogin.join("\n"));
    graceImap.write("G2 NAMESPACE\r\n");
    const gNs = await graceImap.readUntilTag("G2");
    assert.ok(gNs.some((l) => l.includes("Shared/")), gNs.join("\n"));
    const rawAppend = Buffer.from("From: bob@openworkspace.test\r\nSubject: Read only\r\n\r\nhi\r\n");
    graceImap.write(`G3 APPEND "Shared/${SUPPORT}/INBOX" {${rawAppend.byteLength}}\r\n`);
    const contOrNo = await graceImap.readLine();
    if (contOrNo?.startsWith("+")) {
      graceImap.write(`${rawAppend.toString("utf8")}\r\n`);
      const gAppend = await graceImap.readUntilTag("G3");
      assert.ok(gAppend.some((l) => l.includes("NOPERM") || l.startsWith("G3 NO")), gAppend.join("\n"));
    } else {
      assert.ok(contOrNo?.includes("NOPERM") || contOrNo?.startsWith("G3 NO"), contOrNo ?? "");
    }
    graceImap.write("G4 LOGOUT\r\n");
    await graceImap.readUntilTag("G4");
    graceImap.end();

    // Ada sends via Submission :587 (STARTTLS + AUTH PLAIN) using her App Password -> Bob receives it!
    const subMid = await submitViaStarttls(subPort, ALICE, adaAp.secret, ALICE, BOB, "Submission 587 E2E", "Sent via Submission TLS!");
    assert.ok(subMid);
    await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Submission 587 E2E" }, grace),
      (p) => p.messages.length > 0,
      10_000,
    );

    // Revoke Ada's App Password -> IMAPS login immediately rejected
    const revRes = await ok<{ revoked: boolean }>("mail.app.password.revoke", { id: adaAp.appPassword.id }, ada);
    assert.equal(revRes.revoked, true);
    const adaImapRevoked = await connectImaps(imapPort);
    adaImapRevoked.write(`A1 LOGIN ${ALICE} ${adaAp.secret}\r\n`);
    const revLogin = await adaImapRevoked.readUntilTag("A1");
    assert.ok(revLogin.at(-1)?.startsWith("A1 NO"), `Expected NO after revoke, got: ${revLogin.join("\n")}`);
    adaImapRevoked.end();

    // -----------------------------------------------------------------------
    // MAT-05..15: Folders, Labels, Stars, Archive, Trash, Stable Draft Autosave
    // -----------------------------------------------------------------------
    const { label } = await tool<{ label: { id: string } }>("mail_label_create", { mailbox: BOB, name: "Urgent" }, grace);
    const bobFastId = fastMsgs.messages[0]!.id;
    await ok("mail.message.star", { mailbox: BOB, message: bobFastId, starred: true }, grace);
    await ok("mail.message.label", { mailbox: BOB, messages: [bobFastId], add: [label.id] }, grace);
    await ok("mail.message.move", { mailbox: BOB, messages: [bobFastId], to: "archive" }, grace);
    assert.equal((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, folder: "inbox", subject: "MAT-01 Fast Local" }, grace)).messages.length, 0);
    assert.equal((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, folder: "all", subject: "MAT-01 Fast Local" }, grace)).messages.length, 1);
    await ok("mail.message.move", { mailbox: BOB, messages: [bobFastId], to: "trash" }, grace);
    assert.equal((await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, folder: "all", subject: "MAT-01 Fast Local" }, grace)).messages.length, 0);
    await ok("mail.message.move", { mailbox: BOB, messages: [bobFastId], to: "inbox" }, grace);
    await ok("mail.label.delete", { mailbox: BOB, label: label.id }, grace);

    // Stable draftId across autosave updates
    const d1 = await ok<{ draft: { id: string } }>("mail.draft.save", { mailbox: ALICE, to: [BOB], subject: "Draft v1", text: "First" }, ada);
    const d2 = await ok<{ draft: { id: string } }>("mail.draft.save", { mailbox: ALICE, draft: d1.draft.id, to: [BOB], subject: "Draft v2", text: "Second" }, ada);
    assert.equal(d2.draft.id, d1.draft.id);
    await ok("mail.draft.send", { mailbox: ALICE, draft: d1.draft.id, send: `draft-send-${randomUUID()}` }, ada);
    await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Draft v2" }, grace),
      (p) => p.messages.length > 0,
    );

    // -----------------------------------------------------------------------
    // MAT-03 + OUTBOUND_MAIL: Delivery Trace (250/451/550) & Own Send + Calendar Invite
    // -----------------------------------------------------------------------
    const traceSend = await ok<{ messageId: string; state: string }>("mail.message.send", {
      mailbox: ALICE,
      send: `trace-${randomUUID()}`,
      to: [BOB, "defer@remote-peer.test", "nobody@remote-peer.test"],
      subject: "MAT-03 Peer Trace",
      text: "Testing mixed remote peer delivery.",
    }, ada);
    const [sentCopy] = await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: ALICE, folder: "sent", subject: "MAT-03 Peer Trace" }, ada).then((p) => p.messages),
      (list) => list.length > 0,
    );
    const deliveryTrace = await until(
      () => ok<{ recipients: { recipient: string; status: string; reason?: string }[] }>("mail.delivery.get", { mailbox: ALICE, message: sentCopy.id }, ada),
      (d) =>
        d.recipients.find((r) => r.recipient === BOB)?.status === "delivered"
        && d.recipients.find((r) => r.recipient === "defer@remote-peer.test")?.status === "retrying"
        && d.recipients.find((r) => r.recipient === "nobody@remote-peer.test")?.status === "bounced",
    );
    assert.match(deliveryTrace.recipients.find((r) => r.recipient === "defer@remote-peer.test")?.reason ?? "", /^451/);
    assert.match(deliveryTrace.recipients.find((r) => r.recipient === "nobody@remote-peer.test")?.reason ?? "", /^550/);

    const adminDelivery = await ok<{ sends: { messageId: string; recipients: unknown[] }[] }>("mail.admin.delivery.search", {
      recipient: "nobody@remote-peer.test",
    });
    assert.ok(adminDelivery.sends.some((s) => s.messageId === traceSend.messageId));
    assert.ok(!JSON.stringify(adminDelivery).includes("Testing mixed remote peer delivery."));

    // OUTBOUND_MAIL own send + calendar invite
    await ok("admin.setting.change", { key: "outbound.from.address", value: "no-reply@openworkspace.test", expectedVersion: 0 });
    await ok("admin.setting.change", { key: "outbound.route", value: "server", expectedVersion: 0 });
    const outTest = await ok<{ from: string }>("outbound.message.test", { to: BOB });
    assert.equal(outTest.from, "no-reply@openworkspace.test");
    await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, from: "no-reply@openworkspace.test" }, grace),
      (p) => p.messages.length > 0,
    );
    await srv.database.accounts.putUser({ id: "grace", name: "Grace", email: BOB }, Date.now(), true);
    await ok("calendar.event.create", {
      title: "Native Mail Invite",
      time: { kind: "zoned", start: "2026-12-20T10:00", end: "2026-12-20T11:00", timeZone: "UTC" },
      attendees: ["grace"],
    }, ada);
    await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Native Mail Invite" }, grace),
      (p) => p.messages.length > 0,
    );

    // -----------------------------------------------------------------------
    // MAT-16 / MAT-17: Signature CAS conflict + Vacation RFC 3834 & 7-day dedup
    // -----------------------------------------------------------------------
    const sig0 = await ok<{ state: string; text: string }>("mail.signature.get", { mailbox: ALICE }, ada);
    const sig1 = await ok<{ state: string; text: string }>("mail.signature.update", { mailbox: ALICE, expectedState: sig0.state, text: "-- \nAlice" }, ada);
    assert.equal(sig1.text, "-- \nAlice");
    assert.equal((await srv.capability("mail.signature.update", { mailbox: ALICE, expectedState: sig0.state, text: "Stale" }, ada)).status, 409);

    const vac0 = await ok<{ state: string }>("mail.vacation.get", { mailbox: ALICE }, ada);
    await ok("mail.vacation.update", {
      mailbox: ALICE,
      expectedState: vac0.state,
      enabled: true,
      message: {
        subject: "OOO Auto-Reply",
        text: "I am away.",
        start: new Date(Date.now() - 3600_000).toISOString(),
        end: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
    }, ada);

    // First inbound from visitor@outside.test triggers vacation reply once
    const peerBeforeVac = peer.received.length;
    await ok("mail.inbound.receive", { from: "visitor@outside.test", to: ALICE, subject: "Question 1", text: "Ping" });
    await until(async () => peer.received.slice(peerBeforeVac), (list) => list.some((m) => m.rcptTo.includes("visitor@outside.test")));
    // Second inbound from same sender within 7 days -> deduplicated (no second reply)
    await ok("mail.inbound.receive", { from: "visitor@outside.test", to: ALICE, subject: "Question 2", text: "Ping 2" });
    // RFC 3834 auto-submitted loop guard -> no reply
    await ok("mail.inbound.receive", {
      from: "bot@outside.test",
      to: ALICE,
      subject: "Automated notice",
      text: "Ignore",
      headers: { "Auto-Submitted": "auto-generated", Precedence: "bulk" },
    });
    await new Promise((r) => setTimeout(r, 400));
    const vacReplies = peer.received.slice(peerBeforeVac).filter((m) => m.rcptTo.includes("visitor@outside.test") || m.rcptTo.includes("bot@outside.test"));
    assert.equal(vacReplies.length, 1);

    // -----------------------------------------------------------------------
    // MAT-20: Retained Leaver Mailbox (Read-Only for Successor)
    // -----------------------------------------------------------------------
    await nativeAdmin.createUserMailbox(LEAVER, "Leaver");
    await ok("mail.admin.binding.set", { user: "leaver", address: LEAVER, bound: true });
    await ok("mail.inbound.receive", { from: "client@outside.test", to: LEAVER, subject: "Leaver Handover File", text: "Historical contract." });
    await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: LEAVER, subject: "Leaver Handover File" }, leaver),
      (p) => p.messages.length > 0,
    );
    await srv.database.organization.putMember("default", "leaver", "member", "suspended", "test", Date.now());
    const listMbxRes = await fetch(`${nativeEndpoint}/internal/v1/mailboxes?workspaceId=default`, {
      headers: {
        authorization: `Bearer ${internalSecret}`,
        "x-workspace-id": "default",
      },
    });
    assert.equal(listMbxRes.status, 200);
    const { mailboxes: allNativeMbx } = await listMbxRes.json() as { mailboxes: { id: string; address: string }[] };
    const leaverMbx = allNativeMbx.find((m) => m.address.toLowerCase() === LEAVER);
    assert.ok(leaverMbx, `Missing native mailbox for ${LEAVER}`);
    const patchRetain = await fetch(`${nativeEndpoint}/internal/v1/mailboxes/${encodeURIComponent(leaverMbx.id)}`, {
      method: "PATCH",
      headers: {
        authorization: `Bearer ${internalSecret}`,
        "x-workspace-id": "default",
        "content-type": "application/json",
      },
      body: JSON.stringify({ status: "retained" }),
    });
    assert.equal(patchRetain.status, 200);
    await ok("mail.admin.mailbox.retain", { former: "leaver", successor: "ada", address: LEAVER, via: ALICE });
    const adaMailboxes = await ok<{ mailboxes: { address: string; kind: string; rights: { read: boolean; sendAs: boolean } }[] }>("mail.mailbox.list", {}, ada);
    const retainedEntry = adaMailboxes.mailboxes.find((m) => m.address === LEAVER);
    assert.ok(retainedEntry && retainedEntry.kind === "delegated" && retainedEntry.rights.read && !retainedEntry.rights.sendAs);
    const retainedSearch = await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: LEAVER, subject: "Leaver Handover File" }, ada);
    assert.equal(retainedSearch.messages.length, 1);
    assert.equal((await srv.capability("mail.message.send", { mailbox: LEAVER, to: [BOB], subject: "Forbidden", text: "x" }, ada)).status, 403);

    // -----------------------------------------------------------------------
    // MAT-21: Bulk / Import Deduplication
    // -----------------------------------------------------------------------
    const importMid = `import-dedup-${randomUUID()}@legacy.example`;
    const imp1 = await nativeAdmin.importMessage(BOB, {
      folder: "INBOX",
      from: [{ email: "archive@legacy.example" }],
      to: [{ email: BOB }],
      subject: "Legacy Migration Message",
      messageId: importMid,
      text: "Migrated once.",
      receivedAt: new Date().toISOString(),
    });
    const imp2 = await nativeAdmin.importMessage(BOB, {
      folder: "INBOX",
      from: [{ email: "archive@legacy.example" }],
      to: [{ email: BOB }],
      subject: "Legacy Migration Message",
      messageId: importMid,
      text: "Migrated once.",
      receivedAt: new Date().toISOString(),
    });
    assert.equal(imp2.id, imp1.id);
    const bobImported = await ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Legacy Migration Message" }, grace);
    assert.equal(bobImported.messages.length, 1);

    // -----------------------------------------------------------------------
    // MAT-22: Aliases, Security Policy (Legal Footer, EICAR, EXE, GTUBE) & Access Policy
    // -----------------------------------------------------------------------
    await ok("mail.alias.add", { alias: SALES_ALIAS, mailbox: BOB });
    await ok("mail.message.send", { mailbox: ALICE, to: [SALES_ALIAS], subject: "Alias Route Native", text: "Hello sales!" }, ada);
    await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Alias Route Native" }, grace),
      (p) => p.messages.length > 0,
    );

    const legalFooter = "CONFIDENTIAL — Native Mail Legal Footer";
    await ok("mail.security.policy.set", {
      spamFilterEnabled: true,
      spamThreshold: 5,
      spamAction: "spam",
      virusScanEnabled: true,
      blockExecutableAttachments: true,
      legalSignature: legalFooter,
    });
    await ok("mail.message.send", { mailbox: ALICE, to: [BOB], subject: "Legal Footer Native", text: "Body." }, ada);
    const [legalMsg] = await until(
      () => ok<{ messages: Summary[] }>("mail.message.search", { mailbox: BOB, subject: "Legal Footer Native" }, grace).then((p) => p.messages),
      (l) => l.length > 0,
    );
    const legalThread = await ok<{ messages: { text: string }[] }>("mail.thread.get", { mailbox: BOB, message: legalMsg.id }, grace);
    assert.ok(legalThread.messages[0]!.text.includes(legalFooter));

    const eicarRes = await srv.capability("mail.message.send", {
      mailbox: ALICE,
      to: [BOB],
      subject: "EICAR",
      text: "Test",
      attachments: [{ name: "eicar.txt", type: "text/plain", content: Buffer.from(EICAR_TEST_SIGNATURE).toString("base64") }],
    }, ada);
    assert.equal(eicarRes.status, 400);

    const exeRes = await srv.capability("mail.message.send", {
      mailbox: ALICE,
      to: [BOB],
      subject: "EXE",
      text: "Test",
      attachments: [{ name: "bad.exe", type: "application/octet-stream", content: Buffer.from("MZ").toString("base64") }],
    }, ada);
    assert.equal(exeRes.status, 400);

    const gtubeIn = await ok<{ folder: string }>("mail.inbound.receive", {
      from: "spammer@promo.example",
      to: BOB,
      subject: "GTUBE Spam Native",
      text: `Win ${GTUBE_SPAM_SIGNATURE}`,
    });
    assert.equal(gtubeIn.folder, "spam");

    await ok("mail.access.policy.set", { imapEnabled: false, popEnabled: false });
    assert.equal((await srv.capability("mail.app.password.create", { name: "Blocked" }, grace)).status, 403);
  });
}
