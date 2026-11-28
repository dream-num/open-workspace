import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { mailImportPrivateSourceRoute, type MailImportView } from "@open-workspace/core/mail-import";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

/** Exercise the normal queue, capability registry, access checks and sealed source on an actual native mail server. */
export async function qualifyMigration(t: TestContext, options: {
  engine: "sqlite" | "postgres"; directory: string; workerUrl: string; token: string; port: number; base: string; source: string; target: string;
  webRoot?: string; webPort?: number; browser?(options: { origin: string; cookie: string }): Promise<void>;
  search: { sender: string; shared: string; privateSubject: string; sharedSubject: string; arrival: string; seedShared(): Promise<void>;
    browser?(options: { origin: string; cookie: string; revoke(): Promise<void> }): Promise<void> };
  password: string; serverSecret: string; beforeCopy(): Promise<void>; checkTarget(): Promise<void>;
}) {
  const { engine, source, target } = options;
  const { directory, token } = options;
  const key = randomBytes(32), pg = engine === "postgres" ? await startTestPostgres() : undefined;
  // Relay the real worker response so source staging can pause before the public database commits its choice.
  let held: { staged: ReturnType<typeof latch>; release: ReturnType<typeof latch> } | undefined;
  const relay = createServer(async (req, res) => {
    try {
      const path = req.url!, chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const reply = await fetch(options.workerUrl + path, { method: req.method, headers: {
        authorization: req.headers.authorization ?? "", "content-type": "application/json" },
        ...(req.method === "POST" && { body: Buffer.concat(chunks) }) });
      const bytes = Buffer.from(await reply.arrayBuffer());
      if (held && path.endsWith("/source") && reply.ok) {
        const gate = held;
        held = undefined;
        gate.staged.resolve();
        await gate.release.promise;
      }
      res.writeHead(reply.status, { "content-type": "application/json" }).end(bytes);
    } catch { res.writeHead(503).end(); }
  });
  relay.listen(0, "127.0.0.1");
  await once(relay, "listening");
  t.after(() => { relay.closeAllConnections(); return new Promise<void>(resolve => relay.close(() => resolve())); });
  const socket = relay.address();
  assert.ok(socket && typeof socket === "object");
  const { capability, mcp, database, person, organization, server, call, app } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,mail,notifications",
    ...(options.webRoot && { WORKSPACE_WEB_ROOT: options.webRoot, WORKSPACE_URL: "http://127.0.0.1:" + options.webPort }), WORKSPACE_WORKER: "embedded", WORKSPACE_SECRET_KEY: key.toString("base64"),
    WORKSPACE_MAIL_STALWART_MODE: "test", WORKSPACE_MAIL_STALWART_URL: options.base, WORKSPACE_MAIL_STALWART_SECRET: options.serverSecret,
    WORKSPACE_MAIL_IMPORT_URL: "http://127.0.0.1:" + socket.port, WORKSPACE_MAIL_IMPORT_SECRET: token,
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const origin = options.webRoot && await server.app.listen({ port: options.webPort, host: "127.0.0.1" });
  const admin = await person("hedy", "owner", "default", 180_000), member = await person("ada", "member");
  await organization("other", "Other");
  const other = await person("other-owner", "owner", "other");
  async function ok<T>(id: string, input: object, who = admin) {
    const response = await capability(id, input, who);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body as T;
  }
  async function tool(name: string, input: object, who: Headers = admin) {
    return (await mcp("tools/call", { name, arguments: input }, who)).body.result as { isError?: boolean; content: { text: string }[] };
  }
  await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
  await ok("admin.setting.change", { key: "mail.imap.servers", value: ["127.0.0.1"], expectedVersion: 0 });
  // The existing personal connection is created with the same platform sealer that mail.account.imap.add uses.
  const sealed = await sealedSecrets(database.config, key).write(JSON.stringify({ password: options.password }));
  await database.mail.putBinding({ workspace: "default", address: source, user: "ada", provider: "imap", state: "active", createdAt: Date.now(),
    secret: sealed, kind: "personal", server: { user: source, imap: { host: "127.0.0.1", port: options.port, security: "none" },
      smtp: { host: "127.0.0.1", port: 1, security: "none" } } });
  const id = randomUUID(), pair = { id, sourceOwner: "ada", source, target };
  const malformed = { ...pair, source: "https://user:private-marker@source.example.test" };
  assert.ok((await capability("mail.import.create", malformed, admin)).status >= 400);
  assert.ok((await tool("mail_import_create", malformed)).isError);
  assert.deepEqual(await ok("mail.import.list", {}), []);
  assert.equal((await capability("mail.import.create", pair, member)).status, 403);
  await ok("admin.setting.change", { key: "mail.connect.providers", value: ["gmail"], expectedVersion: 0 });
  assert.equal((await capability("mail.import.create", pair, admin)).status, 403);
  await ok("admin.setting.change", { key: "mail.connect.providers", value: ["imap"], expectedVersion: 1 });
  const created = await ok<MailImportView>("mail.import.create", pair);
  assert.deepEqual(created, { id, source, target, state: "ready", revision: 0, folders: [], failures: [] });
  assert.ok((await tool("mail_import_get", { id }, member)).isError);
  assert.deepEqual(await ok("mail.import.list", {}, other), []);
  assert.equal((await capability("mail.import.get", { id }, other)).status, 404);
  await options.beforeCopy();
  const launched = await tool("mail_import_run", { id, revision: created.revision });
  assert.ok(!launched.isError, launched.content[0]?.text);
  const queued: MailImportView = JSON.parse(launched.content[0].text);
  assert.ok(queued.task);
  assert.equal((await capability("mail.import.run", { id, revision: 0 }, admin)).status, 409);
  async function terminal() {
    const deadline = Date.now() + 35_000;
    for (;;) {
      const item = await ok<MailImportView>("mail.import.get", { id });
      if (!item.pending) return item;
      assert.ok(Date.now() < deadline, JSON.stringify({ state: item.state, pending: item.pending }));
      await wait(100);
    }
  }
  const complete = await terminal();
  assert.equal(complete.state, "complete", JSON.stringify(complete));
  assert.ok(complete.folders.some(folder => folder.copied > 0));
  assert.equal(complete.failures.length, 0);
  await options.checkTarget();
  await t.test("MAT-15: the member finds imported mail by sender, date range and attachment only in the selected mailbox", async () => {
    const { sender, shared, privateSubject, sharedSubject, arrival } = options.search;
    const recipient = await person("grace", "member");
    await ok("mail.admin.binding.set", { user: "grace", address: target, bound: true });
    await ok("mail.shared.create", { address: shared, name: "Migration support" });
    await ok("mail.shared.member.set", { mailbox: shared, user: "grace", read: true, sendAs: false, manage: false });
    await options.search.seedShared();
    const at = Date.parse(arrival);
    const query = { folder: "all", from: sender, after: at - 60_000, before: at + 60_000, hasAttachment: true };
    type Page = { messages: { subject: string; from: string; hasAttachment: boolean; receivedAt: number }[] };
    async function indexed(mailbox: string, wanted: string) {
      const deadline = Date.now() + 20_000;
      for (;;) {
        const answer = await ok<Page>("mail.message.search", { mailbox, ...query }, recipient);
        if (answer.messages.length) {
          assert.deepEqual(answer.messages.map(row => [row.subject, row.from, row.receivedAt, row.hasAttachment]), [[wanted, sender, at, true]]);
          break;
        }
        assert.ok(Date.now() < deadline, "Stalwart did not index " + wanted);
        await wait(100);
      }
    }
    await indexed(target, privateSubject);
    await indexed(shared, sharedSubject);
    for (const condition of [{ from: "missing@example.test" }, { after: at + 30_000 }, { before: at - 30_000 }, { hasAttachment: false }]) {
      assert.deepEqual((await ok<Page>("mail.message.search", { mailbox: target, ...query, ...condition }, recipient)).messages, []);
    }
    const found = await tool("mail_message_search", { mailbox: shared, ...query }, recipient);
    assert.ok(!found.isError, found.content[0]?.text);
    assert.deepEqual((JSON.parse(found.content[0].text) as Page).messages.map(row => row.subject), [sharedSubject]);
    async function revoke() { await ok("mail.shared.member.set", { mailbox: shared, user: "grace", read: false, sendAs: false, manage: false }); }
    if (options.search.browser && origin) await options.search.browser({ origin, cookie: recipient.cookie, revoke });
    else await revoke();
    assert.equal((await capability("mail.message.search", { mailbox: shared, ...query }, recipient)).status, 403);
    assert.ok((await tool("mail_message_search", { mailbox: shared, ...query }, recipient)).isError);
    await indexed(target, privateSubject);
  });
  const repeat = await ok<MailImportView>("mail.import.run", { id, revision: complete.revision });
  assert.ok(repeat.task && repeat.task !== queued.task);
  const unchanged = await terminal();
  assert.equal(unchanged.state, "complete");
  assert.equal(unchanged.folders.reduce((sum, row) => sum + row.copied, 0), 0);
  await ok("mail.import.end", { id, revision: unchanged.revision });
  assert.equal((await terminal()).state, "ended");
  assert.deepEqual((await readdir(directory)).filter(entry => /^[a-f0-9-]{36}$/.test(entry)), []);
  const kept = JSON.stringify(await ok("mail.import.list", {}));
  for (const privateValue of [options.password, options.serverSecret, token, sealed, "private-marker"]) assert.equal(kept.includes(privateValue), false);
  await options.checkTarget();
  // A direct administrator can use an import-only login without creating a personal Mail connection.
  const one = randomUUID();
  const serverInput = { host: "127.0.0.1", port: options.port, security: "none" as const };
  const requested = await ok<MailImportView>("mail.import.create", { ...pair, id: one, sourceServer: serverInput });
  assert.equal(requested.state, "awaiting_source");
  assert.equal(requested.privateSource, true);
  assert.equal((await capability("mail.import.run", { id: one, revision: 0 }, admin)).status, 409);
  const login = { id: one, revision: 0, login: source, authentication: "password", credential: options.password };
  assert.equal((await call("POST", mailImportPrivateSourceRoute, login, member)).status, 403);
  const delegated = await app("Migration acceptance", admin);
  assert.equal((await call("POST", mailImportPrivateSourceRoute, login, delegated.headers)).status, 403);
  assert.equal((await call("POST", mailImportPrivateSourceRoute, login, other)).status, 404);
  const accepted = await call("POST", mailImportPrivateSourceRoute, login, admin);
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.state, "ready");
  assert.deepEqual((await call("POST", mailImportPrivateSourceRoute, login, admin)).body, accepted.body);
  const original = await database.mail.importRecord("default", one);
  assert.ok(original?.sourceVersion);
  const originalFile = directory + "/" + original.archive + "/source-" + original.sourceVersion + ".sealed";
  const rotation = { ...login, revision: accepted.body.revision };
  const replaced = await call("POST", mailImportPrivateSourceRoute, rotation, admin);
  assert.equal(replaced.status, 200);
  assert.equal((await capability("mail.import.run", { id: one, revision: accepted.body.revision }, admin)).status, 409);
  await assert.rejects(stat(originalFile), { code: "ENOENT" });
  const stored = await database.mail.importRecord("default", one);
  assert.ok(stored?.sourceVersion && stored.sourceVersion !== original.sourceVersion);
  assert.equal(JSON.stringify(stored).includes(options.password), false);
  const folder = directory + "/" + stored.archive;
  const secretFile = folder + "/source-" + stored.sourceVersion + ".sealed";
  assert.equal((await stat(secretFile)).mode & 0o777, 0o600);
  assert.equal((await readFile(secretFile, "utf8")).includes(options.password), false);
  const gate = { staged: latch(), release: latch() };
  held = gate;
  // This second, valid sign-in uses Stalwart's master login for just the chosen mailbox.
  const competing = call("POST", mailImportPrivateSourceRoute, { ...login, revision: replaced.body.revision,
    login: source + "%admin", credential: options.serverSecret }, admin);
  try {
    await Promise.race([gate.staged.promise, competing.then(response => { throw new Error("The competing source was not staged: " + response.status); })]);
    const launchedOne = await tool("mail_import_run", { id: one, revision: replaced.body.revision });
    assert.ok(!launchedOne.isError, launchedOne.content[0]?.text);
  } finally { gate.release.resolve(); }
  assert.equal((await competing).status, 409);
  assert.equal((await database.mail.importRecord("default", one))?.sourceVersion, stored.sourceVersion);
  assert.deepEqual((await readdir(folder)).filter(name => name.endsWith(".sealed")), ["source-" + stored.sourceVersion + ".sealed"]);
  const terminalOne = async () => {
    for (let count = 0; count < 300; count++) {
      const result = await ok<MailImportView>("mail.import.get", { id: one });
      if (!result.pending) return result;
      await wait(100);
    }
    throw new Error("The private import did not finish.");
  };
  const copiedOne = await terminalOne();
  assert.equal(copiedOne.state, "complete");
  await ok("mail.import.end", { id: one, revision: copiedOne.revision });
  assert.equal((await terminalOne()).state, "ended");
  await assert.rejects(stat(secretFile), { code: "ENOENT" });
  await options.checkTarget();
  if (options.browser && origin) {
    await options.browser({ origin, cookie: admin.cookie });
    await options.checkTarget();
  }
}
