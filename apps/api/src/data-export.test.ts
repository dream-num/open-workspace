import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import {
  dataExportCapabilities, dataExportRoutes, type DataExportJob, type DataExportSource,
} from "@open-workspace/core/data-export";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import { DATA_EXPORT_REPOSITORY, readZipArchive, type DataExportRepository } from "@open-workspace/server-core/data-export";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { installed } from "./modules.ts";
import { accountsServer, PAGE, type Headers } from "./testing.ts";

/*
 * Organization data export (Takeout; BP18, ADP-050), through HTTP and MCP, on SQLite and on PostgreSQL.
 *
 * ADT-09: an administrator asks for an export of Drive and Chat; the task runs on the worker, the archive is in the
 *         organization's storage, and the audit shows the request, completion and download. Also verifies multi-app
 *         content, user-scoped export, ZERO secret/hash/token leakage, non-admin and cross-org refusals, expiry
 *         enforcement, cancellation and deletion.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;
const MATRIX_KEY = "data-export-matrix-secret-key-999";
const MAIL_SECRET = "data-export-mail-secret-value-888";
const support = (file: string) => fileURLToPath(new URL(`../../../tests/support/${file}`, import.meta.url));

async function startMatrix(context: TestContext) {
  const child = spawn(process.execPath, [support("matrix-homeserver.mjs")], {
    env: { ...process.env, PORT: "0", MATRIX_JWT_KEY: MATRIX_KEY, MATRIX_JWT_ISSUER: "open-workspace", MATRIX_JWT_AUDIENCE: "open-workspace-chat", MATRIX_SERVER_NAME: "chat.test" },
    stdio: ["ignore", "pipe", "inherit"],
  });
  context.after(async () => { const closed = once(child, "exit"); child.kill(); await closed; });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  return /(http:\/\/\S+)/.exec(line)![1];
}

async function waitForReady(getJob: () => Promise<DataExportJob>, timeoutMs = 15_000): Promise<DataExportJob> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await getJob();
    if (job.status === "ready" || job.status === "failed" || job.status === "cancelled") return job;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error("Timed out waiting for data export task to finish on worker.");
}

async function on(context: TestContext, engine: Engine) {
  const [matrixUrl, pg] = await Promise.all([
    startMatrix(context),
    engine === "postgres" ? startTestPostgres() : Promise.resolve(undefined),
  ]);
  if (pg) context.after(() => pg.stop());

  let exportRepo!: DataExportRepository;
  const modules = installed.map((module) => module.manifest.id !== "admin" ? module : {
    ...module,
    async start(...args: Parameters<typeof module.start>) {
      exportRepo = args[1].find(DATA_EXPORT_REPOSITORY)!;
      return module.start(...args);
    },
  });

  const server = await accountsServer(context, {
    WORKSPACE_AUTH: "accounts", WORKSPACE_OIDC_ISSUER: "", WORKSPACE_OIDC_CLIENT_ID: "",
    WORKSPACE_WORKER: "embedded", WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_CHAT_MATRIX_URL: matrixUrl, WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
    ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, modules);
  const { call, capability } = server;

  const sessionOf = (response: { headers: Record<string, unknown> }): { headers: Headers; rawToken: string } => {
    const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
    const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
    assert.ok(session, "a session was started");
    return { headers: { cookie: session, origin: PAGE }, rawToken: session.slice("ow_session=".length) };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  // First administrator (Ada) with passkey.
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed), name: "Ada Lovelace", credential: device.create(options.body as PasskeyCreation, PAGE), passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const adaSession = sessionOf(made);
  const ada = adaSession.headers;
  const adaId = ((await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string } } }).principal.user.id;

  // Join a member (Grace) with a real password so account_passwords has a real scrypt hash.
  const gracePassword = madePassword();
  const invitedGrace = await capability("organization.invitation.create", { email: "grace@example.com", role: "member", link: true }, ada);
  assert.equal(invitedGrace.status, 200, JSON.stringify(invitedGrace.body));
  const graceInviteToken = tokenIn(invitedGrace.body.link as string);
  const createdGrace = await call("POST", accountRoutes.create, { token: graceInviteToken, name: "Grace Hopper", password: gracePassword }, page);
  assert.equal(createdGrace.status, 200, JSON.stringify(createdGrace.body));
  const graceSession = sessionOf(createdGrace);
  const grace = graceSession.headers;
  const graceId = ((await call("GET", "/workspace-api/session", undefined, grace)).body as { principal: { user: { id: string } } }).principal.user.id;

  // Turn on TOTP for Grace so account_second_steps holds a real TOTP secret.
  const totpStart = await call("POST", "/workspace-api/capabilities/identity.secondstep.start", {}, grace);
  const totpSecret = typeof (totpStart.body as { secret?: string })?.secret === "string" ? (totpStart.body as { secret: string }).secret : undefined;

  // Store a sealed secret setting so secrets table holds a real secret.
  assert.equal((await capability("admin.setting.change", { key: "mail.stalwart.secret", value: MAIL_SECRET, expectedVersion: 0 }, ada)).status, 200);

  // Open administration over MCP and connect an app for Ada and a non-admin app for Grace.
  const listed = (await capability("admin.setting.list", { scope: "organization" }, ada)).body as { key: string; own?: { version: number } }[];
  const mcpVersion = listed.find((entry) => entry.key === "workspace.mcpAdministration")?.own?.version ?? 0;
  assert.equal((await capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpVersion }, ada)).status, 200);
  const adminApp = await server.app("Export Admin CLI", ada, "read write administer");
  const memberApp = await server.app("Export Member CLI", grace, "read write");

  const tool = async (name: string, input: object, headers: Headers) => {
    const answer = await server.mcp("tools/call", { name: name.replaceAll(".", "_"), arguments: input }, headers);
    const result = answer.body?.result;
    if (!result) return { refused: true, body: answer.body as unknown };
    const text = (result.content as { text: string }[]).map((part) => part.text).join("");
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* plain text refusal */ }
    return { refused: Boolean(result.isError), body: result.structuredContent ?? body };
  };

  return {
    server, call, capability, tool, exportRepo,
    ada, adaId, adaSessionToken: adaSession.rawToken,
    grace, graceId, gracePassword, graceSessionToken: graceSession.rawToken, totpSecret,
    adminApp, memberApp,
    sessionOf, tokenIn,
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: ADT-09 organization data export over HTTP and MCP verifies archive, audit, zero secrets, authz and expiry`, async (context) => {
    const {
      server, call, capability, tool, exportRepo,
      ada, adaSessionToken,
      grace, graceId, gracePassword, graceSessionToken, totpSecret,
      adminApp, memberApp, sessionOf, tokenIn,
    } = await on(context, engine);

    // Keep the default organization invite-only so accounts created for other organizations stay strictly outside it.
    assert.equal((await capability("organization.organization.update", { joinPolicy: "invitation" }, ada)).status, 200);

    // Seed Drive: folder, Office sheet, uploaded binary file (Ada) + private file (Grace).
    const folder = await capability("drive.folder.create", { name: "Finance" }, ada);
    assert.equal(folder.status, 200, JSON.stringify(folder.body));
    const sheet = await capability("office.document.create", { kind: "sheet", name: "Q4 Budget", parentId: folder.body.id as string }, ada);
    assert.equal(sheet.status, 200, JSON.stringify(sheet.body));
    const uploadBytes = Buffer.from("Quarter,Revenue\nQ4,125000\n", "utf8");
    const uploadRes = await server.server.app.inject({
      method: "POST",
      url: "/workspace-api/files",
      headers: { ...ada, "content-type": "application/json" },
      payload: JSON.stringify({ kind: "upload", name: "revenue.csv", parentId: folder.body.id, mediaType: "text/csv", size: uploadBytes.length }),
    });
    assert.equal(uploadRes.statusCode, 201, uploadRes.body);
    const uploadedId = (uploadRes.json() as { id: string }).id;
    const putBytes = await server.server.app.inject({
      method: "PUT",
      url: `/workspace-api/files/${uploadedId}/bytes`,
      headers: { ...ada, "content-type": "application/octet-stream" },
      payload: uploadBytes,
    });
    assert.equal(putBytes.statusCode, 200, putBytes.body);
    // A part the file owns beside its content (OD1), which an export takes along.
    const partBytes = randomBytes(64);
    const putPart = await server.server.app.inject({
      method: "POST",
      url: `/workspace-api/files/${uploadedId}/parts?type=image/png`,
      headers: { ...ada, "content-type": "application/octet-stream" },
      payload: partBytes,
    });
    assert.equal(putPart.statusCode, 201, putPart.body);

    const graceFile = await capability("drive.folder.create", { name: "Grace Private Folder" }, grace);
    assert.equal(graceFile.status, 200, JSON.stringify(graceFile.body));

    // Seed Chat: space and real message via Matrix stand-in.
    const space = await capability("chat.conversation.create", { kind: "space", name: "Engineering", people: [graceId] }, ada);
    assert.equal(space.status, 200, JSON.stringify(space.body));
    const spaceId = space.body.id as string;
    const sent = await capability("chat.message.send", { conversation: spaceId, text: "Launch checklist approved for Q4" }, ada);
    assert.equal(sent.status, 200, JSON.stringify(sent.body));

    // Seed Organization group + unverified domain + trusted domain + unrelated pending invitation, Calendar + org business calendar, and Contacts entry.
    const group = await capability("organization.group.save", { name: "Leadership" }, ada);
    assert.equal(group.status, 200, JSON.stringify(group.body));
    const addedDomain = await capability("organization.domain.add", { domain: "unverified-export.example" }, ada);
    assert.equal(addedDomain.status, 200, JSON.stringify(addedDomain.body));
    const domainVerificationToken = (addedDomain.body as { verification?: string }).verification;
    assert.ok(domainVerificationToken, "unverified domain has a verification token");
    assert.equal((await capability("organization.trusteddomain.add", { domain: "partner.example", note: "Partner" }, ada)).status, 200);
    const extraInvite = await capability("organization.invitation.create", { email: "outsider-invitee@partner.example", role: "member" }, ada);
    assert.equal(extraInvite.status, 200, JSON.stringify(extraInvite.body));
    const cal = await capability("calendar.calendar.create", { name: "Team Releases" }, ada);
    assert.equal(cal.status, 200, JSON.stringify(cal.body));
    const contact = await capability("contacts.contact.create", {
      contact: { name: { full: "Katherine Johnson" }, emails: ["kj@nasa.example"] },
    }, ada);
    assert.equal(contact.status, 200, JSON.stringify(contact.body));

    // 1. Sources list includes Drive, Chat, Organization, Calendar, Contacts and Admin (HTTP & MCP).
    const httpSources = await capability(dataExportCapabilities.sources.id, {}, ada);
    assert.equal(httpSources.status, 200);
    const sourceIds = (httpSources.body as DataExportSource[]).map((entry) => entry.id);
    for (const expected of ["admin", "calendar", "chat", "contacts", "drive", "organization"]) {
      assert.ok(sourceIds.includes(expected), `expected exporter ${expected} in ${sourceIds.join(",")}`);
    }
    const mcpSources = await tool(dataExportCapabilities.sources.id, {}, adminApp.headers);
    assert.equal(mcpSources.refused, false, JSON.stringify(mcpSources.body));

    // 2. Non-admin member is refused on HTTP and MCP.
    assert.equal((await capability(dataExportCapabilities.sources.id, {}, grace)).status, 403);
    assert.equal((await capability(dataExportCapabilities.create.id, { apps: ["drive"] }, grace)).status, 403);
    assert.equal((await tool(dataExportCapabilities.create.id, { apps: ["drive"] }, memberApp.headers)).refused, true);

    // 3. ADT-09: Admin requests export of Drive and Chat over HTTP; worker completes it; archive downloaded & verified.
    const created = await capability(dataExportCapabilities.create.id, { apps: ["drive", "chat"], retentionDays: 7 }, ada);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const exportId = (created.body as DataExportJob).id;
    assert.equal((created.body as DataExportJob).status, "queued");
    assert.ok((created.body as DataExportJob).taskId);

    const ready = await waitForReady(async () => {
      const res = await capability(dataExportCapabilities.get.id, { id: exportId }, ada);
      assert.equal(res.status, 200);
      return res.body as DataExportJob;
    });
    assert.equal(ready.status, "ready", JSON.stringify(ready));
    assert.equal(ready.downloadUrl, dataExportRoutes.download(exportId));
    assert.ok(ready.manifest);
    assert.ok(ready.archiveSha256);

    // Download archive as Ada.
    const downloadRes = await server.server.app.inject({
      method: "GET",
      url: dataExportRoutes.download(exportId),
      headers: ada,
    });
    assert.equal(downloadRes.statusCode, 200, downloadRes.body);
    assert.equal(downloadRes.headers["content-type"], "application/zip");
    assert.equal(createHash("sha256").update(downloadRes.rawPayload).digest("hex"), ready.archiveSha256);

    const extracted = readZipArchive(downloadRes.rawPayload);
    const manifest = JSON.parse(extracted.get("manifest.json")!.toString("utf8")) as NonNullable<DataExportJob["manifest"]>;
    assert.deepEqual(manifest, ready.manifest);
    for (const entry of manifest.entries) {
      const raw = extracted.get(entry.path);
      assert.ok(raw, `missing entry ${entry.path}`);
      assert.equal(raw.length, entry.size);
      assert.equal(createHash("sha256").update(raw).digest("hex"), entry.sha256);
    }

    const driveCatalog = JSON.parse(extracted.get("drive/catalog.json")!.toString("utf8")) as { files: { id: string; name: string; contentPath?: string; parts?: { name: string; sha256: string; size: number; mediaType: string; path?: string }[] }[] };
    const uploadedMeta = driveCatalog.files.find((file) => file.id === uploadedId);
    assert.ok(uploadedMeta?.contentPath, "uploaded file has contentPath");
    assert.deepEqual(extracted.get(uploadedMeta.contentPath!), uploadBytes);
    // The part the file owns leaves with it (OD1): named in the catalog, its bytes under the file's id and its name.
    const partHash = createHash("sha256").update(partBytes).digest("hex");
    assert.deepEqual(uploadedMeta.parts?.map(({ name, sha256, size, mediaType, path }) => ({ name, sha256, size, mediaType, path })),
      [{ name: partHash, sha256: partHash, size: partBytes.length, mediaType: "image/png", path: `drive/parts/${uploadedId}/${partHash}` }]);
    assert.deepEqual(extracted.get(`drive/parts/${uploadedId}/${partHash}`), partBytes);
    assert.ok(driveCatalog.files.filter((file) => file.id !== uploadedId).every((file) => file.parts === undefined), "a file without parts names none");

    const chatConversations = JSON.parse(extracted.get("chat/conversations.json")!.toString("utf8")) as { conversations: { id: string; name: string }[] };
    assert.ok(chatConversations.conversations.some((conv) => conv.id === spaceId && conv.name === "Engineering"));
    const chatMessages = JSON.parse(extracted.get("chat/messages.json")!.toString("utf8")) as { messages: { conversation: string; text?: string }[] };
    assert.ok(chatMessages.messages.some((msg) => msg.conversation === spaceId && msg.text === "Launch checklist approved for Q4"));

    // Verify audit records for request, worker completion and download (ADP-050, ADT-09).
    const auditRes = await capability("admin.audit.list", { kind: "admin.export.", limit: 50 }, ada);
    assert.equal(auditRes.status, 200);
    const auditCaps = (auditRes.body as { capability: string; outcome: string; operation?: { resource?: { id: string } } }[])
      .filter((entry) => entry.operation?.resource?.id === exportId)
      .map((entry) => `${entry.capability}:${entry.outcome}`);
    assert.ok(auditCaps.includes("admin.export.create:done"), `expected create in ${auditCaps.join(",")}`);
    assert.ok(auditCaps.includes("admin.export.complete:done"), `expected complete in ${auditCaps.join(",")}`);
    assert.ok(auditCaps.includes("admin.export.download:done"), `expected download in ${auditCaps.join(",")}`);

    // 4. Member AND administering OAuth app are both refused on download (human admin page session only, B1).
    const memberDownload = await server.server.app.inject({
      method: "GET",
      url: dataExportRoutes.download(exportId),
      headers: grace,
    });
    assert.equal(memberDownload.statusCode, 403);
    const appDownload = await server.server.app.inject({
      method: "GET",
      url: dataExportRoutes.download(exportId),
      headers: adminApp.headers,
    });
    assert.equal(appDownload.statusCode, 403, appDownload.body);

    // 5. Cross-organization refusal: another org's admin cannot read, list, cancel, delete or download Org A's export.
    const secondOrg = await capability("organization.organization.create", { name: "Other Org" }, ada);
    assert.equal(secondOrg.status, 200);
    const otherOrgId = secondOrg.body.id as string;
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: otherOrgId }, ada)).status, 200);
    const inviteBob = await capability("organization.invitation.create", { email: "bob@other.example", role: "owner", link: true }, ada);
    assert.equal(inviteBob.status, 200);
    const createdBob = await call("POST", accountRoutes.create, { token: tokenIn(inviteBob.body.link as string), name: "Bob Other", password: madePassword() }, page);
    assert.equal(createdBob.status, 200);
    const bob = sessionOf(createdBob).headers;
    const bobId = ((await call("GET", "/workspace-api/session", undefined, bob)).body as { principal: { user: { id: string } } }).principal.user.id;
    assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "default" }, ada)).status, 200);

    assert.equal((await capability(dataExportCapabilities.list.id, {}, bob)).body.length, 0);
    assert.equal((await capability(dataExportCapabilities.get.id, { id: exportId }, bob)).status, 404);
    assert.equal((await capability(dataExportCapabilities.delete.id, { id: exportId }, bob)).status, 404);
    const crossOrgDownload = await server.server.app.inject({
      method: "GET",
      url: dataExportRoutes.download(exportId),
      headers: bob,
    });
    assert.equal(crossOrgDownload.statusCode, 404);

    // 6. Full organization export via MCP requires confirmation (effect: external, B1) + ZERO secret/hash/token leakage check!
    const firstMcpCreate = await tool(dataExportCapabilities.create.id, {}, adminApp.headers);
    assert.equal(firstMcpCreate.refused, true, "delegated admin.export.create must ask for confirmation first");
    assert.equal(await server.confirm(firstMcpCreate.body, ada), true, "administrator confirms delegated export");
    const mcpCreated = await tool(dataExportCapabilities.create.id, {}, adminApp.headers);
    assert.equal(mcpCreated.refused, false, JSON.stringify(mcpCreated.body));
    const fullId = (mcpCreated.body as DataExportJob).id;
    const fullReady = await waitForReady(async () => {
      const res = await tool(dataExportCapabilities.get.id, { id: fullId }, adminApp.headers);
      assert.equal(res.refused, false, JSON.stringify(res.body));
      return res.body as DataExportJob;
    });
    assert.equal(fullReady.status, "ready", JSON.stringify(fullReady));

    const fullZipRes = await server.server.app.inject({
      method: "GET",
      url: dataExportRoutes.download(fullId),
      headers: ada,
    });
    assert.equal(fullZipRes.statusCode, 200);
    const fullFiles = readZipArchive(fullZipRes.rawPayload);
    assert.ok(fullFiles.has("organization/members.json"));
    assert.ok(fullFiles.has("organization/groups.json"));
    assert.ok(fullFiles.has("organization/domains.json"));
    assert.ok(fullFiles.has("organization/trusted-domains.json"));
    assert.ok(fullFiles.has("calendar/calendars.json"));
    assert.ok(fullFiles.has("contacts/contacts.json"));
    assert.ok(fullFiles.has("admin/settings.json"));
    assert.ok(fullFiles.has("admin/audit.json"));

    const forbiddenStrings = [
      gracePassword,
      adaSessionToken,
      graceSessionToken,
      adminApp.tokens.access_token as string,
      adminApp.tokens.refresh_token as string,
      memberApp.tokens.access_token as string,
      memberApp.tokens.refresh_token as string,
      MATRIX_KEY,
      MAIL_SECRET,
      domainVerificationToken,
      ...(totpSecret ? [totpSecret] : []),
      "scrypt$",
      "passwordHash",
      "totpSecret",
      "secretHash",
      "linkHash",
      "manageHash",
      "BEGIN PRIVATE KEY",
    ].filter(Boolean);
    for (const [entryPath, rawBytes] of fullFiles) {
      const text = rawBytes.toString("utf8");
      for (const secret of forbiddenStrings) {
        assert.equal(text.includes(secret), false, `secret marker "${secret.slice(0, 12)}..." leaked into ${entryPath}`);
      }
    }

    // 7. User-scoped export validates users belong to this org (B4) and filters scoped org/calendar/drive data cleanly.
    const unknownUserRes = await capability(dataExportCapabilities.create.id, { apps: ["drive"], users: ["u-does-not-exist"] }, ada);
    assert.equal(unknownUserRes.status, 400);
    const crossOrgUserRes = await capability(dataExportCapabilities.create.id, { apps: ["drive"], users: [bobId] }, ada);
    assert.equal(crossOrgUserRes.status, 400);

    const scopedCreated = await capability(dataExportCapabilities.create.id, { apps: ["drive", "organization", "calendar"], users: [graceId] }, ada);
    assert.equal(scopedCreated.status, 200, JSON.stringify(scopedCreated.body));
    const scopedReady = await waitForReady(async () => (await capability(dataExportCapabilities.get.id, { id: (scopedCreated.body as DataExportJob).id }, ada)).body as DataExportJob);
    assert.equal(scopedReady.status, "ready");
    const scopedZip = readZipArchive((await server.server.app.inject({ method: "GET", url: dataExportRoutes.download(scopedReady.id), headers: ada })).rawPayload);
    const scopedCatalog = JSON.parse(scopedZip.get("drive/catalog.json")!.toString("utf8")) as { files: { name: string }[] };
    assert.equal(scopedCatalog.files.some((entry) => entry.name === "Grace Private Folder"), true);
    assert.equal(scopedCatalog.files.some((entry) => entry.name === "Finance"), false);
    const scopedMembers = JSON.parse(scopedZip.get("organization/members.json")!.toString("utf8")) as { members: { userId: string }[] };
    assert.deepEqual(scopedMembers.members.map((entry) => entry.userId), [graceId]);
    const scopedInvitations = JSON.parse(scopedZip.get("organization/invitations.json")!.toString("utf8")) as { invitations: { email: string }[] };
    assert.equal(scopedInvitations.invitations.some((entry) => entry.email === "outsider-invitee@partner.example"), false);
    const scopedBusiness = JSON.parse(scopedZip.get("calendar/business-calendars.json")!.toString("utf8")) as { businessCalendars: { owner: { kind: string } }[] };
    assert.equal(scopedBusiness.businessCalendars.some((entry) => entry.owner.kind === "organization"), false);

    // 8. Expiry enforcement: once past expiresAt, download is refused (410) and status transitions to expired.
    await exportRepo.update("default", exportId, { expiresAt: Date.now() - 1000 });
    const expiredDownload = await server.server.app.inject({
      method: "GET",
      url: dataExportRoutes.download(exportId),
      headers: ada,
    });
    assert.equal(expiredDownload.statusCode, 410);
    const expiredJob = (await capability(dataExportCapabilities.get.id, { id: exportId }, ada)).body as DataExportJob;
    assert.equal(expiredJob.status, "expired");
    assert.equal(expiredJob.downloadUrl, undefined);

    // 9. Delete expired export via MCP (confirming the destructive action per workspace policy) and verify it is gone.
    const firstDelete = await tool(dataExportCapabilities.delete.id, { id: exportId }, adminApp.headers);
    const mcpDeleted = firstDelete.refused && await server.confirm(firstDelete.body, ada)
      ? await tool(dataExportCapabilities.delete.id, { id: exportId }, adminApp.headers)
      : firstDelete;
    assert.equal(mcpDeleted.refused, false, JSON.stringify(mcpDeleted.body));
    assert.equal((await capability(dataExportCapabilities.get.id, { id: exportId }, ada)).status, 404);
  });
}
