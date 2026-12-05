import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { routes } from "@open-workspace/core/api";
import {
  BYTES_PER_TB, DEFAULT_STORAGE_PER_SEAT_BYTES, STORAGE_QUOTA_EXCEEDED, adminStorageCapabilities,
  type PersonalStorageSummary, type StorageDriveUsage, type StorageLimitsView, type StoragePoolOverview,
  type StorageUserUsage,
} from "@open-workspace/core/storage-quota";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { STORAGE_QUOTA_PORT, type StorageQuotaPort } from "@open-workspace/server-core/storage-quota";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * BP26 Pooled storage & quotas end-to-end API contract across BOTH SQLite and PostgreSQL, over HTTP and MCP:
 *   - STG-AT-01: 5 TB per active licensed seat pool calculation, pool expansion (`extraPoolBytes`),
 *                Drive + Mail (real `mail.inbound.receive` via JMAP stand-in) + Chat + Meet aggregation.
 *   - STG-AT-02: Per-user and per-shared-drive hard quota refusal (`STORAGE_QUOTA_EXCEEDED` with remediation),
 *                always-allowed Trash + permanent deletion restoring write capacity, non-admin 403 on HTTP & MCP,
 *                and strict cross-organization isolation.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;
const SECRET = "bp26-mail-storage-secret";
const standIn = fileURLToPath(new URL("../../../tests/support/jmap-server.mjs", import.meta.url));

async function launchJmap(context: TestContext) {
  const child = spawn(process.execPath, [standIn], {
    env: { ...process.env, PORT: "0", JMAP_SEED: "1", STALWART_RECOVERY_ADMIN: `admin:${SECRET}` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

async function on(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const jmapUrl = await launchJmap(context);

  let storageQuotaPort!: StorageQuotaPort;
  const modules = installed.map((module) => module.manifest.id !== "admin" ? module : {
    ...module,
    async start(...args: Parameters<typeof module.start>) {
      storageQuotaPort = args[1].find(STORAGE_QUOTA_PORT)!;
      return module.start(...args);
    },
  });

  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "off",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, modules);
  const { call, capability } = server;

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
    const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
    assert.ok(session, "a session was started");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  // First administrator (Ada)
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);
  const adaSession = (await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string }; workspace: { id: string } } };
  const orgA = adaSession.principal.workspace.id;
  const adaId = adaSession.principal.user.id;

  // Enable administration over MCP for Ada
  const listed = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
  const setSetting = async (key: string, value: unknown) => {
    const current = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
    const version = current.find((entry) => entry.key === key)?.own?.version ?? 0;
    const res = await capability("admin.setting.change", { key, value, expectedVersion: version }, ada);
    assert.equal(res.status, 200, `setting ${key}: ${JSON.stringify(res.body)}`);
  };
  const mcpVersion = listed.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVersion }, ada)).status, 200);

  // Configure Stalwart stand-in for Org A so real mail.inbound.receive writes Mail usage into STORAGE_QUOTA_PORT.
  await setSetting("mail.stalwart.mode", "test");
  await setSetting("mail.stalwart.url", jmapUrl);
  await setSetting("mail.stalwart.secret", SECRET);

  // Join a non-admin member (Grace) and a guest (Gus — should NOT add a licensed seat).
  const invitedGrace = await capability("organization.invitation.create", { email: "grace@example.com", role: "member", link: true }, ada);
  assert.equal(invitedGrace.status, 200, JSON.stringify(invitedGrace.body));
  const createdGrace = await call("POST", accountRoutes.create, {
    token: tokenIn(invitedGrace.body.link as string), name: "Grace Hopper", password: madePassword(),
  }, page);
  assert.equal(createdGrace.status, 200, JSON.stringify(createdGrace.body));
  const grace = sessionOf(createdGrace);
  const graceId = ((await call("GET", "/workspace-api/session", undefined, grace)).body as { principal: { user: { id: string } } }).principal.user.id;

  const invitedGuest = await capability("organization.invitation.create", { email: "gus@partner.example", role: "guest", link: true }, ada);
  assert.equal(invitedGuest.status, 200, JSON.stringify(invitedGuest.body));
  const createdGuest = await call("POST", accountRoutes.create, {
    token: tokenIn(invitedGuest.body.link as string), name: "Gus Guest", password: madePassword(),
  }, page);
  assert.equal(createdGuest.status, 200, JSON.stringify(createdGuest.body));

  // Connect OAuth apps for MCP testing
  const adminApp = (await server.app("Storage Admin CLI", ada, "read write administer")).headers;
  const memberApp = (await server.app("Storage Member CLI", grace, "read write")).headers;

  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text refusal */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };

  /** Uploads a binary file via Drive HTTP routes (POST /files + PUT /files/:id/bytes). */
  const uploadFile = async (headers: Headers, name: string, bytes: Buffer, parentId: string | null = null) => {
    const created = await call("POST", routes.files, { kind: "upload", name, parentId, mediaType: "application/octet-stream", size: bytes.byteLength }, headers);
    if (created.status !== 201) return { status: created.status, body: created.body as Record<string, unknown> };
    const id = (created.body as { id: string }).id;
    const response = await call("PUT", routes.fileBytes(id), bytes, {
      ...headers,
      "content-type": "application/octet-stream",
      "content-length": String(bytes.byteLength),
    });
    return { status: response.status, id, body: response.body as Record<string, unknown> };
  };

  return { server, call, capability, tool, storageQuotaPort, ada, adaId, grace, graceId, orgA, adminApp, memberApp, uploadFile };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: STG-AT-01 & STG-AT-02 pass over HTTP and MCP with pool math, cross-app aggregation, hard quotas, delete-to-recover and isolation`, async (context) => {
    const { call, capability, tool, storageQuotaPort, ada, adaId, grace, graceId, orgA, adminApp, memberApp, uploadFile } = await on(context, engine);
    assert.ok(storageQuotaPort, "STORAGE_QUOTA_PORT is bound");

    // 1. Pool calculation: 2 active licensed seats (Ada + Grace; guest Gus excluded) * 5 TB = 10 TB.
    const initialOverview = await capability("admin.storage.overview", {}, ada);
    assert.equal(initialOverview.status, 200, JSON.stringify(initialOverview.body));
    const ov0 = initialOverview.body as StoragePoolOverview;
    assert.equal(ov0.licensedSeats, 2);
    assert.equal(ov0.perSeatBytes, DEFAULT_STORAGE_PER_SEAT_BYTES);
    assert.equal(ov0.extraPoolBytes, 0);
    assert.equal(ov0.poolTotalBytes, 10 * BYTES_PER_TB);

    // 2. Expand the storage pool by +2 TB via MCP -> pool becomes 12 TB.
    const expandedMcp = await tool("admin.storage.limits.set", { extraPoolBytes: 2 * BYTES_PER_TB }, adminApp);
    assert.equal(expandedMcp.refused, false, JSON.stringify(expandedMcp.body));
    assert.equal((expandedMcp.body as StorageLimitsView).config.extraPoolBytes, 2 * BYTES_PER_TB);

    const ovAfterExpand = (await tool("admin.storage.overview", {}, adminApp)).body as StoragePoolOverview;
    assert.equal(ovAfterExpand.poolTotalBytes, 12 * BYTES_PER_TB);

    // 3. Cross-app usage aggregation: Drive + Mail + Chat + Meet.
    // 3a. Drive upload for Grace (3,000 bytes).
    const graceBlob = Buffer.alloc(3_000, 0x61);
    const graceUp = await uploadFile(grace, "grace-report.bin", graceBlob);
    assert.equal(graceUp.status, 200, JSON.stringify(graceUp.body));
    const graceFileId = graceUp.id!;

    // 3b. Mail usage via real `mail.inbound.receive` with a 2,000-byte attachment delivered to Grace's mailbox.
    const provisionGraceMail = await capability("mail.admin.mailbox.create", {
      user: graceId,
      address: "grace@workspace.test",
      name: "Grace Hopper",
    }, ada);
    assert.equal(provisionGraceMail.status, 200, JSON.stringify(provisionGraceMail.body));
    const mailAttachment = Buffer.alloc(2_000, 0x6d);
    const inbound = await capability("mail.inbound.receive", {
      from: "sender@outside.example",
      to: "grace@workspace.test",
      subject: "Quarterly report",
      text: "Please review the attached data.",
      attachments: [{ name: "report.bin", type: "application/octet-stream", content: mailAttachment.toString("base64") }],
    }, ada);
    assert.equal(inbound.status, 200, JSON.stringify(inbound.body));

    // 3c. Chat attachment usage (1,500 bytes) & Meet recording usage (2,500 bytes) via STORAGE_QUOTA_PORT.
    await storageQuotaPort.addUsageDelta(orgA, "chat", "user", graceId, 1_500, 1);
    await storageQuotaPort.addUsageDelta(orgA, "meet", "user", adaId, 2_500, 1);

    // Verify overview aggregates all 4 apps accurately.
    const ovCross = (await capability("admin.storage.overview", {}, ada)).body as StoragePoolOverview;
    assert.ok(ovCross.byApp.drive >= 3_000, `expected drive >= 3000, got ${ovCross.byApp.drive}`);
    assert.ok(ovCross.byApp.mail >= 2_000, `expected mail >= 2000, got ${ovCross.byApp.mail}`);
    assert.equal(ovCross.byApp.chat, 1_500);
    assert.equal(ovCross.byApp.meet, 2_500);
    assert.equal(ovCross.usedBytes, ovCross.byApp.drive + ovCross.byApp.mail + ovCross.byApp.chat + ovCross.byApp.meet);

    // Verify Grace's personal summary over HTTP and MCP (`drive.storage.summary`).
    const graceSummaryHttp = await capability("drive.storage.summary", {}, grace);
    assert.equal(graceSummaryHttp.status, 200, JSON.stringify(graceSummaryHttp.body));
    const gs = graceSummaryHttp.body as PersonalStorageSummary;
    assert.equal(gs.userId, graceId);
    assert.ok(gs.byApp.drive >= 3_000);
    assert.ok(gs.byApp.mail >= 2_000);
    assert.equal(gs.byApp.chat, 1_500);
    assert.equal(gs.orgPool.totalBytes, 12 * BYTES_PER_TB);

    const graceSummaryMcp = await tool("drive.storage.summary", {}, memberApp);
    assert.equal(graceSummaryMcp.refused, false, JSON.stringify(graceSummaryMcp.body));
    assert.equal((graceSummaryMcp.body as PersonalStorageSummary).usedBytes, gs.usedBytes);

    // 4. Per-user hard quota enforcement + delete-to-recover.
    // Grace currently uses ~6,548 bytes (Drive 3000 + Mail ~2048 + Chat 1500). Set her personal cap to current + 1,000 bytes.
    const tightCap = gs.usedBytes + 1_000;
    const setGraceLimit = await capability("admin.storage.limits.set", {
      userLimit: { userId: graceId, limitBytes: tightCap, note: "BP26 test cap" },
      expectedWorkspace: orgA,
    }, ada);
    assert.equal(setGraceLimit.status, 200, JSON.stringify(setGraceLimit.body));

    // Grace tries to upload a 2,000-byte file -> REFUSED with 403 + STORAGE_QUOTA_EXCEEDED!
    const refusedUpload = await uploadFile(grace, "too-big.bin", Buffer.alloc(2_000, 0x78));
    assert.equal(refusedUpload.status, 403, JSON.stringify(refusedUpload.body));
    assert.equal((refusedUpload.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);
    assert.equal((refusedUpload.body.detail as { scope?: string })?.scope, "user");
    assert.ok(typeof refusedUpload.body.hint === "string" && refusedUpload.body.hint.length > 0);

    // Grace also tries resumable upload (`drive.upload.start` over MCP) -> REFUSED!
    const refusedStart = await tool("drive.upload.start", {
      name: "resumable-too-big.bin",
      size: 2_000,
      sha256: createHash("sha256").update(Buffer.alloc(2_000, 0x79)).digest("hex"),
    }, memberApp);
    assert.equal(refusedStart.refused, true);

    // Grace also tries copying her 3,000-byte file -> REFUSED!
    const refusedCopy = await capability("drive.file.copy", { id: graceFileId, name: "copy.bin" }, grace);
    assert.equal(refusedCopy.status, 403, JSON.stringify(refusedCopy.body));

    // Grace deletes her 3,000-byte file (trash + permanent delete) -> ALWAYS ALLOWED even when over/near quota!
    const trashed = await capability("drive.file.trash", { id: graceFileId }, grace);
    assert.equal(trashed.status, 200, JSON.stringify(trashed.body));
    const purged = await call("DELETE", routes.file(graceFileId), undefined, grace);
    assert.equal(purged.status, 200, JSON.stringify(purged.body));

    // After freeing 3,000 bytes, uploading a 2,000-byte file SUCCEEDS!
    const recoveredUpload = await uploadFile(grace, "recovered.bin", Buffer.alloc(2_000, 0x62));
    assert.equal(recoveredUpload.status, 200, JSON.stringify(recoveredUpload.body));

    // 5. Per-shared-drive hard quota enforcement + zero double-counting.
    const driveCreated = await capability("drive.drive.create", { name: "Engineering Assets" }, ada);
    assert.equal(driveCreated.status, 200, JSON.stringify(driveCreated.body));
    const driveId = (driveCreated.body as { id: string }).id;

    const setDriveCap = await capability("admin.storage.limits.set", {
      driveLimit: { driveId, limitBytes: 4_000, note: "Shared drive test cap" },
    }, ada);
    assert.equal(setDriveCap.status, 200, JSON.stringify(setDriveCap.body));

    const adaSummaryBefore = (await capability("drive.storage.summary", {}, ada)).body as PersonalStorageSummary;

    // Upload 3,000-byte file inside the shared drive -> succeeds.
    const driveUp1 = await uploadFile(ada, "asset-1.bin", Buffer.alloc(3_000, 0x64), driveId);
    assert.equal(driveUp1.status, 200, JSON.stringify(driveUp1.body));
    const driveFileId = driveUp1.id!;

    // Verify shared drive usage and confirm Ada's personal Drive usage did NOT double-count it.
    const drivesListed = (await capability("admin.storage.drives.list", {}, ada)).body as StorageDriveUsage[];
    const engDrive = drivesListed.find((d) => d.driveId === driveId);
    assert.ok(engDrive, "shared drive appears in admin.storage.drives.list");
    assert.equal(engDrive.usedBytes, 3_000);
    assert.equal(engDrive.fileCount, 1);
    assert.equal(engDrive.limitBytes, 4_000);

    const adaSummaryAfter = (await capability("drive.storage.summary", {}, ada)).body as PersonalStorageSummary;
    assert.equal(adaSummaryAfter.byApp.drive, adaSummaryBefore.byApp.drive, "shared drive files do not double-count into personal My Drive quota");

    // Upload another 2,000-byte file inside the shared drive -> REFUSED with scope "drive"!
    const driveUpRefused = await uploadFile(ada, "asset-2.bin", Buffer.alloc(2_000, 0x65), driveId);
    assert.equal(driveUpRefused.status, 403, JSON.stringify(driveUpRefused.body));
    assert.equal((driveUpRefused.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);
    assert.equal((driveUpRefused.body.detail as { scope?: string })?.scope, "drive");

    // Deleting the shared drive file frees space so a 2,000-byte upload succeeds!
    assert.equal((await capability("drive.file.trash", { id: driveFileId }, ada)).status, 200);
    assert.equal((await call("DELETE", routes.file(driveFileId), undefined, ada)).status, 200);
    const driveUpRecovered = await uploadFile(ada, "asset-2.bin", Buffer.alloc(2_000, 0x65), driveId);
    assert.equal(driveUpRecovered.status, 200, JSON.stringify(driveUpRecovered.body));
    const driveRecoveredFileId = driveUpRecovered.id!;

    // 5b. Move across quota boundaries (My Drive -> capped Shared Drive AND Shared Drive -> capped My Drive) MUST be refused!
    // Shared drive currently has 2,000 / 4,000 bytes. Moving a 3,000-byte My Drive file into it -> 5,000 > 4,000 -> REFUSED!
    const adaPersonalFile = await uploadFile(ada, "ada-move-in.bin", Buffer.alloc(3_000, 0x66));
    assert.equal(adaPersonalFile.status, 200, JSON.stringify(adaPersonalFile.body));
    const moveIntoDriveRefused = await capability("drive.file.update", { id: adaPersonalFile.id!, folder: driveId }, ada);
    assert.equal(moveIntoDriveRefused.status, 403, JSON.stringify(moveIntoDriveRefused.body));
    assert.equal((moveIntoDriveRefused.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);
    assert.equal((moveIntoDriveRefused.body.detail as { scope?: string })?.scope, "drive");

    // Moving the 2,000-byte file OUT of the shared drive into Ada's My Drive when Ada has a tight personal cap -> REFUSED!
    const adaBeforeMoveOut = (await capability("drive.storage.summary", {}, ada)).body as PersonalStorageSummary;
    assert.equal((await capability("admin.storage.limits.set", {
      userLimit: { userId: adaId, limitBytes: adaBeforeMoveOut.usedBytes + 500, note: "Tight move-out cap" },
    }, ada)).status, 200);
    const moveOutOfDriveRefused = await capability("drive.file.update", { id: driveRecoveredFileId, folder: null }, ada);
    assert.equal(moveOutOfDriveRefused.status, 403, JSON.stringify(moveOutOfDriveRefused.body));
    assert.equal((moveOutOfDriveRefused.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);
    assert.equal((moveOutOfDriveRefused.body.detail as { scope?: string })?.scope, "user");

    // 5c. Quota enforcement on imported snapshots (`PUT /files/:id/imported`) and conflict drafts (`drive.draft.keep` / `drive.draft.copy`).
    const docCreated = await call("POST", routes.files, { kind: "doc", name: "Quota Doc", parentId: null }, ada);
    assert.equal(docCreated.status, 201, JSON.stringify(docCreated.body));
    const docQuotaId = (docCreated.body as { id: string }).id;
    const importedTooBig = await call("PUT", routes.importedSnapshot(docQuotaId), { text: "x".repeat(1_500) }, ada);
    assert.equal(importedTooBig.status, 403, JSON.stringify(importedTooBig.body));
    assert.equal((importedTooBig.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);

    const draftTooBig = await capability("drive.draft.keep", { id: docQuotaId, content: { text: "y".repeat(1_500) } }, ada);
    assert.equal(draftTooBig.status, 403, JSON.stringify(draftTooBig.body));
    assert.equal((draftTooBig.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);

    // Clear Ada's personal cap, create a 2,500-byte draft on a shared-drive doc, then verify `drive.draft.copy` into the capped shared drive is refused!
    assert.equal((await capability("admin.storage.limits.set", { userLimit: { userId: adaId, limitBytes: null } }, ada)).status, 200);
    const driveDoc = await call("POST", routes.files, { kind: "doc", name: "Drive Doc", parentId: driveId }, ada);
    assert.equal(driveDoc.status, 201, JSON.stringify(driveDoc.body));
    const driveDocId = (driveDoc.body as { id: string }).id;
    const keptDraft = await capability("drive.draft.keep", { id: driveDocId, content: { text: "z".repeat(2_500) } }, ada);
    assert.equal(keptDraft.status, 200, JSON.stringify(keptDraft.body));
    // Shared drive has 2,000 / 4,000 bytes; copying 2,500-byte draft into it -> 4,500 > 4,000 -> REFUSED!
    const copyDraftRefused = await capability("drive.draft.copy", { id: driveDocId, name: "Draft Copy" }, ada);
    assert.equal(copyDraftRefused.status, 403, JSON.stringify(copyDraftRefused.body));
    assert.equal((copyDraftRefused.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);
    assert.equal((copyDraftRefused.body.detail as { scope?: string })?.scope, "drive");

    // 5d. Foreign / non-existent userId and driveId are rejected with 404 not_found by `admin.storage.limits.set`.
    const unknownUserLimit = await capability("admin.storage.limits.set", {
      userLimit: { userId: "non-existent-user-id", limitBytes: 10_000 },
    }, ada);
    assert.equal(unknownUserLimit.status, 404, JSON.stringify(unknownUserLimit.body));
    const unknownDriveLimit = await capability("admin.storage.limits.set", {
      driveLimit: { driveId: "non-existent-drive-id", limitBytes: 10_000 },
    }, ada);
    assert.equal(unknownDriveLimit.status, 404, JSON.stringify(unknownDriveLimit.body));

    // 6. Non-admin receives 403 on ALL admin.storage.* capabilities over HTTP and MCP!
    for (const def of Object.values(adminStorageCapabilities)) {
      const sample = def.id === "admin.storage.limits.set" ? { extraPoolBytes: 1024 } : {};
      const httpRes = await capability(def.id, sample, grace);
      assert.equal(httpRes.status, 403, `${def.id} must return 403 for non-admin over HTTP`);
      const mcpRes = await tool(def.id, sample, memberApp);
      assert.equal(mcpRes.refused, true, `${def.id} must refuse non-admin over MCP`);
    }

    // 7. Strict cross-organization isolation (including rejecting Org A's user/drive IDs when administering Org B!).
    const orgBCreated = await capability("organization.organization.create", { name: "Isolated Org B" }, ada);
    assert.equal(orgBCreated.status, 200, JSON.stringify(orgBCreated.body));
    const orgB = (orgBCreated.body as { id: string }).id;
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: orgB }, ada)).status, 200);

    const foreignUserLimit = await capability("admin.storage.limits.set", {
      userLimit: { userId: graceId, limitBytes: 10_000 },
    }, ada);
    assert.equal(foreignUserLimit.status, 404, "Org A userId must be rejected with 404 in Org B");
    const foreignDriveLimit = await capability("admin.storage.limits.set", {
      driveLimit: { driveId, limitBytes: 10_000 },
    }, ada);
    assert.equal(foreignDriveLimit.status, 404, "Org A driveId must be rejected with 404 in Org B");

    const orgBOverview = (await capability("admin.storage.overview", {}, ada)).body as StoragePoolOverview;
    assert.equal(orgBOverview.workspace, orgB);
    assert.equal(orgBOverview.licensedSeats, 1);
    assert.equal(orgBOverview.extraPoolBytes, 0);
    assert.equal(orgBOverview.poolTotalBytes, 5 * BYTES_PER_TB);
    assert.equal(orgBOverview.usedBytes, 0);

    const orgBUsers = (await capability("admin.storage.users.list", {}, ada)).body as StorageUserUsage[];
    assert.ok(!orgBUsers.some((u) => u.userId === graceId), "Org A members never leak into Org B storage list");
    const orgBDrives = (await capability("admin.storage.drives.list", {}, ada)).body as StorageDriveUsage[];
    assert.equal(orgBDrives.length, 0, "Org A shared drives never leak into Org B storage list");

    // Verify `POST /files/import` (`routes.catalogImport`) enforces quota on an empty workspace catalog.
    assert.equal((await capability("admin.storage.limits.set", {
      userLimit: { userId: adaId, limitBytes: 1_000 },
    }, ada)).status, 200);
    const importRefused = await call("POST", routes.catalogImport, {
      files: [{
        id: "imp-big-1", kind: "upload", name: "imported-big.bin", parentId: null,
        size: 5_000, createdAt: Date.now(), modifiedAt: Date.now(),
      }],
    }, ada);
    assert.equal(importRefused.status, 403, JSON.stringify(importRefused.body));
    assert.equal((importRefused.body.detail as { reason?: string })?.reason, STORAGE_QUOTA_EXCEEDED);
  });
}
