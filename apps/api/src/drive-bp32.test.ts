import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import { routes } from "@open-workspace/core/api";
import type {
  DriveBatchMoveResult, DriveOrganizeApplyResult, DriveOrganizePlan, PdfAskResult, PdfReadResult, PdfSpokenResult,
  SharedDrivePolicy, SharedDriveStorageStatus,
} from "@open-workspace/core/drive-ai";
import { STORAGE_QUOTA_EXCEEDED } from "@open-workspace/core/storage-quota";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { createZipArchive } from "@open-workspace/server-core/data-export";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

const STUB_KEY = "stub-key-for-tests";

async function startModelStub(): Promise<{ port: number; url: string; close(): void }> {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  return { port, url: `http://127.0.0.1:${port}/v1`, close: () => child.kill() };
}

/*
 * BP32 Drive AI & Shared-Drive Parity end-to-end API contract across BOTH SQLite and PostgreSQL, over HTTP and MCP:
 *   - DRV-BP-001: Ask questions about a PDF & summarize with validated 1-based page citations (`drive.pdf.read`, `drive.pdf.ask`),
 *                 ACL enforcement, protected-file refusal, and zero cross-org leakage before calling any model.
 *   - DRV-BP-002: Spoken audio summary of a PDF (`drive.pdf.spoken`), optional save to Drive, `drive.pdf.spoken.created` event,
 *                 and 20/day allowance (`models.allowance.pdfSpokenSummary`) enforcement.
 *   - DRV-BP-003: AI-assisted Drive organization preview-before-apply (`drive.ai.organize.preview`, `drive.ai.organize.apply`),
 *                 explicit confirmation (`confirm: true`), 30/month allowance (`models.allowance.driveOrganize`),
 *                 folder creation, file moves, classification labels, and replay refusal.
 *   - DRV-BP-005: Shared-drive creation department & group exceptions, personal-to-shared-drive move policy,
 *                 cross-drive moves & batch moves (`drive.file.move.batch`), and RETENTION_PORT legal hold blocking.
 *   - DRV-BP-006: Per-shared-drive storage quotas (`STORAGE_QUOTA_PORT` + `drive.drive.storage.get`), hard upload/copy/move
 *                 enforcement, Trash/delete recovery, and hard item/depth/member limits.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

function makeMinimalPdf(pages: string[]): Buffer {
  const objects: string[] = [];
  const pageIds: number[] = [];
  const nextId = () => objects.length + 1;
  objects.push("", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (const text of pages) {
    const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
    const streamBody = `BT /F1 12 Tf 72 720 Td (${escaped}) Tj ET`;
    const deflated = deflateSync(Buffer.from(streamBody, "latin1"));
    const streamId = nextId();
    objects.push(`<< /Length ${deflated.length} /Filter /FlateDecode >>\nstream\n${deflated.toString("latin1")}\nendstream`);
    const pageId = nextId();
    pageIds.push(pageId);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${streamId} 0 R >>`);
  }
  objects[0] = "<< /Type /Catalog /Pages 2 0 R >>";
  objects[1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;
  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (let i = 0; i < objects.length; i++) {
    offsets.push(Buffer.byteLength(out, "latin1"));
    out += `${i + 1} 0 obj\n${objects[i]}\nendobj\n`;
  }
  const xrefAt = Buffer.byteLength(out, "latin1");
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i++) out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

async function setup(context: TestContext, engine: Engine) {
  const pg = engine === "postgres" ? await startTestPostgres() : undefined;
  if (pg) context.after(() => pg.stop());
  const model = await startModelStub();
  context.after(() => model.close());

  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts",
    WORKSPACE_OIDC_ISSUER: "",
    WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "embedded",
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, installed);
  const { call, capability } = server;

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((v): v is string => typeof v === "string");
    const session = cookies.map((v) => v.split(";")[0]).find((v) => v.startsWith("ow_session=") && v.length > "ow_session=".length);
    assert.ok(session, "session cookie present");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  // Admin Ada in Org A
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200);
  const ada = sessionOf(made);
  const adaInfo = (await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string }; workspace: { id: string } } };
  const adaId = adaInfo.principal.user.id;
  const orgA = adaInfo.principal.workspace.id;

  const setSetting = async (key: string, value: unknown, scope: "organization" | "department" | "group" = "organization", targetId?: string) => {
    const query = scope === "organization" ? { scope } : scope === "department" ? { scope, departmentId: targetId } : { scope, groupId: targetId };
    const listedRes = await capability("admin.setting.list", query, ada);
    assert.equal(listedRes.status, 200, `list ${key} (${scope}): ${JSON.stringify(listedRes.body)}`);
    const listed = listedRes.body as { key: string; own?: { version: number } }[];
    const version = listed.find((entry) => entry.key === key)?.own?.version ?? 0;
    const input = {
      key,
      ...(value === undefined ? {} : { value }),
      expectedVersion: version,
      ...(scope === "department" ? { departmentId: targetId } : {}),
      ...(scope === "group" ? { groupId: targetId } : {}),
    };
    const res = await capability("admin.setting.change", input, ada);
    assert.equal(res.status, 200, `setting ${key}: ${JSON.stringify(res.body)}`);
  };

  // Configure model stub + enable drive.ai & drive.spokenPdf features + MCP administration.
  await setSetting("workspace.mcpAdministration", true);
  const conn = await capability("models.connection.create", {
    preset: "openai-compatible", name: "BP32 Stub", address: model.url, key: STUB_KEY,
  }, ada);
  assert.equal(conn.status, 200, JSON.stringify(conn.body));
  const connId = (conn.body as { id: string }).id;
  assert.equal((await capability("models.connection.test", { id: connId }, ada)).status, 200);
  assert.equal((await capability("models.default.set", { kind: "chat", model: { connection: connId, model: "gpt-4.1" } }, ada)).status, 200);
  assert.equal((await capability("models.default.set", { kind: "speech", model: { connection: connId, model: "tts-1" } }, ada)).status, 200);

  const listedFeatures = (await capability("models.feature.list", {}, ada)).body as {
    defaults: { kind: string; model?: { connection: string; model: string } }[];
    features: { id: string; version: number; uses: { id: string; kind: string; enabled: boolean }[] }[];
  };
  for (const featureId of ["drive.ai", "drive.spokenPdf"]) {
    const f = listedFeatures.features.find((entry) => entry.id === featureId);
    assert.ok(f, `feature ${featureId} registered`);
    const uses = f.uses.map((use) => ({
      use: use.id,
      model: listedFeatures.defaults.find((d) => d.kind === use.kind)?.model,
    }));
    const enabled = await capability("models.feature.enable", { feature: featureId, expectedVersion: f.version, uses }, ada);
    assert.equal(enabled.status, 200, `enable ${featureId}: ${JSON.stringify(enabled.body)}`);
  }

  // Member Grace & Member Alan in Org A
  const joinMember = async (email: string, name: string) => {
    const inv = await capability("organization.invitation.create", { email, role: "member", link: true }, ada);
    assert.equal(inv.status, 200);
    const created = await call("POST", accountRoutes.create, {
      token: tokenIn(inv.body.link as string), name, password: madePassword(),
    }, page);
    assert.equal(created.status, 200);
    const headers = sessionOf(created);
    const info = (await call("GET", "/workspace-api/session", undefined, headers)).body as { principal: { user: { id: string } } };
    return { headers, id: info.principal.user.id };
  };
  const grace = await joinMember("grace@example.com", "Grace Hopper");
  const alan = await joinMember("alan@example.com", "Alan Turing");

  // Second isolated Org B with Bob
  const orgBRes = await capability("organization.organization.create", { name: "Isolated Org B" }, ada);
  assert.equal(orgBRes.status, 200);
  const orgB = (orgBRes.body as { id: string }).id;
  assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: orgB }, ada)).status, 200);
  const invBob = await capability("organization.invitation.create", { email: "bob@orgb.example", role: "member", link: true }, ada);
  assert.equal(invBob.status, 200);
  const createdBob = await call("POST", accountRoutes.create, {
    token: tokenIn(invBob.body.link as string), name: "Bob Outside", password: madePassword(),
  }, page);
  assert.equal(createdBob.status, 200);
  const bob = sessionOf(createdBob);
  // Switch Ada back to Org A
  assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: orgA }, ada)).status, 200);

  // Connect OAuth app for MCP testing
  const mcpHeaders = (await server.app("BP32 MCP", ada, "read write")).headers;

  const mcpCall = async (toolName: string, args: Record<string, unknown>) => {
    const answer = await server.mcp("tools/call", { name: toolName, arguments: args }, mcpHeaders);
    const result = answer.body?.result;
    assert.ok(result, `MCP ${toolName} missing result: ${JSON.stringify(answer.body)}`);
    return result as { isError?: boolean; content?: { text?: string }[]; structuredContent?: unknown };
  };

  const uploadBytes = async (headers: Headers, name: string, parentId: string | null, bytes: Buffer, mediaType: string) => {
    const created = await call("POST", routes.files, { kind: "upload", name, parentId, mediaType, size: bytes.byteLength }, headers);
    if (created.status !== 201) return { status: created.status, body: created.body as Record<string, unknown> };
    const id = (created.body as { id: string }).id;
    const put = await call("PUT", routes.fileBytes(id), bytes, {
      ...headers,
      "content-type": "application/octet-stream",
      "content-length": String(bytes.byteLength),
    });
    return { status: put.status, id, body: put.body as Record<string, unknown> };
  };

  const stubControl = `http://127.0.0.1:${model.port}/stub/`;
  const stubScript = async (responses: unknown[]) => {
    const r = await fetch(`${stubControl}script`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4.1", responses }),
    });
    assert.equal(r.status, 200);
  };
  const stubReset = async () => { await fetch(`${stubControl}reset`, { method: "POST" }); };
  const stubRequests = async () => (await fetch(`${stubControl}requests`).then((r) => r.json())) as { path: string; messages?: unknown[] }[];

  return {
    server, call, capability, mcpCall, uploadBytes, setSetting,
    ada, adaId, orgA, grace, alan, bob, orgB,
    stubScript, stubReset, stubRequests,
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`BP32 (${engine}): PDF Q&A, spoken PDF summary + 20/day allowance, AI organize preview/apply + 30/month allowance, shared-drive quotas, limits, department/group exceptions, and retention holds`, async (t) => {
    const env = await setup(t, engine);
    const { capability, mcpCall, uploadBytes, setSetting, ada, grace, alan, bob, stubScript, stubReset, stubRequests } = env;

    // ------------------------------------------------------------------
    // 1. DRV-BP-001: Ask questions about a PDF & summarize with citations
    // ------------------------------------------------------------------
    const pdfBytes = makeMinimalPdf([
      "Annual Launch Plan: Launch date is October 15 with budget 450000 USD.",
      "Security Checklist: All keys rotate every 30 days under team Operations.",
    ]);
    const uploadedPdf = await uploadBytes(ada, "LaunchPlan.pdf", null, pdfBytes, "application/pdf");
    assert.equal(uploadedPdf.status, 200, JSON.stringify(uploadedPdf.body));
    const pdfId = uploadedPdf.id!;

    const archive = await uploadBytes(ada, "Launch.zip", null, createZipArchive([
      { path: "plan/brief.md", data: Buffer.from("Store 482") },
      { path: "timeline.pdf", data: pdfBytes },
      { path: "photo.png", data: Buffer.from("binary image") },
    ]), "application/zip");
    const zip = { id: archive.id! };
    const inventory = await capability("drive.archive.read", zip, ada);
    assert.equal(inventory.status, 200, JSON.stringify(inventory.body));
    assert.match(JSON.stringify(inventory.body), /Store 482/);
    assert.match(JSON.stringify(inventory.body), /October 15/);
    assert.doesNotMatch(JSON.stringify(inventory.body), /binary image/);
    const member = await mcpCall("drive_archive_read", { ...zip, path: "plan/brief.md" });
    assert.match(JSON.stringify(member.content), /Store 482/);
    assert.doesNotMatch(JSON.stringify(member.content), /October 15/);
    assert.equal((await capability("drive.archive.read", { ...zip, path: "../secret" }, ada)).status, 400);
    for (const reader of [grace.headers, bob]) assert.ok([403, 404].includes((await capability("drive.archive.read", zip, reader)).status));
    assert.equal((await capability("authorization.protection.set", { resource: { type: "drive.file", id: zip.id } }, ada)).status, 200);
    assert.equal((await capability("drive.archive.read", zip, ada)).status, 403);

    // Direct bounded read over HTTP
    const pdfReadRes = await capability("drive.pdf.read", { id: pdfId }, ada);
    assert.equal(pdfReadRes.status, 200, JSON.stringify(pdfReadRes.body));
    const pdfRead = pdfReadRes.body as PdfReadResult;
    assert.equal(pdfRead.file.pageCount, 2);
    assert.equal(pdfRead.pages.length, 2);
    assert.match(pdfRead.pages[0].text, /October 15/);
    assert.match(pdfRead.pages[1].text, /rotate every 30 days/);

    // Grounded Q&A over HTTP
    await stubReset();
    await stubScript([{
      text: JSON.stringify({
        answer: "The launch date is October 15 with a budget of 450,000 USD, and keys rotate every 30 days.",
        citations: [
          { page: 1, excerpt: "Launch date is October 15 with budget 450000 USD." },
          { page: 2, excerpt: "All keys rotate every 30 days under team Operations." },
        ],
      }),
    }]);
    const askRes = await capability("drive.pdf.ask", { id: pdfId, question: "When is launch and how often do keys rotate?" }, ada);
    assert.equal(askRes.status, 200, JSON.stringify(askRes.body));
    const askBody = askRes.body as PdfAskResult;
    assert.equal(askBody.mode, "ask");
    assert.match(askBody.answer, /October 15/);
    assert.equal(askBody.citations.length, 2);
    assert.equal(askBody.citations[0].page, 1);
    assert.equal(askBody.citations[1].page, 2);

    // Summarize PDF over MCP
    await stubScript([{
      text: JSON.stringify({
        answer: "Summary: Launch on October 15 ($450k budget); Operations rotates keys every 30 days.",
        citations: [{ page: 1, excerpt: "Annual Launch Plan: Launch date is October 15" }],
      }),
    }]);
    const mcpAsk = await mcpCall("drive_pdf_ask", { id: pdfId, mode: "summarize" });
    assert.ok(!mcpAsk.isError, JSON.stringify(mcpAsk));
    const mcpAskJson = (mcpAsk.structuredContent ?? JSON.parse(mcpAsk.content?.[0]?.text ?? "{}")) as PdfAskResult;
    assert.equal(mcpAskJson.mode, "summarize");
    assert.equal(mcpAskJson.citations[0].page, 1);

    // Unauthorized same-org member (Grace) and cross-org user (Bob) are refused BEFORE any model call!
    await stubReset();
    const graceAsk = await capability("drive.pdf.ask", { id: pdfId, question: "Secret?" }, grace.headers);
    assert.ok(graceAsk.status === 403 || graceAsk.status === 404, `expected 403/404 for Grace, got ${graceAsk.status}`);
    const bobAsk = await capability("drive.pdf.ask", { id: pdfId, question: "Cross org?" }, bob);
    assert.ok(bobAsk.status === 403 || bobAsk.status === 404, `expected 403/404 for Bob, got ${bobAsk.status}`);
    assert.equal((await stubRequests()).length, 0, "no model request may fire on unauthorized PDF access");

    // Non-PDF file is refused with 400
    const txtUpload = await uploadBytes(ada, "notes.txt", null, Buffer.from("plain text"), "text/plain");
    assert.equal(txtUpload.status, 200);
    const nonPdfRes = await capability("drive.pdf.ask", { id: txtUpload.id!, question: "What is this?" }, ada);
    assert.equal(nonPdfRes.status, 400);

    // Protected PDF is refused before touching any model
    const protectedFolder = (await capability("drive.folder.create", { name: "Vaulted PDFs" }, ada)).body as { id: string };
    const protectedPdf = await uploadBytes(ada, "Protected.pdf", protectedFolder.id, pdfBytes, "application/pdf");
    assert.equal(protectedPdf.status, 200);
    const protectRes = await capability("authorization.protection.set", {
      resource: { type: "drive.file", id: protectedFolder.id },
      reverifyHours: 1,
    }, ada);
    assert.equal(protectRes.status, 200, JSON.stringify(protectRes.body));
    await stubReset();
    const askProtected = await capability("drive.pdf.ask", { id: protectedPdf.id!, question: "Read it" }, ada);
    assert.equal(askProtected.status, 403);
    assert.equal((await stubRequests()).length, 0, "protected PDF must never be sent to any model");

    // ------------------------------------------------------------------
    // 2. DRV-BP-002: Spoken audio summary of a PDF + 20/day allowance
    // ------------------------------------------------------------------
    await stubReset();
    await stubScript([{
      text: JSON.stringify({
        summary: "LaunchPlan outlines an October 15 launch with a 450 thousand dollar budget and 30 day key rotation.",
        citations: [{ page: 1, excerpt: "Launch date is October 15" }],
      }),
    }]);
    const spokenRes = await capability("drive.pdf.spoken", { id: pdfId, saveToDrive: true }, ada);
    assert.equal(spokenRes.status, 200, JSON.stringify(spokenRes.body));
    const spoken = spokenRes.body as PdfSpokenResult;
    assert.equal(spoken.mediaType, "audio/wav");
    assert.ok(spoken.bytes > 44);
    assert.equal(Buffer.from(spoken.audio, "base64").subarray(0, 4).toString("latin1"), "RIFF");
    assert.ok(spoken.savedFile?.id, "audio summary file saved beside PDF");
    assert.match(spoken.savedFile!.name, /LaunchPlan \(Audio summary\)\.wav/);

    // Check 20/day allowance status and enforce limit
    const allowRes = await capability("models.allowances.get", { allowance: "pdfSpokenSummary" }, ada);
    assert.equal(allowRes.status, 200);
    const pdfAllow = (allowRes.body as { allowances: { id: string; limit: number; used: number; remaining: number; period: string }[] }).allowances[0];
    assert.equal(pdfAllow.period, "day");
    assert.equal(pdfAllow.limit, 20);
    assert.equal(pdfAllow.used, 1);
    assert.equal(pdfAllow.remaining, 19);

    await setSetting("models.allowance.pdfSpokenSummary", 1);
    const overSpoken = await capability("drive.pdf.spoken", { id: pdfId }, ada);
    assert.equal(overSpoken.status, 429, `expected 429 allowance limit, got ${overSpoken.status}: ${JSON.stringify(overSpoken.body)}`);
    await setSetting("models.allowance.pdfSpokenSummary", 20);

    // ------------------------------------------------------------------
    // 3. DRV-BP-003: AI-assisted Drive organization preview-before-apply
    // ------------------------------------------------------------------
    const orgFolder = (await capability("drive.folder.create", { name: "Inbox To Organize" }, ada)).body as { id: string };
    const fBudget = (await capability("office.document.create", { kind: "doc", name: "Q4 Budget Report", folder: orgFolder.id, text: "Budget numbers" }, ada)).body as { id: string };
    const fDesign = (await capability("office.document.create", { kind: "doc", name: "Brand Spec", folder: orgFolder.id, text: "Design tokens" }, ada)).body as { id: string };
    const labelDef = (await capability("drive.label.definition.create", {
      name: "Finance", description: "Financial documents", color: "green", fields: [],
    }, ada)).body as { id: string };

    await stubReset();
    await stubScript([{
      text: JSON.stringify({
        summary: "Group financial reports into Finance Reports and apply the Finance classification label.",
        newFolders: [{ tempId: "nf-fin", name: "Finance Reports", parentId: orgFolder.id }],
        actions: [
          { fileId: fBudget.id, targetNewFolderTempId: "nf-fin", labelId: labelDef.id, reason: "Quarterly financial budget document" },
        ],
      }),
    }]);

    const previewRes = await capability("drive.ai.organize.preview", { folderId: orgFolder.id, instructions: "Group finance docs" }, ada);
    assert.equal(previewRes.status, 200, JSON.stringify(previewRes.body));
    const plan = previewRes.body as DriveOrganizePlan;
    assert.equal(plan.newFolders.length, 1);
    assert.equal(plan.actions.length, 1);
    assert.equal(plan.actions[0].fileId, fBudget.id);
    assert.equal(plan.actions[0].labelId, labelDef.id);

    // Preview MUST NOT move or create anything!
    const beforeApply = (await capability("drive.file.list", { folder: orgFolder.id }, ada)).body as { id: string; name: string }[];
    assert.equal(beforeApply.some((item) => item.name === "Finance Reports"), false, "preview must not create folders");
    assert.equal(beforeApply.some((item) => item.id === fBudget.id), true, "preview must not move files");

    // 30/month allowance tracked
    const orgAllowRes = await capability("models.allowances.get", { allowance: "driveOrganize" }, ada);
    assert.equal(orgAllowRes.status, 200);
    const orgAllow = (orgAllowRes.body as { allowances: { limit: number; used: number; period: string }[] }).allowances[0];
    assert.equal(orgAllow.period, "month");
    assert.equal(orgAllow.limit, 30);
    assert.equal(orgAllow.used, 1);

    // Apply without confirm: true is refused; another user (Grace) cannot apply Ada's plan
    const unconfirmed = await capability("drive.ai.organize.apply", { planId: plan.planId, confirm: false }, ada);
    assert.equal(unconfirmed.status, 400);
    const wrongUser = await capability("drive.ai.organize.apply", { planId: plan.planId, confirm: true }, grace.headers);
    assert.equal(wrongUser.status, 404);

    // Apply with confirm: true over MCP -> creates folder, moves file, applies label
    const mcpApply = await mcpCall("drive_ai_organize_apply", { planId: plan.planId, confirm: true });
    assert.ok(!mcpApply.isError, JSON.stringify(mcpApply));
    const applied = (mcpApply.structuredContent ?? JSON.parse(mcpApply.content?.[0]?.text ?? "{}")) as DriveOrganizeApplyResult;
    assert.equal(applied.createdFolders.length, 1);
    assert.equal(applied.moved.length, 1);
    assert.equal(applied.moved[0].fileId, fBudget.id);
    assert.equal(applied.moved[0].targetFolderId, applied.createdFolders[0].id);
    assert.equal(applied.labeled.length, 1);
    assert.equal(applied.labeled[0].labelId, labelDef.id);

    // Replaying an already-applied plan returns 409 conflict
    const replay = await capability("drive.ai.organize.apply", { planId: plan.planId, confirm: true }, ada);
    assert.equal(replay.status, 409);

    // Verify fDesign stayed untouched in orgFolder
    const afterApply = (await capability("drive.file.list", { folder: orgFolder.id }, ada)).body as { id: string }[];
    assert.equal(afterApply.some((item) => item.id === fDesign.id), true);

    // ------------------------------------------------------------------
    // 4. DRV-BP-006: Per-shared-drive quotas & hard item/depth/member limits
    // ------------------------------------------------------------------
    const driveARes = await capability("drive.drive.create", { name: "Engineering Drive" }, ada);
    assert.equal(driveARes.status, 200, JSON.stringify(driveARes.body));
    const driveA = driveARes.body as { id: string };
    const driveBRes = await capability("drive.drive.create", { name: "Operations Drive" }, ada);
    assert.equal(driveBRes.status, 200, JSON.stringify(driveBRes.body));
    const driveB = driveBRes.body as { id: string };

    // Set tight 3000-byte quota on Engineering Drive
    const setDriveQuota = await capability("admin.storage.limits.set", {
      driveLimit: { driveId: driveA.id, limitBytes: 3000 },
    }, ada);
    assert.equal(setDriveQuota.status, 200, JSON.stringify(setDriveQuota.body));

    // Upload 2500 bytes -> crosses 80% warning threshold cleanly
    const up1 = await uploadBytes(ada, "part1.bin", driveA.id, Buffer.alloc(2500, 65), "application/octet-stream");
    assert.equal(up1.status, 200, JSON.stringify(up1.body));
    const driveStorageRes = await capability("drive.drive.storage.get", { id: driveA.id }, ada);
    assert.equal(driveStorageRes.status, 200, JSON.stringify(driveStorageRes.body));
    const driveStorage = driveStorageRes.body as SharedDriveStorageStatus;
    assert.equal(driveStorage.usedBytes, 2500);
    assert.equal(driveStorage.limitBytes, 3000);
    assert.equal(driveStorage.status, "warning");

    // Cross-org user Bob cannot inspect Engineering Drive storage
    const bobStorage = await capability("drive.drive.storage.get", { id: driveA.id }, bob);
    assert.equal(bobStorage.status, 404);

    // Second upload of 1000 bytes exceeds 3000-byte shared-drive quota -> 403 STORAGE_QUOTA_EXCEEDED
    const upOver = await uploadBytes(ada, "over.bin", driveA.id, Buffer.alloc(1000, 66), "application/octet-stream");
    assert.equal(upOver.status, 403);
    assert.equal((upOver.body as { detail?: { reason?: string } }).detail?.reason, STORAGE_QUOTA_EXCEEDED);

    // Moving a 1000-byte personal file into quota-capped Engineering Drive -> refused with STORAGE_QUOTA_EXCEEDED!
    const personalBin = await uploadBytes(ada, "personal-1k.bin", null, Buffer.alloc(1000, 67), "application/octet-stream");
    assert.equal(personalBin.status, 200);
    const moveOver = await capability("drive.file.update", { id: personalBin.id!, folder: driveA.id }, ada);
    assert.equal(moveOver.status, 403);
    assert.equal((moveOver.body as { detail?: { reason?: string } }).detail?.reason, STORAGE_QUOTA_EXCEEDED);

    // Copying inside quota-capped Engineering Drive -> refused with STORAGE_QUOTA_EXCEEDED!
    const copyOver = await capability("drive.file.copy", { id: up1.id! }, ada);
    assert.equal(copyOver.status, 403);
    assert.equal((copyOver.body as { detail?: { reason?: string } }).detail?.reason, STORAGE_QUOTA_EXCEEDED);

    // Trash & permanently delete frees quota space
    assert.equal((await capability("drive.file.trash", { id: up1.id! }, ada)).status, 200);
    const delRes = await env.call("DELETE", routes.file(up1.id!), undefined, ada);
    assert.equal(delRes.status, 200);
    // Clear shared-drive quota so remaining tests run cleanly
    assert.equal((await capability("admin.storage.limits.set", { driveLimit: { driveId: driveA.id, limitBytes: null } }, ada)).status, 200);

    // Shared-drive hard limits: maxItems=2, maxDepth=2, maxMembers=2
    await setSetting("files.sharedDriveMaxItems", 2);
    await setSetting("files.sharedDriveMaxDepth", 2);
    await setSetting("files.sharedDriveMaxMembers", 2);
    const lvl1 = (await capability("drive.folder.create", { name: "Level 1", folder: driveA.id }, ada)).body as { id: string };
    const lvl2 = (await capability("drive.folder.create", { name: "Level 2", folder: lvl1.id }, ada)).body as { id: string };
    // 3rd item hits SHARED_DRIVE_ITEM_LIMIT
    const itemLimitHit = await capability("drive.folder.create", { name: "Item 3", folder: driveA.id }, ada);
    assert.equal(itemLimitHit.status, 400);
    assert.equal((itemLimitHit.body as { detail?: { reason?: string } }).detail?.reason, "SHARED_DRIVE_ITEM_LIMIT");
    // Raise item limit so we can test depth limit at level 3
    await setSetting("files.sharedDriveMaxItems", 100);
    const depthLimitHit = await capability("drive.folder.create", { name: "Level 3", folder: lvl2.id }, ada);
    assert.equal(depthLimitHit.status, 400);
    assert.equal((depthLimitHit.body as { detail?: { reason?: string } }).detail?.reason, "SHARED_DRIVE_DEPTH_LIMIT");
    // 2nd member (Grace) succeeds, 3rd member (Alan) hits SHARED_DRIVE_MEMBER_LIMIT
    assert.equal((await capability("drive.drive.member.add", { id: driveA.id, userId: grace.id, role: "contributor" }, ada)).status, 200);
    const memberLimitHit = await capability("drive.drive.member.add", { id: driveA.id, userId: alan.id, role: "viewer" }, ada);
    assert.equal(memberLimitHit.status, 400);
    assert.equal((memberLimitHit.body as { detail?: { reason?: string } }).detail?.reason, "SHARED_DRIVE_MEMBER_LIMIT");
    // Restore limits
    await setSetting("files.sharedDriveMaxDepth", 20);
    await setSetting("files.sharedDriveMaxMembers", 600);

    // ------------------------------------------------------------------
    // 5. DRV-BP-005: Creation group/department exceptions, personal-move policy,
    //    cross-drive moves, batch moves, and RETENTION_PORT legal hold
    // ------------------------------------------------------------------
    const teamGroup = (await capability("organization.group.save", { name: "Shared Drive Creators" }, ada)).body as { id: string };
    assert.equal((await capability("organization.group.add", { id: teamGroup.id, kind: "user", member: grace.id }, ada)).status, 200);
    const researchDept = (await capability("organization.department.create", { name: "Research" }, ada)).body as { id: string };
    assert.equal((await capability("organization.member.departments.set", { userId: alan.id, primaryDepartmentId: researchDept.id }, ada)).status, 200);

    // Turn off org-wide shared drive creation -> Alan is refused, then grant BOTH a group exception (Grace) AND a department exception (Alan's Research dept)!
    await setSetting("files.allowSharedDriveCreation", false, "organization");
    const alanPolicy = (await capability("drive.policy.shareddrive.get", {}, alan.headers)).body as SharedDrivePolicy;
    assert.equal(alanPolicy.allowSharedDriveCreation, false);
    const alanCreateRefused = await capability("drive.drive.create", { name: "Alan Denied" }, alan.headers);
    assert.equal(alanCreateRefused.status, 403);

    await setSetting("files.allowSharedDriveCreation", true, "group", teamGroup.id);
    const gracePolicy = (await capability("drive.policy.shareddrive.get", {}, grace.headers)).body as SharedDrivePolicy;
    assert.equal(gracePolicy.allowSharedDriveCreation, true);
    const graceDrive = await capability("drive.drive.create", { name: "Grace Exception Drive" }, grace.headers);
    assert.equal(graceDrive.status, 200, JSON.stringify(graceDrive.body));

    await setSetting("files.allowSharedDriveCreation", true, "department", researchDept.id);
    const alanDeptPolicy = (await capability("drive.policy.shareddrive.get", {}, alan.headers)).body as SharedDrivePolicy;
    assert.equal(alanDeptPolicy.allowSharedDriveCreation, true);
    const alanDeptDrive = await capability("drive.drive.create", { name: "Alan Dept Drive" }, alan.headers);
    assert.equal(alanDeptDrive.status, 200, JSON.stringify(alanDeptDrive.body));

    await setSetting("files.allowSharedDriveCreation", true, "organization");

    // Personal-to-shared-drive move policy
    await setSetting("files.allowPersonalMoveToSharedDrive", false, "organization");
    const blockedPersonalMove = await capability("drive.file.update", { id: personalBin.id!, folder: driveA.id }, ada);
    assert.equal(blockedPersonalMove.status, 403);
    assert.equal((blockedPersonalMove.body as { detail?: { reason?: string } }).detail?.reason, "personal_move_to_shared_drive_disabled");
    await setSetting("files.allowPersonalMoveToSharedDrive", true, "organization");

    // Now move personalBin into driveA succeeds
    assert.equal((await capability("drive.file.update", { id: personalBin.id!, folder: driveA.id }, ada)).status, 200);

    // Contributor (Grace) CANNOT move files out of driveA into driveB
    assert.equal((await capability("drive.drive.member.add", { id: driveB.id, userId: grace.id, role: "manager" }, ada)).status, 200);
    const contribMoveOut = await capability("drive.file.update", { id: personalBin.id!, folder: driveB.id }, grace.headers);
    assert.equal(contribMoveOut.status, 403);

    // Active RETENTION_PORT legal hold on driveA blocks moving personalBin out of driveA!
    const holdRes = await capability("admin.retention.hold.create", {
      name: "Audit Hold", app: "drive", targetResources: [driveA.id], reason: "Litigation preservation",
    }, ada);
    assert.equal(holdRes.status, 200, JSON.stringify(holdRes.body));
    const holdId = (holdRes.body as { id: string }).id;

    const heldMove = await capability("drive.file.update", { id: personalBin.id!, folder: driveB.id }, ada);
    assert.equal(heldMove.status, 403);
    assert.equal((heldMove.body as { detail?: { reason?: string } }).detail?.reason, "LEGAL_HOLD");

    const heldBatch = (await capability("drive.file.move.batch", { ids: [personalBin.id!], folder: driveB.id }, ada)).body as DriveBatchMoveResult;
    assert.equal(heldBatch.moved.length, 0);
    assert.equal(heldBatch.failed.length, 1);
    assert.equal(heldBatch.failed[0].code, "forbidden");

    // Release legal hold -> batch cross-drive move transfers file & folder atomically over MCP!
    assert.equal((await capability("admin.retention.hold.release", { id: holdId, reason: "Matter closed" }, ada)).status, 200);
    const mcpBatch = await mcpCall("drive_file_move_batch", { ids: [personalBin.id!, lvl1.id], folder: driveB.id });
    assert.ok(!mcpBatch.isError, JSON.stringify(mcpBatch));
    const batchResult = (mcpBatch.structuredContent ?? JSON.parse(mcpBatch.content?.[0]?.text ?? "{}")) as DriveBatchMoveResult;
    assert.equal(batchResult.moved.length, 2, JSON.stringify(batchResult));
    assert.equal(batchResult.failed.length, 0);
    assert.equal(batchResult.moved[0].driveId, driveB.id);
  });
}
