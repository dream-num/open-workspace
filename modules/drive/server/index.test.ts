import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { routes } from "@open-workspace/core/api";
import { selectCapabilityActs } from "@open-workspace/core/capability";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor, createRegistry, type ExecutionRecord } from "@open-workspace/server-core/capabilities";
import { readConfig } from "@open-workspace/server-core/config";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { CONFIGURATION, type ConfigurationService } from "@open-workspace/server-core/config/service";
import { callerOf, DOCUMENTS } from "@open-workspace/server-core/documents";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { BLOB_STORAGE, type BlobStores } from "@open-workspace/server-core/storage";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { localIdentity } from "@open-workspace/server-core/identity";
import { createContext } from "@open-workspace/server-core/module";
import { files } from "./index.ts";
import { memoryFiles, type MemoryOptions } from "./memory.ts";
import { FILES_REPOSITORY } from "./repository.ts";

/*
 * Drive as a module with another store bound in place of the database's: the contract holds, and what the
 * store cannot do is not offered (AT-32). Calls for different people at once keep apart (AT-31).
 */

async function drive(context: TestContext, options: MemoryOptions = {}, records: ExecutionRecord[] = [], settings?: ConfigurationService, storage: BlobStores = memoryBlobStores()) {
  const data = mkdtempSync(join(tmpdir(), "workspace-drive-"));
  const app = fastify();
  const configuration = settings ?? await memoryConfiguration(files.manifest.configuration);
  const host = await startModules([files], new Bindings().bind(FILES_REPOSITORY, memoryFiles(options)).bind(CONFIGURATION, configuration).bind(BLOB_STORAGE, storage),
    createContext(readConfig({ WORKSPACE_DATA: data }), app, () => localIdentity(async () => ({ id: "default", name: "Test", role: "owner" }))));
  context.after(async () => {
    await host.close();
    await app.close();
    rmSync(data, { recursive: true, force: true });
  });
  const registry = createRegistry({ checkOutputs: true, onExecuted: (record) => records.push(record) });
  registry.register(host.started.flatMap(({ running }) => running.capabilities ?? []));
  return Object.assign(registry, { app, repository: host.find(FILES_REPOSITORY)!, documents: host.find(DOCUMENTS)! });
}
const as = (id: string, workspace = "default", channel: "mcp" | "http" = "mcp") =>
  contextFor({ user: { id, name: id }, kind: "person", scopes: ["read", "write"], workspace: { id: workspace, name: workspace, role: "member" } }, channel);
const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof WorkspaceError) return { code: error.code, message: error.message }; throw error; }
  assert.fail("it was not refused");
};

test("with another store bound, Drive keeps its contract", async (context) => {
  const registry = await drive(context);
  const made = await registry.execute("drive.folder.create", { name: "Plans" }, as("ada")) as { id: string };
  assert.deepEqual(await registry.execute("drive.file.update", { id: made.id, starred: true }, as("ada")), { ...made, starred: true });
  assert.deepEqual((made as { owner?: unknown; role?: string }).owner, { id: "ada", me: true });
  assert.deepEqual((await registry.execute("drive.file.list", {}, as("ada")) as { id: string }[]).map((file) => file.id), [made.id]);
  assert.deepEqual(await registry.execute("drive.file.list", {}, as("grace")), []);
  assert.equal((await refusal(registry.execute("drive.file.read", { id: "nothing" }, as("ada")))).code, "not_found");
});

test("file metadata is current, scoped to its reader and excludes content and trashed ancestors", async context => {
  const { documents, repository, execute } = await drive(context);
  const ada = callerOf(as("ada"));
  const folder = await execute("drive.folder.create", { name: "Projects" }, as("ada")) as { id: string };
  const id = "weekly-report";
  await documents.create(ada, { id, kind: "sheet", name: "Report", parentId: folder.id }, { snapshot: { private: true }, preview: "Private text" });
  assert.deepEqual(await documents.metadata!(ada, id), { id, name: "Report", kind: "sheet", mine: true });
  assert.equal(await documents.metadata!(callerOf(as("grace")), id), undefined);
  assert.equal(await documents.metadata!(callerOf(as("ada", "other")), id), undefined);
  await execute("drive.file.update", { id, starred: true }, as("ada"));
  assert.equal((await documents.metadata!(ada, id))?.starred, true);
  await execute("drive.file.trash", { id: folder.id }, as("ada"));
  assert.equal(await documents.metadata!(ada, id), undefined);
  await execute("drive.file.restore", { id: folder.id }, as("ada"));
  await repository.setOwner("default", id, "grace");
  const transferred = await documents.metadata!(callerOf(as("grace")), id);
  assert.deepEqual(transferred, { id, name: "Report", kind: "sheet", mine: true });
});

test("moving a file to a folder and creating a shared drive select additional acts", async (context) => {
  const catalog = (await drive(context)).definitions();
  const selected = (id: string, input: Record<string, unknown>) =>
    selectCapabilityActs(catalog.find(entry => entry.id === id)?.acts, input).map(({ act, resource }) => [act, resource]);
  const update = "drive.file.update", create = "drive.folder.create";
  assert.deepEqual(selected(update, { id: "file", name: "Plans" }), [["edit", "drive.file"]]);
  // A move declares sharing as well: Drive narrows it away where the move adds nobody to who sees the file (issue #481).
  assert.deepEqual(selected(update, { id: "file", folder: null }), [["edit", "drive.file"], ["move", "drive.file"], ["share", "drive.file"]]);
  assert.deepEqual(selected(update, { id: "file", folder: "plans" }), [["edit", "drive.file"], ["move", "drive.file"], ["share", "drive.file"]]);
  assert.deepEqual(selected(create, { name: "Plans", project: false }), [["create", "drive.folder"]]);
  assert.deepEqual(selected(create, { name: "Plans", project: true }), [["create", "drive.folder"], ["create", "drive.drive"]]);
});

test("projects get a first manager through browser import, HTTP creation, and the folder capability", async (context) => {
  const { app, repository, execute } = await drive(context);
  const imported = await app.inject({
    method: "POST", url: routes.catalogImport, payload: {
      files: [{ id: "existing-project", kind: "project", name: "Imported", parentId: null, createdAt: 1, modifiedAt: 1 }],
    },
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const created = await app.inject({
    method: "POST", url: routes.files, payload: { kind: "project", name: "From the page", parentId: null },
  });
  assert.equal(created.statusCode, 201, created.body);
  const program = await execute("drive.folder.create", { name: "From a program", project: true }, as("ada")) as { id: string };
  const copy = await execute("drive.file.copy", { id: program.id }, as("ada")) as { id: string };
  const drives = await repository.teamDrives("default", "local-user");
  assert.equal(drives.find(({ id }) => id === "existing-project")?.role, "manager");
  assert.equal(drives.find(({ id }) => id === created.json().id)?.role, "manager");
  for (const { id } of [program, copy]) {
    assert.deepEqual((await repository.teamDriveMembers("default", id)).map(({ userId, role }) => ({ userId, role })),
      [{ userId: "ada", role: "manager" }]);
  }
});

test("a store that only reads offers reading and not changing, and says why", async (context) => {
  const registry = await drive(context, { readOnly: true });
  const catalog = await registry.catalog(as("ada"));
  const state = (id: string) => catalog.find((entry) => entry.id === id)?.availability;
  assert.deepEqual(state("drive.file.list"), { state: "ready" });
  assert.deepEqual(state("drive.file.read"), { state: "ready" });
  for (const id of ["drive.folder.create", "drive.file.update", "drive.file.trash", "drive.file.restore", "drive.file.copy"]) {
    assert.deepEqual(state(id), { state: "unsupported", reason: "The store this workspace keeps its files in only reads." }, id);
  }
  assert.deepEqual(await refusal(registry.execute("drive.folder.create", { name: "Plans" }, as("ada"))),
    { code: "unsupported", message: "The store this workspace keeps its files in only reads." });
  assert.deepEqual(await registry.execute("drive.file.list", {}, as("ada")), []);
});

test("calls for different people at the same time keep apart, and each record names its own person", async (context) => {
  const records: ExecutionRecord[] = [];
  // Every call to the store waits a moment, so that the calls run through each other.
  const registry = await drive(context, { pause: () => wait(Math.random() * 3) }, records);
  const people = ["ada", "grace"];
  const askedBy = new Map<string, string>();
  await Promise.all(Array.from({ length: 40 }, (_, index) => {
    const person = people[index % 2];
    const call = as(person);
    askedBy.set(call.requestId, person);
    return registry.execute("drive.folder.create", { name: `${person} ${index}` }, call);
  }));
  for (const person of people) {
    const names = (await registry.execute("drive.file.list", {}, as(person)) as { name: string }[]).map((file) => file.name);
    assert.equal(names.length, 20);
    assert.ok(names.every((name) => name.startsWith(`${person} `)), `${person} sees only their own: ${names.join(", ")}`);
  }
  const made = records.filter((record) => record.capability === "drive.folder.create");
  assert.equal(made.length, 40);
  assert.ok(made.every((record) => record.outcome === "done" && record.actor.id === askedBy.get(record.requestId)));
});

test("an upload larger than the workspace takes is refused, whether its size is announced or not", async (context) => {
  const settings = await memoryConfiguration(files.manifest.configuration, { WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: "4" });
  await settings.change("files.maxUploadMegabytes", "organization", { organization: "default" }, { value: 1, expectedVersion: 0, actor: "admin" });
  const { app } = await drive(context, {}, [], settings);
  const made = await app.inject({ method: "POST", url: "/workspace-api/files", payload: { name: "big.bin", kind: "upload", parentId: null, mediaType: "application/octet-stream" } });
  assert.equal(made.statusCode, 201);
  const { id } = made.json() as { id: string };
  const twoMegabytes = Buffer.alloc(2 * 1024 * 1024, 1);
  const announced = await app.inject({ method: "PUT", url: `/workspace-api/files/${id}/bytes`, headers: { "content-type": "application/octet-stream" }, payload: twoMegabytes });
  assert.deepEqual([announced.statusCode, announced.json().message], [413, "The file is larger than 1 MB, the largest this workspace takes."]);
  const streamed = await app.inject({ method: "PUT", url: `/workspace-api/files/${id}/bytes`, headers: { "content-type": "application/octet-stream" }, payload: Readable.from([twoMegabytes]) });
  assert.equal(streamed.statusCode, 413);
  const small = await app.inject({ method: "PUT", url: `/workspace-api/files/${id}/bytes`, headers: { "content-type": "application/octet-stream" }, payload: Buffer.alloc(1000, 1) });
  assert.equal(small.statusCode, 200, small.body);
  assert.equal((small.json() as { size: number }).size, 1000);
});

test("copying a file replaced during byte transfer keeps the new source and discards the stale copy", async (context) => {
  const storage = memoryBlobStores();
  const area = storage.area("blobs");
  let signalCopy!: () => void;
  let resume!: () => void;
  const copied = new Promise<void>((resolve) => { signalCopy = resolve; });
  const proceed = new Promise<void>((resolve) => { resume = resolve; });
  const hooked = { ...area, async copy(source: string, destination: string) {
    const object = await area.copy(source, destination);
    signalCopy();
    await proceed;
    return object;
  } };
  const { app, execute, repository } = await drive(context, {}, [], undefined, { ...storage, area: () => hooked });
  const made = await app.inject({ method: "POST", url: routes.files, payload: { kind: "upload", name: "Notes", parentId: null } });
  const { id } = made.json() as { id: string };
  const send = (text: string) => app.inject({ method: "PUT", url: routes.fileBytes(id), headers: { "content-type": "application/octet-stream" }, payload: text });
  assert.equal((await send("first")).statusCode, 200);
  const copy = refusal(execute("drive.file.copy", { id }, as("local-user")));
  await copied;
  try { assert.equal((await send("second version")).statusCode, 200); } finally { resume(); }
  assert.equal((await copy).code, "conflict");
  const current = await repository.content("default", id);
  assert.ok(current?.blob);
  const keys: string[] = [];
  for await (const object of area.list()) keys.push(object.key);
  assert.deepEqual(keys, [current.blob]);
  assert.equal((await app.inject({ url: routes.fileContent(id) })).body, "second version");
});
