import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * What an app says in Chat for its person is confirmed as whom it reaches, not as the conversation's id (AGP-031),
 * through HTTP and MCP on both databases, with the Matrix stand-in as the homeserver. The organization's rule
 * `copilot.agentSpeaksChat` asks first. Posting, a voice message and an edit are each approved; the app then adds a
 * member, which is a write nobody is asked about, and the same call reaches one more person: it asks again, and
 * nothing is said until that is approved too.
 */

const MATRIX_KEY = "chat-confirmations-test-key";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

/** The stand-in homeserver as a program of its own, on a free port. */
async function homeserver(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(() => new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.kill(); }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => { const found = /(http:\/\/\S+)/.exec(chunk.toString()); if (found) resolve(found[1]); });
    child.once("exit", (code) => reject(new Error(`The stand-in stopped with ${code}.`)));
  });
}

/** A second of silence as a WAV file of 16-bit PCM at 16 kHz, mono. */
function wav(): string {
  const samples = Buffer.alloc(32_000);
  const head = Buffer.alloc(44);
  head.write("RIFF", 0, "ascii"); head.writeUInt32LE(36 + samples.length, 4); head.write("WAVE", 8, "ascii"); head.write("fmt ", 12, "ascii");
  head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(16_000, 24); head.writeUInt32LE(32_000, 28);
  head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write("data", 36, "ascii"); head.writeUInt32LE(samples.length, 40);
  return Buffer.concat([head, samples]).toString("base64");
}

interface Refusal { code: string; detail?: { resolution?: string; request?: { id: string; state: string } } }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: an app's post, voice message and edit in Chat ask again once the conversation reaches someone more`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const matrix = await homeserver(t);
    const { capability, mcp, person, app } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,models,copilot,notifications", WORKSPACE_TESTING: "1",
      WORKSPACE_CHAT_MATRIX_URL: matrix, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    await person("grace", "member");
    await person("bob", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    // The organization asks first before an agent speaks for its person in Chat.
    const rule = (await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === "copilot.agentSpeaksChat");
    assert.ok(rule, "copilot.agentSpeaksChat is a setting of this server");
    await ok("admin.setting.change", { key: "copilot.agentSpeaksChat", value: "ask", expectedVersion: rule.own?.version ?? 0 });
    const assistant = await app("Ada's assistant", ada);

    for (const channel of ["http", "mcp"] as const) {
      const call = async (id: string, input: object): Promise<{ ok: boolean; value: any }> => {
        if (channel === "http") {
          const answer = await capability(id, input, assistant.headers);
          return { ok: answer.status === 200, value: answer.body };
        }
        const result = (await mcp("tools/call", { name: id.replaceAll(".", "_"), arguments: input }, assistant.headers)).body.result;
        return result.isError ? { ok: false, value: result.structuredContent } : { ok: true, value: JSON.parse(result.content[0].text) };
      };
      const asked = async (id: string, input: object) => {
        const answer = await call(id, input);
        assert.equal(answer.ok, false, `${id} was not asked: ${JSON.stringify(answer.value)}`);
        const refusal = answer.value as Refusal;
        assert.deepEqual([refusal.code, refusal.detail?.resolution, refusal.detail?.request?.state], ["forbidden", "approve_yourself", "waiting"], JSON.stringify(refusal));
        return refusal.detail!.request!.id;
      };

      for (const [id, input] of [
        ["chat.message.send", (conversation: string) => ({ conversation, text: "The quote is ready.", id: `post-${channel}-${engine}` })],
        ["chat.voice.send", (conversation: string) => ({ conversation, audio: wav(), mediaType: "audio/wav", id: `voice-${channel}-${engine}` })],
        ["chat.message.edit", (conversation: string, message: string) => ({ conversation, message, text: "The quote is ready, with the discount." })],
      ] as const) {
        await t.test(`${channel}: ${id} is confirmed for the conversation's members as they are`, async () => {
          const space = (await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: `Quotes ${id} ${channel}`, people: ["grace"] })).id;
          // An edit changes a message of the person's own, written by them in the page.
          const own = id === "chat.message.edit" ? (await ok<{ id: string }>("chat.message.send", { conversation: space, text: "The quote is ready." })).id : "";
          const given = input(space, own);
          const first = await asked(id, given);
          const shown = await ok<WorkspaceRequest>("workspace.request.get", { id: first });
          assert.deepEqual([shown.capability, shown.shown?.audience], [id, "ada, grace"]);
          await ok("workspace.request.decide", { id: first, decision: "approve" });

          // The app adds a member, which nobody is asked about; the approved call now reaches Bob as well.
          const added = await call("chat.member.add", { conversation: space, people: ["bob"] });
          assert.equal(added.ok, true, JSON.stringify(added.value));
          const again = await asked(id, given);
          assert.notEqual(again, first);
          assert.equal((await ok<WorkspaceRequest>("workspace.request.get", { id: again })).shown?.audience, "ada, bob, grace");
          const before = await ok<{ messages: { id: string; text: string }[] }>("chat.message.list", { conversation: space });

          // Approved for whom it reaches now, it is said once.
          await ok("workspace.request.decide", { id: again, decision: "approve" });
          const said = await call(id, given);
          assert.equal(said.ok, true, JSON.stringify(said.value));
          assert.equal((await ok<WorkspaceRequest>("workspace.request.get", { id: first })).usedAt, undefined, "the first approval let nothing through");
          const after = await ok<{ messages: { id: string; text: string }[] }>("chat.message.list", { conversation: space });
          assert.equal(after.messages.length, before.messages.length + (id === "chat.message.edit" ? 0 : 1));
        });
      }
    }
  });
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: an approved post reaches the members it was approved for, not one added while it is on its way (issue #479)`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    // The homeserver in this process, so that the test can hold a send back while the conversation gains a member.
    const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
    let during: { text: string; then: () => Promise<void> } | undefined;
    const matrix = createHomeserver({
      jwtKey: MATRIX_KEY, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat", serverName: "chat.test",
      beforeSend: async ({ type, content }: { type: string; content: { body?: string } }) => {
        if (type !== "m.room.message" || !during || content.body !== during.text) return;
        const { then } = during;
        during = undefined;
        await then();
      },
    });
    const port = await matrix.listen(0);
    t.after(() => matrix.close());
    const { capability, mcp, person, app } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat,models,copilot,notifications", WORKSPACE_TESTING: "1",
      WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    const grace = await person("grace", "member");
    const bob = await person("bob", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const rule = (await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === "copilot.agentSpeaksChat");
    await ok("admin.setting.change", { key: "copilot.agentSpeaksChat", value: "ask", expectedVersion: rule?.own?.version ?? 0 });
    const assistant = await app("Ada's assistant", ada);
    const texts = async (conversation: string, actor: Headers) => (await ok<{ messages: { text: string }[] }>("chat.message.list", { conversation }, actor)).messages.map((message) => message.text);

    for (const channel of ["http", "mcp"] as const) {
      await t.test(`${channel}: chat.message.send`, async () => {
        const call = async (input: object): Promise<{ ok: boolean; value: any }> => {
          if (channel === "http") {
            const answer = await capability("chat.message.send", input, assistant.headers);
            return { ok: answer.status === 200, value: answer.body };
          }
          const result = (await mcp("tools/call", { name: "chat_message_send", arguments: input }, assistant.headers)).body.result;
          return result.isError ? { ok: false, value: result.structuredContent } : { ok: true, value: JSON.parse(result.content[0].text) };
        };
        const space = (await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: `Race ${channel}`, people: ["grace"] })).id;
        const text = `The quote for Grace, ${channel}.`;
        const input = { conversation: space, text, id: `race-${channel}-${engine}` };
        const asked = await call(input);
        assert.equal(asked.ok, false, JSON.stringify(asked.value));
        const request = (asked.value as Refusal).detail!.request!.id;
        assert.equal((await ok<WorkspaceRequest>("workspace.request.get", { id: request })).shown?.audience, "ada, grace");
        await ok("workspace.request.decide", { id: request, decision: "approve" });

        // Bob is added, with none of the earlier messages, after the pipeline's last check and before the message is
        // in the conversation.
        let added = false;
        during = { text, then: async () => {
          await ok("chat.member.add", { conversation: space, people: ["bob"], history: { mode: "none" } });
          added = true;
        } };
        const said = await call(input);
        assert.equal(said.ok, true, JSON.stringify(said.value));
        assert.ok(added, "Bob was added while the message was on its way");
        assert.ok((await texts(space, grace)).includes(text), "Grace was approved and reads it");
        assert.ok(!(await texts(space, bob)).includes(text), "Bob was not approved and does not read it");
        assert.equal((await capability("chat.message.get", { conversation: space, message: input.id }, bob)).status, 404);
        // He is a member from after it: what is written next reaches him.
        await ok("chat.message.send", { conversation: space, text: `Welcome, Bob (${channel}).` });
        assert.ok((await texts(space, bob)).includes(`Welcome, Bob (${channel}).`));
      });
    }
  });
}
