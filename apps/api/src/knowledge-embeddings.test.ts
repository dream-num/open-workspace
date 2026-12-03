import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import type { KnowledgeSearchPage } from "@open-workspace/core/knowledge";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer } from "./testing.ts";

const model = "text-embedding-3-small";

async function provider(t: TestContext) {
  const fixture = fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url));
  const child = spawn(process.execPath, [fixture], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { child.kill(); });
  const port = await new Promise<number>(resolve => createInterface({ input: child.stdout }).once("line", line => resolve(JSON.parse(line).port)));
  const base = "http://127.0.0.1:" + port;
  return {
    address: base + "/v1",
    async calls(input?: string) {
      const entries = await (await fetch(base + "/stub/requests")).json() as { path: string; input?: string[] }[];
      return entries.filter(entry => entry.path === "/v1/embeddings" && (input === undefined || (entry.input?.length === 1 && entry.input[0] === input))).length;
    },
    async script(responses: object[]) {
      const response = await fetch(base + "/stub/script", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, responses }) });
      assert.equal(response.status, 200);
    },
  };
}

for (const engine of ["sqlite", "postgres"] as const) test(engine + ": private knowledge indexes and searches use the permitted connection through retries and fallback (KAT-10)", async t => {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { database, person, capability } = await accountsServer(t, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive,office,exchange,models,knowledge",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50", WORKSPACE_TESTING: "1",
    ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) t.after(() => pg.stop()); });
  const owner = await person("ada", "owner");
  const viewer = await person("grace", "member");
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const http = async (id: string, input: object, actor = owner) => {
    const response = await capability(id, input, actor);
    assert.equal(response.status, 200, id + " " + JSON.stringify(response.body));
    return response.body;
  };
  const publicStub = await provider(t), privateStub = await provider(t);
  const connection = async (fixture: typeof privateStub, isPrivate: boolean) => {
    const { id } = await http("models.connection.create", { preset: "openai-compatible", address: fixture.address, name: isPrivate ? "Private" : "External", private: isPrivate, key: "stub-key-for-tests" });
    assert.equal((await http("models.connection.test", { id })).ok, true);
    return { connection: id, model };
  };
  const external = await connection(publicStub, false), internal = await connection(privateStub, true);
  const configure = (expectedVersion: number, primary: typeof internal, fallbacks: (typeof internal)[]) =>
    http("models.use.update", { use: "knowledge.embedding", expectedVersion, model: primary, fallbacks });
  await configure(0, external, [internal]);
  await http("models.feature.enable", { feature: "knowledge.index", expectedVersion: 0 });
  const file = await http("office.document.create", { kind: "doc", name: "Renewal", text: "ConfidentialClause" });

  const vector = { ...internal, values: [18, 5, 1] };
  const candidates = () => database.knowledge.search({ workspace: "default", words: [], vector, limit: 10 });
  const end = Date.now() + 25_000;
  while (!(await candidates()).some(c => c.passage.text.includes("ConfidentialClause")) && Date.now() < end) await wait(100);
  assert.ok((await candidates()).some(c => c.passage.resource.id === file.id && c.passage.text.includes("ConfidentialClause")));
  assert.deepEqual(await database.knowledge.search({ workspace: "default", words: [], vector: { ...vector, connection: external.connection }, limit: 10 }), []);

  const page = await http("knowledge.search", { query: "unrelated", limit: 1 }) as KnowledgeSearchPage;
  assert.ok(page.nextCursor);
  const callsBeforeInvalidCursor = await privateStub.calls("unrelated");
  assert.deepEqual(await http("knowledge.search", { query: "unrelated", ranking: "keyword" }), { passages: [] });
  assert.equal((await capability("knowledge.search", { query: "unrelated", ranking: "keyword", cursor: page.nextCursor }, owner)).status, 400);
  assert.equal(await privateStub.calls("unrelated"), callsBeforeInvalidCursor);
  for (const [query, actor] of [["unrelated", viewer], ["unrelated ", owner]] as const) {
    assert.equal((await capability("knowledge.search", { query, cursor: page.nextCursor }, actor)).status, 400);
  }
  assert.equal(await privateStub.calls("unrelated"), callsBeforeInvalidCursor);
  assert.equal(await privateStub.calls("unrelated "), 0);

  const search = (query: string, actor = owner) => http("knowledge.search", { query }, actor) as Promise<KnowledgeSearchPage>;
  assert.ok((await search("unrelated")).passages.some(p => p.resource.id === file.id));
  assert.deepEqual(await search("unrelated", viewer), { passages: [] });
  assert.equal(await publicStub.calls(), 0);

  const before = await privateStub.calls("retry");
  await privateStub.script([{ status: 429, retryAfter: 1, input: ["retry"] }]);
  assert.ok((await search("retry")).passages.some(p => p.resource.id === file.id));
  assert.equal(await privateStub.calls("retry"), before + 2);
  assert.equal(await publicStub.calls(), 0);
  await privateStub.script([{ status: 500, input: ["ConfidentialClause"] }]);
  assert.ok((await search("ConfidentialClause")).passages.some(p => p.resource.id === file.id));
  assert.equal(await publicStub.calls(), 0);

  await configure(2, external, []);
  assert.deepEqual(await search("unrelated"), { passages: [] });
  assert.ok((await search("ConfidentialClause")).passages.some(p => p.resource.id === file.id));
  assert.equal(await publicStub.calls(), 0);
  await http("admin.setting.change", { key: "knowledge.privateEmbeddings", value: false, expectedVersion: 0 });
  const indexedExternally = async () => (await database.knowledge.search({ workspace: "default", words: [], vector: { ...vector, connection: external.connection }, limit: 10 })).some(candidate => candidate.passage.resource.id === file.id);
  const permittedUntil = Date.now() + 15_000;
  while (!await indexedExternally() && Date.now() < permittedUntil) await wait(80);
  assert.ok(await indexedExternally(), "The privacy change backfills pre-existing text using the allowed model");
  assert.ok((await search("permittedExternal")).passages.some(p => p.resource.id === file.id));
  assert.ok(await publicStub.calls() > 0);
  await http("admin.setting.change", { key: "knowledge.privateEmbeddings", value: true, expectedVersion: 1 });
  await search("privateAgain");
  assert.equal(await publicStub.calls("privateAgain"), 0);
});
