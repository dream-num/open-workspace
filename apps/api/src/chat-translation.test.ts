import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { TranslatedMention } from "@open-workspace/core/translation";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Automatic translation in Chat through the server's ways in (A5; CHAT-016, CAT-44 to CAT-46), on both databases. The
 * Matrix stand-in of tests/support is the organization's homeserver and the model stand-in its translator, which
 * answers with the target language before the text: no real provider and no real key. What a person sees of the same
 * scenarios is in tests/chat.spec.ts.
 */

const MATRIX_KEY = "chat-translation-test-key";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

/** A stand-in as a program of its own, on a free port: the first line it prints says where. */
async function launch(context: TestContext, script: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [support(script)], { env: { ...process.env, PORT: "0", ...env }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout }), "line") as [string];
  return line;
}

interface Status { message: { state: string; reason?: string }; document: { state: string }; automatic: { value: boolean; level: string; locked?: { level: string; reason: string }; own?: boolean; version: number } }
interface Answer { message: string; state: string; from?: string; text?: string; mentions?: TranslatedMention[]; why?: string; code?: string }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a reader who turned automatic translation on reads others' messages in their language, privately, from one translation per language (CAT-44, CAT-45, CAT-46)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = /(http:\/\/\S+)/.exec(await launch(t, "matrix-homeserver.mjs", { MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" }))?.[1];
    assert.ok(matrix);
    const { port } = JSON.parse(await launch(t, "model-stub.mjs")) as { port: number };
    const { capability, mcp, person, database } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,models,chat,translation", WORKSPACE_TESTING: "1", WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");
    const hedy = await person("hedy", "member");
    await database.accounts.addAdministrator("ada@example.com", Date.now());
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const tool = async <T>(name: string, input: object, actor: Headers) => {
      const { result } = (await mcp("tools/call", { name, arguments: input }, actor)).body as { result: { isError?: boolean; content: { text: string }[] } };
      return { isError: Boolean(result.isError), text: result.content[0]?.text ?? "", value: () => JSON.parse(result.content[0].text) as T };
    };
    const asked = async () => (await (await fetch(`http://127.0.0.1:${port}/stub/requests`)).json() as { model?: string }[]).filter((entry) => entry.model === "gpt-4.1").length;

    const room = (await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Planning", people: ["grace", "hedy"] })).id;
    const ref = { kind: "person" as const, id: "grace", resource: { workspace: "default", type: "chat.conversation", id: room } };
    const french = "Bonjour @grace, les cellules sont prêtes pour la démonstration.";
    const posted = (await ok<{ id: string }>("chat.message.send", { conversation: room, text: french, mentions: [{ ref, start: 8, length: 6 }] })).id;
    const english = (await ok<{ id: string }>("chat.message.send", { conversation: room, text: "The cells are ready for the demo." })).id;

    // CAT-46: with no translator, nothing is offered and the capability says so, over HTTP and MCP.
    const before = await ok<Status>("translation.status.get", { conversation: room }, grace);
    assert.notEqual(before.message.state, "ready");
    assert.deepEqual(before.automatic, { value: false, level: "default", version: 0 });
    const refused = await capability("translation.message.translate", { conversation: room, messages: [posted], to: "en" }, grace);
    assert.ok(["not_configured", "not_enabled"].includes(refused.body.code), JSON.stringify(refused.body));
    const overMcp = await tool("translation_message_translate", { conversation: room, message: posted, to: "en" }, grace);
    assert.ok(overMcp.isError, overMcp.text);
    assert.notEqual((await tool<Status>("translation_status_get", {}, grace).then((answer) => answer.value())).message.state, "ready");
    // An administrator configures the translator and turns Translation in Chat on with it: both appear.
    const connection = await ok<{ id: string }>("models.connection.create", { preset: "openai-compatible", address: `http://127.0.0.1:${port}/v1`, name: "Translator", key: "stub-key-for-tests" });
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: connection.id })).ok, true);
    await ok("models.default.set", { kind: "translation", model: { connection: connection.id, model: "gpt-4.1" } });
    await ok("models.feature.enable", { feature: "translation.chat", expectedVersion: 0 });
    assert.equal((await ok<Status>("translation.status.get", { conversation: room }, grace)).message.state, "ready");

    // CAT-45: off for everyone; the organization turns it on as its members' default; Grace keeps it, Hedy turns it off.
    const automatic = async (who: Headers) => (await ok<Status>("translation.status.get", {}, who)).automatic;
    await ok("admin.setting.change", { key: "translation.automatic", value: true, expectedVersion: 0 });
    assert.deepEqual(await automatic(grace), { value: true, level: "organization", version: 0 });
    const off = await tool<Status["automatic"]>("translation_automatic_set", { value: false, expectedVersion: 0 }, hedy);
    assert.ok(!off.isError, off.text);
    assert.deepEqual(off.value(), { value: false, level: "person", own: false, version: 1 });
    assert.deepEqual((await database.work.outbox.list({ workspace: "default", type: "translation.automatic.changed", limit: 10 })).map((event) => event.data), [{ value: false, version: 1 }]);

    // CAT-44: the page names the messages it shows. Grace reads Ada's French in English, with its language and her mention.
    const shown = await ok<{ messages: Answer[] }>("translation.message.translate", { conversation: room, messages: [posted, english], to: "en" }, grace);
    assert.deepEqual(shown.messages, [
      { message: posted, state: "translated", from: "fr", text: `en: ${french}`,
        mentions: [{ ref: { ...ref, anchor: { kind: "message", id: posted } }, start: 12, length: 6 }] },
      { message: english, state: "original", from: "en", why: "same_language" },
    ]);
    assert.equal(await asked(), 1);
    // Ada's own message is never translated for her, and the message as posted is what everyone else reads.
    assert.equal((await ok<{ messages: Answer[] }>("translation.message.translate", { conversation: room, messages: [posted], to: "en" }, ada)).messages[0].why, "own");
    assert.equal((await ok<{ text: string }>("chat.message.get", { conversation: room, message: posted }, hedy)).text, french);
    // Hedy translates the same message by hand over MCP: the kept translation answers, after her own check, with no call.
    const byHand = await tool<{ text: string; from: string }>("translation_message_translate", { conversation: room, message: posted, to: "en" }, hedy);
    assert.ok(!byHand.isError, byHand.text);
    assert.deepEqual([byHand.value().text, byHand.value().from], [`en: ${french}`, "fr"]);
    assert.equal(await asked(), 1);
    assert.equal((await database.translations.find("default", room, [posted], "en", "")).length, 1);

    // An edit replaces the translation: the earlier one is removed by Chat's event and a new one made.
    await ok("chat.message.edit", { conversation: room, message: posted, text: "Le tableau est prêt pour la réunion.", mentions: [], everyone: false });
    const removed = Date.now() + 10_000;
    while ((await database.translations.find("default", room, [posted], "en", "")).length) {
      assert.ok(Date.now() < removed, "the edited message's translation was removed");
      await wait(50);
    }
    const edited = await tool<{ messages: Answer[] }>("translation_message_translate", { conversation: room, messages: [posted], to: "en" }, grace);
    assert.equal(edited.value().messages[0].text, "en: Le tableau est prêt pour la réunion.");
    assert.equal(await asked(), 2);

    // A person outside the conversation gets nothing of it, kept or not.
    const outsider = await person("katherine", "member");
    const denied = await capability("translation.message.translate", { conversation: room, messages: [posted], to: "en" }, outsider);
    assert.equal(denied.status, 404, JSON.stringify(denied.body));

    // CAT-45: the organization locks it off; Hedy's switch is refused with the reason, and Grace's own value does not count.
    await ok("admin.setting.change", { key: "translation.automatic", value: false, lock: "Not for client conversations", expectedVersion: 1 });
    assert.deepEqual(await automatic(hedy), { value: false, level: "organization", locked: { level: "organization", reason: "Not for client conversations" }, own: false, version: 1 });
    const locked = await capability("translation.automatic.set", { value: true, expectedVersion: 1 }, hedy);
    assert.equal(locked.status, 403);
    assert.match(locked.body.message, /locked by the organization: Not for client conversations/);
    assert.equal(await asked(), 2, "no refused request reached the translator");
  });

  test(`${engine}: the deployment locks automatic translation and an organization's change is refused with its reason (CAT-45)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { capability, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,translation", WORKSPACE_TRANSLATION_AUTOMATIC_LOCK: "Translation runs on no service here",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    const changed = await capability("admin.setting.change", { key: "translation.automatic", value: true, expectedVersion: 0 }, ada);
    assert.equal(changed.status, 403, JSON.stringify(changed.body));
    assert.equal(changed.body.message, "translation.automatic is locked by the deployment: Translation runs on no service here");
    const status = await capability("translation.status.get", {}, ada);
    assert.deepEqual(status.body.automatic, { value: false, level: "deployment", locked: { level: "deployment", reason: "Translation runs on no service here" }, version: 0 });
    assert.equal((await capability("translation.automatic.set", { value: true, expectedVersion: 0 }, ada)).status, 403);
  });
}
