import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { startTestPostgres } from "../../../platform/database/src/testing/postgres.ts";
import { accountsServer } from "../../../apps/api/src/testing.ts";

// Joint A3/M1 qualification. Run when Chat and the translation worker are installed together.
// Both remote services speak their published protocols on loopback and receive synthetic accounts only.
for (const engine of ["sqlite", "postgres"] as const) test(`${engine}: translating a Chat message follows live membership, message visibility and history, including repeated request keys`, async context => {
  const launch = (script: string, env = {}) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("../../support/" + script, import.meta.url))], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"] });
    context.after(() => { child.kill(); });
    return new Promise<string>((resolve, reject) => {
      const lines = createInterface({ input: child.stdout! });
      lines.once("line", line => { resolve(line); lines.close(); });
      child.once("exit", code => reject(new Error("Fixture server exited " + code)));
    });
  };
  const key = "translation-chat-fixture";
  const matrix = (await launch("matrix-homeserver.mjs", { PORT: "0", MATRIX_JWT_KEY: key, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" })).match(/http:\/\/\S+/u)?.[0];
  assert.ok(matrix);
  const { port } = JSON.parse(await launch("model-stub.mjs")) as { port: number };
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  const { capability, database, person, organization } = await accountsServer(context, {
    WORKSPACE_MODULES: "organization,admin,models,chat,translation", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_TESTING: "1", WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }).finally(() => { if (pg) context.after(() => pg.stop()); });
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const late = await person("late", "member");
  await organization("other", "Other");
  const outsider = await person("other-user", "owner", "other");
  await database.accounts.addAdministrator("ada@example.com", Date.now());
  await database.accounts.claimAdministrator("ada@example.com", "ada");
  const ok = async (id: string, input: object, headers = ada) => {
    const r = await capability(id, input, headers);
    assert.equal(r.status, 200, id + " " + JSON.stringify(r.body));
    return r.body;
  };
  const provider = await ok("models.connection.create", { preset: "openai-compatible", address: `http://127.0.0.1:${port}/v1`, name: "translation", key: "stub-key-for-tests" });
  assert.equal((await ok("models.connection.test", { id: provider.id })).ok, true);
  await ok("models.default.set", { kind: "translation", model: { connection: provider.id, model: "gpt-4.1" } });
  // A default is only proposed (decision 0054): translation in Chat is turned on with it.
  await ok("models.feature.enable", { feature: "translation.chat", expectedVersion: 0 });
  const room = (await ok("chat.conversation.create", { kind: "space", name: "Planning", people: ["grace"] })).id;
  const message = (await ok("chat.message.send", { conversation: room, text: "Internal draft" })).id;
  const input = { conversation: room, message, to: "fr" };
  const ask = "translation.message.translate";
  const repeated = { ...grace, "idempotency-key": "my-private-view" };
  assert.deepEqual(await ok(ask, input, repeated), { conversation: room, message, to: "fr", text: "fr: Internal draft" });
  assert.equal((await ok("chat.message.get", { conversation: room, message }, ada)).text, "Internal draft");
  const requests = async () => (await (await fetch(`http://127.0.0.1:${port}/stub/requests`)).json() as { model?: string }[]).filter(x => x.model === "gpt-4.1").length;
  assert.equal(await requests(), 1);
  await ok("chat.member.add", { conversation: room, people: ["late"], history: { mode: "none" } });
  const refusals = [await capability(ask, input, late), await capability(ask, input, outsider), await capability(ask, { ...input, message: "not-present" }, ada)];
  const otherRoom = (await ok("chat.conversation.create", { kind: "space", name: "Separate room", people: ["grace"] })).id;
  refusals.push(await capability(ask, { ...input, conversation: otherRoom }, grace));
  await ok("chat.member.remove", { conversation: room, user: "grace" });
  refusals.push(await capability(ask, input, repeated));
  await ok("chat.message.remove", { conversation: room, message });
  refusals.push(await capability(ask, input, ada));
  assert.ok(refusals.every(r => r.status === 404 || r.status === 403), JSON.stringify(refusals));
  assert.equal(await requests(), 1, "no denied request reached the translator");
});
