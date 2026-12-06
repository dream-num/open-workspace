import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { mailImportOAuthStart, mailPersonalImportPrivateSourceRoute, mailImportPrivateSourceRoute, type MailImportView } from "@open-workspace/core/mail-import";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { mail as mailModule } from "@open-workspace/mail-server";
import { withImportIdentities } from "@open-workspace/mail-server/import-identities";
import { launchMailProviders, providerFixtureSecret } from "./testing-mail-providers.ts";
import { MAIL_REPOSITORY } from "@open-workspace/mail-server/repository";
import { installed } from "./modules.ts";
import { accountsServer, kindGrant, type Headers } from "./testing.ts";

function latch() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

interface TeamMailbox {
  owner: string; source: string; target: string; password: string; port: number;
  addLater(): Promise<void>; verify(copied: number): Promise<void>;
  burst?: { seed(count: number): Promise<void>; count(): Promise<number> };
  load?: { seed(prefix: string, count: number): Promise<void>; count(): Promise<number> };
}

/** Exercise the normal queue, capability registry, access checks and sealed source on an actual native mail server. */
export async function qualifyMigration(t: TestContext, options: {
  engine: "sqlite" | "postgres"; directory: string; workerUrl: string; token: string; port: number; base: string; source: string; target: string;
  webRoot?: string; webPort?: number; browser?(options: { origin: string; cookie: string }): Promise<void>;
  search: { sender: string; shared: string; privateSubject: string; sharedSubject: string; arrival: string; seedShared(): Promise<void>; measureSearch?: boolean;
    browser?(options: { origin: string; cookie: string; revoke(): Promise<void> }): Promise<void> };
  restartWorker?: { crash(): Promise<void>; start(): Promise<void> };
  teamProvider: "Dovecot" | "Stalwart"; teamMailboxes(): Promise<TeamMailbox[]>;
  personalBrowser?(options: { origin: string; cookie: string; allowImport(value: boolean): Promise<unknown> }): Promise<void>;
  password: string; serverSecret: string; beforeCopy(): Promise<void>; checkTarget(): Promise<void>; beforePersonal(): Promise<void>; checkPersonal(count?: number): Promise<void>; allowSourceLogin(allowed: boolean): Promise<void>;
}) {
  const { engine, source, target } = options;
  const provider = await launchMailProviders(t);
  const { directory, token } = options;
  const key = randomBytes(32), pg = engine === "postgres" ? await startTestPostgres() : undefined;
  // Relay the real worker response so source staging can pause before the public database commits its choice.
  let held: { staged: ReturnType<typeof latch>; release: ReturnType<typeof latch> } | undefined;
  let heldLookup: { archive: string; arrived: ReturnType<typeof latch>; release: ReturnType<typeof latch> } | undefined;
  const relay = createServer(async (req, res) => {
    try {
      const path = req.url!, chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const reply = await fetch(options.workerUrl + path, { method: req.method, headers: {
        authorization: req.headers.authorization ?? "", "content-type": "application/json" },
        ...(req.method === "POST" && { body: Buffer.concat(chunks) }) });
      const bytes = Buffer.from(await reply.arrayBuffer());
      if (heldLookup && req.method === "GET" && path === "/jobs/" + heldLookup.archive) {
        const gate = heldLookup;
        heldLookup = undefined;
        gate.arrived.resolve();
        await gate.release.promise;
      }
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
  let commitGate: { arrived: ReturnType<typeof latch>; release: ReturnType<typeof latch> } | undefined;
  const { capability, mcp, database, person, organization, server, call, app, confirm } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,mail,notifications", WORKSPACE_TESTING: "1",
    ...(options.webRoot && { WORKSPACE_WEB_ROOT: options.webRoot, WORKSPACE_URL: "http://127.0.0.1:" + options.webPort }), WORKSPACE_WORKER: "embedded", WORKSPACE_SECRET_KEY: key.toString("base64"),
    WORKSPACE_MAIL_STALWART_MODE: "test", WORKSPACE_MAIL_STALWART_URL: options.base, WORKSPACE_MAIL_STALWART_SECRET: options.serverSecret,
    WORKSPACE_MAIL_GOOGLE_AUTHORIZE_ENDPOINT: provider.http + "/google/authorize", WORKSPACE_MAIL_GOOGLE_TOKEN_ENDPOINT: provider.http + "/google/token",
    WORKSPACE_MAIL_MICROSOFT_LOGIN_ENDPOINT: provider.http + "/microsoft",
    WORKSPACE_MAIL_IMPORT_URL: "http://127.0.0.1:" + socket.port, WORKSPACE_MAIL_IMPORT_SECRET: token,
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }, installed.map(module => module.manifest.id !== "mail" ? module : { ...module, start(context, services) {
    const mail = services.get(MAIL_REPOSITORY);
    const atomically = mail.atomically.bind(mail);
    t.mock.method(mail, "atomically", async (work: Parameters<typeof atomically>[0]) => {
      const gate = commitGate;
      if (gate) {
        commitGate = undefined;
        gate.arrived.resolve();
        await gate.release.promise;
      }
      return atomically(work);
    });
    return mailModule.start(context, services, async (server, user, access) => {
      assert.ok(["imap.gmail.com", "outlook.office365.com"].includes(server.host) && server.port === 993 && server.security === "tls");
      await withImportIdentities({ host: "127.0.0.1", port: provider.imap, security: "none" }, user, { token: access }, async () => {});
    });
  } })).finally(() => { if (pg) t.after(() => pg.stop()); });
  const origin = options.webRoot && await server.app.listen({ port: options.webPort, host: "127.0.0.1" });
  const admin = await person("hedy", "owner", "default", 180_000), member = await person("ada", "member");
  await organization("other", "Other");
  const other = await person("other-owner", "owner", "other");
  async function ok<T>(id: string, input: object, who: Headers = admin) {
    const response = await capability(id, input, who);
    assert.equal(response.status, 200, id + ": " + JSON.stringify(response.body));
    return response.body as T;
  }
  async function tool(name: string, input: object, who: Headers = admin) {
    return (await mcp("tools/call", { name, arguments: input }, who)).body.result as { isError?: boolean; content: { text: string }[]; structuredContent?: unknown };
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
  const copyStartedAt = performance.now();
  const launched = await tool("mail_import_run", { id, revision: created.revision });
  assert.ok(!launched.isError, launched.content[0]?.text);
  const queued: MailImportView = JSON.parse(launched.content[0].text);
  assert.ok(queued.task);
  assert.equal((await capability("mail.import.run", { id, revision: 0 }, admin)).status, 409);
  async function terminal(importId: string = id) {
    const deadline = Date.now() + 35_000;
    for (;;) {
      const item = await ok<MailImportView>("mail.import.get", { id: importId });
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
        const start = performance.now();
        const answer = await ok<Page>("mail.message.search", { mailbox, ...query }, recipient);
        const elapsed = performance.now() - start;
        if (options.search.measureSearch && mailbox === target) assert.ok(elapsed < 2000, "MAIL-096 requires a search in under two seconds");
        if (answer.messages.length) {
          assert.deepEqual(answer.messages.map(row => [row.subject, row.from, row.receivedAt, row.hasAttachment]), [[wanted, sender, at, true]]);
          return elapsed;
        }
        assert.ok(Date.now() < deadline, "Stalwart did not index " + wanted);
        await wait(100);
      }
    }
    const byHttp = await indexed(target, privateSubject);
    if (options.search.measureSearch) {
      const findable = performance.now() - copyStartedAt;
      assert.ok(findable < 10 * 60_000, "The imported email must be searchable within ten minutes of the copy.");
      const allStarted = performance.now();
      const all = await ok<Page & { total: number }>("mail.message.search", {
        mailbox: target, folder: "all", body: "searchhistory", limit: 1,
      }, recipient);
      const allElapsed = performance.now() - allStarted;
      assert.equal(all.total, 100_000, "All historical messages must be visible in the recipient's full-text search");
      assert.equal(all.messages.length, 1);
      assert.match(all.messages[0].subject, /^Project \d+ update \d+$/);
      assert.ok(allElapsed < 2_000, "The broad full-text query must also answer within two seconds");
      const start = performance.now();
      const found = await tool("mail_message_search", { mailbox: target, ...query }, recipient);
      const byMcp = performance.now() - start;
      assert.ok(!found.isError, found.content[0]?.text);
      assert.ok(byMcp < 2_000, "MAIL-096 requires an MCP search in under two seconds");
      assert.deepEqual((JSON.parse(found.content[0].text) as Page).messages.map(row => row.subject), [privateSubject]);
      t.diagnostic(engine + ": search in the populated native mailbox took " + Math.round(byHttp) + " ms over HTTP and " +
        Math.round(byMcp) + " ms over MCP; 100,000 full-text matches in " + Math.round(allElapsed) + " ms; imported mail found " + Math.round(findable) + " ms after the copy request");
    }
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
  const namedServers = { gmail: "imap.gmail.com", microsoft: "outlook.office365.com" } as const;
  const gmail = { ...pair, id: randomUUID(), imapProvider: "gmail", sourceServer: { host: namedServers.gmail, port: 993, security: "tls" } };
  assert.equal((await capability("mail.import.create", gmail, admin)).status, 403, "a preset still needs its host in the organization allowlist");
  for (const endpoint of [{ ...gmail.sourceServer, host: "imap.gmail.com.example.test" }, { ...gmail.sourceServer, port: 143 }, { ...gmail.sourceServer, security: "starttls" }]) {
    assert.equal((await capability("mail.import.create", { ...gmail, sourceServer: endpoint }, admin)).status, 400);
  }
  await ok("admin.setting.change", { key: "mail.imap.servers", value: ["127.0.0.1", ...Object.values(namedServers)], expectedVersion: 1 });
  const fixtureControl = (path: string, body: object) => fetch(provider.http + "/control/" + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await fixtureControl("import-lifetime", { seconds: 3 });
  for (const [imapProvider, host] of Object.entries(namedServers)) {
    const request = { ...pair, id: randomUUID(), source: imapProvider + "@renewal.example.test", imapProvider, sourceServer: { host, port: 993, security: "tls" } };
    const prepared = await ok<MailImportView>("mail.import.create", request);
    assert.equal(prepared.state, "awaiting_source");
    assert.equal(prepared.imapProvider, imapProvider);
    const saved = await tool("mail_import_get", { id: prepared.id });
    assert.ok(!saved.isError);
    assert.equal(JSON.parse(saved.content[0].text).imapProvider, imapProvider);
    // The invalid method is refused before opening a connection to the provider.
    assert.equal((await call("POST", mailImportPrivateSourceRoute, { id: prepared.id, revision: prepared.revision,
      login: source, authentication: "password", credential: "test-only" }, admin)).status, 400);
    assert.equal((await capability("mail.import.create", { ...request, imapProvider: undefined }, admin)).status, 409);
    const intent = { id: prepared.id, revision: prepared.revision, personal: false };
    assert.equal((await call("POST", mailImportOAuthStart, intent, member)).status, 403);
    assert.equal((await call("POST", mailImportOAuthStart, intent, admin)).status, 412, "Admin must configure the provider application first");
    const prefix = imapProvider === "gmail" ? "mail.google" : "mail.microsoft";
    await ok("admin.setting.change", { key: prefix + ".clientId", value: "org-app", expectedVersion: 0 });
    await ok("admin.setting.change", { key: prefix + ".clientSecret", value: providerFixtureSecret, expectedVersion: 0 });
    const enter = await call("POST", mailImportOAuthStart, intent, admin);
    assert.equal(enter.status, 200);
    const consent = new URL(enter.body.authorizationUrl);
    assert.equal(consent.origin, provider.http);
    assert.equal(consent.searchParams.get("code_challenge_method"), "S256");
    assert.equal(consent.searchParams.get("scope"), imapProvider === "gmail" ? "https://mail.google.com/" : "offline_access https://outlook.office.com/IMAP.AccessAsUser.All");
    const callback = new URL((await fetch(consent, { redirect: "manual" })).headers.get("location")!);
    const url = callback.pathname + callback.search;
    assert.equal((await call("GET", url, undefined, member)).headers.location, "/#/mail?connect=unknown");
    assert.ok((await tool("mail_account_finish", { state: callback.searchParams.get("state"), code: callback.searchParams.get("code") })).isError);
    assert.equal((await call("GET", url, undefined, admin)).headers.location, "/#/admin/p/mail.settings");
    const ready = await ok<MailImportView>("mail.import.get", { id: prepared.id });
    assert.equal(ready.state, "ready");
    assert.equal(ready.revision, 1);
    assert.equal((await call("GET", url, undefined, admin)).headers.location, "/#/mail?connect=unknown", "the callback was consumed once");
    assert.ok(!(await database.mail.bindings("default", "hedy")).some(entry => entry.address === source && entry.provider === imapProvider));
    let last = ready;
    if (!options.restartWorker) {
      await ok("mail.import.run", { id: ready.id, revision: ready.revision });
      last = await terminal(ready.id);
      assert.equal(last.state, "complete", "the running task renewed the grant and reopened its existing native checkpoint");
      await fixtureControl("revoke", { provider: imapProvider, address: request.source });
      await wait(3_100);
      await ok("mail.import.run", { id: ready.id, revision: last.revision });
      last = await terminal(ready.id);
      assert.equal(last.reason, "reconnect");
      const again = await call("POST", mailImportOAuthStart, { ...intent, revision: last.revision }, admin);
      assert.equal(again.status, 200);
      const newCallback = new URL((await fetch(again.body.authorizationUrl, { redirect: "manual" })).headers.get("location")!);
      assert.equal((await call("GET", newCallback.pathname + newCallback.search, undefined, admin)).headers.location, "/#/admin/p/mail.settings");
      last = await ok<MailImportView>("mail.import.get", { id: ready.id });
      assert.equal(last.state, "ready", "fresh consent repairs this same import");
    }
    await ok("mail.import.end", { id: prepared.id, revision: last.revision });
  }
  await fixtureControl("import-lifetime", { seconds: 3600 });
  // A direct administrator can use an import-only login without creating a personal Mail connection.
  const one = randomUUID();
  const serverInput = { host: "127.0.0.1", port: options.port, security: "none" as const };
  const requested = await ok<MailImportView>("mail.import.create", { ...pair, id: one, sourceServer: serverInput });
  assert.equal(requested.state, "awaiting_source");
  assert.equal(requested.privateSource, true);
  assert.equal(requested.imapProvider, undefined, "existing custom endpoints keep their original authentication choices");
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
  await t.test("MAIL-107: a member imports into their assigned mailbox only while policy permits, and can erase it afterwards", async () => {
    const recipient = await person("grace", "member", "default", 180_000);
    await ok("mail.admin.binding.set", { user: "grace", address: target, bound: true });
    const newId = randomUUID(), input = { id: newId, source, target, sourceServer: serverInput };
    const list = (who: Headers) => ok<{ canStart: boolean; imports: MailImportView[] }>("mail.import.personal.list", { target }, who);
    assert.deepEqual(await list(recipient), { canStart: false, imports: [] });
    assert.equal((await capability("mail.import.personal.create", input, recipient)).status, 403);
    let policyRevision = 0;
    const allowImport = (value: boolean) => ok("admin.setting.change", { key: "mail.import.personal", value, expectedVersion: policyRevision++ });
    await allowImport(true);
    assert.equal((await capability("mail.import.personal.create", input, member)).status, 403);
    assert.equal((await capability("mail.import.personal.create", { ...input, sourceOwner: "ada" }, recipient)).status, 400);
    assert.equal((await list(recipient)).canStart, true);
    const requested = await tool("mail_import_personal_create", input, recipient);
    assert.ok(!requested.isError, requested.content[0]?.text);
    assert.equal((JSON.parse(requested.content[0].text) as MailImportView).state, "awaiting_source");
    assert.deepEqual((await list(member)).imports, []);
    const privateInput = { ...login, id: newId };
    assert.equal((await call("POST", mailPersonalImportPrivateSourceRoute, privateInput, member)).status, 404);
    assert.equal((await call("POST", mailPersonalImportPrivateSourceRoute, { ...privateInput, id: one }, recipient)).status, 404);
    assert.equal((await call("POST", mailImportPrivateSourceRoute, privateInput, admin)).status, 403);
    const program = await app("Personal mailbox automation", recipient);
    assert.equal((await call("POST", mailPersonalImportPrivateSourceRoute, privateInput, program.headers)).status, 403);
    // Lose the target after successfully staging a new native credential, before the workspace can authorize it.
    const gate = { staged: latch(), release: latch() };
    held = gate;
    const pending = call("POST", mailPersonalImportPrivateSourceRoute, privateInput, recipient);
    try {
      await Promise.race([gate.staged.promise, pending.then(response => { throw new Error("Credential was not staged: " + response.status); })]);
      await ok("mail.admin.binding.set", { user: "grace", address: target, bound: false });
    } finally { gate.release.resolve(); }
    assert.equal((await pending).status, 409);
    const waiting = await database.mail.importRecord("default", newId);
    assert.ok(waiting?.personal && !waiting.sourceVersion);
    assert.ok(!(await readdir(directory + "/" + waiting.archive)).some(name => name.endsWith(".sealed")));
    await ok("mail.admin.binding.set", { user: "grace", address: target, bound: true });
    // Change organization policy after native staging and the last preflight, while waiting to enter Mail's transaction.
    const promotion = { arrived: latch(), release: latch() };
    commitGate = promotion;
    const promoting = call("POST", mailPersonalImportPrivateSourceRoute, privateInput, recipient);
    try {
      await Promise.race([promotion.arrived.promise, promoting.then(response => { throw new Error("Missing credential commit: " + response.status); })]);
      await allowImport(false);
    } finally { promotion.release.resolve(); }
    assert.equal((await promoting).status, 409);
    assert.equal((await database.mail.importRecord("default", newId))?.sourceVersion, undefined);
    assert.ok(!(await readdir(directory + "/" + waiting.archive)).some(name => name.endsWith(".sealed")));
    await allowImport(true);
    const connected = await call("POST", mailPersonalImportPrivateSourceRoute, privateInput, recipient);
    assert.equal(connected.status, 200, JSON.stringify(connected.body));
    await options.beforePersonal();
    const run = { id: newId, target, revision: connected.body.revision };
    assert.equal((await capability("mail.import.personal.run", run, member)).status, 404);
    assert.equal((await capability("mail.import.personal.run", { ...run, target: source }, recipient)).status, 404);
    const enqueue = { arrived: latch(), release: latch() };
    commitGate = enqueue;
    const running = capability("mail.import.personal.run", run, recipient);
    try {
      await Promise.race([enqueue.arrived.promise, running.then(response => { throw new Error("Missing task commit: " + response.status); })]);
      await database.organization.putMember("default", "grace", "member", "suspended", "test", Date.now());
    } finally { enqueue.release.resolve(); }
    assert.equal((await running).status, 404);
    assert.equal((await database.mail.importRecord("default", newId))?.task, undefined);
    await database.organization.putMember("default", "grace", "member", "active", "test", Date.now());
    const mailboxGrant = (address: string) => ({ ...kindGrant("mail.mailbox", "edit"), resource: { kind: "mail.mailbox", id: address } });
    const unrelated = await app("Other mailbox automation", recipient, { items: [mailboxGrant(source)] });
    assert.equal((await capability("mail.import.personal.run", run, unrelated.headers)).status, 403);
    async function runWith(client: string) {
      const program = await app(client, recipient, { items: [mailboxGrant(target)] });
      let queued = await tool("mail_import_personal_run", run, program.headers);
      if (queued.isError && await confirm(queued.structuredContent, recipient)) queued = await tool("mail_import_personal_run", run, program.headers);
      assert.ok(!queued.isError, queued.content[0]?.text);
      return program;
    }
    async function settled() {
      const deadline = Date.now() + 35_000;
      for (;;) {
        const [result] = (await list(recipient)).imports;
        if (result && !result.pending) return result;
        assert.ok(Date.now() < deadline, "Personal import did not settle");
        await wait(100);
      }
    }
    // The queue admitted the program. Revoke it during the private worker lookup, before it receives the mailbox pair.
    const lookup = { archive: waiting.archive, arrived: latch(), release: latch() };
    heldLookup = lookup;
    try {
      const revoked = await runWith("Temporary mailbox automation");
      await Promise.race([lookup.arrived.promise, settled().then(result => { throw new Error("Missing worker lookup: " + result.state); })]);
      const grant = await database.apps.grantOf("default", "grace", revoked.client);
      assert.ok(grant);
      await ok("identity.grant.revoke", { grant: grant.id, expectedWorkspace: "default" });
    } finally { lookup.release.resolve(); }
    const refused = await settled();
    assert.equal(refused.state, "failed");
    await options.checkPersonal(0);
    run.revision = refused.revision;
    // An old password can expire after enrollment. Expose only the actionable reason, then replace it directly.
    await options.allowSourceLogin(false);
    try {
      await ok("mail.import.personal.run", run, recipient);
      const expired = await settled();
      assert.deepEqual([expired.state, expired.reason], ["failed", "reconnect"]);
      assert.ok(!JSON.stringify(expired).includes(options.password));
      await options.checkPersonal(0);
      run.revision = expired.revision;
    } finally { await options.allowSourceLogin(true); }
    const reconnected = await call("POST", mailPersonalImportPrivateSourceRoute, { ...privateInput, revision: run.revision }, recipient);
    assert.equal(reconnected.status, 200);
    run.revision = reconnected.body.revision;
    await runWith("Selected mailbox automation");
    const done = await settled();
    assert.equal(done.state, "complete", JSON.stringify({ done, error: done.task && (await database.work.tasks.get(done.task))?.error }));
    assert.ok(done.folders.some(row => row.copied > 0));
    await options.checkPersonal();
    await allowImport(false);
    assert.equal((await list(recipient)).canStart, false);
    assert.equal((await capability("mail.import.personal.run", { ...run, revision: done.revision }, recipient)).status, 403);
    await ok("mail.import.personal.end", { ...run, revision: done.revision }, recipient);
    assert.equal((await settled()).state, "ended");
    await assert.rejects(stat(directory + "/" + waiting.archive), { code: "ENOENT" });
    await options.checkPersonal();
    if (options.personalBrowser && origin) await options.personalBrowser({ origin, cookie: recipient.cookie, allowImport });
  });
  await t.test("two " + options.teamProvider + " members keep separate target mail and independent incremental copies", async () => {
    const people = await options.teamMailboxes();
    assert.equal(people.length, 2);
    const enrollments: { id: string; person: TeamMailbox }[] = [];
    for (const person of people) {
      const id = randomUUID(), pair = { id, sourceOwner: person.owner, source: person.source, target: person.target, sourceServer: { ...serverInput, port: person.port } };
      const created = await ok<MailImportView>("mail.import.create", pair);
      assert.equal(created.state, "awaiting_source");
      const connected = await call("POST", mailImportPrivateSourceRoute, { id, revision: created.revision, login: person.source,
        authentication: "password", credential: person.password }, admin);
      assert.equal(connected.status, 200);
      assert.equal(connected.body.state, "ready");
      enrollments.push({ id, person });
      await person.verify(0);
    }
    const [first, second] = enrollments;
    const expected = enrollments.map(({ id, person }) => [id, person.source, person.target]);
    const listing = await tool("mail_import_list", {});
    assert.ok(!listing.isError);
    const listed = JSON.parse(listing.content[0].text) as MailImportView[];
    assert.deepEqual(listed.filter(row => enrollments.some(item => item.id === row.id))
      .map(row => [row.id, row.source, row.target]).sort(), expected.sort());
    // An enrollment ID cannot be reassigned to the other member's destination.
    const swapped = await capability("mail.import.create", { id: first.id, sourceOwner: first.person.owner, source: first.person.source,
      target: second.person.target, sourceServer: { ...serverInput, port: first.person.port } }, admin);
    assert.equal(swapped.status, 409);

    async function copy(id: string, expectedCopies: number) {
      const previous = await ok<MailImportView>("mail.import.get", { id });
      const started = await tool("mail_import_run", { id, revision: previous.revision });
      assert.ok(!started.isError, started.content[0]?.text);
      const accepted = JSON.parse(started.content[0].text) as MailImportView;
      assert.ok(accepted.task);
      const current = await terminal(id);
      assert.equal(current.state, "complete");
      assert.equal(current.task, accepted.task);
      assert.equal(current.failures.length, 0);
      assert.equal(current.folders.reduce((sum, folder) => sum + folder.copied, 0), expectedCopies);
      return current;
    }
    await copy(first.id, 1);
    await first.person.verify(1);
    await second.person.verify(0);
    await copy(second.id, 1);
    await second.person.verify(1);
    for (const { person } of enrollments) await person.addLater();
    const firstComplete = await copy(first.id, 1);
    await first.person.verify(2);
    await second.person.verify(1);
    await ok("mail.import.end", { id: first.id, revision: firstComplete.revision });
    assert.equal((await terminal(first.id)).state, "ended");
    await copy(second.id, 1);
    const secondComplete = await copy(second.id, 0);
    for (const { person: mailbox } of enrollments) {
      await mailbox.verify(2);
      await ok("mail.admin.binding.set", { user: mailbox.owner, address: mailbox.target, bound: true });
    }
    for (const [own, other] of [[first, second], [second, first]]) {
      const actor = await person(own.person.owner, "member");
      const query = { folder: "all", mailbox: own.person.target };
      const deadline = Date.now() + 20_000;
      for (;;) {
        const { messages } = await ok<{ messages: { subject: string }[] }>("mail.message.search", query, actor);
        // Binding a member's first local Stalwart mailbox asynchronously delivers the first-day welcome email into INBOX.
        const migrated = messages.filter((row) => row.subject !== "Welcome to your Open Workspace");
        assert.ok(migrated.length <= 2, JSON.stringify(migrated));
        if (migrated.length === 2) {
          assert.deepEqual(migrated.map(row => row.subject).sort(), ["Migration late-" + own.person.owner, "Migration shared-message-id"]);
          break;
        }
        assert.ok(Date.now() < deadline, "The recipient's migrated mail was not indexed.");
        await wait(100);
      }
      const otherMailbox = { ...query, mailbox: other.person.target };
      assert.equal((await capability("mail.message.search", otherMailbox, actor)).status, 403);
      assert.ok((await tool("mail_message_search", otherMailbox, actor)).isError);
    }
    let revision = secondComplete.revision;
    if (second.person.load) {
      const { load } = second.person, batch = 256;
      await load.seed("bulk-", batch);
      const started = performance.now();
      const full = await copy(second.id, batch);
      const rate = batch * 1000 / (performance.now() - started);
      t.diagnostic(engine + ": " + rate.toFixed(1) + " messages/s from MCP admission through published completion");
      assert.ok(rate >= 20, "MAIL-095 requires at least 20 messages/s");
      assert.equal(await load.count(), batch + 2);

      await load.seed("after-", batch);
      const requested = await ok<MailImportView>("mail.import.run", { id: second.id, revision: full.revision });
      const deadline = Date.now() + 20_000;
      while (await load.count() <= batch + 2) {
        assert.ok(Date.now() < deadline, "The actual target did not receive the first new message.");
        await wait(20);
      }
      const stopping = performance.now();
      await ok("mail.import.stop", { id: second.id, revision: requested.revision });
      const stopped = await terminal(second.id);
      const elapsed = performance.now() - stopping;
      assert.equal(stopped.state, "stopped");
      assert.ok(elapsed < 10_000, "MAIL-095 requires stopping within ten seconds");
      const retained = await load.count();
      assert.ok(retained > batch + 2 && retained < batch * 2 + 2);
      t.diagnostic(engine + ": stopped in " + Math.round(elapsed) + " ms with " + (retained - batch - 2) + "/" + batch + " new messages committed");
      const resumed = await copy(second.id, batch * 2 + 2 - retained);
      await second.person.verify(batch * 2 + 2);
      revision = resumed.revision;
    }
    if (options.restartWorker) {
      const worker = options.restartWorker, burst = second.person.burst;
      assert.ok(burst, "The native restart qualification needs a real source and target");
      const initial = await burst.count(), additional = 64;
      await burst.seed(additional);
      const launch = await tool("mail_import_run", { id: second.id, revision });
      assert.ok(!launch.isError, launch.content[0]?.text);
      const until = performance.now() + 20_000;
      while (await burst.count() === initial) {
        assert.ok(performance.now() < until, "The real target must receive a new message before the worker is killed");
        await wait(10);
      }
      await worker.crash();
      const partial = await burst.count();
      assert.ok(partial > initial && partial < initial + additional, "The process must stop after a partial native delivery");
      const enrollment = await database.mail.importRecord("default", second.id);
      assert.ok(enrollment);
      const jobDirectory = join(directory, enrollment.archive);
      const abandoned = (await readdir(jobDirectory)).filter(name => name.startsWith(".mail-export-"));
      assert.ok(abandoned.length, "The hard process exit must leave its in-use export snapshot behind");
      await worker.start();
      const restarted = await readdir(jobDirectory);
      assert.ok(abandoned.every(name => !restarted.includes(name)), "Restart must discard the interrupted export snapshot");
      assert.ok(restarted.includes("account.sqlite") && restarted.includes("receipts.sqlite"), "Keep the IMAP checkpoint and delivery receipts");
      let recovered = await terminal(second.id);
      if (recovered.state === "stopped") {
        assert.equal(recovered.reason, "interrupted");
        await ok("mail.import.run", { id: second.id, revision: recovered.revision });
        recovered = await terminal(second.id);
      }
      assert.equal(recovered.state, "complete");
      assert.deepEqual(recovered.failures, []);
      assert.equal(recovered.folders.reduce((sum, folder) => sum + folder.source, 0), initial + additional);
      for (const folder of recovered.folders) {
        assert.equal(folder.copied + folder.skipped + folder.failed, folder.source);
        assert.equal(folder.target, folder.source);
      }
      assert.equal(await burst.count(), initial + additional);
      await second.person.verify(initial + additional);
      t.diagnostic(engine + ": replaced the native worker process with " + (partial - initial) + "/" + additional + " new messages delivered");
      revision = (await copy(second.id, 0)).revision;
    }
    await ok("mail.import.end", { id: second.id, revision });
    assert.equal((await terminal(second.id)).state, "ended");
  });
  if (options.browser && origin) {
    await options.browser({ origin, cookie: admin.cookie });
    await options.checkTarget();
  }
}
