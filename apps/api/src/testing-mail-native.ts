import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { createConnection, createServer as createNetServer, type AddressInfo, type Socket } from "node:net";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { nativeClient } from "@open-workspace/mail-server";
import { accountsServer, type Headers } from "./testing.ts";

export const ALICE = "alice@openworkspace.test";
export const BOB = "bob@openworkspace.test";
export const SUPPORT = "support@openworkspace.test";

// Keep all reservations open until the OS has assigned distinct ports.
// Exercise the SMTP DATA decision with the original wire headers, not an
// administrative import (which deliberately skips public SMTP checks).
export async function inbound(port: number, from: string, to: string, subject: string, original?: string, author = from,
  messageId = randomUUID() + "@remote-peer.test") {
  const socket = createConnection(port, "127.0.0.1");
  socket.setTimeout(10_000, () => socket.destroy());
  const lines = createInterface({ input: socket, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const command = async (line?: string) => {
    if (line) socket.write(line + "\r\n");
    for (;;) {
      const result = await lines.next();
      assert.ok(!result.done, "SMTP connection closed");
      if (result.value[3] !== "-") return result.value;
    }
  };
  try {
    assert.match(await command(), /^220/);
    assert.match(await command("EHLO remote-peer.test"), /^250/);
    assert.match(await command("MAIL FROM:<" + from + ">"), /^250/);
    const rcpt = await command("RCPT TO:<" + to + ">");
    if (!rcpt.startsWith("250")) return rcpt;
    assert.match(await command("DATA"), /^354/);
    return await command([
      "From: " + author, "To: " + to, "Subject: " + subject,
      "Date: " + new Date().toUTCString(), "Message-ID: <" + messageId + ">",
      ...(original ? ["In-Reply-To: <" + original + ">"] : []),
      "", "Response from the test SMTP peer.", ".",
    ].join("\r\n"));
  } finally {
    socket.destroy();
  }
}

async function freePorts(count: number) {
  const reservations: ReturnType<typeof createNetServer>[] = [];
  try {
    for (let i = 0; i < count; i++) {
      const server = createNetServer();
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      reservations.push(server);
    }
    return reservations.map((server) => (server.address() as AddressInfo).port);
  } finally {
    await Promise.all(reservations.map((server) => {
      const closed = once(server, "close");
      server.close();
      return closed;
    }));
  }
}

export async function until<T>(fn: () => Promise<T>, pred: (val: T) => boolean, timeoutMs = 20_000): Promise<T> {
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
    socket.on("error", () => socket.destroy());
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

/** Both mail matrices use the real accounts gateway, app passwords and loopback SMTP peer. */
export async function nativeMailServer(t: TestContext, mode: "sqlite" | "postgres" | "cluster", options: { assistant?: boolean } = {}) {
  const cluster = mode === "cluster";
  const engine = cluster ? "postgres" : mode;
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

  // Stop all daemons before the accounts fixture closes its database and removes its directory.
  const daemons: ChildProcess[] = [];
  const stop = async (daemon: ChildProcess) => {
    if (daemon.exitCode !== null || daemon.signalCode !== null) return;
    const exited = once(daemon, "exit");
    daemon.kill("SIGTERM");
    await exited;
  };
  t.after(async () => { await Promise.all(daemons.map(stop)); });
  let bus = "memory";
  if (cluster) {
    bus = process.env.WORKSPACE_TEST_REDIS_URL?.trim() ?? "";
    if (!bus) {
      const { startRespServer } = await import(new URL("../../../tests/support/resp-server.mjs", import.meta.url).href) as {
        startRespServer(): Promise<{ url: string; close(): Promise<void> }>;
      };
      const server = await startRespServer();
      t.after(() => server.close());
      bus = server.url;
    }
  }
  const namespace = "mail-test-" + randomBytes(8).toString("hex");
  const internalSecret = `e2e-native-secret-${randomBytes(8).toString("hex")}`;
  const peer = await startPeerSmtp(t);
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  let srv: Awaited<ReturnType<typeof accountsServer>>;
  let pgUrl: string | undefined;
  try {
    pgUrl = pg ? await pg.database() : undefined;

    srv = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_MODULES: "organization,authorization,admin,localization,notifications,outbound,calendar,todos,rtc,meet,files,drive,mail" +
        (options.assistant ? ",models,copilot,automation,chat" : ""),
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "80",
      WORKSPACE_MAIL_ENGINE: "native",
      WORKSPACE_MAIL_INTERNAL_SECRET: internalSecret,
      ...(pgUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: pgUrl } : {}),
    });
  } finally {
    // The worker and database pools must close before their PostgreSQL process stops.
    if (pg) t.after(() => pg.stop());
  }

  const gatewayOrigin = await srv.server.app.listen({ port: 0, host: "127.0.0.1" });
  const startNode = async () => {
    const [nativePort, imapPort, subPort, smtpPort, imapStarttlsPort, smtpsPort] = await freePorts(6);
    const nativeEndpoint = `http://127.0.0.1:${nativePort}`;

    const daemon = spawn(bin, ["--mode", cluster ? "cluster" : "standalone", "--test"], {
      env: {
        ...process.env,
        WORKSPACE_DATA: srv.data,
        WORKSPACE_DATABASE: engine,
        WORKSPACE_DATABASE_URL: pgUrl ?? join(srv.data, "workspace.sqlite"),
        WORKSPACE_STORAGE: "local",
        WORKSPACE_BUS: bus,
        WORKSPACE_BUS_NAMESPACE: namespace,
        WORKSPACE_MAIL_ENDPOINT: nativeEndpoint,
        WORKSPACE_MAIL_INTERNAL_SECRET: internalSecret,
        WORKSPACE_MAIL_GATEWAY_URL: gatewayOrigin,
        WORKSPACE_MAIL_SMTP_BIND: `127.0.0.1:${smtpPort}`,
        WORKSPACE_MAIL_SUBMISSION_BIND: `127.0.0.1:${subPort},tls://127.0.0.1:${smtpsPort}`,
        WORKSPACE_MAIL_IMAP_BIND: `127.0.0.1:${imapPort},starttls://127.0.0.1:${imapStarttlsPort}`,
        WORKSPACE_MAIL_TEST_PEER_ADDR: `${peer.host}:${peer.port}`,
        WORKSPACE_TESTING: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    daemons.push(daemon);
    await waitForNativeMailTest(daemon, { endpoint: nativeEndpoint, port: nativePort, secret: internalSecret });
    return { nativeEndpoint, imapPort, subPort, smtpPort, imapStarttlsPort, smtpsPort, stop: () => stop(daemon) };
  };
  const primary = await startNode();
  const { nativeEndpoint } = primary;

  const hedy = await srv.person("hedy", "owner");
  const ada = await srv.person("ada", "member");
  const grace = await srv.person("grace", "member");

  const ok = async <T = Record<string, unknown>>(id: string, input: object = {}, actor: Headers = hedy) => {
    const ans = await srv.capability(id, input, actor);
    assert.equal(ans.status, 200, `${id}: ${JSON.stringify(ans.body)}`);
    return ans.body as T;
  };

  // MAT-01 starts with the engine unconfigured and an admin-only setup.
  assert.equal((await ok<{ mode: string; configured: boolean }>("mail.status.get", {}, grace)).configured, false);
  assert.equal((await srv.capability("mail.admin.overview.get", {}, grace)).status, 403);

  await ok("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: 0 });
  await ok("admin.setting.change", { key: "mail.native.url", value: nativeEndpoint, expectedVersion: 0 });
  await ok("admin.setting.change", { key: "mail.native.secret", value: internalSecret, expectedVersion: 0 });

  const nativeAdmin = nativeClient({ url: nativeEndpoint, secret: internalSecret });
  await nativeAdmin.ensureDomain("openworkspace.test");
  await nativeAdmin.createUserMailbox(ALICE, "Alice");
  await nativeAdmin.createUserMailbox(BOB, "Bob");

  await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true });
  await ok("mail.admin.binding.set", { user: "grace", address: BOB, bound: true });

  // Start the second process after provisioning, so it subscribes to the test
  // mailboxes on its initial bus sync. Both share the fixture's blob directory.
  const secondary = cluster ? await startNode() : undefined;
  return { srv, ok, hedy, ada, grace, nativeAdmin, internalSecret, peer, ...primary, secondary };
}
