import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import fastify from "fastify";
import { DRIVE_SOURCES, type DriveProvider, type SourceActions, type SourceEntry } from "@open-workspace/drive-contracts";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import { readConfig } from "@open-workspace/server-core/config";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { callerOf, DOCUMENTS, type Documents } from "@open-workspace/server-core/documents";
import { Bindings, startModules } from "@open-workspace/server-core/host";
import { localIdentity } from "@open-workspace/server-core/identity";
import { createContext, type ServerModule } from "@open-workspace/server-core/module";
import { BLOB_STORAGE } from "@open-workspace/server-core/storage";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { files } from "./index.ts";
import { memoryFiles } from "./memory.ts";
import { FILES_REPOSITORY } from "./repository.ts";
import { driveSources } from "./sources.ts";

/*
 * Mounted files in Drive by itself (W11; CON-01, CON-02), with a source made up here in place of a connector and
 * without the authorization service, where Drive decides alone: the entry is its mounter's, it only reads, and what
 * the source answers is checked again before its bytes are handed on. With the authorization service and a real
 * connector, over HTTP and MCP on both databases, the same is in apps/api/src/nextcloud.test.ts.
 */

const everything: SourceActions = { read: true, export: true, write: true, rename: true, move: true, delete: true, share: true };
/** A source with one account per member, `<member>@shelf`, and files the test puts there. */
function shelf() {
  const filesAt = new Map<string, { id: string; text: string; allowed: SourceActions; owner: string }>();
  const calls: { call: string; path: string; as: string }[] = [];
  const entryOf = (path: string, as: ExecutionContext): SourceEntry => {
    const file = filesAt.get(path);
    if (!file || file.owner !== as.actor.id) throw new WorkspaceError("not_found", "The shelf has no such file.");
    return { ref: { id: file.id, path }, name: path.split("/").at(-1)!, container: false, mediaType: "text/plain", size: Buffer.byteLength(file.text), version: `v-${file.text.length}`, allowed: file.allowed };
  };
  const provider: DriveProvider = {
    id: "shelf", name: "the Shelf",
    supports: { read: true, write: false, conditionalWrite: false, locks: false, versions: false, shares: false, events: false, atomicMove: false },
    identity: async (as) => ({ account: `${as.actor.id}@shelf` }),
    async list(_folder, as) { return [...filesAt.keys()].filter((path) => filesAt.get(path)!.owner === as.actor.id).map((path) => entryOf(path, as)); },
    async stat(file, as) { calls.push({ call: "stat", path: file.path, as: as.actor.id }); return entryOf(file.path, as); },
    async open(file, as) {
      calls.push({ call: "open", path: file.path, as: as.actor.id });
      const entry = entryOf(file.path, as);
      return { entry, bytes: (async function* () { yield Buffer.from(filesAt.get(file.path)!.text); })() };
    },
  };
  return { provider, filesAt, calls };
}

async function drive(context: TestContext, provider: DriveProvider) {
  const data = mkdtempSync(join(tmpdir(), "workspace-drive-sources-"));
  const app = fastify();
  // A connector is a module that hands Drive its provider while it starts.
  const connector: ServerModule = { manifest: { id: "shelf", version: "0.0.1", platform: 1, requires: [DRIVE_SOURCES, DOCUMENTS] }, start(_context, services) { services.get(DRIVE_SOURCES).register(provider); documents = services.get(DOCUMENTS); return {}; } };
  let documents: Documents | undefined;
  const host = await startModules([connector, files], new Bindings().bind(FILES_REPOSITORY, memoryFiles()).bind(CONFIGURATION, await memoryConfiguration(files.manifest.configuration)).bind(BLOB_STORAGE, memoryBlobStores()),
    createContext(readConfig({ WORKSPACE_DATA: data }), app, () => localIdentity(async () => ({ id: "default", name: "Test", role: "owner" }))));
  context.after(async () => { await host.close(); await app.close(); rmSync(data, { recursive: true, force: true }); });
  const registry = createRegistry({ checkOutputs: true });
  registry.register(host.started.flatMap(({ running }) => running.capabilities ?? []));
  return { registry, documents: documents!, repository: host.find(FILES_REPOSITORY)! };
}
const as = (id: string) => contextFor({ user: { id, name: id }, kind: "person", scopes: ["read", "write"], workspace: { id: "default", name: "Test", role: "member" } }, "mcp");
const refusal = async (promise: Promise<unknown>) => {
  try { await promise; } catch (error) { if (error instanceof WorkspaceError) return error.code; if (error instanceof Error) return error.message; throw error; }
  assert.fail("it was not refused");
};
type Entry = { id: string; name: string; kind: string; role: string; mine?: boolean; source?: unknown; capabilities: Record<string, boolean> };

test("a mounted file is its mounter's alone, names its source, and opens from the source at each reading", async (context) => {
  const { provider, filesAt, calls } = shelf();
  const { registry } = await drive(context, provider);
  filesAt.set("Plans/Launch.txt", { id: "s-1", text: "Launch in May", allowed: everything, owner: "ada" });
  assert.deepEqual(await registry.execute("drive.source.list", {}, as("ada")), [{ provider: "shelf", name: "the Shelf", supports: provider.supports, connected: true, account: "ada@shelf" }]);
  assert.deepEqual((await registry.execute("drive.source.browse", { provider: "shelf" }, as("ada")) as { id: string; path: string }[]).map(({ id, path }) => [id, path]), [["s-1", "Plans/Launch.txt"]]);
  const mounted = await registry.execute("drive.source.mount", { provider: "shelf", path: "Plans/Launch.txt" }, as("ada")) as Entry;
  assert.deepEqual({ name: mounted.name, kind: mounted.kind, role: mounted.role, source: mounted.source }, { name: "Launch.txt", kind: "upload", role: "viewer", source: { provider: "shelf", id: "s-1", path: "Plans/Launch.txt" } });
  // The source may let her do everything there; here the connector supports reading alone, so reading is all there is (CON-01).
  assert.deepEqual(Object.entries(mounted.capabilities).filter(([, allowed]) => allowed).map(([name]) => name), ["canRead"]);
  assert.equal((await registry.execute("drive.source.mount", { provider: "shelf", path: "Plans/Launch.txt" }, as("ada")) as Entry).id, mounted.id);
  assert.equal(await registry.execute("drive.file.read", { id: mounted.id }, as("ada")), "Launch in May");
  filesAt.get("Plans/Launch.txt")!.text = "Launch in June";
  assert.equal(await registry.execute("drive.file.read", { id: mounted.id }, as("ada")), "Launch in June");
  assert.ok(calls.every((call) => call.as === "ada"));
  // Nobody else sees the entry, and the source is not asked in anyone else's name.
  const before = calls.length;
  assert.deepEqual(await registry.execute("drive.file.list", {}, as("grace")), []);
  assert.equal(await refusal(registry.execute("drive.file.read", { id: mounted.id }, as("grace"))), "not_found");
  assert.equal(await refusal(registry.execute("drive.source.unmount", { id: mounted.id }, as("grace"))), "not_found");
  assert.equal(calls.length, before);
  assert.deepEqual(await registry.execute("drive.source.unmount", { id: mounted.id }, as("ada")), { removed: [mounted.id] });
  assert.deepEqual(await registry.execute("drive.file.list", {}, as("ada")), []);
});

test("without the authorization service too, a mounted file only reads, and other modules cannot write it through the port", async (context) => {
  const { provider, filesAt } = shelf();
  const { registry, documents, repository } = await drive(context, provider);
  filesAt.set("Budget.txt", { id: "s-2", text: "Budget", allowed: everything, owner: "ada" });
  const file = await registry.execute("drive.source.mount", { provider: "shelf", path: "Budget.txt", openWith: "doc" }, as("ada")) as Entry;
  const folder = await registry.execute("drive.folder.create", { name: "Plans" }, as("ada")) as Entry;
  for (const [id, input] of [["drive.file.update", { id: file.id, name: "Mine" }], ["drive.file.update", { id: file.id, folder: folder.id }], ["drive.file.trash", { id: file.id }],
    ["drive.file.restore", { id: file.id }], ["drive.file.copy", { id: file.id }]] as [string, object][]) {
    const error = await registry.execute(id, input, as("ada")).then(() => undefined, (refused: WorkspaceError) => refused);
    assert.equal(error?.code, "forbidden", id);
    assert.equal(error?.message, "Budget is kept in the Shelf and only reads here.", id);
  }
  // The port other modules work through: an editor's save, a copy made from it, an export, the collaboration service's mirror.
  const caller = callerOf(as("ada"));
  assert.equal(await refusal(documents.save(caller, file.id, { snapshot: { body: "changed" }, preview: "changed" }, 0)), "forbidden");
  assert.equal(await refusal(documents.create(caller, { id: "copy-1", kind: "doc", name: "Copy", parentId: null }, undefined, undefined, { source: file.id, previous: async () => undefined })), "forbidden");
  assert.equal(await refusal(documents.upload(caller, file.id, { name: "Budget.pdf", parentId: null, mediaType: "application/pdf" }, Buffer.from("pdf"), { created: async () => {}, previous: async () => undefined })), "forbidden");
  assert.equal(await documents.bytes!(caller, file.id), undefined);
  for (const action of ["edit", "comment", "share", "export", "download", "duplicate", "copy", "print", "move", "trash", "delete", "manage_access"] as const) assert.equal(await documents.allowed(caller, file.id, action), false, action);
  assert.equal(await documents.allowed(caller, file.id, "read"), true);
  assert.match(String(await refusal(documents.read(caller, file.id))), /kept outside the workspace/);
  await documents.mirror(caller, file.id, { snapshot: { body: "mirrored" }, preview: "mirrored" });
  assert.equal(await repository.content("default", file.id), undefined, "nothing is kept here for a mounted file");
  const [entry] = (await repository.catalog("default")).filter((candidate) => candidate.id === file.id);
  assert.deepEqual([entry.name, entry.savedAt, entry.source], ["Budget", undefined, { provider: "shelf", id: "s-2", path: "Budget.txt" }]);
  // Her own star is hers to put.
  assert.equal((await registry.execute("drive.file.update", { id: file.id, starred: true }, as("ada")) as { starred?: boolean }).starred, true);
});

test("the source's answer is checked again by Drive: unreadable, another file, or a connector that hands over too much", async (context) => {
  const { provider, filesAt } = shelf();
  const { registry } = await drive(context, provider);
  filesAt.set("Notes.txt", { id: "s-3", text: "Notes", allowed: everything, owner: "ada" });
  filesAt.set("Sealed.txt", { id: "s-4", text: "Sealed", allowed: { ...everything, read: false }, owner: "ada" });
  assert.equal(await refusal(registry.execute("drive.source.mount", { provider: "shelf", path: "Sealed.txt" }, as("ada"))), "forbidden");
  assert.equal(await refusal(registry.execute("drive.source.mount", { provider: "shelf", path: "Missing.txt" }, as("ada"))), "not_found");
  assert.equal(await refusal(registry.execute("drive.source.mount", { provider: "cabinet", path: "Notes.txt" }, as("ada"))), "not_found");
  assert.equal(await refusal(registry.execute("drive.source.mount", { provider: "shelf", path: "Notes.txt", openWith: "folder" }, as("ada"))), "invalid_input");
  assert.equal(await refusal(registry.execute("drive.source.mount", { provider: "shelf", path: "Notes.txt", userId: "grace" }, as("ada"))), "invalid_input");
  const notes = await registry.execute("drive.source.mount", { provider: "shelf", path: "Notes.txt" }, as("ada")) as Entry;
  // The source stops letting her read: this connector still hands the bytes over, and Drive does not pass them on.
  filesAt.get("Notes.txt")!.allowed = { ...everything, read: false };
  assert.equal(await refusal(registry.execute("drive.file.read", { id: notes.id }, as("ada"))), "forbidden");
  // Another file is at the path now.
  filesAt.set("Notes.txt", { id: "s-9", text: "Someone else's", allowed: everything, owner: "ada" });
  assert.equal(await refusal(registry.execute("drive.file.read", { id: notes.id }, as("ada"))), "conflict");
});

test("two connectors cannot both be one source, and a source's id is plain", () => {
  const sources = driveSources();
  const { provider } = shelf();
  sources.register(provider);
  assert.throws(() => sources.register(provider), /both call their source shelf/);
  assert.throws(() => sources.register({ ...provider, id: "Shelf/../x" }), /lower-case letters and digits/);
  assert.equal(sources.nameOf("shelf"), "the Shelf");
  assert.equal(sources.nameOf("gone"), "gone");
});
