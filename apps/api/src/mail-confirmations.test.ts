import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * A send an app asks to make is confirmed as what it sends, not as the ids its input names (AGP-031), through HTTP
 * and MCP on both databases. mail.draft.send names a mailbox and a draft: the request shows the draft's recipients
 * and files as the draft holds them, and the approval holds for those. A draft written again with an outside
 * recipient is another act, which asks again; approved, it is sent once. The mail server is the JMAP stand-in.
 */

const SECRET = "mail-confirmations-api-test-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));
const ALICE = "alice@openworkspace.test", BOB = "bob@openworkspace.test", OUTSIDE = "chen@customer.example";

async function launch(context: TestContext) {
  const child = spawn(process.execPath, [standIn], { env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` }, stdio: ["ignore", "pipe", "inherit"] });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

interface Refusal { code: string; message: string; detail?: { resolution?: string; request?: { id: string; state: string } } }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: an app's send of a draft is confirmed as the draft's recipients, and asks again when they change`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const url = await launch(t);
    const made = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,admin,authorization,notifications,mail",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const { capability, mcp, person, app } = made;
    const hedy = await person("hedy", "owner");
    const ada = await person("ada", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    await ok("admin.setting.change", { key: "mail.stalwart.mode", value: "test", expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.stalwart.url", value: url, expectedVersion: 0 }, hedy);
    await ok("admin.setting.change", { key: "mail.stalwart.secret", value: SECRET, expectedVersion: 0 }, hedy);
    await ok("mail.admin.binding.set", { user: "ada", address: ALICE, bound: true }, hedy);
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
      const asked = async (input: object) => {
        const answer = await call("mail.draft.send", input);
        assert.equal(answer.ok, false, JSON.stringify(answer.value));
        const refusal = answer.value as Refusal;
        assert.deepEqual([refusal.code, refusal.detail?.resolution, refusal.detail?.request?.state], ["forbidden", "approve_yourself", "waiting"], JSON.stringify(refusal));
        return refusal.detail!.request!.id;
      };

      await t.test(`${channel}: the confirmation shows what the draft holds, and binds it`, async () => {
        // The app writes a draft, which needs no asking, and asks to send it.
        const first = (await call("mail.draft.save", { mailbox: ALICE, to: [BOB], subject: `Quote ${channel}`, text: "The price is 1200." })).value.draft.id as string;
        const request = await asked({ mailbox: ALICE, draft: first, send: `confirm-${channel}-1` });
        const shown = await ok<WorkspaceRequest>("workspace.request.get", { id: request }, ada);
        assert.deepEqual([shown.capability, shown.shown?.recipients], ["mail.draft.send", [BOB]], "the draft's recipients, which the input does not name");

        // The app writes the draft again with a customer on it: the draft it was asked about is gone, and the new
        // one is another act, asked about with its recipients.
        const second = (await call("mail.draft.save", { mailbox: ALICE, draft: first, to: [BOB, OUTSIDE], subject: `Quote ${channel}`, text: "The price is 1200." })).value.draft.id as string;
        const gone = await call("mail.draft.send", { mailbox: ALICE, draft: first, send: `confirm-${channel}-1` });
        assert.equal(gone.ok, false, "nothing is sent of a draft that is not there");
        const again = await asked({ mailbox: ALICE, draft: second, send: `confirm-${channel}-2` });
        assert.notEqual(again, request);
        assert.deepEqual((await ok<WorkspaceRequest>("workspace.request.get", { id: again }, ada)).shown?.recipients, [BOB, OUTSIDE]);

        // Approved as it is, it is sent once, to exactly those.
        await ok("workspace.request.decide", { id: again, decision: "approve" }, ada);
        const sent = await call("mail.draft.send", { mailbox: ALICE, draft: second, send: `confirm-${channel}-2` });
        assert.equal(sent.ok, true, JSON.stringify(sent.value));
        assert.deepEqual((sent.value.recipients as { address: string }[]).map((entry) => entry.address).sort(), [BOB, OUTSIDE].sort());
        const used = await ok<WorkspaceRequest>("workspace.request.get", { id: again }, ada);
        assert.ok(used.usedAt, "its act ran");
      });
    }
  });
}
