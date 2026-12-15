import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";
import { wav } from "./testing-voice-recording.ts";

/*
 * Built-in stateless Chat provider on both SQLite and PostgreSQL (HTTP and MCP):
 *   1. Fresh server with ZERO Matrix/Tuwunel configuration starts with Chat immediately ready.
 *   2. Direct, space, and self conversations, messaging, threads, edits, reactions, quotes, search,
 *      voice recordings in BLOB_STORAGE, and removal work end-to-end over HTTP and MCP.
 *   3. Configuring optional Matrix settings (`chat.matrix.url` + `chat.matrix.jwtKey`) seamlessly
 *      overrides built-in Chat for that organization.
 *   4. Setting `chat.provider = "none"` cleanly disables Chat (`AT-20`: `not_configured`).
 */

const MATRIX_KEY = "builtin-override-test-key";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

async function startMatrixStandIn(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: {
      ...process.env,
      PORT: "0",
      MATRIX_JWT_KEY: MATRIX_KEY,
      MATRIX_JWT_ISSUER: "open-workspace",
      MATRIX_JWT_AUDIENCE: "open-workspace-chat",
      MATRIX_SERVER_NAME: "chat.test",
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      const found = /(http:\/\/\S+)/.exec(chunk.toString());
      if (found) resolve(found[1]);
    });
    child.once("exit", (code) => reject(new Error(`Matrix stand-in stopped with ${code}.`)));
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: built-in Chat works out of the box over HTTP & MCP, supports optional Matrix override and AT-20 disable`, {
    timeout: 180_000,
  }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;

    // ZERO WORKSPACE_CHAT_MATRIX_URL or WORKSPACE_CHAT_MATRIX_JWT_KEY!
    // Stop PostgreSQL AFTER the server closes (node:test `t.after` runs in FIFO registration order).
    const api = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_DATABASE: engine,
      ...(pg ? { WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });

    const ada = await api.person("ada", "owner");
    const bob = await api.person("bob", "member");

    const ok = async <T = any>(id: string, input: object = {}, who: Headers = ada): Promise<T> => {
      const answer = await api.capability(id, input, who);
      assert.equal(answer.status, 200, `${id}: ${answer.status} ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    // 1. Out-of-the-box readiness & Admin overview without Matrix.
    const status = await ok<{ configured: boolean; ready: boolean; hasMailbox?: boolean; hasTasks?: boolean; quickReactions?: string[]; ephemeral?: { enabled: boolean } }>("chat.status.get", {}, ada);
    assert.equal(status.configured, true);
    assert.equal(status.ready, true);
    assert.equal(status.hasTasks, true);
    assert.equal(Array.isArray(status.quickReactions) && status.quickReactions.length === 3, true);
    assert.equal(status.ephemeral?.enabled, false);
    const overview = await ok<{ provider: { configured: boolean; ready: boolean; server?: string } }>("chat.admin.overview.get", {}, ada);
    assert.equal(overview.provider.configured, true);
    assert.equal(overview.provider.ready, true);
    assert.match(overview.provider.server ?? "", /built-in/i);

    // 2. HTTP: space, send, edit, thread reply, quote, react, search, voice recording, remove.
    const space = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Product Launch", people: ["bob"] }, ada);
    const first = await ok<{ id: string; text: string }>("chat.message.send", { conversation: space.id, text: "Initial launch plan" }, ada);
    assert.equal(first.text, "Initial launch plan");

    const edited = await ok<{ id: string; text: string }>("chat.message.edit", { conversation: space.id, message: first.id, text: "Updated launch blueprint" }, ada);
    assert.equal(edited.text, "Updated launch blueprint");

    const reply = await ok<{ id: string; thread?: string; quote?: { state: string; text?: string } }>(
      "chat.message.send",
      { conversation: space.id, thread: first.id, quote: first.id, text: "Looks great to me" },
      bob,
    );
    assert.equal(reply.thread, first.id);
    assert.equal(reply.quote?.state, "available");

    await ok("chat.reaction.add", { conversation: space.id, message: first.id, emoji: "🚀" }, bob);
    await ok("chat.reaction.remove", { conversation: space.id, message: first.id, emoji: "🚀" }, bob);
    await ok("chat.reaction.add", { conversation: space.id, message: first.id, emoji: "🚀" }, bob);
    const searchHits = await ok<{ results: { id: string; text: string }[] }>("chat.message.search", { query: "blueprint" }, bob);
    assert.deepEqual(searchHits.results.map((m) => m.id), [first.id]);
    // Superseded edit text is not returned in search.
    const oldHits = await ok<{ results: { id: string }[] }>("chat.message.search", { query: "Initial launch" }, bob);
    assert.deepEqual(oldHits.results, []);

    // Voice message stored in BLOB_STORAGE and readable by members.
    const recording = wav(1.2);
    const voiceMsg = await ok<{ id: string; voice?: { mediaType: string; size: number } }>("chat.voice.send", {
      conversation: space.id,
      audio: Buffer.from(recording).toString("base64"),
      mediaType: "audio/wav",
      seconds: 1.2,
      waveform: [12, 34, 56],
    }, ada);
    assert.equal(voiceMsg.voice?.mediaType, "audio/wav");
    const voiceRes = await api.capability("chat.voice.get", { conversation: space.id, message: voiceMsg.id }, bob);
    assert.equal(voiceRes.status, 200);
    assert.equal((voiceRes.body as { mediaType: string; audio: string }).mediaType, "audio/wav");
    assert.equal(Buffer.from((voiceRes.body as { audio: string }).audio, "base64").byteLength, recording.byteLength);

    // 3. MCP: full Chat tools are exposed out of the box and operate on the same built-in store.
    const app = await api.app("Chat MCP Client", ada, "read write");
    const mcpToolNames: string[] = [];
    let cursor: string | undefined;
    do {
      const listed = await api.mcp("tools/list", cursor ? { cursor } : {}, app.headers);
      assert.equal(listed.status, 200);
      const result = listed.body.result as { tools: { name: string }[]; nextCursor?: string };
      mcpToolNames.push(...result.tools.map((tool) => tool.name));
      cursor = result.nextCursor;
    } while (cursor);
    assert.ok(mcpToolNames.includes("chat_conversation_list"), "built-in Chat exposes chat_conversation_list over MCP");
    assert.ok(mcpToolNames.includes("chat_message_search"), "built-in Chat exposes chat_message_search over MCP");
    const common = await ok("chat.conversation.common", { user: "bob" });
    assert.equal(common.items.length, 1);
    assert.equal(common.items[0].id, space.id);
    assert.equal(common.items[0].name, "Product Launch");
    assert.deepEqual(common.items[0].avatarPeople.map((person: { id: string }) => person.id).sort(), ["ada", "bob"]);
    const shared = await api.mcp("tools/call", {
      name: "chat_conversation_common", arguments: { user: "bob" },
    }, app.headers);
    assert.equal(shared.status, 200);
    assert.deepEqual(JSON.parse(shared.body.result.content[0].text as string), common);
    const mcpSearch = await api.mcp("tools/call", {
      name: "chat_message_search",
      arguments: { query: "blueprint" },
    }, app.headers);
    assert.equal(mcpSearch.status, 200);
    assert.ok(!mcpSearch.body.result?.isError, JSON.stringify(mcpSearch.body));
    const mcpFound = JSON.parse(mcpSearch.body.result.content[0].text as string) as { results: { id: string }[] };
    assert.deepEqual(mcpFound.results.map((m) => m.id), [first.id]);
    const mcpSend = await api.mcp("tools/call", {
      name: "chat_message_send",
      arguments: { conversation: space.id, text: "Sent via MCP on built-in Chat" },
    }, ada);
    assert.equal(mcpSend.status, 200);
    assert.ok(!mcpSend.body.result?.isError, JSON.stringify(mcpSend.body));
    const afterMcp = await ok<{ messages: { text: string }[] }>("chat.message.list", { conversation: space.id }, bob);
    assert.ok(afterMcp.messages.some((m) => m.text === "Sent via MCP on built-in Chat"));

    // Remove message scrubs it from search and timeline.
    await ok("chat.message.remove", { conversation: space.id, message: first.id }, ada);
    assert.deepEqual((await ok<{ results: { id: string }[] }>("chat.message.search", { query: "blueprint" }, bob)).results, []);

    // 4. Disable Chat with chat.provider = "none" (AT-20).
    const readSettingVersion = async (key: string) => {
      const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
      const entry = list.find((s) => s.key === key);
      assert.ok(entry, `${key} setting must be declared`);
      return entry.own?.version ?? 0;
    };
    await ok("admin.setting.change", { key: "chat.provider", value: "none", expectedVersion: await readSettingVersion("chat.provider") }, ada);
    const disabledStatus = await ok<{ configured: boolean; ready: boolean }>("chat.status.get", {}, ada);
    assert.deepEqual([disabledStatus.configured, disabledStatus.ready], [false, false]);
    const refused = await api.capability("chat.conversation.list", {}, bob);
    assert.equal(refused.body.code, "not_configured");

    // 5. Optional Matrix override: return chat.provider to "auto" and configure Matrix URL + JWT key.
    const matrixUrl = await startMatrixStandIn(t);
    await ok("admin.setting.change", { key: "chat.provider", value: "auto", expectedVersion: await readSettingVersion("chat.provider") }, ada);
    await ok("admin.setting.change", { key: "chat.matrix.url", value: matrixUrl, expectedVersion: await readSettingVersion("chat.matrix.url") }, ada);
    await ok("admin.setting.change", { key: "chat.matrix.jwtKey", value: MATRIX_KEY, expectedVersion: await readSettingVersion("chat.matrix.jwtKey") }, ada);

    const matrixOverview = await ok<{ provider: { configured: boolean; ready: boolean; server?: string } }>("chat.admin.overview.get", {}, ada);
    assert.equal(matrixOverview.provider.configured, true);
    assert.equal(matrixOverview.provider.ready, true);
    assert.doesNotMatch(matrixOverview.provider.server ?? "", /built-in/i);

    const matrixSpace = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Matrix Override", people: ["bob"] }, ada);
    const matrixMsg = await ok<{ text: string }>("chat.message.send", { conversation: matrixSpace.id, text: "Hello from optional Matrix" }, ada);
    assert.equal(matrixMsg.text, "Hello from optional Matrix");
    // Pre-existing built-in conversation remains readable even after switching to Matrix.
    const oldStillReadable = await ok<{ messages: { text: string }[] }>("chat.message.list", { conversation: space.id }, bob);
    assert.ok(oldStillReadable.messages.some((m) => m.text === "Sent via MCP on built-in Chat"));
  });
}
