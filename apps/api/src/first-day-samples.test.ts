import assert from "node:assert/strict";
import { test } from "node:test";
import { routes } from "@open-workspace/core/api";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { FILES_REPOSITORY, type FilesRepository } from "@open-workspace/drive-server/repository";
import { CAPABILITIES, type CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Token } from "@open-workspace/server-core/module";
import { installed } from "./server.ts";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, type Headers } from "./testing.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: personal first-day samples survive a retry and isolate the setup list (SET-023, SUT-10)`, {
    skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires the PostgreSQL test service" : false,
  }, async t => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    let interrupt = false;
    let registry!: CapabilityRegistry;
    // Interrupt the actual Drive transaction after the guide is stored, while publishing the sheet.
    const gated = (store: FilesRepository): FilesRepository => ({
      ...store,
      atomically: work => store.atomically(inside => work(gated(inside))),
      checklistTransaction: work => store.checklistTransaction!(inside => work(gated(inside))),
      async put(workspace, owner, file) {
        if (interrupt && file.kind === "sheet") throw new WorkspaceError("precondition_failed", "Sample sheet publication interrupted by the test.");
        return store.put(workspace, owner, file);
      },
    });
    const modules = installed.map(module => module.manifest.id !== "files" ? module : {
      ...module, manifest: { ...module.manifest, requires: [...module.manifest.requires ?? [], CAPABILITIES] },
      start(host: Parameters<typeof module.start>[0], services: Parameters<typeof module.start>[1]) {
        registry = services.get(CAPABILITIES);
        const store = gated(services.get(FILES_REPOSITORY));
        return module.start(host, { ...services, get<T>(token: Token<T>): T {
          return token.key === FILES_REPOSITORY.key ? store as T : services.get(token);
        } });
      },
    });
    const server = await accountsServer(t, {
      WORKSPACE_MODULES: "admin,organization,authorization,files,drive,office",
      WORKSPACE_WORKER: "embedded", ...(pg && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() }),
    }, modules);
    const owner = await server.person("ada", "owner", "default", 600_000);
    const member = await server.person("grace", "member");
    const ok = async (id: string, input: object, who: Headers = owner) => {
      const answer = await server.capability(id, input, who);
      assert.equal(answer.status, 200, JSON.stringify(answer.body));
      return answer.body;
    };
    const tools = async (who: Headers) => {
      const names: string[] = [];
      let cursor: string | undefined;
      do {
        const page = (await server.mcp("tools/list", cursor ? { cursor } : {}, who)).body.result;
        names.push(...page.tools.map((tool: { name: string }) => tool.name));
        cursor = page.nextCursor;
      } while (cursor);
      return names;
    };
    const defaultTools = await tools(owner);
    assert.ok(defaultTools.includes("drive_samples_get"));
    assert.ok(!defaultTools.includes("drive_samples_ensure"));
    const closed = await server.mcp("tools/call", { name: "drive_samples_ensure", arguments: {} }, owner);
    assert.ok(closed.body.result?.isError || closed.body.error);
    const flow: ExecutionContext = { actor: { id: "ada", name: "ada", kind: "person" }, workspace: "default", role: "owner", scopes: ["read", "write"], channel: "automation", requestId: "sample-flow-check" };
    assert.deepEqual(await registry.execute("drive.samples.get", {}, flow), { state: "new" });
    assert.equal((await registry.check("drive.samples.ensure", {}, flow)).refusal?.code, "unsupported");
    assert.deepEqual(await ok("drive.samples.get", {}), { state: "new" });
    assert.equal((await server.capability("drive.samples.ensure", {}, member)).status, 403);
    assert.equal((await server.capability("drive.samples.ensure", { user: "ada" }, member)).status, 400);
    const ordinary = await ok("office.document.create", { kind: "doc", name: "Getting started (sample)" });
    interrupt = true;
    const interrupted = await server.capability("drive.samples.ensure", {}, owner);
    assert.equal(interrupted.body.code, "precondition_failed", JSON.stringify(interrupted.body));
    assert.deepEqual(await ok("drive.samples.get", {}), { state: "new" });
    assert.deepEqual((await ok("drive.file.list", {})).map((file: { id: string }) => file.id), [ordinary.id]);
    interrupt = false;
    const [first, again] = await Promise.all([ok("drive.samples.ensure", {}), ok("drive.samples.ensure", {})]);
    assert.deepEqual(again, first);
    assert.equal(first.state, "active");
    assert.ok(first.guide && first.checklist && first.guide !== ordinary.id);
    assert.match(await ok("office.doc.read", { id: first.guide }), /Your files are in My Drive/);
    const steps = (await ok("admin.setup.get", {})).steps as { id: string; title: string; state: string }[];
    const pending = steps.filter(step => step.state === "later" || step.state === "todo");
    const sheet = await ok("office.sheet.read", { id: first.checklist });
    assert.deepEqual(sheet.values.map(([title]: string[]) => title), ["Setup step", ...pending.map(step => step.title)]);
    const marked = (files: { id: string; firstDaySample?: true }[]) => files.filter(file => file.firstDaySample).map(file => file.id).sort();
    assert.deepEqual(marked(await ok("drive.file.list", {})), [first.guide, first.checklist].sort());
    assert.equal((await ok("drive.file.list", {})).find((file: { id: string }) => file.id === ordinary.id).firstDaySample, undefined);
    await ok("drive.file.update", { id: first.guide, name: "My onboarding notes" });
    assert.deepEqual(await ok("drive.samples.get", {}), first);
    assert.deepEqual(await ok("drive.samples.ensure", {}), first);
    const renamed = await server.mcp("tools/call", { name: "drive_file_search", arguments: { query: "My onboarding notes" } }, owner);
    assert.deepEqual(marked(JSON.parse(renamed.body.result.content[0].text).files), [first.guide]);
    const theirSet = await server.mcp("tools/call", { name: "drive_samples_get", arguments: {} }, member);
    assert.deepEqual(JSON.parse(theirSet.body.result.content[0].text), { state: "new" });
    assert.notEqual((await server.capability("office.doc.read", { id: first.guide }, member)).status, 200);
    await server.organization("other", "Other organization");
    await server.person("ada", "owner", "other");
    assert.equal((await server.call("PUT", routes.sessionWorkspace, { workspace: "other" }, owner)).status, 200);
    assert.deepEqual(await ok("drive.samples.get", {}), { state: "new" });
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 });
    assert.ok((await tools(owner)).includes("drive_samples_ensure"));
    const prepared = await server.mcp("tools/call", { name: "drive_samples_ensure", arguments: {} }, owner);
    assert.ok(!prepared.body.result?.isError, JSON.stringify(prepared.body));
    const separate = JSON.parse(prepared.body.result.content[0].text);
    assert.equal(separate.state, "active");
    assert.notEqual(separate.guide, first.guide);
    assert.notEqual(separate.checklist, first.checklist);
    assert.equal((await server.call("PUT", routes.sessionWorkspace, { workspace: "default" }, owner)).status, 200);
    assert.deepEqual(await ok("drive.samples.get", {}), first);
    await ok("drive.file.trash", { id: first.guide });
    assert.deepEqual(await ok("drive.samples.ensure", {}), { state: "active", checklist: first.checklist });
    await ok("drive.admin.file.transfer", { id: first.checklist, to: "grace" });
    assert.deepEqual(marked(await ok("drive.file.list", {})), []);
    assert.deepEqual(marked(await ok("drive.file.list", {}, member)), []);
    // The previous owner retains editing access after a transfer, but no longer owns this sample.
    assert.ok((await ok("office.sheet.read", { id: first.checklist })).values.length);
    assert.deepEqual(await ok("drive.samples.get", {}), { state: "active" });
    assert.deepEqual(await ok("drive.samples.ensure", {}), { state: "active" });
    assert.equal((await ok("drive.file.list", {})).filter((file: { id: string }) => file.id === ordinary.id).length, 1);
  });
}
