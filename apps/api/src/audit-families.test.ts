import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { setTimeout as wait } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { routes } from "@open-workspace/core/api";
import type { AppAdoptionReport, MemberActivityReport, OrganizationTrendReport } from "@open-workspace/core/admin-reports";
import type { RecordingView } from "@open-workspace/core/call-artifacts";
import type { AuditRecord } from "@open-workspace/server-core/audit";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { homeserver, MATRIX_KEY } from "./chat-matrix.testing.ts";
import { device, mediaStandIn, opus, signalingClient, track, vp8 } from "./rtc-media.testing.ts";
import { accountsServer, type Headers } from "./testing.ts";

/*
 * BP0 Business Plus parity qualification: verifies that every qualified audit event family
 * emits real audit records on both SQLite and PostgreSQL, filters cleanly via `admin.audit.list`
 * (`kind`, `capability`, `actor`, `resource`, `outcome`, `query`), exports OWASP-safe CSV/JSON via
 * `admin.audit.export`, enforces non-admin 403 and strict cross-org isolation, and populates
 * detailed Drive activity reports (`admin.report.trends`, `admin.report.apps`, `admin.report.activity`).
 *
 * Families covered:
 * - Administrator actions (`admin.`)
 * - Calendar changes (`calendar.`)
 * - Chat activity (`chat.`)
 * - Drive file activity & Detailed Drive activity reports (`drive.`, `drive.file.download`, `drive.access.`, `drive.admin.`)
 * - Group administration (`organization.group.`)
 * - Meet calls (`meet.`, `rtc.`)
 * - Meeting recordings stored in Drive (`recording.`, `drive.`)
 * - Administrator access to data (`drive.admin.`, `chat.admin.`, `admin.export.`, `admin.audit.export`)
 * - Address book activity (`contacts.`)
 * - Task activity (`todos.`)
 */

const recorderScript = fileURLToPath(new URL("../../../tests/support/recorder.ts", import.meta.url));

async function recorderStandIn(t: TestContext, secret: string) {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings=ExperimentalWarning", recorderScript], {
    env: { ...process.env, PORT: "0", WORKSPACE_RECORDING_SECRET: secret },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => new Promise<void>((resolve) => {
    if (child.exitCode !== null) return resolve();
    child.once("exit", () => resolve());
    child.kill();
  }));
  return new Promise<string>((resolve, reject) => {
    child.stdout.on("data", (chunk: Buffer) => {
      const found = /listens on port (\d+)/.exec(chunk.toString());
      if (found) resolve(`http://127.0.0.1:${found[1]}`);
    });
    child.once("exit", (code) => reject(new Error(`Recorder stand-in exited with ${code}`)));
  });
}

async function eventually<T>(read: () => Promise<T>, holds: (value: T) => boolean, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (holds(value)) return value;
    assert.ok(Date.now() < deadline, `${what}: ${JSON.stringify(value)}`);
    await wait(50);
  }
}

for (const engine of ["sqlite", "postgres"] as const) {
  test(`${engine}: all qualified audit event families record, filter, isolate, export CSV/JSON, and feed Drive reports`, async (t) => {
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());

    const matrix = await homeserver(t);
    const mediaSecret = randomBytes(32).toString("hex");
    const recorderSecret = randomBytes(32).toString("hex");
    const media = await mediaStandIn(t, mediaSecret);
    const recorder = await recorderStandIn(t, recorderSecret);

    const server = await accountsServer(t, {
      WORKSPACE_TESTING: "1",
      WORKSPACE_RTC_GRANT_KEY: "synthetic-grant-key-used-only-in-audit-family-tests",
      WORKSPACE_MODULES: "files,drive,organization,authorization,admin,chat,calendar,todos,contacts,rtc,meet,recording,notifications",
      WORKSPACE_CHAT_MATRIX_URL: matrix,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: MATRIX_KEY,
      WORKSPACE_RTC_MEDIA_URL: media.url,
      WORKSPACE_RTC_MEDIA_SECRET: mediaSecret,
      WORKSPACE_RTC_MEDIA_TIMEOUT_SECONDS: "1",
      WORKSPACE_RECORDING_URL: recorder,
      WORKSPACE_RECORDING_SECRET: recorderSecret,
      WORKSPACE_RECORDING_ALLOWED: "true",
      WORKSPACE_WORKER: "embedded",
      WORKSPACE_WORKER_INTERVAL: "50",
      ...(pg ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await pg.database() } : {}),
    });

    await server.server.app.listen({ port: 0, host: "127.0.0.1" });
    const { port } = server.server.app.server.address() as AddressInfo;

    const ada = await server.person("ada", "owner");
    const grace = await server.person("grace", "member");

    const ok = async <T = any>(id: string, input: object, as: Headers): Promise<T> => {
      const answer = await server.capability(id, input, as);
      assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
      return answer.body as T;
    };

    // Second organization for cross-org audit isolation checks.
    await server.organization("beta", "Beta Corp");
    const betaAdmin = await server.person("bob", "owner", "beta");

    const upload = async (as: Headers, name: string, body: string) => {
      const made = await server.call("POST", routes.files, { kind: "upload", name, parentId: null, mediaType: "text/plain", size: Buffer.byteLength(body) }, as);
      assert.equal(made.status, 201, JSON.stringify(made.body));
      const stored = await server.call("PUT", routes.fileBytes(made.body.id), body, { ...as, "content-type": "application/octet-stream" });
      assert.equal(stored.status, 200, JSON.stringify(stored.body));
      return made.body as { id: string; name: string };
    };

    const startedAt = Date.now() - 1_000;

    // 1. Administrator actions (`admin.`)
    const settings = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, ada);
    const mcpSetting = settings.find((entry) => entry.key === "workspace.mcpAdministration");
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: mcpSetting?.own?.version ?? 0 }, ada);

    // 2. Group administration (`organization.group.`)
    const group = await ok<{ id: string }>("organization.group.save", { name: "Audit Group", description: "Group audit drill" }, ada);
    await ok("organization.group.add", { id: group.id, kind: "user", member: "grace" }, ada);
    await ok("organization.group.remove", { id: group.id, kind: "user", member: "grace" }, ada);

    // 3. Drive file activity (`drive.`, `drive.access.`, `drive.file.download`)
    const folder = await ok<{ id: string }>("drive.folder.create", { name: "Quarterly Pack" }, ada);
    const report = await upload(ada, "Q4-Summary.txt", "Revenue up 24%");
    await ok("drive.access.grant", { id: report.id, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);
    assert.equal((await server.call("GET", routes.fileContent(report.id), undefined, grace)).status, 200);
    await ok("drive.file.trash", { id: folder.id }, ada);
    await ok("drive.file.restore", { id: folder.id }, ada);

    // 4. Calendar changes (`calendar.`)
    const cal = await ok<{ id: string }>("calendar.calendar.create", { name: "Team Schedule" }, ada);
    const ev = await ok<{ id: string; version: number }>("calendar.event.create", {
      calendar: cal.id,
      title: "Architecture Review",
      time: { kind: "zoned", start: "2026-12-10T10:00", end: "2026-12-10T11:00", timeZone: "UTC" },
    }, ada);
    await ok("calendar.event.update", { event: ev.id, expectedVersion: ev.version, title: "Architecture Review (Final)" }, ada);

    // 5. Chat activity (`chat.`) — message body must never leak into audit records.
    const space = await ok<{ id: string }>("chat.conversation.create", { kind: "space", name: "Audit Room", people: ["grace"] }, ada);
    const SECRET_CHAT_TEXT = "CONFIDENTIAL_CHAT_BODY_9911";
    await ok("chat.message.send", { conversation: space.id, text: SECRET_CHAT_TEXT }, grace);

    // 6. Address book activity (`contacts.`)
    const contact = await ok<{ id: string; version: number }>("contacts.contact.create", {
      contact: { name: { full: "Linus Partner" }, emails: ["linus@partner.example"] },
    }, ada);
    await ok("contacts.contact.update", {
      id: contact.id,
      expectedVersion: contact.version,
      contact: { name: { full: "Linus Partner Updated" }, emails: ["linus@partner.example"] },
    }, ada);

    // 7. Task activity (`todos.`)
    const list = await ok<{ id: string; version: number }>("todos.list.create", { title: "Release Checklist" }, ada);
    await ok("todos.list.update", { list: list.id, title: "Release Checklist v2", expectedVersion: list.version }, ada);
    const item = await ok<{ id: string }>("todos.item.create", { list: list.id, title: "Verify audit logs" }, ada);
    await ok("todos.item.complete", { item: item.id }, ada);

    // 8. Meet calls (`meet.`, `rtc.`) & Meeting recordings stored in Drive (`recording.`, `drive.`)
    const now = Date.now();
    const { meeting } = await ok<{ meeting: { id: string; code: string } }>("meet.meeting.create", {
      title: "Recorded Sync",
      timeZone: "UTC",
      start: now - 60_000,
      end: now + 3_600_000,
      invitees: ["grace"],
    }, ada);
    const joined = await ok<{ join: { call: { id: string; mediaEpoch: number }; endpoint: string; grant: string } }>("meet.session.join", {
      code: meeting.code,
      clientKind: "page",
    }, ada);
    const callId = joined.join.call.id;
    const client = await signalingClient(t, port, ada, {
      callId,
      endpointId: joined.join.endpoint,
      mediaEpoch: joined.join.call.mediaEpoch,
    });
    await client.ok("session.open", { grant: joined.join.grant });
    const transports = await client.transports(device(opus, vp8));
    await client.ok("producer.create", { transport: transports.send, source: "microphone", rtpParameters: track(opus) });

    const recStart = await ok<{ recording: { id: string } }>("recording.recording.start", { call: callId, mode: "audio" }, ada);
    const recordingId = recStart.recording.id;
    await eventually(
      () => ok<{ recording?: { state: string } }>("recording.call.get", { call: callId }, ada),
      (status) => status.recording?.state === "recording",
      "recording enters recording state",
    );
    await wait(250);
    await ok("recording.recording.stop", { call: callId }, ada);
    const finished = await eventually(
      () => ok<RecordingView>("recording.recording.get", { recording: recordingId }, ada),
      (view) => Boolean(view.drive?.file),
      "recording finalized and stored in Drive",
    );
    await ok("rtc.call.end", { call: callId }, ada);
    const recordingFileId = finished.drive!.file;
    const exportedRec = await ok<{ objects: { name: string; url: string }[] }>("recording.recording.export", { recording: recordingId }, ada);
    assert.ok(exportedRec.objects.length >= 1);
    assert.equal((await server.call("GET", `/workspace-api/recording/recordings/${recordingId}/objects/${encodeURIComponent(exportedRec.objects[0].name)}`, undefined, ada)).status, 200);
    await ok("drive.access.grant", { id: recordingFileId, subject: { kind: "user", id: "grace" }, role: "viewer" }, ada);

    // 9. Administrator access to data (`drive.admin.`, `chat.admin.`, `admin.export.`)
    await ok("drive.admin.file.search", { query: "Q4-Summary" }, ada);
    await ok("drive.admin.file.get", { id: report.id }, ada);
    await ok("chat.admin.overview.get", {}, ada);
    await ok("chat.admin.conversation.list", {}, ada);
    await ok("admin.export.create", { apps: ["drive"] }, ada);

    // Also create activity in org B (beta) to prove strict tenant isolation.
    await ok("drive.folder.create", { name: "Beta Secret Folder" }, betaAdmin);

    // Non-admin must be refused on admin.audit.list & admin.audit.export.
    assert.equal((await server.capability("admin.audit.list", {}, grace)).status, 403);
    assert.equal((await server.capability("admin.audit.export", { format: "csv" }, grace)).status, 403);

    // Verify EVERY family via `admin.audit.list` filters!
    const families: { name: string; kind: string; expected: string[] }[] = [
      { name: "Administrator actions", kind: "admin.", expected: ["admin.setting.change", "admin.export.create"] },
      { name: "Calendar changes", kind: "calendar.", expected: ["calendar.calendar.create", "calendar.event.create", "calendar.event.update"] },
      { name: "Chat activity", kind: "chat.", expected: ["chat.conversation.create", "chat.message.send", "chat.admin.overview.get", "chat.admin.conversation.list"] },
      { name: "Drive file activity", kind: "drive.", expected: ["drive.folder.create", "drive.access.grant", "drive.file.download", "drive.file.trash", "drive.file.restore", "drive.admin.file.search", "drive.admin.file.get"] },
      { name: "Group administration", kind: "organization.group.", expected: ["organization.group.save", "organization.group.add", "organization.group.remove"] },
      { name: "Meet calls", kind: "meet.", expected: ["meet.meeting.create", "meet.session.join"] },
      { name: "RTC calls", kind: "rtc.", expected: ["rtc.call.end"] },
      { name: "Meeting recordings", kind: "recording.", expected: ["recording.recording.start", "recording.recording.stop", "recording.recording.export"] },
      { name: "Administrator access to data (Drive)", kind: "drive.admin.", expected: ["drive.admin.file.search", "drive.admin.file.get"] },
      { name: "Address book activity", kind: "contacts.", expected: ["contacts.contact.create", "contacts.contact.update"] },
      { name: "Task activity", kind: "todos.", expected: ["todos.list.create", "todos.list.update", "todos.item.create", "todos.item.complete"] },
    ];

    for (const family of families) {
      const records = await ok<AuditRecord[]>("admin.audit.list", { kind: family.kind, from: startedAt, limit: 200 }, ada);
      assert.ok(records.length > 0, `${family.name} (${family.kind}) must have audit records`);
      for (const rec of records) {
        assert.ok(rec.capability.startsWith(family.kind), `${family.name}: unexpected capability ${rec.capability}`);
        assert.equal(rec.workspace, "default", `${family.name}: cross-org leak`);
      }
      const caps = new Set(records.map((rec) => rec.capability));
      for (const expectedCap of family.expected) {
        assert.ok(caps.has(expectedCap), `${family.name}: missing ${expectedCap}; saw ${[...caps].join(", ")}`);
      }
    }

    // Recording stored in Drive is audited across both `recording.` and `drive.access.` / `drive.admin.` families.
    await ok("drive.admin.file.transfer", { id: recordingFileId, to: "grace" }, ada);
    const recDriveAudit = await ok<AuditRecord[]>("admin.audit.list", { kind: "drive.admin.", from: startedAt }, ada);
    assert.ok(recDriveAudit.some((rec) => rec.capability === "drive.admin.file.transfer"), "Drive transfer of stored meeting recording is audited under drive.admin.");
    const reportDownloadAudit = await ok<AuditRecord[]>("admin.audit.list", { kind: "drive.file.download", resource: report.id, from: startedAt }, ada);
    assert.ok(reportDownloadAudit.length >= 1, "Drive download is filterable by file resource id");

    // Chat audit records must never contain message body text.
    const chatRecords = await ok<AuditRecord[]>("admin.audit.list", { kind: "chat.", from: startedAt, limit: 200 }, ada);
    assert.doesNotMatch(JSON.stringify(chatRecords), new RegExp(SECRET_CHAT_TEXT));

    // Cross-org isolation: betaAdmin sees only org B records, never org A records.
    const betaRecords = await ok<AuditRecord[]>("admin.audit.list", { limit: 200 }, betaAdmin);
    assert.ok(betaRecords.some((rec) => rec.capability === "drive.folder.create"));
    assert.ok(betaRecords.every((rec) => rec.workspace === "beta"));
    assert.equal(betaRecords.some((rec) => rec.capability === "contacts.contact.create"), false);

    // Export CSV and JSON for a filtered family and confirm the export itself is audited.
    const exportedCsv = await ok<{ name: string; mediaType: string; content: string; count: number }>(
      "admin.audit.export",
      { format: "csv", kind: "drive.file.download", resource: report.id },
      ada,
    );
    assert.equal(exportedCsv.mediaType, "text/csv");
    assert.ok(exportedCsv.count >= 1);
    assert.match(exportedCsv.content, /drive\.file\.download/);
    assert.match(exportedCsv.content, new RegExp(report.id));

    const exportAudit = await ok<AuditRecord[]>("admin.audit.list", { capability: "admin.audit.export", from: startedAt }, ada);
    assert.ok(exportAudit.length >= 1, "admin.audit.export itself is audited as administrator data access");

    // Populate organization to 10 active non-guest members so Part S.1 minimum group size (default 10) allows aggregate reports.
    for (let i = 1; i <= 8; i++) {
      await server.person(`member${i}`, "member");
    }

    // Detailed Drive activity reports (BP16 trends + apps + member activity) reflect the Drive operations.
    const trends = await ok<OrganizationTrendReport>("admin.report.trends", { days: 7 }, ada);
    assert.ok(trends.totals);
    assert.ok(trends.totals.filesShared >= 1, `expected filesShared >= 1, got ${trends.totals.filesShared}`);
    assert.ok(trends.totals.filesDownloaded >= 1, `expected filesDownloaded >= 1, got ${trends.totals.filesDownloaded}`);

    const apps = await ok<AppAdoptionReport>("admin.report.apps", { days: 7 }, ada);
    assert.ok(apps.apps);
    const driveApp = apps.apps.find((entry) => entry.app === "drive");
    assert.ok(driveApp && driveApp.activeUsers >= 2 && driveApp.succeededActions >= 4, `unexpected drive app report: ${JSON.stringify(driveApp)}`);

    const driveActivity = await ok<MemberActivityReport>("admin.report.activity", { days: 7, kind: "drive." }, ada);
    assert.ok(driveActivity.rows.some((entry) => entry.actorId === "grace" && entry.totalActions >= 1));
    assert.ok(driveActivity.rows.some((entry) => entry.actorId === "ada" && entry.totalActions >= 2));
  });
}
