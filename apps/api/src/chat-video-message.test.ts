import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Video messages (VM1; CHAT-166), through the server's ways in and on both databases: a conversation says the composer
 * records them, up to Google Chat's three minutes; a message sent with a clip and its one recording keeps the clip,
 * which readers and programs see; the recording is an uploaded video, not any file; the organization's settings take
 * them away and shorten them, and the server holds the sender to both. Recording is the client's act (tests/chat-video-message.spec.ts).
 */

interface Clip { kind: "video"; seconds: number; width: number; height: number }
interface Conversation { id: string; capture: { videoMessage?: boolean; videoMessageSeconds?: number } }
interface Message { id: string; clip?: Clip; files: { id: string }[] }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a video message is sent with its clip, within the organization's settings, over HTTP and MCP`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
    timeout: 120_000,
  }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { server, call, capability, mcp, database, person } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,chat",
      WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, installed).finally(() => {
      if (pg) t.after(() => pg.stop());
    });

    await database.accounts.addAdministrator("ada@example.com", Date.now());
    const ada = await person("ada", "owner");
    await database.accounts.claimAdministrator("ada@example.com", "ada");
    const bob = await person("bob", "member");

    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const refused = async (id: string, input: object, code: string, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.notEqual(answer.status, 200, `${id} should be refused`);
      assert.equal(answer.body.code ?? answer.body.error?.code, code, JSON.stringify(answer.body));
    };
    const mcpOk = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await mcp("tools/call", { name: toolName(id), arguments: input }, actor);
      assert.equal(answer.status, 200, `MCP ${id}: ${JSON.stringify(answer.body)}`);
      assert.ok(!answer.body.result?.isError, `MCP ${id} error: ${JSON.stringify(answer.body)}`);
      return JSON.parse(answer.body.result.content[0].text) as T;
    };
    const change = async (key: string, value: unknown) => {
      const listed = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" });
      const current = listed.find((entry) => entry.key === key)?.own?.version ?? 0;
      return capability("admin.setting.change", { key, value, expectedVersion: current }, ada);
    };
    // The recording: an uploaded file in the sender's Drive, as the composer's upload makes it.
    const upload = async (name: string, mediaType: string, actor: Headers = ada) => {
      const bytes = Buffer.from(`recording ${name}`);
      const started = await call("POST", "/workspace-api/uploads", { name, mediaType, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") }, actor);
      assert.equal(started.status, 201, JSON.stringify(started.body));
      const written = await server.app.inject({ method: "PATCH", url: started.body.url, payload: bytes, headers: { ...actor, host: "workspace.example.test", "content-type": "application/offset+octet-stream", "upload-offset": "0" } });
      assert.equal(written.statusCode, 200, written.body);
      return started.body.fileId as string;
    };
    const recording = (name: string, actor: Headers = ada) => upload(name, "video/webm;codecs=vp9,opus", actor);

    const space = await ok<Conversation>("chat.conversation.create", { kind: "space", name: "Standup", people: ["bob"] });
    assert.equal(space.capture.videoMessage, true, "video messages are offered by default, as in Google Chat");
    assert.equal(space.capture.videoMessageSeconds, 180, "up to Google Chat's three minutes");

    // Sent with its clip over HTTP: the clip is kept, and a reader sees it, over HTTP and MCP.
    const first = await recording("Video message 1.webm");
    const sent = await ok<Message>("chat.message.send", { conversation: space.id, files: [first], share: "viewer", clip: { kind: "video", seconds: 20.04, width: 1280, height: 720 } });
    assert.deepEqual(sent.clip, { kind: "video", seconds: 20, width: 1280, height: 720 });
    const read = await ok<{ messages: Message[] }>("chat.message.list", { conversation: space.id }, bob);
    assert.deepEqual(read.messages.find((message) => message.id === sent.id)?.clip, sent.clip, "a member reads the clip");
    const overMcp = await mcpOk<{ messages: Message[] }>("chat.message.list", { conversation: space.id }, bob);
    assert.deepEqual(overMcp.messages.find((message) => message.id === sent.id)?.clip, sent.clip, "and over MCP");

    // Sent over MCP too; a clip carries exactly one recording, and no longer than the limit (a moment past it is the recorder's).
    const second = await recording("Video message 2.webm");
    const mcpSent = await mcpOk<Message>("chat.message.send", { conversation: space.id, files: [second], share: "viewer", clip: { kind: "video", seconds: 180.6, width: 640, height: 480 } });
    assert.equal(mcpSent.clip?.seconds, 180.6);
    await refused("chat.message.send", { conversation: space.id, files: [await recording("Too long.webm")], share: "viewer", clip: { kind: "video", seconds: 182, width: 640, height: 480 } }, "invalid_input");
    await refused("chat.message.send", { conversation: space.id, text: "No file", clip: { kind: "video", seconds: 5, width: 640, height: 480 } }, "invalid_input");
    await refused("chat.message.send", { conversation: space.id, files: [await recording("A.webm"), await recording("B.webm")], share: "viewer", clip: { kind: "video", seconds: 5, width: 640, height: 480 } }, "invalid_input");
    // A file that is not an uploaded video is not a video message, over HTTP or MCP; it may still be sent as a file.
    const notes = await upload("Notes.txt", "text/plain");
    await refused("chat.message.send", { conversation: space.id, files: [notes], share: "viewer", clip: { kind: "video", seconds: 5, width: 640, height: 480 } }, "invalid_input");
    const mcpRefused = await mcp("tools/call", { name: toolName("chat.message.send"), arguments: { conversation: space.id, files: [notes], share: "viewer", clip: { kind: "video", seconds: 5, width: 640, height: 480 } } }, ada);
    assert.ok(mcpRefused.body.result?.isError || mcpRefused.body.error, `MCP should refuse a clip on a text file: ${JSON.stringify(mcpRefused.body)}`);
    const doc = await call("POST", "/workspace-api/files", { kind: "doc", name: "Script", parentId: null }, ada);
    assert.equal(doc.status, 201, JSON.stringify(doc.body));
    await refused("chat.message.send", { conversation: space.id, files: [doc.body.id as string], share: "viewer", clip: { kind: "video", seconds: 5, width: 640, height: 480 } }, "invalid_input");
    assert.equal((await ok<Message>("chat.message.send", { conversation: space.id, files: [notes], share: "viewer" })).clip, undefined);

    // The organization shortens them, within 10 to 180 seconds, and the server holds the sender to it.
    assert.notEqual((await change("chat.videoMessage.maxSeconds", 9)).status, 200, "below 10 seconds is refused");
    assert.notEqual((await change("chat.videoMessage.maxSeconds", 181)).status, 200, "above Google Chat's three minutes is refused");
    assert.equal((await change("chat.videoMessage.maxSeconds", 30)).status, 200);
    assert.equal((await ok<Conversation>("chat.conversation.get", { conversation: space.id }, bob)).capture.videoMessageSeconds, 30);
    await refused("chat.message.send", { conversation: space.id, files: [await recording("Forty.webm", bob)], share: "viewer", clip: { kind: "video", seconds: 40, width: 640, height: 480 } }, "invalid_input", bob);

    // Turned off: the composer is told, and the server refuses a clip; the same file is still an ordinary upload.
    assert.equal((await change("chat.videoMessages.enabled", false)).status, 200);
    assert.equal((await mcpOk<Conversation>("chat.conversation.get", { conversation: space.id }, bob)).capture.videoMessage, false);
    const third = await recording("Off.webm", bob);
    await refused("chat.message.send", { conversation: space.id, files: [third], share: "viewer", clip: { kind: "video", seconds: 5, width: 640, height: 480 } }, "forbidden", bob);
    const plain = await ok<Message>("chat.message.send", { conversation: space.id, files: [third], share: "viewer" }, bob);
    assert.equal(plain.clip, undefined);

    // A member may not change the organization's settings.
    const listed = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" });
    const memberChange = await capability("admin.setting.change", { key: "chat.videoMessages.enabled", value: true, expectedVersion: listed.find((entry) => entry.key === "chat.videoMessages.enabled")?.own?.version ?? 0 }, bob);
    assert.notEqual(memberChange.status, 200);
  });
}
