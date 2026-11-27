import assert from "node:assert/strict";
import { test } from "node:test";
import type { AuthorizationDetail } from "@open-workspace/core/grant";
import type { WorkspaceRequest } from "@open-workspace/core/request";
import { teamDriveOperations } from "@open-workspace/core/team-drives";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { FILES_REPOSITORY, type FilesRepository } from "@open-workspace/drive-server/repository";
import { Bindings } from "@open-workspace/server-core/host";
import { installed } from "./server.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * Moving a file into a folder that gives others the file, or more of it, shares it with them (issue #481): the move
 * asks for the share act as drive.access.grant does, an app whose grant holds no share item is refused it, and a rule
 * that asks first shows whom the folder gives it to, by name, and asks again when that changes before the move. A
 * move that gives nobody anything needs no share item. What the move gives is held inside its file transaction: a
 * folder that gains people after the decision and before the move stops it. Through HTTP and MCP, on both databases.
 */

const detail = (actions: string[]): AuthorizationDetail => ({ type: "open_workspace_grant", actions, resource: { kind: "drive.file" } });
interface Refusal { code: string; message: string; detail?: { resolution?: string; request?: { id: string; state: string } } }

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: a move that gives others a file is sharing it`, { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL }, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    // What lands after the pipeline's last check and before the move's file transaction.
    let beforeFileTransaction: (() => Promise<unknown>) | undefined;
    const available = installed.map((module) => module.manifest.id !== "files" ? module : {
      ...module,
      start(server, services) {
        const repository = services.get(FILES_REPOSITORY);
        const hooked: FilesRepository = {
          ...repository,
          async atomically(change) {
            const before = beforeFileTransaction;
            beforeFileTransaction = undefined;
            await before?.();
            return repository.atomically(change);
          },
        };
        const bound = new Bindings().bind(FILES_REPOSITORY, hooked);
        return module.start(server, { ...services, get: (token) => bound.get(token) ?? services.get(token) });
      },
    } satisfies typeof module);
    const { capability, mcp, person, app } = await accountsServer(t, {
      WORKSPACE_MODULES: "organization,authorization,admin,files,drive,models,copilot,notifications", WORKSPACE_TESTING: "1",
      ...(pg ? { WORKSPACE_DATABASE: engine, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    }, available).finally(() => { if (pg) t.after(() => pg.stop()); });
    const ada = await person("ada", "owner");
    const bob = await person("bob", "member");
    await person("grace", "member");
    await person("hedy", "member");
    const ok = async <T = Record<string, unknown>>(id: string, input: object, actor: Headers = ada) => {
      const answer = await capability(id, input, actor);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };
    const folder = (name: string, actor: Headers = ada, inside?: string) => ok<{ id: string; name: string }>("drive.folder.create", { name, ...(inside ? { folder: inside } : {}) }, actor);
    const share = (id: string, user: string, role = "viewer") => ok("drive.access.grant", { id, subject: { kind: "user", id: user }, role });
    const parentOf = async (id: string, actor: Headers = ada) => (await ok<{ id: string; parentId: string | null }[]>("drive.file.list", {}, actor)).find((file) => file.id === id)?.parentId;
    const viaChannel = (channel: "http" | "mcp") => async (headers: Headers, input: object): Promise<{ ok: boolean; value: any }> => {
      if (channel === "http") {
        const answer = await capability("drive.file.update", input, headers);
        return { ok: answer.status === 200, value: answer.body };
      }
      const result = (await mcp("tools/call", { name: "drive_file_update", arguments: input }, headers)).body.result;
      return result.isError ? { ok: false, value: result.structuredContent } : { ok: true, value: JSON.parse(result.content[0].text) };
    };
    const refusedShare = (answer: { ok: boolean; value: any }) => {
      assert.equal(answer.ok, false, JSON.stringify(answer.value));
      const refusal = answer.value as Refusal;
      assert.deepEqual([refusal.code, refusal.detail?.resolution], ["forbidden", "approve_yourself"], JSON.stringify(refusal));
      assert.match(refusal.message, /share/);
    };
    // Ada's apps: one may edit and move her files, the other was given everything its scopes allow, sharing as well.
    const mover = await app("Ada's filing app", ada, { items: [detail(["reach", "read", "edit", "move"])] });
    const sharer = await app("Ada's sharing app", ada);

    for (const channel of ["http", "mcp"] as const) {
      const move = viaChannel(channel);
      await t.test(`${channel}: a move asks for share where it gives someone the file or more of it`, async () => {
        const team = await folder(`Team ${channel}`);
        await share(team.id, "grace", "editor");
        const mine = await folder(`Mine ${channel}`);
        const plan = await folder(`Plan ${channel}`);

        // Into a folder nobody else sees, a move is a move.
        assert.equal((await move(mover.headers, { id: plan.id, folder: mine.id })).ok, true);
        // Into one Grace edits, it gives her the file, which the filing app was not given.
        refusedShare(await move(mover.headers, { id: plan.id, folder: team.id }));
        assert.equal(await parentOf(plan.id), mine.id, "the file stayed where it was");
        // Shared with her as a viewer already, the folder still raises her to editor: that is sharing too.
        await share(plan.id, "grace", "viewer");
        refusedShare(await move(mover.headers, { id: plan.id, folder: team.id }));
        // The sharing app may.
        assert.equal((await move(sharer.headers, { id: plan.id, folder: team.id })).ok, true);
        assert.equal(await parentOf(plan.id), team.id);
        // Back out, the file gives nobody anything: the filing app moves it.
        assert.equal((await move(mover.headers, { id: plan.id, folder: mine.id })).ok, true);
        // Decided as a move that gives nobody anything, it is held to that: a folder shared with Hedy after the
        // decision and before the move stops it, and the call made again asks for share.
        const quiet = await folder(`Quiet ${channel}`);
        beforeFileTransaction = () => share(quiet.id, "hedy");
        const stopped = await move(mover.headers, { id: plan.id, folder: quiet.id });
        assert.equal(stopped.ok, false, JSON.stringify(stopped.value));
        assert.equal((stopped.value as Refusal).code, "conflict", JSON.stringify(stopped.value));
        assert.equal(beforeFileTransaction, undefined, "the change landed before the move's transaction");
        assert.equal(await parentOf(plan.id), mine.id, "nothing moved");
        refusedShare(await move(mover.headers, { id: plan.id, folder: quiet.id }));
      });

      await t.test(`${channel}: a shared drive gives the file to its members, and taking it out to one's own files gives nobody anything`, async () => {
        const drive = await ok<{ id: string }>(teamDriveOperations.create.id, { name: `Operations ${channel}` });
        const report = await folder(`Report ${channel}`);
        // Ada alone is a member: into the drive, the file goes to nobody new.
        assert.equal((await move(mover.headers, { id: report.id, folder: drive.id })).ok, true);
        // Out of it, into her own files, she becomes its owner, which she does not share with herself.
        assert.equal((await move(mover.headers, { id: report.id, folder: null })).ok, true);
        // With Hedy a member, the drive gives her the file.
        await ok(teamDriveOperations.addMember.id, { id: drive.id, userId: "hedy", role: "viewer" });
        refusedShare(await move(mover.headers, { id: report.id, folder: drive.id }));
        assert.equal((await move(sharer.headers, { id: report.id, folder: drive.id })).ok, true);
      });

      await t.test(`${channel}: who may not list who has access where the file goes is asked for share, and told no names`, async () => {
        // Bob edits Ada's folder, which Grace sees too, but only its managers see who has access to it.
        const shelf = await folder(`Shelf ${channel}`);
        await share(shelf.id, "bob", "editor");
        await share(shelf.id, "grace");
        const setting = (await ok<{ settings: { key: string; version: number }[] }>("drive.access.get", { id: shelf.id })).settings.find((entry) => entry.key === "collaborators.view")!;
        await ok("drive.access.settings.update", { id: shelf.id, key: "collaborators.view", value: "manager", expectedVersion: setting.version });
        const bobs = await app(`Bob's filing app ${channel}`, bob, { items: [detail(["reach", "read", "edit", "move"])] });
        const note = await folder(`Note ${channel}`, bob);
        const refused = await move(bobs.headers, { id: note.id, folder: shelf.id });
        refusedShare(refused);
        assert.doesNotMatch(JSON.stringify(refused.value), /grace|ada/);
        assert.equal(await parentOf(note.id, bob), null);
      });
    }

    for (const channel of ["http", "mcp"] as const) {
      await t.test(`${channel}: a rule that asks first shows whom the folder gives the file to, and asks again when that changes`, async () => {
        const rule = (await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" })).find((entry) => entry.key === "copilot.agentWriteActions");
        assert.ok(rule, "copilot.agentWriteActions is a setting of this server");
        if (channel === "http") await ok("admin.setting.change", { key: "copilot.agentWriteActions", value: "ask", expectedVersion: rule.own?.version ?? 0 });
        const team = await folder(`Team asked ${channel}`);
        await share(team.id, "grace");
        const mine = await folder(`Mine asked ${channel}`);
        const plan = await folder(`Plan asked ${channel}`, ada, mine.id);
        const move = viaChannel(channel);
        const asked = async (input: object) => {
          const answer = await move(sharer.headers, input);
          assert.equal(answer.ok, false, JSON.stringify(answer.value));
          const refusal = answer.value as Refusal;
          assert.deepEqual([refusal.detail?.resolution, refusal.detail?.request?.state], ["approve_yourself", "waiting"], JSON.stringify(refusal));
          return ok<WorkspaceRequest>("workspace.request.get", { id: refusal.detail!.request!.id });
        };
        const sharing = await asked({ id: plan.id, folder: team.id });
        assert.equal(sharing.shown?.audience, `${team.name}, which gives the file to grace as viewer`);
        await ok("workspace.request.decide", { id: sharing.id, decision: "approve" });
        // The folder is shared with Hedy after the pipeline's last check and before the move's file transaction:
        // approved for Grace alone, the move is held to that there, and asks again (issue #479).
        beforeFileTransaction = () => share(team.id, "hedy");
        const late = await asked({ id: plan.id, folder: team.id });
        assert.equal(beforeFileTransaction, undefined, "the change landed before the move's transaction");
        assert.notEqual(late.id, sharing.id);
        assert.equal(late.shown?.audience, `${team.name}, which gives the file to grace as viewer, hedy as viewer`);
        assert.equal(await parentOf(plan.id), mine.id, "nothing moved");
        // Grace raised before the call: asked again where the call is decided.
        await share(team.id, "grace", "editor");
        const wider = await asked({ id: plan.id, folder: team.id });
        assert.notEqual(wider.id, sharing.id);
        assert.equal(wider.shown?.audience, `${team.name}, which gives the file to grace as editor, hedy as viewer`);
        assert.equal(await parentOf(plan.id), mine.id, "nothing moved");
        // Given again in another order, the same people at the same roles are what was approved.
        await ok("drive.access.revoke", { id: team.id, subject: { kind: "user", id: "hedy" } });
        await share(team.id, "hedy");
        await ok("workspace.request.decide", { id: wider.id, decision: "approve" });
        assert.equal((await move(sharer.headers, { id: plan.id, folder: team.id })).ok, true);
        assert.equal(await parentOf(plan.id), team.id);
        // Back into a folder of Ada's own, the move gives nobody anything, and says so.
        assert.equal((await asked({ id: plan.id, folder: mine.id })).shown?.audience, mine.name);
      });
    }
  });
}
