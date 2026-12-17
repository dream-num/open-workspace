import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { GoalBinding } from "@open-workspace/core/projects";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { Documents } from "@open-workspace/server-core/documents";
import type { BlobStorage } from "@open-workspace/server-core/storage";
import type { PreservedMaterial, ProjectMaterials } from "./material-repository.ts";
import { MAX_MATERIAL_BYTES, projectMaterials } from "./materials.ts";

test("a project checks delegated export rights and bounds uploads before reading a blob", async () => {
  const context: ExecutionContext = {
    workspace: "ws", role: "member", scopes: ["read", "write"], channel: "http", requestId: "link",
    actor: { kind: "person", id: "ada", name: "Ada" },
  };
  const binding: GoalBinding = {
    id: "pin", projectId: "project", resource: { workspace: "ws", type: "drive.file", id: "file" },
    pinnedRevision: "2", bindingRole: "supporting", addedBy: "ada", addedAt: "2026-01-01T00:00:00Z",
  };
  let saved: PreservedMaterial | undefined;
  let allowed = false;
  let size = MAX_MATERIAL_BYTES + 1;
  let reads = 0;
  const repository: ProjectMaterials = {
    async insert(row) { saved = row; },
    async find() { return saved; },
    async savedIds() { return saved ? [saved.bindingId] : []; },
    async release() { saved = undefined; },
  };
  const materials = projectMaterials({
    repository,
    registry: () => ({
      async grantAllows(_ctx: ExecutionContext, _ref: unknown, action: string) {
        assert.equal(action, "export");
        return allowed;
      },
    }) as unknown as CapabilityRegistry,
    documents: () => ({
      async find() { return { id: "file", kind: "upload", name: "Contract", createdAt: 2 }; },
      async entry() { return { id: "file", owner: "alice", sharedDriveId: "team" }; },
      async allowed() { return true; },
      async bytes() { return { key: "file", size, type: "text/plain" }; },
    }) as unknown as Documents,
    blobs: () => ({
      async read() { reads++; return Readable.from([Buffer.from("1234")]); },
    }) as unknown as BlobStorage,
  });
  await assert.rejects(materials.preserve(context, binding), { code: "not_found" });
  allowed = true;
  await assert.rejects(materials.preserve(context, binding), { code: "invalid_input" });
  assert.equal(reads, 0);
  size = 3;
  await assert.rejects(materials.preserve(context, binding), { code: "not_found" });
  size = 4;
  await materials.preserve(context, binding);
  assert.equal((await materials.read(context, binding)).dataBase64, "MTIzNA==");
  allowed = false;
  await assert.rejects(materials.read(context, binding), { code: "not_found" });
  assert.deepEqual(await materials.retentionTarget(context, binding), {
    app: "drive", resourceId: "file", containerId: "team", userId: "alice",
  });
});
