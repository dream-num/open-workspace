import assert from "node:assert/strict";
import { test } from "node:test";
import { toolName } from "@open-workspace/core/capability";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * What a conversation tells its composer about captures (CP1; CHAT-169), through the server's ways in and on both
 * databases: screenshots and screen recordings are offered by default with Google Chat's three minutes, the
 * organization's settings take each away and bound the length, and an ephemeral conversation never takes a capture.
 * Capturing itself is the client's act (tests/chat-capture.spec.ts); a program reads here what the composer reads.
 */

interface Capture { screenshots: boolean; screenRecording: boolean; screenRecordingSeconds: number; videoMessage?: boolean; videoMessageSeconds?: number }
interface Conversation { id: string; capture: Capture }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a conversation says what its composer may capture, over HTTP and MCP`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL,
    timeout: 120_000,
  }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { capability, mcp, database, person } = await accountsServer(t, {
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
    const mcpOk = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await mcp("tools/call", { name: toolName(id), arguments: input }, actor);
      assert.equal(answer.status, 200, `MCP ${id}: ${JSON.stringify(answer.body)}`);
      assert.ok(!answer.body.result?.isError, `MCP ${id} error: ${JSON.stringify(answer.body)}`);
      return JSON.parse(answer.body.result.content[0].text) as T;
    };
    const change = async (key: string, value: unknown) => {
      const listed = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" });
      await ok("admin.setting.change", { key, value, expectedVersion: listed.find((entry) => entry.key === key)?.own?.version ?? 0 });
    };

    const space = await ok<Conversation>("chat.conversation.create", { kind: "space", name: "Launch", people: ["bob"] });
    assert.deepEqual(space.capture, { screenshots: true, screenRecording: true, screenRecordingSeconds: 180, videoMessage: true, videoMessageSeconds: 180 }, "both are offered, with Google Chat's three minutes");
    assert.deepEqual((await mcpOk<Conversation>("chat.conversation.get", { conversation: space.id }, bob)).capture, space.capture, "a member reads the same over MCP");

    // The organization takes screen recordings away and shortens them; screenshots stay.
    await change("chat.screenRecording.enabled", false);
    await change("chat.screenRecording.maxSeconds", 60);
    const narrowed = { screenshots: true, screenRecording: false, screenRecordingSeconds: 60, videoMessage: true, videoMessageSeconds: 180 };
    assert.deepEqual((await ok<Conversation>("chat.conversation.get", { conversation: space.id }, bob)).capture, narrowed);
    assert.deepEqual((await mcpOk<Conversation>("chat.conversation.get", { conversation: space.id })).capture, narrowed);

    // The length keeps to 10 seconds and to the 30 minutes of Google Vids' recorder.
    for (const value of [9, 1801]) {
      const listed = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" });
      const refused = await capability("admin.setting.change", { key: "chat.screenRecording.maxSeconds", value, expectedVersion: listed.find((entry) => entry.key === "chat.screenRecording.maxSeconds")?.own?.version ?? 0 }, ada);
      assert.notEqual(refused.status, 200, `${value} seconds is outside what an administrator may set`);
    }
    await change("chat.screenRecording.maxSeconds", 1800);
    await change("chat.screenRecording.enabled", true);
    await change("chat.screenshots.enabled", false);
    assert.deepEqual((await ok<Conversation>("chat.conversation.get", { conversation: space.id })).capture, { screenshots: false, screenRecording: true, screenRecordingSeconds: 1800, videoMessage: true, videoMessageSeconds: 180 });

    // Only an administrator changes them.
    const byMember = await capability("admin.setting.change", { key: "chat.screenshots.enabled", value: true, expectedVersion: 1 }, bob);
    assert.notEqual(byMember.status, 200, "a member does not change the organization's settings");
  });
}
