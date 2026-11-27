import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthorizationDetail } from "@open-workspace/core/grant";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Moving a file into a folder shared with people the file is not shared with shares it with them (issue #481): the
 * move asks for the share act as drive.access.grant does, an app whose grant holds no share item is refused it, and a
 * rule that asks first shows whom the folder adds and asks again when the folder gains people before the move. A move
 * that adds nobody needs no share item. Through HTTP and MCP,
 * on both databases.
 */

const detail = (actions: string[]): AuthorizationDetail => ({ type: "open_workspace_grant", actions, resource: { kind: "drive.file" } });
interface Refusal { code: string; message: string; detail?: { resolution?: string; request?: { id: string; state: string } } }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a move that widens who sees a file is sharing it`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    const { capability, mcp, person, app } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,models,copilot,notifications", WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    await person("grace", "member");
    await person("hedy", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const parentOf = async (id: string) => (await ok<{ id: string; parentId: string | null }[]>("drive.file.list", {})).find((file) => file.id === id)?.parentId;
    // An app that may edit and move Ada's files, and one given everything its scopes allow, sharing as well.
    const mover = await app("Ada's filing app", ada, { items: [detail(["reach", "read", "edit", "move"])] });
    const sharer = await app("Ada's sharing app", ada);

    for (const channel of ["http", "mcp"] as const) {
      const move = async (headers: Headers, input: object): Promise<{ ok: boolean; value: any }> => {
        if (channel === "http") {
          const answer = await capability("drive.file.update", input, headers);
          return { ok: answer.status === 200, value: answer.body };
        }
        const result = (await mcp("tools/call", { name: "drive_file_update", arguments: input }, headers)).body.result;
        return result.isError ? { ok: false, value: result.structuredContent } : { ok: true, value: JSON.parse(result.content[0].text) };
      };
      await t.test(`${channel}: drive.file.update into a shared folder`, async () => {
        const team = await ok<{ id: string; name: string }>("drive.folder.create", { name: `Team ${channel}` });
        await ok("drive.access.grant", { id: team.id, subject: { kind: "user", id: "grace" }, role: "viewer" });
        const mine = await ok<{ id: string; name: string }>("drive.folder.create", { name: `Mine ${channel}` });
        const plan = await ok<{ id: string }>("drive.folder.create", { name: `Plan ${channel}` });

        // Into a folder nobody else sees, a move is a move.
        assert.equal((await move(mover.headers, { id: plan.id, folder: mine.id })).ok, true);
        // Into one Grace sees, it shares the file with her, which the filing app was not given.
        const refused = await move(mover.headers, { id: plan.id, folder: team.id });
        assert.equal(refused.ok, false, JSON.stringify(refused.value));
        assert.deepEqual([(refused.value as Refusal).code, (refused.value as Refusal).detail?.resolution], ["forbidden", "approve_yourself"]);
        assert.match((refused.value as Refusal).message, /share/);
        assert.equal(await parentOf(plan.id), mine.id, "the file stayed where it was");
        // The sharing app may.
        assert.equal((await move(sharer.headers, { id: plan.id, folder: team.id })).ok, true);
        assert.equal(await parentOf(plan.id), team.id);
        assert.equal((await move(sharer.headers, { id: plan.id, folder: mine.id })).ok, true);
      });
    }

    await t.test("a rule that asks first shows whom the folder adds", async () => {
      const rule = (await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === "copilot.agentWriteActions");
      assert.ok(rule, "copilot.agentWriteActions is a setting of this server");
      await ok("admin.setting.change", { key: "copilot.agentWriteActions", value: "ask", expectedVersion: rule.own?.version ?? 0 });
      const team = await ok<{ id: string; name: string }>("drive.folder.create", { name: "Team asked" });
      await ok("drive.access.grant", { id: team.id, subject: { kind: "user", id: "grace" }, role: "viewer" });
      const mine = await ok<{ id: string; name: string }>("drive.folder.create", { name: "Mine asked" });
      const plan = await ok<{ id: string }>("drive.folder.create", { name: "Plan asked", folder: mine.id });
      const asked = async (input: object) => {
        const answer = await capability("drive.file.update", input, sharer.headers);
        assert.equal(answer.status, 403, JSON.stringify(answer.body));
        const refusal = answer.body as Refusal;
        assert.deepEqual([refusal.detail?.resolution, refusal.detail?.request?.state], ["approve_yourself", "waiting"], JSON.stringify(refusal));
        return ok<WorkspaceRequest>("workspace.request.get", { id: refusal.detail!.request!.id });
      };
      const sharing = await asked({ id: plan.id, folder: team.id });
      assert.equal(sharing.shown?.audience, `${team.name} (${team.id}), which adds user grace`);
      await ok("workspace.request.decide", { id: sharing.id, decision: "approve" });
      // The folder is shared with Hedy before the app moves the file: approved for Grace, the move asks again (issue #479).
      await ok("drive.access.grant", { id: team.id, subject: { kind: "user", id: "hedy" }, role: "viewer" });
      const wider = await asked({ id: plan.id, folder: team.id });
      assert.notEqual(wider.id, sharing.id);
      assert.equal(wider.shown?.audience, `${team.name} (${team.id}), which adds user grace, user hedy`);
      assert.equal(await parentOf(plan.id), mine.id, "nothing moved");
      await ok("workspace.request.decide", { id: wider.id, decision: "approve" });
      assert.equal((await capability("drive.file.update", { id: plan.id, folder: team.id }, sharer.headers)).status, 200);
      assert.equal(await parentOf(plan.id), team.id);
      // Back into a folder of Ada's own, the move adds nobody, and says so.
      assert.equal((await asked({ id: plan.id, folder: mine.id })).shown?.audience, `${mine.name} (${mine.id})`);
    });
  });
}
