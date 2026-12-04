import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import fastify from "fastify";
import type { ExecutionContext } from "@open-workspace/core/context";
import { dataExportCapabilities, dataExportRoutes, type DataExportJob, type DataExportSource } from "@open-workspace/core/data-export";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { memoryAudit } from "@open-workspace/server-core/audit";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { DATA_EXPORT_AREA, dataExporters, memoryDataExports, readZipArchive } from "@open-workspace/server-core/data-export";
import type { Events } from "@open-workspace/server-core/events";
import { memoryBlobStores } from "@open-workspace/server-core/storage/memory";
import { createTasks } from "@open-workspace/server-core/tasks";
import { memoryTasks } from "@open-workspace/server-core/tasks/memory";
import { dataExportService, dataExportSettings } from "./data-export.ts";

function setup(overrides: { maxBytes?: number; maxEntries?: number; memberIds?: string[] } = {}) {
  const clock = { now: 1_770_000_000_000 };
  const configRepo = memoryConfig();
  const defs = [
    ...dataExportSettings,
    { key: "test.secret", version: 1, type: "secret" as const, label: "Secret", description: "Must never be exported", scopes: ["organization" as const], effect: "live" as const },
    { key: "test.public", version: 1, type: "string" as const, label: "Public", description: "Safe setting", default: "hello", scopes: ["organization" as const], effect: "live" as const },
  ];
  const configuration = createConfiguration({
    definitions: defs,
    deployment: loadDeployment(defs, {}),
    repository: configRepo,
    secrets: sealedSecrets(configRepo, Buffer.alloc(32, 7)),
  });
  const repository = memoryDataExports();
  const exporters = dataExporters();
  const audit = memoryAudit();
  const published: { workspace: string; type: string; data: unknown }[] = [];
  const events = {
    publish: async (context: ExecutionContext, type: string, data: unknown) => {
      published.push({ workspace: context.workspace, type, data });
      return {};
    },
  } as unknown as Events;
  const blobs = memoryBlobStores().area(DATA_EXPORT_AREA);
  const tasks = createTasks({ repository: memoryTasks(), now: () => clock.now });

  exporters.register({
    id: "drive",
    name: "Drive",
    description: "Drive files",
    moduleId: "files",
    async export(request, writer) {
      writer.addJson("catalog.json", { workspace: request.workspace, files: [{ id: "f1", name: "Budget.xlsx" }], ...(request.users ? { users: request.users } : {}) });
      writer.add("files/f1-Budget.txt", "Row1\t100\n", "text/plain");
    },
  });
  exporters.register({
    id: "chat",
    name: "Chat",
    description: "Chat messages",
    moduleId: "chat",
    async export(request, writer) {
      writer.addJson("messages.json", { workspace: request.workspace, messages: [{ id: "m1", text: "Ship it" }] });
    },
  });

  const service = dataExportService({
    repository, exporters, tasks, blobs, configuration, audit, events,
    ...(overrides.memberIds ? { memberships: { memberIds: async () => overrides.memberIds! } } : {}),
    ...(overrides.maxBytes !== undefined ? { maxBytes: overrides.maxBytes } : {}),
    ...(overrides.maxEntries !== undefined ? { maxEntries: overrides.maxEntries } : {}),
    now: () => clock.now,
  });

  const run = <T,>(id: string, input: object, context: ExecutionContext) =>
    Promise.resolve().then(() => service.capabilities.find((entry) => entry.definition.id === id)!.run(input as never, context)) as Promise<T>;

  return { clock, configuration, repository, exporters, audit, published, blobs, tasks, service, run };
}

const as = (role: WorkspaceRole, workspace = "org-a", id = "u-ada"): ExecutionContext => ({
  workspace, role, actor: { id, name: id, kind: "person" }, scopes: ["read", "write"], channel: "http", requestId: "req-1",
});

test("data export runs on worker, verifies SHA-256 manifest, excludes secrets, audits download and enforces expiry", async () => {
  const { clock, configuration, audit, published, blobs, tasks, service, run } = setup();
  await configuration.change("test.secret", "organization", { organization: "org-a" }, { value: "SUPER_SECRET_VALUE_123", expectedVersion: 0, actor: "u-ada" });

  // Non-admins are refused.
  await assert.rejects(() => run(dataExportCapabilities.sources.id, {}, as("member")), { code: "forbidden" });
  await assert.rejects(() => run(dataExportCapabilities.create.id, { apps: ["drive"] }, as("member")), { code: "forbidden" });

  // Sources list registered exporters including admin.
  const sources = await run<DataExportSource[]>(dataExportCapabilities.sources.id, {}, as("owner"));
  assert.deepEqual(sources.map((entry) => entry.id), ["admin", "chat", "drive"]);

  // Request an export of drive, chat and admin.
  const created = await run<DataExportJob>(dataExportCapabilities.create.id, { apps: ["drive", "chat", "admin"], retentionDays: 2 }, as("owner"));
  assert.equal(created.status, "queued");
  assert.ok(created.taskId);
  assert.equal("archiveKey" in created, false);

  // Execute the queued worker task.
  await tasks.tick();
  await tasks.idle();

  const ready = await run<DataExportJob>(dataExportCapabilities.get.id, { id: created.id }, as("owner"));
  assert.equal(ready.status, "ready");
  assert.equal(ready.downloadUrl, dataExportRoutes.download(created.id));
  assert.equal(ready.expiresAt, clock.now + 2 * 24 * 60 * 60 * 1000);
  assert.ok(ready.manifest);
  assert.ok(ready.archiveSha256);
  assert.ok(ready.manifest.entries.some((entry) => entry.path === "drive/catalog.json"));
  assert.ok(ready.manifest.entries.some((entry) => entry.path === "chat/messages.json"));
  assert.ok(ready.manifest.entries.some((entry) => entry.path === "admin/settings.json"));

  // Cross-organization isolation.
  await assert.rejects(() => run(dataExportCapabilities.get.id, { id: created.id }, as("owner", "org-b", "u-bob")), { code: "not_found" });

  // Serve download route on Fastify and verify authz, archive integrity, zero secret leakage and audit records.
  const app = fastify();
  let activeRole: WorkspaceRole = "owner";
  let activeWorkspace = "org-a";
  service.serve({
    app,
    allow: () => async (request) => {
      request.principal = {
        user: { id: activeWorkspace === "org-a" ? "u-ada" : "u-bob", name: "User" },
        kind: "person",
        scopes: ["read", "write"],
        workspace: { id: activeWorkspace, name: activeWorkspace, role: activeRole },
      };
    },
  });

  // Member refused on download.
  activeRole = "member";
  const memberRes = await app.inject({ method: "GET", url: dataExportRoutes.download(created.id) });
  assert.equal(memberRes.statusCode, 403);

  // Other org admin refused with 404.
  activeRole = "owner";
  activeWorkspace = "org-b";
  const otherOrgRes = await app.inject({ method: "GET", url: dataExportRoutes.download(created.id) });
  assert.equal(otherOrgRes.statusCode, 404);

  // Own org admin downloads valid ZIP archive matching SHA-256 and manifest checksums, with ZERO secrets.
  activeWorkspace = "org-a";
  const okRes = await app.inject({ method: "GET", url: dataExportRoutes.download(created.id) });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.headers["content-type"], "application/zip");
  assert.equal(createHash("sha256").update(okRes.rawPayload).digest("hex"), ready.archiveSha256);

  const files = readZipArchive(okRes.rawPayload);
  const manifestInZip = JSON.parse(files.get("manifest.json")!.toString("utf8")) as DataExportJob["manifest"];
  assert.deepEqual(manifestInZip, ready.manifest);
  for (const entry of manifestInZip!.entries) {
    const content = files.get(entry.path);
    assert.ok(content, `missing entry ${entry.path}`);
    assert.equal(content.length, entry.size);
    assert.equal(createHash("sha256").update(content).digest("hex"), entry.sha256);
    assert.equal(content.toString("utf8").includes("SUPER_SECRET_VALUE_123"), false, `secret leaked in ${entry.path}`);
  }
  const settingsJson = JSON.parse(files.get("admin/settings.json")!.toString("utf8")) as { settings: { key: string }[] };
  assert.equal(settingsJson.settings.some((entry) => entry.key === "test.secret"), false);
  assert.equal(settingsJson.settings.some((entry) => entry.key === "test.public"), true);

  // Audit log recorded completion and download; events were published.
  const auditEntries = await audit.list({ workspace: "org-a", limit: 50 });
  assert.ok(auditEntries.some((entry) => entry.capability === "admin.export.complete" && entry.outcome === "done"));
  assert.ok(auditEntries.some((entry) => entry.capability === "admin.export.download" && entry.outcome === "done"));
  assert.ok(published.some((entry) => entry.type === "admin.export.requested"));
  assert.ok(published.some((entry) => entry.type === "admin.export.completed"));
  assert.ok(published.some((entry) => entry.type === "admin.export.downloaded"));

  // Advance clock past expiry: download is refused (410) and blob is deleted.
  clock.now += 3 * 24 * 60 * 60 * 1000;
  const expiredRes = await app.inject({ method: "GET", url: dataExportRoutes.download(created.id) });
  assert.equal(expiredRes.statusCode, 410);
  const afterExpiry = await run<DataExportJob>(dataExportCapabilities.get.id, { id: created.id }, as("owner"));
  assert.equal(afterExpiry.status, "expired");
  assert.equal(afterExpiry.downloadUrl, undefined);

  const remainingBlobs: string[] = [];
  for await (const item of blobs.list()) remainingBlobs.push(item.key);
  assert.deepEqual(remainingBlobs, []);

  // Delete expired export.
  const deleted = await run<{ deleted: string }>(dataExportCapabilities.delete.id, { id: created.id }, as("owner"));
  assert.equal(deleted.deleted, created.id);
  await assert.rejects(() => run(dataExportCapabilities.get.id, { id: created.id }, as("owner")), { code: "not_found" });
  await app.close();
});

test("data export refuses exporters that try to emit sensitive fields and supports cancellation", async () => {
  const { exporters, tasks, run } = setup();
  exporters.register({
    id: "leaky",
    name: "Leaky",
    description: "Test exporter attempting to leak passwordHash",
    async export(_request, writer) {
      writer.addJson("oops.json", { user: "u-ada", passwordHash: "scrypt$bad" });
    },
  });

  const leakyJob = await run<DataExportJob>(dataExportCapabilities.create.id, { apps: ["leaky"] }, as("owner"));
  await tasks.tick();
  await tasks.idle();
  const failed = await run<DataExportJob>(dataExportCapabilities.get.id, { id: leakyJob.id }, as("owner"));
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /Refused to export sensitive field/);

  // Cancel a queued job before worker runs.
  const queued = await run<DataExportJob>(dataExportCapabilities.create.id, { apps: ["drive"] }, as("owner"));
  const cancelled = await run<DataExportJob>(dataExportCapabilities.cancel.id, { id: queued.id }, as("owner"));
  assert.equal(cancelled.status, "cancelled");
  await tasks.tick();
  await tasks.idle();
  const stillCancelled = await run<DataExportJob>(dataExportCapabilities.get.id, { id: queued.id }, as("owner"));
  assert.equal(stillCancelled.status, "cancelled");
});

test("data export enforces size and entry caps, aborts mid-run on cancel without orphan blobs, validates users and refuses delegated downloads", async () => {
  // 1. Uncompressed size cap.
  {
    const { exporters, tasks, run } = setup({ maxBytes: 128 });
    exporters.register({
      id: "big",
      name: "Big",
      description: "Writes more than cap",
      async export(_request, writer) {
        writer.add("huge.bin", Buffer.alloc(256, 0x41));
      },
    });
    const job = await run<DataExportJob>(dataExportCapabilities.create.id, { apps: ["big"] }, as("owner"));
    await tasks.tick();
    await tasks.idle();
    const failed = await run<DataExportJob>(dataExportCapabilities.get.id, { id: job.id }, as("owner"));
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /maximum uncompressed size limit/);
  }

  // 2. Entry count cap.
  {
    const { exporters, tasks, run } = setup({ maxEntries: 2 });
    exporters.register({
      id: "many",
      name: "Many",
      description: "Writes more entries than cap",
      async export(_request, writer) {
        writer.add("a.txt", "1");
        writer.add("b.txt", "2");
        writer.add("c.txt", "3");
      },
    });
    const job = await run<DataExportJob>(dataExportCapabilities.create.id, { apps: ["many"] }, as("owner"));
    await tasks.tick();
    await tasks.idle();
    const failed = await run<DataExportJob>(dataExportCapabilities.get.id, { id: job.id }, as("owner"));
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /maximum entry limit/);
  }

  // 3. Concurrent cancel while running: CAS prevents overwriting cancelled -> ready and cleans up orphan blob.
  {
    const { exporters, tasks, blobs, run } = setup({ memberIds: ["u-ada"] });
    // Unknown user rejected cleanly.
    await assert.rejects(() => run(dataExportCapabilities.create.id, { apps: ["drive"], users: ["u-outsider"] }, as("owner")), { code: "invalid_input" });

    let releaseExporter!: () => void;
    let enteredExporter!: () => void;
    const entered = new Promise<void>((resolve) => { enteredExporter = resolve; });
    const wait = new Promise<void>((resolve) => { releaseExporter = resolve; });
    exporters.register({
      id: "slow",
      name: "Slow",
      description: "Pauses mid-run",
      async export(_request, writer) {
        writer.add("step1.txt", "ok");
        enteredExporter();
        await wait;
      },
    });
    const job = await run<DataExportJob>(dataExportCapabilities.create.id, { apps: ["slow"] }, as("owner"));
    const running = tasks.tick();
    await entered;
    const cancelled = await run<DataExportJob>(dataExportCapabilities.cancel.id, { id: job.id }, as("owner"));
    assert.equal(cancelled.status, "cancelled");
    releaseExporter();
    await running;
    await tasks.idle();

    const finalJob = await run<DataExportJob>(dataExportCapabilities.get.id, { id: job.id }, as("owner"));
    assert.equal(finalJob.status, "cancelled");
    const remainingBlobs: string[] = [];
    for await (const item of blobs.list()) remainingBlobs.push(item.key);
    assert.deepEqual(remainingBlobs, [], "cancelled export must not leave orphan blobs in storage");
  }

  // 4. Delegated OAuth app (principal.via) is refused on download route.
  {
    const { tasks, service, run } = setup();
    const job = await run<DataExportJob>(dataExportCapabilities.create.id, { apps: ["drive"] }, as("owner"));
    await tasks.tick();
    await tasks.idle();
    const app = fastify();
    service.serve({
      app,
      allow: () => async (request) => {
        request.principal = {
          user: { id: "u-ada", name: "Ada" },
          kind: "person",
          scopes: ["read", "write", "admin"],
          via: { client: "cli-app", name: "Admin CLI", grant: "g-1" },
          workspace: { id: "org-a", name: "org-a", role: "owner" },
        };
      },
    });
    const delegatedRes = await app.inject({ method: "GET", url: dataExportRoutes.download(job.id) });
    assert.equal(delegatedRes.statusCode, 403);
    await app.close();
  }
});
