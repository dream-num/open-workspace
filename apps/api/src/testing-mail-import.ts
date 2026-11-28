import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import type { TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { mailImportPrivateSourceRoute, type MailImportView } from "@open-workspace/core/mail-import";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/** Exercise the normal queue, capability registry, access checks and sealed source on an actual native mail server. */
export async function qualifyMigration(t: TestContext, options: {
  engine: "sqlite" | "postgres"; directory: string; workerUrl: string; token: string; port: number; base: string; source: string; target: string;
  webRoot?: string; webPort?: number; browser?(options: { origin: string; cookie: string }): Promise<void>;
  password: string; serverSecret: string; beforeCopy(): Promise<void>; checkTarget(): Promise<void>;
}) {
  const { engine, source, target } = options;
  const { directory, token } = options;
  const key = randomBytes(32), pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { capability, mcp, database, person, organization, server, call, app } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,admin,mail,notifications",
    ...(options.webRoot && { WORKSPACE_WEB_ROOT: options.webRoot, WORKSPACE_URL: "http://127.0.0.1:" + options.webPort }), WORKSPACE_WORKER: "embedded", WORKSPACE_SECRET_KEY: key.toString("base64"),
    WORKSPACE_MAIL_STALWART_MODE: "test", WORKSPACE_MAIL_STALWART_URL: options.base, WORKSPACE_MAIL_STALWART_SECRET: options.serverSecret,
    WORKSPACE_MAIL_IMPORT_URL: options.workerUrl, WORKSPACE_MAIL_IMPORT_SECRET: token,
    ...(pg && { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() }),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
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
  const stored = await database.mail.importRecord("default", one);
  assert.ok(stored);
  assert.equal(JSON.stringify(stored).includes(options.password), false);
  const secretFile = directory + "/" + stored.archive + "/source.sealed";
  assert.equal((await stat(secretFile)).mode & 0o777, 0o600);
  assert.equal((await readFile(secretFile, "utf8")).includes(options.password), false);
  const launchedOne = await tool("mail_import_run", { id: one, revision: accepted.body.revision });
  assert.ok(!launchedOne.isError, launchedOne.content[0]?.text);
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
  if (options.browser) {
    const origin = await server.app.listen({ port: options.webPort, host: "127.0.0.1" });
    await options.browser({ origin, cookie: admin.cookie });
    await options.checkTarget();
  }
}
