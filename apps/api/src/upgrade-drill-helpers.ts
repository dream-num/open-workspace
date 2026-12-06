import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import Database from "libsql";
import pg from "pg";
import { openWorkspaceDatabase, type WorkspaceDatabase } from "@open-workspace/database/open";
import { workspaceMigrations, workspaceTables } from "@open-workspace/database/schema";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * Shared realistic multi-module baseline builder, authenticated reader, and SQLite/PostgreSQL snapshot
 * serialization helpers for the BP45 upgrade drill (STAB-BP-002, STAB-BP-004, STAB-BP-AT-02, STAB-BP-AT-04).
 *
 * Kept inside `apps/api` so `apps/api/src/upgrade-drill.test.ts` respects package boundaries and
 * `scripts/stability-baseline.mjs` reuses the exact same seeding and snapshot-verification routines.
 */

export const DRILL_PAGE = "http://127.0.0.1:4999";
export const DRILL_SITES_ORIGIN = "http://sites.localhost:4998";
// Deterministic test-only 32-byte base64 key so sealed fixture credentials (e.g. Models connection) reopen
// cleanly across upgrades in CI without storing any real secret.
export const DRILL_FIXTURE_SECRET_KEY = Buffer.alloc(32, 0x37).toString("base64");
export const DRILL_SEED_TIMESTAMP = 1_765_000_000_000;

export type DrillEngine = "sqlite" | "postgres";
export type Headers = Record<string, string>;

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export interface DrillContext {
  engine: DrillEngine;
  dataDir: string;
  server: Awaited<ReturnType<typeof compose>>;
  database: WorkspaceDatabase;
  signIn(userId: string): Promise<Headers>;
  call(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object | string, headers?: Headers): Promise<{ status: number; body: unknown }>;
  capability<T = Record<string, unknown>>(id: string, input: object, headers: Headers): Promise<T>;
  close(): Promise<void>;
}

/** Starts a real Open Workspace API server against the given SQLite directory or PostgreSQL URL. */
export async function openDrillServer(options: {
  engine: DrillEngine;
  dataDir: string;
  postgresUrl?: string;
  matrixStateFile?: string;
}): Promise<DrillContext> {
  mkdirSync(options.dataDir, { recursive: true });
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const matrixJwtKey = "bp45-drill-matrix-key";
  const matrix = createHomeserver({
    jwtKey: matrixJwtKey,
    jwtIssuer: "open-workspace",
    jwtAudience: "open-workspace-chat",
    serverName: "chat.drill.test",
    ...(options.matrixStateFile ? { data: options.matrixStateFile } : {}),
  });
  const matrixPort = await matrix.listen(0);
  const config = readConfig({
    WORKSPACE_DATA: options.dataDir,
    WORKSPACE_DATABASE: options.engine,
    ...(options.postgresUrl ? { WORKSPACE_DATABASE_URL: options.postgresUrl } : {}),
    WORKSPACE_AUTH: "oidc",
    WORKSPACE_URL: DRILL_PAGE,
    WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9",
    WORKSPACE_OIDC_CLIENT_ID: "workspace",
    WORKSPACE_SITES_ORIGIN: DRILL_SITES_ORIGIN,
    WORKSPACE_SECRET_KEY: DRILL_FIXTURE_SECRET_KEY,
    WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${matrixPort}`,
    WORKSPACE_CHAT_MATRIX_JWT_KEY: matrixJwtKey,
    WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
  });
  let server: Awaited<ReturnType<typeof compose>>;
  let database: WorkspaceDatabase;
  try {
    server = await compose(config, undefined, undefined, {
      outsideTransport: async () => {
        throw new Error("Unexpected outside network request during offline upgrade drill.");
      },
    });
  } catch (error) {
    await matrix.close();
    throw error;
  }
  try {
    database = await openWorkspaceDatabase(options.engine, {
      directory: options.dataDir,
      url: options.postgresUrl,
    });
  } catch (error) {
    await server.close();
    await matrix.close();
    throw error;
  }

  const host = new URL(DRILL_PAGE).host;
  const call = async (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object | string, headers: Headers = {}) => {
    const response = await server.app.inject({
      method,
      url,
      ...(payload !== undefined ? { payload } : {}),
      headers: { host, ...headers },
    });
    const text = response.body;
    let body: unknown = text;
    if (text.startsWith("{") || text.startsWith("[") || text.startsWith("\"")) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    return { status: response.statusCode, body };
  };

  const capability = async <T = Record<string, unknown>>(id: string, input: object, headers: Headers): Promise<T> => {
    const response = await call("POST", `/workspace-api/capabilities/${id}`, input, headers);
    assert.equal(response.status, 200, `${id} failed (${response.status}): ${JSON.stringify(response.body)}`);
    return response.body as T;
  };

  const signIn = async (userId: string): Promise<Headers> => {
    const token = randomBytes(16).toString("hex");
    const now = Date.now();
    await database.accounts.putSession(sha256(token), userId, now, now + 600_000);
    return { cookie: `ow_session=${token}`, origin: DRILL_PAGE };
  };

  return {
    engine: options.engine,
    dataDir: options.dataDir,
    server,
    database,
    signIn,
    call,
    capability,
    async close() {
      try {
        await server.close();
      } finally {
        try {
          await database.close();
        } finally {
          try {
            await matrix.close();
          } finally {
            if (options.matrixStateFile) await wait(60);
          }
        }
      }
    },
  };
}

/** Polls Drive `file_contents` until an Office document's mirrored snapshot satisfies `ready`. */
async function waitForMirroredSnapshot(ctx: DrillContext, fileId: string, headers: Headers, ready: (snap: unknown) => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const res = await ctx.call("GET", `/workspace-api/files/${fileId}/content`, undefined, headers);
    if (res.status === 200 && res.body && typeof res.body === "object" && ready(res.body)) {
      return res.body;
    }
    await wait(50);
  }
  throw new Error(`Timed out waiting for mirrored Office snapshot on file ${fileId}`);
}

/**
 * Seeds realistic records across EVERY major module through real authenticated API calls:
 *   1. Organization, Departments (tree), Members, Groups (incl. BP25), Settings, Retention rule
 *   2. Drive folders & files + Office documents (Univer doc, sheet, slide)
 *   3. Chat space & messages
 *   4. Calendar & events
 *   5. Contacts & labels
 *   6. Mail settings, aliases & org rules
 *   7. Flows (automation) definition
 *   8. Sites project, draft & published release
 *   9. Models connection & policy
 */
export async function seedBaselineWorkspace(ctx: DrillContext): Promise<void> {
  // 1. Users, memberships, and deployment administrator claim.
  await ctx.database.accounts.putUser({ id: "ada", name: "Ada Lovelace", email: "ada@acme.example" }, DRILL_SEED_TIMESTAMP, true);
  await ctx.database.accounts.putUser({ id: "grace", name: "Grace Hopper", email: "grace@acme.example" }, DRILL_SEED_TIMESTAMP + 1_000, true);
  await ctx.database.accounts.putUser({ id: "linus", name: "Linus Kernel", email: "linus@acme.example" }, DRILL_SEED_TIMESTAMP + 2_000, true);
  await ctx.database.organization.putMember("default", "ada", "owner", "active", "created", DRILL_SEED_TIMESTAMP);
  await ctx.database.organization.putMember("default", "grace", "member", "active", "invitation", DRILL_SEED_TIMESTAMP + 1_000);
  await ctx.database.organization.putMember("default", "linus", "member", "active", "invitation", DRILL_SEED_TIMESTAMP + 2_000);
  await ctx.database.accounts.addAdministrator("ada@acme.example", DRILL_SEED_TIMESTAMP);
  await ctx.database.accounts.claimAdministrator("ada@acme.example", "ada");

  const ada = await ctx.signIn("ada");
  const grace = await ctx.signIn("grace");

  // Organization settings & retention rule.
  await ctx.capability("admin.setting.change", { key: "workspace.brand.name", value: "Acme Trial Corp", expectedVersion: 0 }, ada);
  await ctx.capability("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: 0 }, ada);
  await ctx.capability("admin.retention.rule.save", {
    app: "chat",
    name: "90-day chat retention",
    retentionDays: 90,
    action: "keep",
    enabled: true,
  }, ada);

  // Departments tree (BP51) + primary/secondary membership + member profile.
  const eng = await ctx.capability<{ id: string }>("organization.department.create", {
    name: "Engineering",
    code: "ENG",
    sortOrder: 1,
    headIds: ["ada"],
  }, ada);
  const platform = await ctx.capability<{ id: string }>("organization.department.create", {
    name: "Platform",
    parentId: eng.id,
    code: "ENG-PLAT",
    sortOrder: 1,
    headIds: ["grace"],
  }, ada);
  const sales = await ctx.capability<{ id: string }>("organization.department.create", {
    name: "Sales",
    code: "SALES",
    sortOrder: 2,
  }, ada);
  const east = await ctx.capability<{ id: string }>("organization.department.create", {
    name: "East",
    parentId: sales.id,
    code: "SALES-EAST",
    sortOrder: 1,
  }, ada);

  await ctx.capability("organization.member.departments.set", { userId: "ada", primaryDepartmentId: eng.id, secondaryDepartmentIds: [] }, ada);
  await ctx.capability("organization.member.departments.set", { userId: "grace", primaryDepartmentId: platform.id, secondaryDepartmentIds: [sales.id] }, ada);
  await ctx.capability("organization.member.departments.set", { userId: "linus", primaryDepartmentId: east.id, secondaryDepartmentIds: [] }, ada);
  await ctx.capability("organization.member.profile.update", {
    userId: "grace",
    title: "Principal Engineer",
    managerId: "ada",
    employeeId: "EMP-102",
    costCenter: "CC-ENG",
  }, ada);

  // Groups (BP25) + members + discussion topic.
  const releaseGroup = await ctx.capability<{ id: string }>("organization.group.create", {
    name: "Release Team",
    slug: "releases",
    description: "Coordinates trial upgrades and release checklists",
    settings: { collaborativeInbox: true, postPolicy: "members" },
  }, ada);
  await ctx.capability("organization.group.member.add", { id: releaseGroup.id, kind: "user", member: "grace" }, ada);
  await ctx.capability("organization.group.member.add", { id: releaseGroup.id, kind: "user", member: "linus" }, ada);
  await ctx.capability("organization.group.topic.create", {
    groupId: releaseGroup.id,
    subject: "Trial Launch Checklist",
    body: "Verify SQLite and PostgreSQL upgrade drills before shipping to the LAN trial.",
  }, ada);

  // 2. Drive folders & files + Office documents (Univer doc, sheet, slide).
  const opsFolder = await ctx.capability<{ id: string }>("drive.folder.create", { name: "Operations" }, ada);
  const q4Folder = await ctx.capability<{ id: string }>("drive.folder.create", { name: "Q4 Planning", folder: opsFolder.id }, ada);

  const runbook = await ctx.capability<{ id: string }>("office.document.create", {
    kind: "doc",
    name: "Trial Runbook",
    folder: q4Folder.id,
    text: "# Trial Runbook\nStored data survives every upgrade from the first trial version.\n## Checklist\nRun schema snapshot checks and upgrade drills on both SQLite and PostgreSQL.",
  }, ada);
  await waitForMirroredSnapshot(ctx, runbook.id, ada, (s) => JSON.stringify(s).includes("Trial Runbook"));

  const budget = await ctx.capability<{ id: string }>("office.document.create", {
    kind: "sheet",
    name: "Trial Budget",
    folder: q4Folder.id,
    rows: [
      ["Item", "Amount"],
      ["Hosting", 1500],
      ["Storage", 2000],
      ["Total", "=SUM(B2:B3)"],
    ],
  }, ada);
  await waitForMirroredSnapshot(ctx, budget.id, ada, (s) => JSON.stringify(s).includes("Hosting"));

  const kickoff = await ctx.capability<{ id: string }>("office.document.create", {
    kind: "slide",
    name: "Trial Kickoff",
    folder: q4Folder.id,
    slides: [
      { layout: "title", title: "Internal Trial Kickoff", body: "Wave 2 Readiness", notes: "Opening remarks for the trial." },
      { layout: "title_and_body", title: "Upgrade Guarantees", body: "SQLite and PostgreSQL baselines\nOld Univer documents verified", notes: "Review BP45 checks." },
    ],
  }, ada);
  await waitForMirroredSnapshot(ctx, kickoff.id, ada, (s) => JSON.stringify(s).includes("Internal Trial Kickoff"));

  // Share the runbook with Grace as viewer.
  await ctx.capability("drive.access.grant", {
    id: runbook.id,
    subject: { kind: "user", id: "grace" },
    role: "viewer",
  }, ada);

  // 3. Chat space & messages.
  const space = await ctx.capability<{ id: string }>("chat.conversation.create", {
    kind: "space",
    name: "Trial Operations",
    description: "Internal trial rollout coordination",
    people: ["grace", "linus"],
    discoverable: true,
    historyEnabled: true,
  }, ada);
  await ctx.capability("chat.message.send", {
    conversation: space.id,
    text: "Welcome to the Open Workspace trial space.",
  }, ada);
  await ctx.capability("chat.message.send", {
    conversation: space.id,
    text: "All migration snapshots and upgrade drills are verified.",
  }, grace);

  // 4. Calendar & events.
  const teamCal = await ctx.capability<{ id: string }>("calendar.calendar.create", {
    name: "Engineering Releases",
    kind: "team",
    description: "Release windows and upgrade milestones",
  }, ada);
  await ctx.capability("calendar.event.create", {
    title: "Weekly Stability Review",
    description: "Review upgrade drills and schema snapshots",
    location: "Room 4A",
    time: { kind: "instant", start: "2026-12-10T14:00:00.000Z", end: "2026-12-10T15:00:00.000Z" },
    attendees: ["grace"],
  }, ada);
  await ctx.capability("calendar.event.create", {
    calendar: teamCal.id,
    title: "Trial Launch Day",
    description: "Start the internal LAN trial on the first protected baseline",
    location: "Main Hall",
    time: { kind: "instant", start: "2026-12-15T09:00:00.000Z", end: "2026-12-15T10:30:00.000Z" },
  }, ada);

  // 5. Contacts & labels.
  const vendorLabel = await ctx.capability<{ id: string }>("contacts.label.create", {
    name: "Strategic Vendors",
    color: "#1a73e8",
  }, ada);
  await ctx.capability("contacts.contact.create", {
    contact: {
      name: { full: "Elena Vendor" },
      emails: ["elena@vendor.example"],
      phones: [{ value: "+1 415 555 0199", kind: "work" }],
      company: "Vendor Labs",
      title: "Account Director",
      notes: "Primary infrastructure vendor",
      labelIds: [vendorLabel.id],
    },
  }, ada);
  await ctx.capability("contacts.contact.create", {
    contact: {
      name: { full: "Marcus Advisor" },
      emails: ["marcus@advisor.example"],
      company: "Advisory Co",
      title: "Security Reviewer",
    },
  }, ada);

  // 6. Mail settings / aliases / org rules.
  await ctx.capability("mail.access.policy.set", { imapEnabled: true, popEnabled: false }, ada);
  await ctx.capability("mail.security.policy.set", {
    spamFilterEnabled: true,
    spamThreshold: 6,
    spamAction: "quarantine",
    virusScanEnabled: true,
    blockExecutableAttachments: true,
    legalSignature: "Confidential — Acme Trial Corp",
  }, ada);
  await ctx.database.mail.putBinding({
    workspace: "default",
    user: "ada",
    address: "ada@acme.example",
    provider: "stalwart",
    state: "active",
    createdAt: DRILL_SEED_TIMESTAMP,
  });
  await ctx.database.mail.addAlias({
    workspace: "default",
    alias: "ops@acme.example",
    mailbox: "ada@acme.example",
    createdBy: "ada",
    createdAt: DRILL_SEED_TIMESTAMP,
  });
  await ctx.capability("mail.org.rule.create", {
    name: "Tag External Invoices",
    direction: "inbound",
    enabled: true,
    priority: 10,
    conditions: { subjectContains: "Invoice" },
    action: { type: "tag", tag: "external-invoice" },
  }, ada);

  // 7. Flows (automation) definition.
  await ctx.capability("automation.flow.create", {
    name: "Weekly Upgrade Digest",
    definition: {
      document: {
        dsl: "1.0.0",
        namespace: "acme",
        name: "weekly-upgrade-digest",
        version: "1.0.0",
      },
      do: [
        {
          listDocs: {
            call: "drive.file.list",
            with: {},
          },
        },
      ],
    },
  }, ada);

  // 8. Sites project, draft & published release.
  const site = await ctx.capability<{ id: string; draftVersion?: number }>("sites.project.create", {
    name: "Internal Status Portal",
    template: "blank",
  }, ada);
  await ctx.capability("sites.draft.update", {
    site: site.id,
    baseVersion: site.draftVersion ?? 1,
    put: [
      {
        path: "index.html",
        content: "<!doctype html><html><body><h1>Acme Trial Status</h1><p>All systems operational.</p></body></html>",
      },
    ],
  }, ada);
  await ctx.capability("sites.release.publish", {
    site: site.id,
    address: "trial-status",
  }, ada);

  // 9. Models connection & policy.
  await ctx.capability("models.connection.create", {
    preset: "openai-compatible",
    name: "Trial Local Gateway",
    address: "https://models.acme.example/v1",
    key: "fixture-model-api-key-not-real",
    region: "local-primary",
    private: true,
    models: ["trial-llm-1"],
  }, ada);
}

/**
 * Opens EVERY seeded item across EVERY module through real authenticated HTTP/capability endpoints on a
 * running workspace API server and returns a canonical engine-agnostic snapshot for exact comparison
 * against `expected-baseline.json`.
 */
export async function readBaselineSnapshot(ctx: DrillContext): Promise<Record<string, unknown>> {
  const ada = await ctx.signIn("ada");
  const grace = await ctx.signIn("grace");

  // 1. Organization, Members, Departments, Groups (BP25), Settings, Retention.
  const rawMembers = await ctx.capability<Array<{
    userId: string; name: string; email: string; role: string; state: string;
    title?: string | null; managerId?: string | null; employeeId?: string | null; costCenter?: string | null;
  }>>("organization.member.list", {}, ada);
  const members = rawMembers
    .map((m) => ({
      userId: m.userId,
      name: m.name,
      email: m.email,
      role: m.role,
      state: m.state,
      title: m.title ?? null,
      managerId: m.managerId ?? null,
      employeeId: m.employeeId ?? null,
      costCenter: m.costCenter ?? null,
    }))
    .sort((a, b) => a.userId.localeCompare(b.userId));

  const rawDepts = await ctx.capability<Array<{
    id: string; name: string; code?: string | null; parentId?: string | null; sortOrder: number; state: string;
    displayPath?: string; heads?: Array<{ memberId: string }>;
  }> | { departments: Array<{
    id: string; name: string; code?: string | null; parentId?: string | null; sortOrder: number; state: string;
    displayPath?: string; heads?: Array<{ memberId: string }>;
  }> }>("organization.department.list", {}, ada);
  const deptList = Array.isArray(rawDepts) ? rawDepts : rawDepts.departments;
  const deptNameById = new Map(deptList.map((d) => [d.id, d.name]));
  const departments = await Promise.all(
    [...deptList]
      .sort((a, b) => (a.code ?? a.name).localeCompare(b.code ?? b.name))
      .map(async (d) => {
        const memRes = await ctx.capability<Array<{ memberId: string; isPrimary?: boolean }> | { members: Array<{ memberId: string; isPrimary?: boolean }> }>(
          "organization.department.members",
          { id: d.id, includeDescendants: false },
          ada,
        );
        const directMembers = (Array.isArray(memRes) ? memRes : memRes.members)
          .map((m) => ({ userId: m.memberId, isPrimary: Boolean(m.isPrimary) }))
          .sort((a, b) => a.userId.localeCompare(b.userId));
        return {
          name: d.name,
          code: d.code ?? null,
          parentName: d.parentId ? (deptNameById.get(d.parentId) ?? null) : null,
          displayPath: d.displayPath ?? null,
          sortOrder: d.sortOrder,
          state: d.state,
          headIds: (d.heads ?? []).map((h) => h.memberId).sort(),
          directMembers,
        };
      }),
  );

  const rawGroups = await ctx.capability<Array<{
    id: string; name: string; kind?: string; description?: string | null;
  }>>("organization.group.list", {}, ada);
  const customGroups = rawGroups.filter((g) => g.kind !== "department");
  const releaseGroup = customGroups.find((g) => g.name === "Release Team");
  assert.ok(releaseGroup, "Release Team group must survive upgrade");
  const releaseGroupDetail = await ctx.capability<{
    name: string; description?: string | null; memberCount: number; membershipLocked: boolean;
    settings: { collaborativeInbox?: boolean; postPolicy?: string };
  }>("organization.group.get", { id: releaseGroup.id }, ada);
  const releaseMembersRes = await ctx.capability<Array<{ kind: string; id: string; role?: string }> | { members: Array<{ kind: string; id: string; role?: string }> }>(
    "organization.group.members",
    { id: releaseGroup.id },
    ada,
  );
  const releaseMembers = (Array.isArray(releaseMembersRes) ? releaseMembersRes : releaseMembersRes.members)
    .map((m) => ({ kind: m.kind, id: m.id, role: m.role ?? "member" }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const topicsRes = await ctx.capability<Array<{ subject: string; body?: string; status?: string }> | { topics: Array<{ subject: string; body?: string; status?: string }> }>(
    "organization.group.topic.list",
    { groupId: releaseGroup.id },
    ada,
  );
  const topicsList = Array.isArray(topicsRes) ? topicsRes : (topicsRes.topics ?? []);

  const settingsList = await ctx.capability<Array<{ key: string; effective: { value: unknown } }>>("admin.setting.list", { scope: "organization" }, ada);
  const settingVal = (key: string) => settingsList.find((s) => s.key === key)?.effective.value;

  const retentionRes = await ctx.capability<Array<{ app: string; name: string; retentionDays: number; action: string; enabled: boolean }> | { rules: Array<{ app: string; name: string; retentionDays: number; action: string; enabled: boolean }> }>(
    "admin.retention.rule.list",
    {},
    ada,
  );
  const retentionList = Array.isArray(retentionRes) ? retentionRes : (retentionRes.rules ?? []);

  // 2. Drive folders & files + Office documents (doc, sheet, slide).
  const rootFiles = await ctx.capability<Array<{ id: string; name: string; kind: string; parentId?: string | null }>>("drive.file.list", {}, ada);
  const opsFolder = rootFiles.find((f) => f.name === "Operations" && f.kind === "folder");
  assert.ok(opsFolder, "Operations folder must survive upgrade");
  const opsChildren = await ctx.capability<Array<{ id: string; name: string; kind: string }>>("drive.file.list", { folder: opsFolder.id }, ada);
  const q4Folder = opsChildren.find((f) => f.name === "Q4 Planning" && f.kind === "folder");
  assert.ok(q4Folder, "Q4 Planning folder must survive upgrade");
  const q4Files = await ctx.capability<Array<{ id: string; name: string; kind: string }>>("drive.file.list", { folder: q4Folder.id }, ada);
  const runbookFile = q4Files.find((f) => f.name === "Trial Runbook" && f.kind === "doc");
  const budgetFile = q4Files.find((f) => f.name === "Trial Budget" && f.kind === "sheet");
  const kickoffFile = q4Files.find((f) => f.name === "Trial Kickoff" && f.kind === "slide");
  assert.ok(runbookFile && budgetFile && kickoffFile, "All 3 Office documents must survive upgrade");

  const runbookText = await ctx.capability<string>("office.doc.read", { id: runbookFile.id }, ada);
  const runbookTextAsGrace = await ctx.capability<string>("office.doc.read", { id: runbookFile.id }, grace);
  const budgetView = await ctx.capability<{
    sheet: string;
    values: (string | number | boolean | null)[][];
    formulas?: Record<string, string>;
  }>("office.sheet.read", { id: budgetFile.id }, ada);
  const kickoffView = await ctx.capability<{
    width: number;
    height: number;
    slides: Array<{ number: number; layout?: string; notes?: string; elements: Array<{ role?: string; text?: string }> }>;
  }>("office.slide.read", { id: kickoffFile.id }, ada);

  // 3. Chat space & messages.
  const chatConvs = await ctx.capability<Array<{ id: string; kind: string; name?: string; description?: string; historyEnabled?: boolean }>>(
    "chat.conversation.list",
    { kind: "space" },
    ada,
  );
  const trialSpace = chatConvs.find((c) => c.name === "Trial Operations");
  assert.ok(trialSpace, "Trial Operations Chat space must survive upgrade");
  const chatMsgsRes = await ctx.capability<{ messages: Array<{ sender: { id: string; name?: string } | string; text?: string }> }>(
    "chat.message.list",
    { conversation: trialSpace.id },
    ada,
  );

  // 4. Calendar & events.
  const cals = await ctx.capability<Array<{ id: string; name: string; kind: string; primary?: boolean }>>(
    "calendar.calendar.list",
    {},
    ada,
  );
  const teamCal = cals.find((c) => c.name === "Engineering Releases");
  assert.ok(teamCal, "Engineering Releases team calendar must survive upgrade");
  const eventsRes = await ctx.capability<{ occurrences: Array<{ title: string; location?: string; start: string; end: string }> }>(
    "calendar.event.list",
    { from: "2026-12-01T00:00:00Z", to: "2026-12-31T23:59:59Z" },
    ada,
  );

  // 5. Contacts & labels.
  const labelsRes = await ctx.capability<{ labels: Array<{ id: string; name: string; color?: string | null; contactCount: number }> }>(
    "contacts.label.list",
    {},
    ada,
  );
  const labelNameById = new Map(labelsRes.labels.map((l) => [l.id, l.name]));
  const contactsRes = await ctx.capability<{
    contacts: Array<{
      name: { full: string };
      emails: string[];
      phones?: Array<{ value: string; kind?: string }>;
      company?: string;
      title?: string;
      notes?: string;
      labelIds?: string[];
    }>;
  }>("contacts.contact.list", {}, ada);

  // 6. Mail settings / aliases / org rules.
  const mailAccess = await ctx.capability<{ imapEnabled: boolean; popEnabled: boolean }>("mail.access.policy.get", {}, ada);
  const mailSecurity = await ctx.capability<{
    spamFilterEnabled: boolean;
    spamThreshold: number;
    spamAction: string;
    virusScanEnabled: boolean;
    blockExecutableAttachments: boolean;
    legalSignature: string;
  }>("mail.security.policy.get", {}, ada);
  const mailAliases = await ctx.capability<{ aliases: Array<{ alias: string; mailbox: string; createdBy: string }> }>("mail.alias.list", {}, ada);
  const mailRules = await ctx.capability<{
    rules: Array<{ name: string; direction: string; enabled: boolean; priority: number; conditions: Record<string, unknown>; action: Record<string, unknown> }>;
  }>("mail.org.rule.list", {}, ada);

  // 7. Flows (automation) definition.
  const flowsRes = await ctx.capability<Array<{ id: string; name: string }> | { flows: Array<{ id: string; name: string }> }>("automation.flow.list", { format: "document" }, ada);
  const flowsList = Array.isArray(flowsRes) ? flowsRes : flowsRes.flows;
  const digestFlow = flowsList.find((f) => f.name === "Weekly Upgrade Digest");
  assert.ok(digestFlow, "Weekly Upgrade Digest flow must survive upgrade");
  const digestDetail = await ctx.capability<{ name: string; definition?: { document?: { dsl: string; namespace: string; name: string; version: string }; do?: unknown[] } }>(
    "automation.flow.get",
    { id: digestFlow.id },
    ada,
  );

  // 8. Sites project, draft & release.
  const sitesRes = await ctx.capability<Array<{ id: string; name: string }> | { sites: Array<{ id: string; name: string }> }>("sites.project.list", {}, ada);
  const sitesList = Array.isArray(sitesRes) ? sitesRes : sitesRes.sites;
  const statusSite = sitesList.find((s) => s.name === "Internal Status Portal");
  assert.ok(statusSite, "Internal Status Portal site must survive upgrade");
  const siteIndex = await ctx.capability<{ content: string }>("sites.file.read", { site: statusSite.id, path: "index.html" }, ada);
  const siteReleasesRes = await ctx.capability<Array<{ version: number; address?: string }> | { releases: Array<{ version: number; address?: string }> }>(
    "sites.release.list",
    { site: statusSite.id },
    ada,
  );
  const siteReleases = Array.isArray(siteReleasesRes) ? siteReleasesRes : siteReleasesRes.releases;

  // 9. Models connection & policy.
  const modelConnections = await ctx.capability<Array<{
    name: string; preset: string; address?: string; keySet: boolean; region?: string; private: boolean; enabled: boolean; models: number;
  }>>("models.connection.list", {}, ada);
  const modelPolicy = await ctx.capability<Record<string, unknown>>("models.policy.get", {}, ada);

  return {
    organization: {
      members,
      departments,
      releaseGroup: {
        name: releaseGroupDetail.name,
        description: releaseGroupDetail.description ?? null,
        collaborativeInbox: Boolean(releaseGroupDetail.settings?.collaborativeInbox),
        postPolicy: releaseGroupDetail.settings?.postPolicy ?? null,
        membershipLocked: releaseGroupDetail.membershipLocked,
        members: releaseMembers,
        topics: topicsList.map((t) => ({ subject: t.subject, status: t.status ?? "open" })).sort((a, b) => a.subject.localeCompare(b.subject)),
      },
      settings: {
        brandName: settingVal("workspace.brand.name"),
        mcpAdministration: settingVal("workspace.mcpAdministration"),
      },
      retentionRules: retentionList
        .map((r) => ({ app: r.app, name: r.name, retentionDays: r.retentionDays, action: r.action, enabled: r.enabled }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    driveAndOffice: {
      q4FileNames: q4Files.map((f) => `${f.kind}:${f.name}`).sort(),
      runbookText,
      runbookReadableBySharedViewer: runbookTextAsGrace === runbookText,
      budget: {
        values: budgetView.values,
        formulas: budgetView.formulas ?? {},
      },
      kickoff: {
        width: kickoffView.width,
        height: kickoffView.height,
        slides: kickoffView.slides.map((s) => ({
          number: s.number,
          layout: s.layout ?? null,
          notes: s.notes ?? null,
          texts: s.elements.map((e) => e.text).filter(Boolean),
        })),
      },
    },
    chat: {
      space: {
        name: trialSpace.name,
        description: trialSpace.description ?? null,
        historyEnabled: trialSpace.historyEnabled ?? true,
      },
      messages: chatMsgsRes.messages
        .filter((m) => typeof m.text === "string" && m.text.length > 0)
        .map((m) => ({ sender: typeof m.sender === "string" ? m.sender : m.sender.id, text: m.text! }))
        .sort((a, b) => a.text.localeCompare(b.text)),
    },
    calendar: {
      teamCalendarName: teamCal.name,
      events: eventsRes.occurrences
        .map((e) => ({
          title: e.title,
          location: e.location ?? null,
          start: e.start,
          end: e.end,
        }))
        .sort((a, b) => a.start.localeCompare(b.start)),
    },
    contacts: {
      labels: labelsRes.labels
        .map((l) => ({ name: l.name, color: l.color ?? null, contactCount: l.contactCount }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      contacts: contactsRes.contacts
        .map((c) => ({
          fullName: c.name.full,
          emails: [...c.emails].sort(),
          phones: (c.phones ?? []).map((p) => p.value).sort(),
          company: c.company ?? null,
          title: c.title ?? null,
          notes: c.notes ?? null,
          labels: (c.labelIds ?? []).map((id) => labelNameById.get(id) ?? id).sort(),
        }))
        .sort((a, b) => a.fullName.localeCompare(b.fullName)),
    },
    mail: {
      accessPolicy: { imapEnabled: mailAccess.imapEnabled, popEnabled: mailAccess.popEnabled },
      securityPolicy: {
        spamFilterEnabled: mailSecurity.spamFilterEnabled,
        spamThreshold: mailSecurity.spamThreshold,
        spamAction: mailSecurity.spamAction,
        virusScanEnabled: mailSecurity.virusScanEnabled,
        blockExecutableAttachments: mailSecurity.blockExecutableAttachments,
        legalSignature: mailSecurity.legalSignature,
      },
      aliases: mailAliases.aliases
        .map((a) => ({ alias: a.alias, mailbox: a.mailbox, createdBy: a.createdBy }))
        .sort((a, b) => a.alias.localeCompare(b.alias)),
      orgRules: mailRules.rules
        .map((r) => ({
          name: r.name,
          direction: r.direction,
          enabled: r.enabled,
          priority: r.priority,
          conditions: r.conditions,
          action: r.action,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    flows: {
      name: digestDetail.name,
      document: digestDetail.definition?.document ?? null,
      stepCount: digestDetail.definition?.do?.length ?? 0,
    },
    sites: {
      name: statusSite.name,
      indexHtml: siteIndex.content,
      releases: siteReleases.map((r) => ({ version: r.version, address: r.address ?? null })).sort((a, b) => a.version - b.version),
    },
    models: {
      connections: modelConnections
        .map((c) => ({
          name: c.name,
          preset: c.preset,
          address: c.address ?? null,
          keySet: c.keySet,
          region: c.region ?? null,
          private: c.private,
          enabled: c.enabled,
          models: c.models,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      hasPolicy: Boolean(modelPolicy && typeof modelPolicy === "object"),
    },
  };
}

/** Strips ephemeral session rows and compacts `workspace.sqlite` into a standalone WAL-free file at `destPath`. */
export function compactSqliteBaseline(dataDir: string, destPath?: string): string {
  const dbPath = join(dataDir, "workspace.sqlite");
  const targetPath = destPath ?? join(dataDir, "baseline-compacted.sqlite");
  const db = new Database(dbPath, { timeout: 5_000 });
  try {
    db.exec("DELETE FROM sessions;");
    const escapedTarget = targetPath.replaceAll("'", "''");
    db.exec(`VACUUM INTO '${escapedTarget}';`);
  } finally {
    db.close();
  }
  return targetPath;
}

/** Formats a JavaScript value from `pg` as a portable PostgreSQL 15+ SQL literal. */
function pgLiteral(value: unknown, pgType: string): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `'\\x${Buffer.from(value).toString("hex")}'::bytea`;
  }
  if (value instanceof Date) {
    return `'${value.toISOString()}'`;
  }
  const str = typeof value === "string" ? value : JSON.stringify(value);
  const cast = pgType === "tsvector" ? "::tsvector" : "";
  if (/[\n\r\\]/.test(str)) {
    const escaped = str
      .replaceAll("\\", "\\\\")
      .replaceAll("'", "''")
      .replaceAll("\r", "\\r")
      .replaceAll("\n", "\\n");
    return `E'${escaped}'${cast}`;
  }
  return `'${str.replaceAll("'", "''")}'${cast}`;
}

/**
 * Exports a populated PostgreSQL database into a deterministic, plain UTF-8 PostgreSQL 15+ SQL script
 * containing schema DDL (`schema_migrations` + all `workspaceMigrations`) and FK-ordered `INSERT INTO` rows.
 * Loads cleanly via Node `pg` OR `psql` without requiring superuser roles or PG-version-specific commands.
 */
export async function dumpPostgresBaselineSql(postgresUrl: string): Promise<string> {
  const client = new pg.Client({ connectionString: postgresUrl });
  await client.connect();
  try {
    // Clear ephemeral sessions before dumping.
    await client.query("DELETE FROM sessions;");

    const tableRows = (await client.query<{ name: string }>(`
      SELECT c.relname AS name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND c.relkind = 'r'
      ORDER BY c.relname
    `)).rows;
    const allTables = tableRows.map((r) => r.name);

    // Fetch FK dependencies across tables so parent tables are inserted before child tables.
    const fkRows = (await client.query<{ child: string; parent: string; child_cols: string[]; parent_cols: string[] }>(`
      SELECT
        c.relname AS child,
        ref.relname AS parent,
        ARRAY(
          SELECT a.attname::text
          FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum
          ORDER BY k.ord
        ) AS child_cols,
        ARRAY(
          SELECT a.attname::text
          FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord)
          JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum
          ORDER BY k.ord
        ) AS parent_cols
      FROM pg_constraint con
      JOIN pg_class c ON c.oid = con.conrelid
      JOIN pg_class ref ON ref.oid = con.confrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema() AND con.contype = 'f'
    `)).rows;

    const selfFkByTable = new Map<string, { childCol: string; parentCol: string }>();
    const deps = new Map<string, Set<string>>();
    for (const t of allTables) deps.set(t, new Set());
    for (const fk of fkRows) {
      if (fk.child === fk.parent) {
        const diffIdx = fk.child_cols.findIndex((col, idx) => col !== fk.parent_cols[idx]);
        if (diffIdx >= 0) {
          selfFkByTable.set(fk.child, { childCol: fk.child_cols[diffIdx], parentCol: fk.parent_cols[diffIdx] });
        }
      } else if (deps.has(fk.child) && deps.has(fk.parent)) {
        deps.get(fk.child)!.add(fk.parent);
      }
    }

    // Topological sort with deterministic tie-breaking by `workspaceTables` order then name.
    const canonicalOrder = new Map<string, number>([
      ["schema_migrations", -1],
      ...workspaceTables.map((name, idx): [string, number] => [name, idx]),
    ]);
    const rank = (name: string) => canonicalOrder.get(name) ?? 10_000;
    const sortedTables: string[] = [];
    const remaining = new Set(allTables);
    while (remaining.size > 0) {
      const ready = [...remaining]
        .filter((t) => [...(deps.get(t) ?? [])].every((p) => !remaining.has(p)))
        .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
      const next = ready[0] ?? [...remaining].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))[0];
      sortedTables.push(next);
      remaining.delete(next);
    }

    // Fetch non-generated column metadata for every table.
    const colRows = (await client.query<{ table_name: string; col_name: string; col_type: string }>(`
      SELECT
        c.relname AS table_name,
        a.attname::text AS col_name,
        format_type(a.atttypid, a.atttypmod) AS col_type
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = current_schema()
        AND c.relkind = 'r'
        AND a.attnum > 0
        AND NOT a.attisdropped
        AND a.attgenerated = ''
      ORDER BY c.relname, a.attnum
    `)).rows;
    const colsByTable = new Map<string, Array<{ name: string; type: string }>>();
    for (const row of colRows) {
      let list = colsByTable.get(row.table_name);
      if (!list) colsByTable.set(row.table_name, list = []);
      list.push({ name: row.col_name, type: row.col_type });
    }

    const lines: string[] = [
      "-- Open Workspace BP45 multi-module PostgreSQL baseline dump (deterministic, PG 15+ compatible).",
      "-- Generated by `pnpm stability:baseline` (do not edit by hand).",
      "BEGIN;",
      "",
      "CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL);",
      "",
    ];

    // 1. Emit schema DDL from all applied migrations in ascending order.
    const appliedIds = new Set(
      (await client.query<{ id: number }>("SELECT id FROM schema_migrations ORDER BY id ASC")).rows.map((r) => Number(r.id)),
    );
    for (const step of [...workspaceMigrations].sort((a, b) => a.id - b.id)) {
      if (!appliedIds.has(step.id)) continue;
      lines.push(`-- Migration ${step.id}: ${step.name}`);
      lines.push(step.postgres.trim().endsWith(";") ? step.postgres.trim() : `${step.postgres.trim()};`);
      lines.push("");
    }

    // 2. Clear any default seed rows inserted by migration DDL before loading exact baseline rows.
    // Skip trigger-maintained derived index tables (recomputed automatically when source rows are inserted).
    const derivedTriggerTables = new Set(["knowledge_lexical_groups"]);
    const populatedTables = [];
    const tableRowData = new Map<string, { cols: Array<{ name: string; type: string }>; rows: Record<string, unknown>[] }>();
    for (const table of sortedTables) {
      if (derivedTriggerTables.has(table)) continue;
      const cols = colsByTable.get(table);
      if (!cols?.length) continue;
      const colListSql = cols.map((c) => `"${c.name}"`).join(", ");
      const res = await client.query(`SELECT ${colListSql} FROM "${table}"`);
      if (res.rows.length === 0) continue;
      populatedTables.push(table);
      tableRowData.set(table, { cols, rows: [...res.rows] as Record<string, unknown>[] });
    }
    if (populatedTables.length > 0) {
      lines.push("-- Clear migration-inserted bootstrap rows before restoring exact baseline rows.");
      for (const table of [...populatedTables].reverse()) {
        lines.push(`DELETE FROM "${table}";`);
      }
      lines.push("");
    }

    // 3. Emit deterministic INSERT statements for every non-empty table.
    for (const table of populatedTables) {
      const { cols, rows: rawRows } = tableRowData.get(table)!;
      const colListSql = cols.map((c) => `"${c.name}"`).join(", ");

      // Sort rows deterministically, putting parents before children for self-referencing tables.
      let rows = rawRows;
      const selfFk = selfFkByTable.get(table);
      if (selfFk) {
        const ordered: Record<string, unknown>[] = [];
        const emitted = new Set<unknown>();
        let pool = rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        while (pool.length > 0) {
          const nextBatch = pool.filter((r) => r[selfFk.childCol] === null || r[selfFk.childCol] === undefined || emitted.has(r[selfFk.childCol]));
          const pick = nextBatch.length > 0 ? nextBatch : [pool[0]];
          for (const r of pick) {
            ordered.push(r);
            emitted.add(r[selfFk.parentCol]);
          }
          const pickedSet = new Set(pick);
          pool = pool.filter((r) => !pickedSet.has(r));
        }
        rows = ordered;
      } else {
        rows.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
      }

      lines.push(`-- Data for table "${table}" (${rows.length} row${rows.length === 1 ? "" : "s"})`);
      for (const row of rows) {
        const values = cols.map((c) => pgLiteral(row[c.name], c.type)).join(", ");
        lines.push(`INSERT INTO "${table}" (${colListSql}) VALUES (${values});`);
      }
      lines.push("");
    }

    // 4. Advance all PostgreSQL sequences owned by populated tables so future inserts never collide.
    const seqRows = (await client.query<{ table_name: string; col_name: string }>(`
      SELECT t.relname AS table_name, a.attname::text AS col_name
      FROM pg_class s
      JOIN pg_depend d ON d.objid = s.oid AND d.deptype IN ('a', 'i')
      JOIN pg_class t ON t.oid = d.refobjid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
      JOIN pg_namespace n ON n.oid = s.relnamespace
      WHERE s.relkind = 'S' AND n.nspname = current_schema()
      ORDER BY t.relname, a.attname
    `)).rows;
    if (seqRows.length > 0) {
      lines.push("-- Advance serial/identity sequences to match restored rows.");
      for (const seq of seqRows) {
        lines.push(
          `SELECT setval(pg_get_serial_sequence('"${seq.table_name}"', '${seq.col_name}'), COALESCE((SELECT MAX("${seq.col_name}") FROM "${seq.table_name}"), 1), (SELECT COUNT(*) > 0 FROM "${seq.table_name}"));`,
        );
      }
      lines.push("");
    }

    lines.push("COMMIT;");
    lines.push("");
    return lines.join("\n");
  } finally {
    await client.end();
  }
}

/** Loads a plain UTF-8 PostgreSQL baseline SQL dump into a fresh empty PostgreSQL database via Node `pg`. */
export async function loadPostgresBaselineSql(postgresUrl: string, sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: postgresUrl });
  await client.connect();
  try {
    await client.query(sql);
  } finally {
    await client.end();
  }
}
