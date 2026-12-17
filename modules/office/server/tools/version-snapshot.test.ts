import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { selectCapabilityActs } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { FileVersionsAndApprovals } from "@open-workspace/core/drive-approvals";
import type { WorkspaceFile } from "@open-workspace/core/files";
import type { Documents } from "@open-workspace/server-core/documents";
import type { DriveApprovalsPort } from "@open-workspace/server-core/drive-approvals";
import type { Collaboration } from "../collaboration.ts";
import { parseNativeRevisionFromNote, parseNativeRevisionString, versionSnapshotTools } from "./version-snapshot.ts";

const viewerContext: ExecutionContext = {
  workspace: "acme",
  actor: { id: "u-viewer", name: "Auditor", kind: "person" },
  scopes: ["read"],
  channel: "http",
  requestId: "req-1",
};

const quoteFile: WorkspaceFile = {
  id: "quote-1",
  name: "Acme Q4 Quote",
  kind: "sheet",
  parentId: null,
  createdAt: 1_700_000_000_000,
  modifiedAt: 1_700_000_050_000,
  size: 1024,
  starred: false,
};

const sampleVersions: FileVersionsAndApprovals = {
  fileId: "quote-1",
  fileName: "Acme Q4 Quote",
  fileKind: "sheet",
  currentVersion: 3,
  lock: { fileId: "quote-1", locked: false },
  versions: [
    {
      id: "ver-3", fileId: "quote-1", versionNumber: 3, contentRevision: 1_700_000_050_000,
      createdBy: "u-sales", createdByName: "Sales", createdAt: 1_700_000_050_000, note: "collab:5", approvals: [],
    },
    {
      id: "ver-2", fileId: "quote-1", versionNumber: 2, contentRevision: 1_700_000_020_000,
      createdBy: "u-sales", createdByName: "Sales", createdAt: 1_700_000_020_000, note: "collab:3 · by your secretary",
      approvals: [{
        approvalId: "app-1", versionNumber: 2, status: "approved", mode: "parallel",
        approverIds: ["u-vp"], approverNames: ["VP Finance"], approvedAt: 1_700_000_025_000,
        requestedBy: "u-sales", summary: "Approved by VP Finance on 2026-12-14, version 2",
      }],
    },
  ],
  approvals: [],
  history: [],
};

test("parseNativeRevision helpers distinguish Univer revisions from epoch timestamps", () => {
  assert.equal(parseNativeRevisionFromNote("collab:3 · by your secretary"), 3);
  assert.equal(parseNativeRevisionFromNote("manual edit"), undefined);
  assert.equal(parseNativeRevisionString("collab:7"), 7);
  assert.equal(parseNativeRevisionString("rev:4"), 4);
  assert.equal(parseNativeRevisionString("12:" + "a".repeat(64)), 12);
  assert.equal(parseNativeRevisionString("1700000020000"), undefined);
  assert.equal(parseNativeRevisionString("a".repeat(64)), undefined);
});

test("office.version.snapshot materializes historical revision with approval stamps for live-authorized viewer", async () => {
  const documents = {
    async find(_caller: unknown, id: string) { return id === "quote-1" ? quoteFile : undefined; },
    async allowed(_caller: unknown, id: string, action: string) { return id === "quote-1" && action === "read"; },
  } as unknown as Documents;

  const collaboration: Collaboration = {
    async open() { return { type: 2 as never, revision: 5 }; },
    async read() { return { snapshot: { cell: "80%" }, revision: 5, kind: "sheet" }; },
    async readAtRevision(_caller, _id, targetRevision) {
      assert.equal(targetRevision, 3);
      return { snapshot: { cell: "85% approved" }, revision: 3, currentRevision: 5, kind: "sheet" };
    },
    async submit() { return 6; },
  };

  const driveApprovals: DriveApprovalsPort = {
    async list() { return []; },
    async get() { throw new Error("unused"); },
    async decide() { throw new Error("unused"); },
    async cancel() { throw new Error("unused"); },
    async versions() { return sampleVersions; },
    registerRoleResolver() {},
  };

  const tools = versionSnapshotTools({ documents, collaboration, driveApprovals: () => driveApprovals });
  const snapshotCap = tools.find((t) => t.definition.id === "office.version.snapshot")!;
  const currentCap = tools.find((t) => t.definition.id === "office.version.current")!;

  const current = await currentCap.run({ id: "quote-1" }, viewerContext) as Record<string, unknown>;
  assert.equal(current.nativeRevision, 5);
  assert.equal(current.versionNumber, 3);

  const byDriveVersion = await snapshotCap.run({ id: "quote-1", docVersion: 2 }, viewerContext) as Record<string, unknown>;
  assert.equal(byDriveVersion.nativeRevision, 3);
  assert.equal(byDriveVersion.currentRevision, 5);
  assert.equal(byDriveVersion.isHistorical, true);
  assert.equal(byDriveVersion.versionNumber, 2);
  assert.deepEqual(byDriveVersion.snapshot, { cell: "85% approved" });
  assert.equal((byDriveVersion.approvals as { summary: string }[])[0]?.summary, "Approved by VP Finance on 2026-12-14, version 2");

  // Also works when pinned only by Drive contentRevision timestamp.
  const byContentRev = await snapshotCap.run({ id: "quote-1", revision: "1700000020000" }, viewerContext) as Record<string, unknown>;
  assert.equal(byContentRev.nativeRevision, 3);
  assert.equal(byContentRev.versionNumber, 2);

  // Unretained bogus SHA-256 revision is refused cleanly.
  await assert.rejects(
    async () => { await snapshotCap.run({ id: "quote-1", revision: "a".repeat(64) }, viewerContext); },
    /not retained/i,
  );
});

test("office.version.snapshot fails closed when caller loses live read permission", async () => {
  const documents = {
    async find() { return quoteFile; },
    async allowed() { return false; },
  } as unknown as Documents;
  const tools = versionSnapshotTools({ documents });
  const snapshotCap = tools.find((t) => t.definition.id === "office.version.snapshot")!;
  await assert.rejects(async () => { await snapshotCap.run({ id: "quote-1", nativeRevision: 3 }, viewerContext); }, /access/i);
});

test("inline parts require export access and embed only verified source images in an independent copy", async () => {
  const original = { resources: [{ name: "drawings", data: JSON.stringify({ source: "picture", imageSourceType: "UUID" }) }] };
  const image = Buffer.from("red");
  let allowExport = false;
  let reads = 0;
  let bytes = image;
  let removed = false;
  const documents: Pick<Documents, "find" | "allowed" | "part"> = {
    async find() { return quoteFile; },
    async allowed(_caller, _id, action) { return action === "read" || (action === "export" && allowExport); },
    async part(caller, id, name, use) {
      assert.equal(caller.user, viewerContext.actor.id);
      assert.equal(id, quoteFile.id);
      assert.equal(name, "picture");
      assert.equal(use, "export");
      if (removed) return;
      return { name, key: "part-1", mediaType: "image/png", size: image.length, createdAt: quoteFile.createdAt,
        sha256: createHash("sha256").update(image).digest("hex") };
    },
  };
  const collaboration: Pick<Collaboration, "readAtRevision"> = {
    async readAtRevision() { return { snapshot: original, revision: 3, currentRevision: 5, kind: "sheet" }; },
  };
  const tools = versionSnapshotTools({ documents: documents as Documents, collaboration: collaboration as Collaboration, blobs: {
    async read(key) { assert.equal(key, "part-1"); reads++; return Readable.from([bytes]); },
  } });
  const cap = tools.find(tool => tool.definition.id === "office.version.snapshot")!;
  const input = { id: quoteFile.id, nativeRevision: 3 };
  const copy = { ...input, inlineParts: true };
  assert.deepEqual(selectCapabilityActs(cap.definition.acts, input).map(a => a.act), ["read"]);
  assert.deepEqual(selectCapabilityActs(cap.definition.acts, copy).map(a => a.act), ["read", "export"]);
  const plain = await cap.run(input, viewerContext) as { snapshot: typeof original };
  assert.deepEqual(plain.snapshot, original);
  await assert.rejects(async () => { await cap.run(copy, viewerContext); }, { code: "forbidden" });
  assert.equal(reads, 0);

  allowExport = true;
  const retained = await cap.run(copy, viewerContext) as { snapshot: typeof original };
  assert.equal(reads, 1);
  assert.deepEqual(JSON.parse(retained.snapshot.resources[0].data), { source: "data:image/png;base64,cmVk", imageSourceType: "BASE64" });
  assert.equal(JSON.parse(original.resources[0].data).source, "picture");
  bytes = Buffer.from("bad");
  await assert.rejects(async () => { await cap.run(copy, viewerContext); }, { code: "unavailable" });
  removed = true;
  await assert.rejects(async () => { await cap.run(copy, viewerContext); }, { code: "invalid_input" });
});
