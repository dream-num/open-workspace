import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test, type TestContext } from "node:test";
import { crc32, deflateRawSync } from "node:zlib";
import { openBlobStores } from "@open-workspace/connector-storage";
import { accountRoutes, type PasskeyCreation } from "@open-workspace/core/accounts";
import {
  EXPORT_IMPORT_MAX_ACTIVE_PREVIEWS_PER_USER,
  EXPORT_IMPORT_PREVIEW_TTL_MS,
  exportImportCapabilities,
  type ExportImportJob,
} from "@open-workspace/core/export-import";
import { serviceAccountCapabilities, type ServiceAccountIssue } from "@open-workspace/core/service-account";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { softwareAuthenticator } from "@open-workspace/identity-server/authenticator";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { createZipArchive } from "@open-workspace/server-core/data-export";
import { EXPORT_IMPORT_AREA, purgeExpiredImportPreviews } from "@open-workspace/server-core/export-import/repository";
import { nameFirstAdministrator } from "./first-administrator.ts";
import { accountsServer, bearer, PAGE, type Headers } from "./testing.ts";

/*
 * BP53: File-based export importers (Google Takeout, Feishu, DingTalk, generic files / .ics / .vcf),
 * dry-run preview -> queued worker execution, calendar.ics.import, self-service vs admin-for-member
 * with audit log verification, BP26 storage quota enforcement, zip-slip/zip-bomb defense, guest refusal,
 * cross-user 404, and cross-org isolation — over HTTP and MCP on BOTH SQLite and PostgreSQL.
 */

type Engine = "sqlite" | "postgres";
const page: Headers = { origin: PAGE };
const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

function makeSimpleXlsx(rows: string[][]): Buffer {
  const shared: string[] = [];
  const sharedIdx = new Map<string, number>();
  const intern = (s: string): number => {
    const existing = sharedIdx.get(s);
    if (existing !== undefined) return existing;
    const idx = shared.length;
    shared.push(s);
    sharedIdx.set(s, idx);
    return idx;
  };
  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const colName = (index: number): string => {
    let n = index + 1;
    let out = "";
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  };
  const rowXml = rows.map((row, rIdx) => {
    const cells = row.map((cell, cIdx) => `<c r="${colName(cIdx)}${rIdx + 1}" t="s"><v>${intern(cell)}</v></c>`).join("");
    return `<row r="${rIdx + 1}">${cells}</row>`;
  }).join("");
  const sharedXml = `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${shared.length}" uniqueCount="${shared.length}">${shared.map((s) => `<si><t>${esc(s)}</t></si>`).join("")}</sst>`;
  const sheetXml = `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rowXml}</sheetData></worksheet>`;
  const workbookXml = `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Contacts" sheetId="1" r:id="rId1"/></sheets></workbook>`;
  const relsXml = `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`;
  return createZipArchive([
    { path: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { path: "xl/_rels/workbook.xml.rels", data: Buffer.from(relsXml, "utf8") },
    { path: "xl/sharedStrings.xml", data: Buffer.from(sharedXml, "utf8") },
    { path: "xl/worksheets/sheet1.xml", data: Buffer.from(sheetXml, "utf8") },
  ]);
}

function buildRawMaliciousZip(entries: { name: string; data: Buffer; externalAttrs?: number; method?: 0 | 8 }[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const method = entry.method ?? 8;
    const payload = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const checksum = crc32(entry.data) >>> 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, payload);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE((3 << 8) | 20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(entry.externalAttrs ?? 0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);
    offset += local.length + nameBytes.length + payload.length;
  }
  const centralBuffer = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, centralBuffer, eocd]);
}

async function waitForTerminal(getJob: () => Promise<ExportImportJob>, timeoutMs = 15_000): Promise<ExportImportJob> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const job = await getJob();
    if (["completed", "completed_with_errors", "failed", "cancelled"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error("Timed out waiting for export import job to finish on worker.");
}

let pgServer: TestPostgres | undefined;
before(async () => {
  if (process.env.WORKSPACE_TEST_DATABASE_URL) {
    pgServer = await startTestPostgres();
  }
});
after(async () => {
  await pgServer?.stop();
});

async function setupEnv(context: TestContext, engine: Engine) {
  let nowMs = Date.now();
  const server = await accountsServer(
    context,
    {
      WORKSPACE_AUTH: "accounts",
      WORKSPACE_OIDC_ISSUER: "",
      WORKSPACE_OIDC_CLIENT_ID: "",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(engine === "postgres" ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pgServer!.database() } : {}),
    },
    undefined,
    { clock: () => nowMs, taskClock: () => nowMs },
  );
  const { call, capability } = server;

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookies = [response.headers["set-cookie"]].flat().filter((value): value is string => typeof value === "string");
    const session = cookies.map((value) => value.split(";")[0]).find((value) => value.startsWith("ow_session=") && value.length > "ow_session=".length);
    assert.ok(session, "a session was started");
    return { cookie: session, origin: PAGE };
  };
  const tokenIn = (text: string) => /#\/join\/([\w-]+)/.exec(text)![1];

  // First org admin (Ada).
  const printed = await nameFirstAdministrator(server.config, "ada@example.com");
  const device = softwareAuthenticator("ES256", true);
  const options = await call("POST", accountRoutes.passkeyCreation, { token: tokenIn(printed), name: "Ada Lovelace" }, page);
  const made = await call("POST", accountRoutes.create, {
    token: tokenIn(printed),
    name: "Ada Lovelace",
    credential: device.create(options.body as PasskeyCreation, PAGE),
    passkeyName: "Ada Key",
  }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const ada = sessionOf(made);
  const adaId = ((await call("GET", "/workspace-api/session", undefined, ada)).body as { principal: { user: { id: string } } }).principal.user.id;

  async function joinUser(email: string, name: string, role: "member" | "guest") {
    const inv = await capability("organization.invitation.create", { email, role, link: true }, ada);
    assert.equal(inv.status, 200, JSON.stringify(inv.body));
    const created = await call("POST", accountRoutes.create, { token: tokenIn(inv.body.link as string), name, password: madePassword() }, page);
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const headers = sessionOf(created);
    const id = ((await call("GET", "/workspace-api/session", undefined, headers)).body as { principal: { user: { id: string } } }).principal.user.id;
    return { headers, id };
  }

  const grace = await joinUser("grace@example.com", "Grace Hopper", "member");
  const linus = await joinUser("linus@example.com", "Linus Torvalds", "member");
  const guest = await joinUser("guest@example.com", "External Guest", "guest");

  // Close default org to invitation-only so Bob created in Org B is strictly outside default org.
  assert.equal((await capability("organization.organization.update", { joinPolicy: "invitation" }, ada)).status, 200);

  // Second org (Org B) with owner Bob for cross-org isolation tests.
  const secondOrg = await capability("organization.organization.create", { name: "Other Org" }, ada);
  assert.equal(secondOrg.status, 200);
  const otherOrgId = secondOrg.body.id as string;
  assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: otherOrgId }, ada)).status, 200);
  const invBob = await capability("organization.invitation.create", { email: "bob@other.example", role: "owner", link: true }, ada);
  assert.equal(invBob.status, 200);
  const createdBob = await call("POST", accountRoutes.create, { token: tokenIn(invBob.body.link as string), name: "Bob Other", password: madePassword() }, page);
  assert.equal(createdBob.status, 200);
  const bob = sessionOf(createdBob);
  const bobId = ((await call("GET", "/workspace-api/session", undefined, bob)).body as { principal: { user: { id: string } } }).principal.user.id;
  assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "default" }, ada)).status, 200);

  // Connected OAuth/MCP apps for Grace and Ada.
  const memberApp = await server.app("BP53 Member CLI", grace.headers, "read write");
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
    server,
    call,
    capability,
    tool,
    ada,
    adaId,
    grace,
    linus,
    guest,
    bob,
    bobId,
    memberApp,
    getNow: () => nowMs,
    advanceTime: (deltaMs: number) => { nowMs += deltaMs; },
  };
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(
    `${engine}: BP53 file-based export importers (Google Takeout, Feishu, DingTalk, generic files, .ics, audit, quota, security, authz)`,
    { skip: engine === "postgres" && !process.env.WORKSPACE_TEST_DATABASE_URL ? "requires WORKSPACE_TEST_DATABASE_URL" : false },
    async (context) => {
      const { server, call, capability, tool, ada, adaId, grace, linus, guest, bob, bobId, memberApp, getNow, advanceTime } = await setupEnv(context, engine);

    // -------------------------------------------------------------------------
    // 1. Realistic Google Takeout .zip (member self-service: Grace)
    // -------------------------------------------------------------------------
    const takeoutIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Google Inc//Google Calendar 70.9054//EN",
      "BEGIN:VEVENT",
      "UID:takeout-evt-1@google.com",
      "SUMMARY:Architecture ",
      " Review",
      "DESCRIPTION:Discuss BP53\\nMigration steps",
      "LOCATION:Conf Room A",
      "DTSTART:20261215T100000Z",
      "DTEND:20261215T110000Z",
      "RRULE:FREQ=WEEKLY;COUNT=3",
      "ATTENDEE;CN=\"Ada Lovelace\":mailto:ada@example.com",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:takeout-evt-2@google.com",
      "SUMMARY:Team Holiday",
      "DTSTART;VALUE=DATE:20261225",
      "DTEND;VALUE=DATE:20261226",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const takeoutVcf = [
      "BEGIN:VCARD",
      "VERSION:3.0",
      "UID:google-vcf-1",
      "FN:Katherine Johnson",
      "N:Johnson;Katherine;;;",
      "EMAIL:katherine@nasa.example",
      "TEL;TYPE=CELL:+1-555-0142",
      "ORG:NASA",
      "TITLE:Mathematician",
      "END:VCARD",
    ].join("\r\n");

    const takeoutCsv = [
      "Name,E-mail 1 - Value,Phone 1 - Type,Phone 1 - Value,Organization Name,Organization Title,Group Membership",
      "Margaret Hamilton,margaret@mit.example,Mobile,+1-555-0199,MIT,Director,* myContacts ::: Apollo",
    ].join("\n");

    const takeoutZip = createZipArchive([
      { path: "Takeout/Drive/Projects/2026/Roadmap.docx", data: Buffer.from("fake-docx-binary-content") },
      { path: "Takeout/Drive/Projects/2026/Roadmap.docx.json", data: Buffer.from('{"title":"Roadmap.docx"}') },
      { path: "Takeout/Drive/Handbook.md", data: Buffer.from("# Engineering Handbook\nWelcome!\n") },
      { path: "Takeout/Drive/install.sh", data: Buffer.from("#!/bin/sh\nrm -rf /\n") },
      { path: "Takeout/Calendar/primary.ics", data: Buffer.from(takeoutIcs, "utf8") },
      { path: "Takeout/Contacts/All Contacts/contacts.vcf", data: Buffer.from(takeoutVcf, "utf8") },
      { path: "Takeout/Contacts/All Contacts/contacts.csv", data: Buffer.from(takeoutCsv, "utf8") },
      { path: "Takeout/Google Chat/Groups/Engineering/messages.json", data: Buffer.from('[{"text":"secret chat"}]') },
      { path: "Takeout/archive_browser.html", data: Buffer.from("<html><body>Archive browser</body></html>") },
    ]);

    // Step 1: Dry-run preview writes ZERO Drive, Calendar, or Contacts data!
    const previewRes = await capability(exportImportCapabilities.preview.id, {
      source: "auto",
      archiveName: "takeout-grace.zip",
      archiveBase64: takeoutZip.toString("base64"),
    }, grace.headers);
    assert.equal(previewRes.status, 200, JSON.stringify(previewRes.body));
    const preview = previewRes.body as ExportImportJob;
    assert.equal(preview.status, "preview");
    assert.equal(preview.sourceDetected, "google_takeout");
    assert.equal(preview.targetUser.id, grace.id);
    assert.equal(preview.counts.driveFiles, 2);
    assert.equal(preview.counts.calendarFiles, 1);
    assert.equal(preview.counts.calendarEvents, 2);
    assert.equal(preview.counts.contactFiles, 2);
    assert.equal(preview.counts.contacts, 2);
    assert.equal(preview.counts.chatSkipped, 1);
    assert.equal(preview.counts.willImport, 5);
    assert.equal(preview.counts.willSkip, 4);

    // Verify exact skip reasons in dry-run preview.
    const chatItem = preview.items!.find((i) => i.sourcePath.includes("Google Chat"))!;
    assert.equal(chatItem.status, "will_skip");
    assert.equal(chatItem.kind, "chat_history");
    assert.equal(chatItem.reason, "Chat history is not imported.");
    assert.equal(preview.items!.find((i) => i.sourcePath.endsWith("Roadmap.docx.json"))?.status, "will_skip");
    assert.equal(preview.items!.find((i) => i.sourcePath.endsWith("install.sh"))?.status, "will_skip");

    // Verify ZERO writes after dry-run preview!
    const graceFilesBefore = (await capability("drive.file.list", {}, grace.headers)).body as { name: string }[];
    assert.equal(graceFilesBefore.length, 0, "Dry-run must write zero Drive files");
    const graceEventsBefore = (await capability("calendar.event.list", { from: "2026-12-01T00:00:00.000Z", to: "2027-01-31T00:00:00.000Z", timeZone: "UTC" }, grace.headers)).body as { occurrences?: unknown[] };
    assert.equal(graceEventsBefore.occurrences?.length ?? 0, 0, "Dry-run must write zero Calendar events");
    const graceContactsBefore = (await capability("contacts.contact.list", {}, grace.headers)).body as { contacts?: unknown[] };
    assert.equal((Array.isArray(graceContactsBefore) ? graceContactsBefore : graceContactsBefore.contacts ?? []).length, 0, "Dry-run must write zero Contacts");

    // Cross-user isolation on preview: Linus CANNOT get, start, or cancel Grace's preview!
    assert.equal((await capability(exportImportCapabilities.get.id, { id: preview.id }, linus.headers)).status, 404);
    assert.equal((await capability(exportImportCapabilities.start.id, { id: preview.id }, linus.headers)).status, 404);
    assert.equal((await capability(exportImportCapabilities.cancel.id, { id: preview.id }, linus.headers)).status, 404);

    // Step 2: Confirm & start queued execution.
    const startRes = await capability(exportImportCapabilities.start.id, { id: preview.id }, grace.headers);
    assert.equal(startRes.status, 200, JSON.stringify(startRes.body));
    // Replay of same preview must fail with 409 conflict.
    assert.equal((await capability(exportImportCapabilities.start.id, { id: preview.id }, grace.headers)).status, 409);

    const finished = await waitForTerminal(async () =>
      (await capability(exportImportCapabilities.get.id, { id: preview.id }, grace.headers)).body as ExportImportJob,
    );
    assert.equal(finished.status, "completed", JSON.stringify(finished));
    assert.equal(finished.counts.succeeded, 5);
    assert.equal(finished.counts.skipped, 4);
    assert.equal(finished.counts.failed, 0);

    // Verify nested Drive folder tree + Office doc kind + Markdown file in Grace's Drive!
    const graceFiles = (await capability("drive.file.list", {}, grace.headers)).body as { id: string; name: string; kind: string; parentId: string | null }[];
    const rootFolder = graceFiles.find((f) => f.kind === "folder" && f.name === "Google Takeout Import" && f.parentId === null);
    assert.ok(rootFolder, `Expected root import folder in ${JSON.stringify(graceFiles)}`);
    const projectsFolder = graceFiles.find((f) => f.kind === "folder" && f.name === "Projects" && f.parentId === rootFolder.id);
    assert.ok(projectsFolder, "Expected Projects folder");
    const yearFolder = graceFiles.find((f) => f.kind === "folder" && f.name === "2026" && f.parentId === projectsFolder.id);
    assert.ok(yearFolder, "Expected 2026 folder");
    const roadmapDoc = graceFiles.find((f) => f.name === "Roadmap" && f.kind === "doc" && f.parentId === yearFolder.id);
    assert.ok(roadmapDoc, "Expected Roadmap.docx converted to kind=doc in nested 2026 folder");
    const handbook = graceFiles.find((f) => f.name === "Handbook.md" && f.kind === "upload" && f.parentId === rootFolder.id);
    assert.ok(handbook, "Expected Handbook.md in root import folder");
    // Ensure chat history & executable never landed in Drive!
    assert.equal(graceFiles.some((f) => f.name.includes("messages") || f.name.includes("install.sh")), false);

    // Verify Calendar events landed in Grace's primary calendar!
    const graceEvents = (await capability("calendar.event.list", { from: "2026-12-01T00:00:00.000Z", to: "2027-01-31T00:00:00.000Z", timeZone: "UTC" }, grace.headers)).body as { occurrences: { title: string; location?: string }[] };
    assert.ok(graceEvents.occurrences.some((e) => e.title === "Architecture Review" && e.location === "Conf Room A"), JSON.stringify(graceEvents));
    assert.ok(graceEvents.occurrences.some((e) => e.title === "Team Holiday"), JSON.stringify(graceEvents));

    // Verify Contacts landed in Grace's address book!
    const graceContactsBody = (await capability("contacts.contact.list", {}, grace.headers)).body as { contacts?: { name: { full: string }; emails: string[] }[] } | { name: { full: string }; emails: string[] }[];
    const graceContacts = Array.isArray(graceContactsBody) ? graceContactsBody : graceContactsBody.contacts ?? [];
    assert.ok(graceContacts.some((c) => c.name.full === "Katherine Johnson" && c.emails.includes("katherine@nasa.example")));
    assert.ok(graceContacts.some((c) => c.name.full === "Margaret Hamilton" && c.emails.includes("margaret@mit.example")));

    // Idempotent re-import: running the exact same Takeout archive skips duplicates cleanly!
    const rePreview = (await capability(exportImportCapabilities.preview.id, {
      source: "google_takeout",
      archiveName: "takeout-grace-2.zip",
      archiveBase64: takeoutZip.toString("base64"),
    }, grace.headers)).body as ExportImportJob;
    assert.equal((await capability(exportImportCapabilities.start.id, { id: rePreview.id }, grace.headers)).status, 200);
    const reFinished = await waitForTerminal(async () =>
      (await capability(exportImportCapabilities.get.id, { id: rePreview.id }, grace.headers)).body as ExportImportJob,
    );
    assert.equal(reFinished.status, "completed");
    assert.equal(reFinished.counts.succeeded, 0, "Re-importing identical archive should skip all duplicates");
    assert.equal(reFinished.counts.skipped, 9);
    assert.equal(reFinished.counts.failed, 0);

    // -------------------------------------------------------------------------
    // 2. Direct calendar.ics.import over HTTP & MCP (idempotent UID dedup)
    // -------------------------------------------------------------------------
    const standaloneIcs = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:direct-ics-1@example.com",
      "SUMMARY:Design Critique",
      "DTSTART;TZID=America/New_York:20261218T140000",
      "DTEND;TZID=America/New_York:20261218T150000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");
    const firstIcs = await capability("calendar.ics.import", { ics: standaloneIcs }, grace.headers);
    assert.equal(firstIcs.status, 200, JSON.stringify(firstIcs.body));
    assert.equal(firstIcs.body.imported, 1);
    assert.equal(firstIcs.body.skipped, 0);

    // Re-import over MCP -> skips existing UID!
    const secondIcsMcp = await tool("calendar.ics.import", { ics: standaloneIcs }, memberApp.headers);
    assert.equal(secondIcsMcp.refused, false, JSON.stringify(secondIcsMcp.body));
    assert.equal((secondIcsMcp.body as { imported: number }).imported, 0);
    assert.equal((secondIcsMcp.body as { skipped: number }).skipped, 1);

    // -------------------------------------------------------------------------
    // 3. Feishu & DingTalk exports: Admin (Ada) importing on behalf of Linus + Audit check!
    // -------------------------------------------------------------------------
    const feishuContactsXlsx = makeSimpleXlsx([
      ["\u59d3\u540d", "\u90ae\u7bb1", "\u624b\u673a\u53f7", "\u90e8\u95e8", "\u804c\u4f4d", "\u516c\u53f8"],
      ["\u738b\u4e94", "wangwu@feishu.example", "+86 13900139000", "\u5e73\u53f0\u7814\u53d1", "\u67b6\u6784\u5e08", "\u672a\u6765\u79d1\u6280"],
      ["=CMD|'/C calc'!A0", "formula@feishu.example", "+86 13800000001", "\u5b89\u5168\u90e8", "@Lead", "-Corp"],
    ]);
    const feishuBudgetXlsx = makeSimpleXlsx([
      ["Quarter", "Budget", "Actual"],
      ["Q4", "50000", "48200"],
    ]);
    const feishuIcs = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:feishu-evt-1\r\nSUMMARY:Feishu Sync\r\nDTSTART;TZID=\"China Standard Time\":20261220T090000\r\nDTEND;TZID=\"China Standard Time\":20261220T100000\r\nEND:VEVENT\r\nEND:VCALENDAR";

    const feishuZip = createZipArchive([
      { path: "Feishu/Docs/Engineering/Design.docx", data: Buffer.from("feishu-doc-bytes") },
      { path: "Feishu/Docs/Budget.xlsx", data: feishuBudgetXlsx },
      { path: "Feishu/Calendar/team.ics", data: Buffer.from(feishuIcs, "utf8") },
      { path: "Feishu/\u901a\u8baf\u5f55.xlsx", data: feishuContactsXlsx },
      { path: "Feishu/\u804a\u5929\u8bb0\u5f55.json", data: Buffer.from('[{"msg":"chat"}]') },
    ]);

    // Non-admin (Grace) CANNOT target Linus -> 403!
    const nonAdminTargetRes = await capability(exportImportCapabilities.preview.id, {
      source: "feishu",
      archiveName: "feishu.zip",
      archiveBase64: feishuZip.toString("base64"),
      targetUserId: linus.id,
    }, grace.headers);
    assert.equal(nonAdminTargetRes.status, 403);

    // Admin (Ada) previews & runs Feishu import for Linus!
    const feishuPreviewRes = await capability(exportImportCapabilities.preview.id, {
      source: "auto",
      archiveName: "feishu-linus.zip",
      archiveBase64: feishuZip.toString("base64"),
      targetUserId: linus.id,
    }, ada);
    assert.equal(feishuPreviewRes.status, 200, JSON.stringify(feishuPreviewRes.body));
    const feishuPreview = feishuPreviewRes.body as ExportImportJob;
    assert.equal(feishuPreview.sourceDetected, "feishu");
    assert.equal(feishuPreview.targetUser.id, linus.id);
    assert.equal(feishuPreview.counts.driveFiles, 2);
    assert.equal(feishuPreview.counts.calendarEvents, 1);
    assert.equal(feishuPreview.counts.contacts, 2);
    assert.equal(feishuPreview.counts.chatSkipped, 1);

    assert.equal((await capability(exportImportCapabilities.start.id, { id: feishuPreview.id }, ada)).status, 200);
    const feishuDone = await waitForTerminal(async () =>
      (await capability(exportImportCapabilities.get.id, { id: feishuPreview.id }, ada)).body as ExportImportJob,
    );
    assert.equal(feishuDone.status, "completed", JSON.stringify(feishuDone));
    assert.equal(feishuDone.counts.succeeded, 4);
    assert.equal(feishuDone.counts.skipped, 1);
    assert.equal(feishuDone.counts.failed, 0);

    // Verify Feishu files, calendar event & OWASP-neutralized contacts landed in LINUS's account (NOT Ada's)!
    const linusFiles = (await capability("drive.file.list", {}, linus.headers)).body as { name: string; kind: string }[];
    assert.ok(linusFiles.some((f) => f.name === "Design" && f.kind === "doc"));
    assert.ok(linusFiles.some((f) => f.name === "Budget" && f.kind === "sheet"));
    const adaFiles = (await capability("drive.file.list", {}, ada)).body as { name: string }[];
    assert.equal(adaFiles.some((f) => f.name === "Design" || f.name === "Budget"), false, "Admin-for-member must not write into Admin's Drive");

    const linusContactsBody = (await capability("contacts.contact.list", {}, linus.headers)).body as { contacts?: { name: { full: string }; title?: string; company?: string }[] } | { name: { full: string }; title?: string; company?: string }[];
    const linusContacts = Array.isArray(linusContactsBody) ? linusContactsBody : linusContactsBody.contacts ?? [];
    assert.ok(linusContacts.some((c) => c.name.full === "\u738b\u4e94"));
    const neutralized = linusContacts.find((c) => c.name.full === "'=CMD|'/C calc'!A0");
    assert.ok(neutralized, `Expected OWASP-neutralized formula contact in ${JSON.stringify(linusContacts)}`);
    assert.equal(neutralized.title, "'@Lead");
    assert.equal(neutralized.company, "'-Corp");

    // DingTalk export into Linus's account!
    const dingTalkCsv = "Name,Email,Mobile,Department,Title,Organization\nChen Lin,chen@dingtalk.example,+86 13700137000,Operations,@SUM(1+1),DingCorp\n";
    const dingTalkZip = createZipArchive([
      { path: "DingTalk/Drive/Specs/API.pdf", data: Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n") },
      { path: "DingTalk/address_book.csv", data: Buffer.from(dingTalkCsv, "utf8") },
      { path: "DingTalk/Chat/messages.json", data: Buffer.from("[]") },
    ]);
    const dingPreview = (await capability(exportImportCapabilities.preview.id, {
      source: "dingtalk",
      archiveName: "dingtalk-linus.zip",
      archiveBase64: dingTalkZip.toString("base64"),
      targetUserId: linus.id,
    }, ada)).body as ExportImportJob;
    assert.equal(dingPreview.sourceDetected, "dingtalk");
    assert.equal(dingPreview.counts.chatSkipped, 1);
    assert.equal((await capability(exportImportCapabilities.start.id, { id: dingPreview.id }, ada)).status, 200);
    const dingDone = await waitForTerminal(async () =>
      (await capability(exportImportCapabilities.get.id, { id: dingPreview.id }, ada)).body as ExportImportJob,
    );
    assert.equal(dingDone.status, "completed");
    assert.equal(dingDone.counts.succeeded, 2);
    assert.equal(dingDone.counts.skipped, 1);

    // Verify structured audit records for admin-for-member imports!
    const auditRes = await capability("admin.audit.list", { limit: 100 }, ada);
    assert.equal(auditRes.status, 200);
    const audits = auditRes.body as AuditRecord[];
    const feishuCompleteAudit = audits.find(
      (r) => r.capability === "admin.import.complete" && r.operation?.exportImport?.jobId === feishuPreview.id,
    );
    assert.ok(feishuCompleteAudit, "Expected structured completion audit record for admin-for-member Feishu import");
    assert.equal(feishuCompleteAudit.actor.id, adaId);
    assert.equal(feishuCompleteAudit.operation?.onBehalfOf, linus.id);
    assert.equal(feishuCompleteAudit.operation?.exportImport?.targetUserId, linus.id);
    assert.equal(feishuCompleteAudit.operation?.exportImport?.source, "feishu");
    assert.equal(feishuCompleteAudit.operation?.exportImport?.succeeded, 4);

    // -------------------------------------------------------------------------
    // 4. Generic files + .ics + .vcf batch over MCP!
    // -------------------------------------------------------------------------
    const mcpPreview = await tool(exportImportCapabilities.preview.id, {
      source: "files",
      archiveName: "generic-batch",
      files: [
        { path: "Notes/Welcome.txt", contentBase64: Buffer.from("Hello generic folder!").toString("base64"), mediaType: "text/plain" },
        { path: "Meeting.ics", contentBase64: Buffer.from("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:gen-evt-1\r\nSUMMARY:Generic Sync\r\nDTSTART:20261222T150000Z\r\nDTEND:20261222T160000Z\r\nEND:VEVENT\r\nEND:VCALENDAR").toString("base64") },
        { path: "Partner.vcf", contentBase64: Buffer.from("BEGIN:VCARD\r\nVERSION:4.0\r\nUID:gen-vcf-1\r\nFN:Alan Turing\r\nEMAIL:alan@bletchley.example\r\nEND:VCARD\r\n").toString("base64") },
      ],
    }, memberApp.headers);
    assert.equal(mcpPreview.refused, false, JSON.stringify(mcpPreview.body));
    const mcpJob = mcpPreview.body as ExportImportJob;
    assert.equal(mcpJob.sourceDetected, "files");
    assert.equal(mcpJob.counts.willImport, 3);

    const mcpStart = await tool(exportImportCapabilities.start.id, { id: mcpJob.id }, memberApp.headers);
    assert.equal(mcpStart.refused, false, JSON.stringify(mcpStart.body));
    const mcpDone = await waitForTerminal(async () =>
      (await tool(exportImportCapabilities.get.id, { id: mcpJob.id }, memberApp.headers)).body as ExportImportJob,
    );
    assert.equal(mcpDone.status, "completed");
    assert.equal(mcpDone.counts.succeeded, 3);

    // -------------------------------------------------------------------------
    // 5. Guest refusal (403), Cross-org isolation (404), Cancel flow
    // -------------------------------------------------------------------------
    assert.equal((await capability(exportImportCapabilities.preview.id, { source: "files", files: [{ path: "a.txt", contentBase64: Buffer.from("a").toString("base64") }] }, guest.headers)).status, 403);
    assert.equal((await capability(exportImportCapabilities.list.id, {}, guest.headers)).status, 403);
    assert.equal((await capability(exportImportCapabilities.get.id, { id: preview.id }, guest.headers)).status, 403);
    assert.equal((await capability(exportImportCapabilities.start.id, { id: preview.id }, guest.headers)).status, 403);
    assert.equal((await capability(exportImportCapabilities.cancel.id, { id: preview.id }, guest.headers)).status, 403);

    // Admin targeting cross-org user (Bob) -> 404; targeting guest -> 403.
    assert.equal((await capability(exportImportCapabilities.preview.id, {
      source: "files",
      files: [{ path: "x.txt", contentBase64: Buffer.from("x").toString("base64") }],
      targetUserId: bobId,
    }, ada)).status, 404);
    assert.equal((await capability(exportImportCapabilities.preview.id, {
      source: "files",
      files: [{ path: "x.txt", contentBase64: Buffer.from("x").toString("base64") }],
      targetUserId: guest.id,
    }, ada)).status, 403);

    // Cross-org isolation: Bob (Org B) sees zero Org A jobs and gets 404 on Org A job id.
    assert.equal(((await capability(exportImportCapabilities.list.id, {}, bob)).body as ExportImportJob[]).length, 0);
    assert.equal((await capability(exportImportCapabilities.get.id, { id: feishuPreview.id }, bob)).status, 404);
    assert.equal((await capability(exportImportCapabilities.cancel.id, { id: feishuPreview.id }, bob)).status, 404);

    // Cancel flow: preview then cancel, verify start fails with 409.
    const toCancel = (await capability(exportImportCapabilities.preview.id, {
      source: "files",
      files: [{ path: "cancel-me.txt", contentBase64: Buffer.from("bye").toString("base64") }],
    }, grace.headers)).body as ExportImportJob;
    const cancelledRes = await capability(exportImportCapabilities.cancel.id, { id: toCancel.id }, grace.headers);
    assert.equal(cancelledRes.status, 200);
    assert.equal((cancelledRes.body as ExportImportJob).status, "cancelled");
    assert.equal((await capability(exportImportCapabilities.start.id, { id: toCancel.id }, grace.headers)).status, 409);

    // -------------------------------------------------------------------------
    // 6. BP26 Storage Quota enforcement (both preview check & execution write guard)
    // -------------------------------------------------------------------------
    // Enforce tight per-user quota on Grace (100 bytes).
    const setQuotaRes = await capability("admin.storage.limits.set", {
      enforceHardLimit: true,
      userLimit: { userId: grace.id, limitBytes: 100 },
    }, ada);
    assert.equal(setQuotaRes.status, 200, JSON.stringify(setQuotaRes.body));

    const overQuotaPreviewRes = await capability(exportImportCapabilities.preview.id, {
      source: "files",
      files: [{ path: "too-big.txt", contentBase64: Buffer.alloc(4096, 0x41).toString("base64") }],
    }, grace.headers);
    assert.equal(overQuotaPreviewRes.status, 200);
    const overQuotaPreview = overQuotaPreviewRes.body as ExportImportJob;
    assert.equal(overQuotaPreview.quotaCheck?.allowed, false);
    assert.equal(overQuotaPreview.items![0].status, "will_skip");
    assert.match(overQuotaPreview.items![0].reason ?? "", /quota|storage/i);

    // Execution-time quota enforcement: raise limit during preview, lower limit before start!
    assert.equal((await capability("admin.storage.limits.set", {
      enforceHardLimit: true,
      userLimit: { userId: grace.id, limitBytes: 10_000_000 },
    }, ada)).status, 200);
    const midQuotaPreview = (await capability(exportImportCapabilities.preview.id, {
      source: "files",
      files: [{ path: "quota-race.txt", contentBase64: Buffer.alloc(2048, 0x42).toString("base64") }],
    }, grace.headers)).body as ExportImportJob;
    assert.equal(midQuotaPreview.quotaCheck?.allowed, true);
    assert.equal(midQuotaPreview.counts.willImport, 1);

    // Now drop Grace's limit to 50 bytes before worker runs!
    assert.equal((await capability("admin.storage.limits.set", {
      enforceHardLimit: true,
      userLimit: { userId: grace.id, limitBytes: 50 },
    }, ada)).status, 200);
    assert.equal((await capability(exportImportCapabilities.start.id, { id: midQuotaPreview.id }, grace.headers)).status, 200);
    const quotaFailedJob = await waitForTerminal(async () =>
      (await capability(exportImportCapabilities.get.id, { id: midQuotaPreview.id }, grace.headers)).body as ExportImportJob,
    );
    assert.equal(quotaFailedJob.status, "completed_with_errors");
    assert.equal(quotaFailedJob.counts.failed, 1);
    assert.equal(quotaFailedJob.counts.succeeded, 0);
    assert.match(quotaFailedJob.items![0].reason ?? "", /quota|storage/i);

    // -------------------------------------------------------------------------
    // 7. Zip-slip, symlink & zip-bomb rejection on HTTP API
    // -------------------------------------------------------------------------
    const slipZip = buildRawMaliciousZip([{ name: "../../etc/passwd", data: Buffer.from("root:x:0:0") }]);
    const slipRes = await capability(exportImportCapabilities.preview.id, {
      source: "auto",
      archiveName: "slip.zip",
      archiveBase64: slipZip.toString("base64"),
    }, grace.headers);
    assert.equal(slipRes.status, 400);

    const symlinkZip = buildRawMaliciousZip([{ name: "link.txt", data: Buffer.from("/etc/passwd"), externalAttrs: (0o120777 << 16) >>> 0 }]);
    const symRes = await capability(exportImportCapabilities.preview.id, {
      source: "auto",
      archiveName: "sym.zip",
      archiveBase64: symlinkZip.toString("base64"),
    }, grace.headers);
    assert.equal(symRes.status, 400);

    const bombZip = buildRawMaliciousZip([{ name: "bomb.txt", data: Buffer.alloc(512 * 1024, 0x00), method: 8 }]);
    const bombRes = await capability(exportImportCapabilities.preview.id, {
      source: "auto",
      archiveName: "bomb.zip",
      archiveBase64: bombZip.toString("base64"),
    }, grace.headers);
    assert.equal(bombRes.status, 400);

    // -------------------------------------------------------------------------
    // 8. Regression: >100:1 compressible legitimate file uploaded via `files: [...]`
    //    must import cleanly through preview -> staged ZIP -> start -> completed!
    // -------------------------------------------------------------------------
    assert.equal((await capability("admin.storage.limits.set", {
      enforceHardLimit: false,
      userLimit: { userId: grace.id, limitBytes: 50_000_000 },
    }, ada)).status, 200);
    const sparseBytes = Buffer.alloc(256 * 1024, 0x20); // 256 KiB of spaces -> deflates >500:1 in server-staged ZIP
    const sparsePreviewRes = await capability(exportImportCapabilities.preview.id, {
      source: "files",
      archiveName: "sparse-upload",
      destinationFolderName: "Sparse Import",
      files: [{ path: "padded/spaces.txt", contentBase64: sparseBytes.toString("base64") }],
    }, grace.headers);
    assert.equal(sparsePreviewRes.status, 200, JSON.stringify(sparsePreviewRes.body));
    const sparsePreview = sparsePreviewRes.body as ExportImportJob;
    assert.equal(sparsePreview.counts.willImport, 1);

    const sparseStartRes = await capability(exportImportCapabilities.start.id, { id: sparsePreview.id }, grace.headers);
    assert.equal(sparseStartRes.status, 200, JSON.stringify(sparseStartRes.body));
    const sparseDone = await waitForTerminal(async () =>
      (await capability(exportImportCapabilities.get.id, { id: sparsePreview.id }, grace.headers)).body as ExportImportJob,
    );
    assert.equal(sparseDone.status, "completed", JSON.stringify(sparseDone));
    assert.equal(sparseDone.counts.succeeded, 1);
    assert.equal(sparseDone.counts.failed, 0);

    // -------------------------------------------------------------------------
    // 9. Regression: Service account & guest MUST NOT see admin_import_* in MCP tools/list
    // -------------------------------------------------------------------------
    const saCreated = await capability(serviceAccountCapabilities.create.id, {
      name: "Import Isolation Bot",
      purpose: "Verifies service accounts cannot access member export import tools",
      responsible: adaId,
    }, ada);
    assert.equal(saCreated.status, 200, JSON.stringify(saCreated.body));
    const saIssue = saCreated.body as ServiceAccountIssue;
    const saTokenRes = await call(
      "POST",
      "/workspace-api/oauth/token",
      new URLSearchParams({
        grant_type: "client_credentials",
        client_id: saIssue.account.id,
        client_secret: saIssue.credential.secret!,
      }).toString(),
      { "content-type": "application/x-www-form-urlencoded" },
    );
    assert.equal(saTokenRes.status, 200, JSON.stringify(saTokenRes.body));
    const saHeaders = bearer(saTokenRes.body.access_token as string);
    const listAllMcpTools = async (headers: Headers) => {
      const names: string[] = [];
      let cursor: string | undefined;
      for (let pageIndex = 0; pageIndex < 50; pageIndex++) {
        const listed = await server.mcp("tools/list", cursor ? { cursor } : {}, headers);
        assert.equal(listed.status, 200, JSON.stringify(listed.body));
        names.push(...(listed.body.result.tools as { name: string }[]).map((entry) => entry.name));
        cursor = listed.body.result.nextCursor as string | undefined;
        if (!cursor) break;
      }
      return names;
    };
    const saTools = await listAllMcpTools(saHeaders);
    assert.deepEqual(saTools.filter((name) => name.startsWith("admin_import_")), []);
    assert.equal((await capability(exportImportCapabilities.list.id, {}, saHeaders)).status, 403);

    // -------------------------------------------------------------------------
    // 10. Regression: Per-user active preview cap + TTL expiry + staged blob cleanup
    // -------------------------------------------------------------------------
    const blobStores = openBlobStores(server.config.storage, server.config.data);
    context.after(() => blobStores.stores.close());
    const importBlobs = blobStores.stores.area(EXPORT_IMPORT_AREA);

    // Cancel any leftover active previews for Linus first, then create up to the active cap (5).
    const capPreviews: ExportImportJob[] = [];
    for (let i = 0; i < EXPORT_IMPORT_MAX_ACTIVE_PREVIEWS_PER_USER; i++) {
      const res = await capability(exportImportCapabilities.preview.id, {
        source: "files",
        archiveName: `cap-${i}`,
        files: [{ path: `cap/f${i}.txt`, contentBase64: Buffer.from(`payload-${i}`).toString("base64") }],
      }, linus.headers);
      assert.equal(res.status, 200, `preview ${i}: ${JSON.stringify(res.body)}`);
      const job = res.body as ExportImportJob;
      assert.ok(typeof job.expiresAt === "number" && job.expiresAt > job.createdAt);
      capPreviews.push(job);
    }
    // 6th simultaneous active preview for Linus must be refused with 409.
    const sixth = await capability(exportImportCapabilities.preview.id, {
      source: "files",
      archiveName: "cap-overflow",
      files: [{ path: "cap/overflow.txt", contentBase64: Buffer.from("overflow").toString("base64") }],
    }, linus.headers);
    assert.equal(sixth.status, 409, JSON.stringify(sixth.body));

    // Confirm staged payload blobs exist before expiry.
    const firstStored = await server.database.exportImports.getJob("default", capPreviews[0].id);
    const secondStored = await server.database.exportImports.getJob("default", capPreviews[1].id);
    assert.ok(firstStored?.payloadKey);
    assert.ok(secondStored?.payloadKey);
    assert.ok(await importBlobs.stat(firstStored.payloadKey));
    assert.ok(await importBlobs.stat(secondStored.payloadKey));

    // Advance clock past 24h preview TTL: start must refuse with 409 and remove staged blob!
    advanceTime(EXPORT_IMPORT_PREVIEW_TTL_MS + 1_000);
    const startExpired = await capability(exportImportCapabilities.start.id, { id: capPreviews[0].id }, linus.headers);
    assert.equal(startExpired.status, 409, JSON.stringify(startExpired.body));
    assert.match(String(startExpired.body.message ?? ""), /expired/i);

    const expiredRead = (await capability(exportImportCapabilities.get.id, { id: capPreviews[0].id }, linus.headers)).body as ExportImportJob;
    assert.equal(expiredRead.status, "expired");
    assert.equal(await importBlobs.stat(firstStored.payloadKey), undefined, "expired preview blob must be removed on lazy settle");

    // Background worker purge helper cleans up all remaining expired previews & their staged blobs.
    await purgeExpiredImportPreviews(server.database.exportImports, importBlobs, getNow(), 100);
    for (const previewJob of capPreviews.slice(1)) {
      const stored = await server.database.exportImports.getJob("default", previewJob.id);
      assert.equal(stored?.status, "expired");
      assert.equal(stored?.payloadKey, undefined);
    }
    // Background worker sweep may race with the direct purge call: wait briefly for async blob deletion to settle.
    for (let attempt = 0; attempt < 40 && await importBlobs.stat(secondStored.payloadKey); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(await importBlobs.stat(secondStored.payloadKey), undefined, "expired preview blob must be removed by purge sweep");

    // Once expired previews are purged, Linus can immediately create a fresh preview again.
    const freshAfterExpiry = await capability(exportImportCapabilities.preview.id, {
      source: "files",
      archiveName: "after-expiry",
      files: [{ path: "fresh.txt", contentBase64: Buffer.from("fresh").toString("base64") }],
    }, linus.headers);
    assert.equal(freshAfterExpiry.status, 200, JSON.stringify(freshAfterExpiry.body));
  });
}
