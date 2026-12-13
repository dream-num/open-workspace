import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { installed } from "../../apps/api/src/modules.ts";
import { KNOWLEDGE_REPOSITORY, type KnowledgeRepository } from "../../modules/knowledge/server/repository.ts";
import { AUTHORIZATION, type Authorization } from "../../platform/server-core/src/authorization.ts";
import { CAPABILITIES } from "../../platform/server-core/src/capabilities.ts";
import { PLATFORM_API, type ServerModule } from "../../platform/server-core/src/module.ts";
import { configureMinutes } from "../../apps/api/src/minutes.testing.ts";
import { accountsServer, type Headers } from "../../apps/api/src/testing.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { weeklyReportActions } from "../../tests/support/weekly-report-actions.ts";

export const workspace = "default";
export const products = [
  { product: "drive", module: "drive", type: "drive.file", common: "inventory", rare: "ledger", text: "regional stock list" },
  { product: "office", module: "drive", type: "drive.file", common: "renewal", rare: "sequoia", text: "contract delivery terms and annual payment schedule" },
  { product: "chat", module: "chat", type: "chat.message", common: "shipment", rare: "alpine", text: "please confirm the delivery date" },
  { product: "calendar", module: "calendar", type: "calendar.event", common: "workshop", rare: "birch", text: "regional planning session" },
  { product: "contacts", module: "contacts", type: "contacts.contact", common: "vendor", rare: "cedar", text: "supplier representative" },
  { product: "tasks", module: "todos", type: "todos.item", common: "dispatch", rare: "cypress", text: "check outstanding deliveries" },
  { product: "sites", module: "sites", type: "sites.site", common: "handbook", rare: "elm", text: "regional office induction procedures" },
  { product: "decisions", module: "decisions", type: "decisions.decision", common: "discount", rare: "maple", text: "approve customer pricing exception" },
  { product: "policies", module: "decisions", type: "decisions.policy", common: "procurement", rare: "spruce", text: "obtain supplier approval before ordering" },
  { product: "automation", module: "automation", type: "automation.externalRef", common: "proposal", rare: "willow", text: "opportunity status pending" },
  { product: "transcript", module: "transcription", type: "transcription.transcript", common: "report", rare: "noon", text: "the weekly staffing budget review moved" },
  { product: "minutes", module: "minutes", type: "minutes.summary", common: "report", rare: "forecast", text: "prepare the staffing plan" },
];
export const mail = { product: "mail", module: "mail", type: "mail.message", common: "invoice", rare: "walnut", text: "confirm the purchase order" };
export type Product = typeof mail;

export async function fixture(t: TestContext) {
  const { createHomeserver } = await import(new URL("../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const secret = "capacity-fixture";
  const matrix = createHomeserver({ jwtKey: secret, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test" });
  const port = await matrix.listen(0);
  t.after(() => matrix.close());
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../tests/support/native-mail-server.mjs", import.meta.url))], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET: secret }, stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "exit");
      child.kill();
      await closed;
    }
  });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  const endpoint = /http:\/\/\S+/.exec(line)![0];
  const pg = process.env.WORKSPACE_TEST_DATABASE_URL ? await startTestPostgres() : undefined;
  let store!: KnowledgeRepository, authorization!: Authorization;
  let threadReads = 0, detailReads = 0;
  const requests = channel("undici:request:create");
  function countDetails(event: unknown) {
    const { request } = event as { request: { origin: string; path: string } };
    if (request.origin === endpoint && request.path.endsWith("/search/details")) detailReads++;
  }
  requests.subscribe(countDetails);
  t.after(() => { requests.unsubscribe(countDetails); });
  const observer: ServerModule = {
    manifest: { id: "searchobserver", platform: PLATFORM_API, version: "1.0.0", requires: [KNOWLEDGE_REPOSITORY, AUTHORIZATION, CAPABILITIES] },
    start(_host, services) {
      store = services.get(KNOWLEDGE_REPOSITORY);
      authorization = services.get(AUTHORIZATION);
      // Count full conversation reads without retaining their inputs or replies.
      const registry = services.get(CAPABILITIES);
      const execute = registry.execute;
      registry.execute = function (...args) {
        if (args[0] === "mail.thread.get" && args[2].actor.id === "reader") threadReads++;
        return execute.apply(this, args);
      };
      t.after(() => { registry.execute = execute; });
      return {};
    },
  };
  const api = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,localization,files,drive,office,exchange,calendar,todos,contacts,mail,sites,chat,knowledge,decisions,automation,models,rtc,meet,recording,transcription,minutes,searchobserver",
    WORKSPACE_SITES_ORIGIN: "http://sites.test", WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: secret,
    WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "100",
    ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
  }, [...installed, observer]).finally(() => { if (pg) t.after(() => pg.stop()); });
  const ada = await api.person("ada", "owner", workspace, 21_600_000);
  const bob = await api.person("bob", "member", workspace, 21_600_000);
  await api.database.accounts.addAdministrator("ada@example.com", Date.now());
  await api.database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object, who: Headers = ada) => {
    const response = await api.capability(id, input, who);
    assert.equal(response.status, 200, id + " " + response.body?.message);
    return response.body;
  };
  for (const [key, value] of [["mail.native.mode", "test"], ["mail.native.url", endpoint], ["mail.native.secret", secret]]) {
    await ok("admin.setting.change", { key, value, expectedVersion: 0 });
  }
  // Test-mode administrators enumerate every fixture mailbox on each provider read.
  const mailReader = await api.person("reader", "member", workspace, 21_600_000);
  const mailbox = "alice@openworkspace.test";
  await ok("mail.admin.binding.set", { user: "reader", address: mailbox, bound: true });
  await ok("admin.featureSuites.set", { suiteId: "policies", enabled: true });
  const connection = await ok("automation.admin.connection.create", {
    name: "Fixture CRM", address: "http://127.0.0.1:9", proof: { kind: "signed" },
    operations: [{ name: "opportunity.get", method: "GET", path: "/crm/opportunities" }],
    users: { everyone: false, people: ["ada"], groups: [] }, data: { kinds: ["input", "outside"] }, approval: { firstUse: false },
  });
  const calendar = (await ok("calendar.calendar.list", {}))[0].id;
  const space = await ok("chat.conversation.create", { kind: "space", name: "Logistics", people: ["bob"] });
  const site = await ok("sites.project.create", { name: "Guides" });
  const pages = [];
  let shared = "";
  for (let i = 0; i < 20; i++) {
    const words = (product: string) => {
      const entry = product === "mail" ? mail : products.find(p => p.product === product)!;
      return [entry.common, i === 0 ? entry.rare : "regional", entry.text, i].join(" ");
    };
    const doc = await ok("office.document.create", { kind: "doc", name: words("drive"), text: words("office") });
    if (!i) shared = doc.id;
    await ok("chat.message.send", { conversation: space.id, text: words("chat") });
    await ok("contacts.contact.create", { contact: { name: { full: words("contacts") }, emails: ["supplier" + i + "@example.test"] } });
    await ok("todos.item.create", { title: words("tasks") });
    await ok("calendar.event.create", { calendar, title: words("calendar"), visibility: "private",
      time: { kind: "instant", start: "2031-05-01T09:00:00.000Z", end: "2031-05-01T09:30:00.000Z" } });
    pages.push({ path: "chapter" + i + ".html", content: "<h1>" + words("sites") + "</h1>" });
    await ok("decisions.decision.create", { question: words("decisions"), ownerId: "ada", deciderIds: ["ada"] });
    const effectiveFrom = "2026-01-01T00:00:00.000Z";
    const policy = await ok("decisions.policy.createDraft", { title: "Purchasing " + i, rulesText: words("policies"), departmentIds: [], effectiveFrom });
    await ok("decisions.policy.approveAndLock", { policyId: policy.id, effectiveFrom });
    await ok("automation.externalRef.upsert", { connectionId: connection.id, systemName: "Fixture CRM", recordType: "opportunity",
      recordId: "OPP-" + i, displayLabel: words("automation"), lastSeenStatus: "Pending", lastSeenAt: "2026-12-09T09:00:00.000Z" });
    await ok("mail.message.send", { mailbox, to: [mailbox], subject: "Purchase order " + i, text: words("mail") }, mailReader);
  }
  await ok("sites.draft.update", { site: site.id, baseVersion: 1, put: pages });
  await ok("sites.release.publish", { site: site.id });
  const grant = { id: shared, subject: { kind: "user", id: "bob" } };
  await ok("drive.access.grant", { ...grant, role: "viewer" });

  // The repository's synthetic two-speaker recording, transcribed and summarized by a local stub.
  const { startModelStub } = await import(new URL("../../tests/support/model-stub.mjs", import.meta.url).href);
  const stub = await startModelStub();
  t.after(() => stub.close());
  await configureMinutes((name, input) => api.capability(name, input, ada), stub);
  const { recording } = await weeklyReportActions(api.database, api.data, "ada", workspace, stub.port);
  const { transcript } = await ok("transcription.transcript.create", { recording });
  await t.waitFor(async () => assert.equal((await ok("transcription.transcript.get", { transcript })).state, "ready"), { timeout: 30_000 });
  const { summary } = await ok("minutes.summary.generate", { transcript });
  await t.waitFor(async () => assert.equal((await ok("minutes.summary.get", { summary })).state, "ready"), { timeout: 30_000 });
  const tokens = await authorization.callerTokensFor!({ workspace, actor: { kind: "person", id: "ada", name: "ada" },
    role: "owner", scopes: ["read", "write"], channel: "http", requestId: "capacity" });
  return { api, ada, bob, mailReader, reads: () => ({ threadReads, detailReads }), ok, grant, tokens, store };
}
