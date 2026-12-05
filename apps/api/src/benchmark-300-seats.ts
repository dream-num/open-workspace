import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { fileRef, type WorkspaceFile } from "@open-workspace/core/files";
import { openWorkspaceDatabase, type WorkspaceDatabase } from "@open-workspace/database/open";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { compose } from "./server.ts";

/*
 * BP46 — Deterministic 300-Seat Single-Machine Benchmark & Load Harness (PRF-001 to PRF-003, PRF-AT-01, PRF-AT-02).
 *
 * Seeds a realistic 300-user organization across Drive, Office metadata, Departments/Directory, Calendar, Chat,
 * Unified Search (Knowledge), and Meet, then drives real concurrent HTTP traffic simulating 30–60 concurrent
 * active users out of 300 seats on one machine. Supports both SQLite and PostgreSQL.
 */

export type BenchmarkEngine = "sqlite" | "postgres";

export type BenchmarkOperation =
  | "drive.file.list"
  | "drive.file.search"
  | "drive.file.open"
  | "drive.file.update"
  | "calendar.event.list"
  | "chat.message.list"
  | "chat.message.send"
  | "directory.lookup"
  | "knowledge.search"
  | "meet.call.join";

export interface BenchmarkOptions {
  engine: BenchmarkEngine;
  seats?: number;
  activeSessions?: number;
  concurrency?: number;
  requestsPerWorker?: number;
  warmupRequests?: number;
  filesPerUser?: number;
  sharedDrives?: number;
  filesPerSharedDrive?: number;
  calendarEvents?: number;
  chatSpaces?: number;
  messagesPerSpace?: number;
  indexedPassages?: number;
  meetings?: number;
  postgresPool?: number;
  /** When true, uses server.app.inject() instead of a loopback TCP listener (useful in fast unit tests). */
  inProcess?: boolean;
}

export interface LatencyStats {
  count: number;
  errors: number;
  errorRate: number;
  minMs: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

export interface MemorySnapshot {
  rssMb: number;
  heapUsedMb: number;
  heapTotalMb: number;
}

export interface BenchmarkResult {
  engine: BenchmarkEngine;
  timestamp: string;
  machine: {
    platform: string;
    arch: string;
    cpuModel: string;
    cpuCores: number;
    totalMemoryGb: number;
    nodeVersion: string;
  };
  config: {
    seats: number;
    activeSessions: number;
    concurrency: number;
    totalRequests: number;
    postgresPool: number | null;
  };
  dataset: {
    users: number;
    departments: number;
    groups: number;
    sharedDrives: number;
    files: number;
    grants: number;
    calendarEvents: number;
    chatSpaces: number;
    chatMessages: number;
    indexedPassages: number;
    meetings: number;
    seedDurationMs: number;
  };
  durationMs: number;
  throughputRps: number;
  overall: LatencyStats;
  operations: Record<BenchmarkOperation, LatencyStats>;
  eventLoopLagMs: {
    p50: number;
    p95: number;
    p99: number;
  };
  memory: {
    before: MemorySnapshot;
    peak: MemorySnapshot;
    after: MemorySnapshot;
    rssDeltaMb: number;
    heapDeltaMb: number;
  };
  errorSamples: string[];
}

export interface SeededWorkspace {
  workspaceId: string;
  users: { id: string; name: string; email: string; departmentId: string; cookie: string; origin: string }[];
  departmentIds: string[];
  sharedDriveIds: string[];
  fileIdsByUser: Map<string, string[]>;
  sharedFileIds: string[];
  chatSpaceIds: string[];
  meetingCodes: string[];
  weekStartIso: string;
  weekEndIso: string;
  dataset: BenchmarkResult["dataset"];
}

export const DEFAULT_BENCHMARK_OPTIONS: Required<Omit<BenchmarkOptions, "engine">> = {
  seats: 300,
  activeSessions: 60,
  concurrency: 40,
  requestsPerWorker: 25,
  warmupRequests: 30,
  filesPerUser: 4,
  sharedDrives: 10,
  filesPerSharedDrive: 36,
  calendarEvents: 360,
  chatSpaces: 10,
  messagesPerSpace: 15,
  indexedPassages: 320,
  meetings: 10,
  postgresPool: 30,
  inProcess: false,
};

const WORKSPACE_ID = "default";
const BENCH_KEYWORDS = ["quarterly", "roadmap", "architecture", "budget", "onboarding", "security", "launch", "operations"] as const;
const FILE_KINDS = ["doc", "sheet", "slide", "doc", "sheet"] as const;
const BENCH_MODULES = "organization,authorization,admin,localization,files,drive,office,exchange,calendar,chat,rtc,meet,knowledge";

const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");
const round2 = (value: number) => Math.round(value * 100) / 100;
const toMb = (bytes: number) => round2(bytes / (1024 * 1024));

function memorySnapshot(): MemorySnapshot {
  const usage = process.memoryUsage();
  return {
    rssMb: toMb(usage.rss),
    heapUsedMb: toMb(usage.heapUsed),
    heapTotalMb: toMb(usage.heapTotal),
  };
}

export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return round2(sorted[index]);
}

export function summarizeLatencies(samples: readonly number[], errors: number): LatencyStats {
  if (!samples.length) {
    return { count: errors, errors, errorRate: errors ? 1 : 0, minMs: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, value) => acc + value, 0);
  const total = samples.length + errors;
  return {
    count: total,
    errors,
    errorRate: total ? round2(errors / total) : 0,
    minMs: round2(sorted[0]),
    meanMs: round2(sum / sorted.length),
    p50Ms: percentile(sorted, 50),
    p95Ms: percentile(sorted, 95),
    p99Ms: percentile(sorted, 99),
    maxMs: round2(sorted[sorted.length - 1]),
  };
}

/** Simple deterministic PRNG (Mulberry32) so every benchmark run executes the exact same workload mix. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type RequestFn = (
  method: "GET" | "POST" | "PATCH",
  path: string,
  headers: Record<string, string>,
  payload?: object,
) => Promise<{ status: number; bodyText: string }>;

const DEPARTMENT_TREE = [
  { id: "dept-eng", parentId: null, name: "Engineering", code: "ENG", path: "/dept-eng", sortOrder: 1 },
  { id: "dept-eng-plat", parentId: "dept-eng", name: "Platform", code: "ENG-PLAT", path: "/dept-eng/dept-eng-plat", sortOrder: 1 },
  { id: "dept-eng-prod", parentId: "dept-eng", name: "Product Engineering", code: "ENG-PROD", path: "/dept-eng/dept-eng-prod", sortOrder: 2 },
  { id: "dept-eng-qa", parentId: "dept-eng", name: "Quality Assurance", code: "ENG-QA", path: "/dept-eng/dept-eng-qa", sortOrder: 3 },
  { id: "dept-eng-sec", parentId: "dept-eng", name: "Security", code: "ENG-SEC", path: "/dept-eng/dept-eng-sec", sortOrder: 4 },
  { id: "dept-eng-plat-db", parentId: "dept-eng-plat", name: "Storage & Database", code: "ENG-DB", path: "/dept-eng/dept-eng-plat/dept-eng-plat-db", sortOrder: 1 },
  { id: "dept-sales", parentId: null, name: "Sales", code: "SLS", path: "/dept-sales", sortOrder: 2 },
  { id: "dept-sales-amer", parentId: "dept-sales", name: "Americas", code: "SLS-AM", path: "/dept-sales/dept-sales-amer", sortOrder: 1 },
  { id: "dept-sales-emea", parentId: "dept-sales", name: "EMEA", code: "SLS-EM", path: "/dept-sales/dept-sales-emea", sortOrder: 2 },
  { id: "dept-sales-apac", parentId: "dept-sales", name: "APAC", code: "SLS-AP", path: "/dept-sales/dept-sales-apac", sortOrder: 3 },
  { id: "dept-ops", parentId: null, name: "Operations", code: "OPS", path: "/dept-ops", sortOrder: 3 },
  { id: "dept-ops-it", parentId: "dept-ops", name: "IT Infrastructure", code: "OPS-IT", path: "/dept-ops/dept-ops-it", sortOrder: 1 },
  { id: "dept-ops-fin", parentId: "dept-ops", name: "Finance", code: "OPS-FIN", path: "/dept-ops/dept-ops-fin", sortOrder: 2 },
  { id: "dept-ops-hr", parentId: "dept-ops", name: "People & HR", code: "OPS-HR", path: "/dept-ops/dept-ops-hr", sortOrder: 3 },
  { id: "dept-ops-legal", parentId: "dept-ops", name: "Legal", code: "OPS-LEG", path: "/dept-ops/dept-ops-legal", sortOrder: 4 },
  { id: "dept-mkt", parentId: null, name: "Marketing", code: "MKT", path: "/dept-mkt", sortOrder: 4 },
] as const;

const GROUP_NAMES = [
  "All Hands", "Engineering Leads", "Product Council", "Sales Ops",
  "Security Response", "Release Captains", "Customer Advisory", "Office Ops",
] as const;

/** Runs async work over items with bounded concurrency to keep seeding fast without flooding Postgres pools. */
async function batchRun<T>(items: readonly T[], concurrency: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await fn(items[index], index);
    }
  });
  await Promise.all(workers);
}

/** Seeds a realistic 300-seat workspace directly into the repositories and via live capabilities for Chat/Meet. */
export async function seed300SeatWorkspace(
  database: WorkspaceDatabase,
  request: RequestFn,
  origin: string,
  options: Required<Omit<BenchmarkOptions, "engine">>,
): Promise<SeededWorkspace> {
  const seedStarted = performance.now();
  const now = Date.now();
  const sessionExpiry = now + 3_600_000;
  const users: SeededWorkspace["users"] = [];

  // 1. Seed 300 active users, memberships, and sessions for active benchmark users.
  const firstNames = ["Ada", "Grace", "Alan", "Linus", "Margaret", "Ken", "Barbara", "Donald", "Radia", "Tim", "Frances", "Vint", "Hedy", "Leslie", "Whitfield", "Shafi"];
  const lastNames = ["Lovelace", "Hopper", "Turing", "Torvalds", "Hamilton", "Thompson", "Liskov", "Knuth", "Perlman", "Berners", "Allen", "Cerf", "Lamarr", "Lamport", "Diffie", "Goldwasser", "Brooks", "Wirth", "Backus", "Ritchie"];
  const leafDepartments = DEPARTMENT_TREE.filter((d) => d.parentId !== null);

  const userSeeds = Array.from({ length: options.seats }, (_, i) => {
    const num = String(i + 1).padStart(3, "0");
    const id = `u-${num}`;
    const first = firstNames[i % firstNames.length];
    const last = lastNames[Math.floor(i / firstNames.length) % lastNames.length];
    const name = `${first} ${last} ${num}`;
    const email = `user${num}@acme.example`;
    const role = (i === 0 ? "owner" : i < 5 ? "admin" : "member") as "owner" | "admin" | "member";
    const dept = leafDepartments[i % leafDepartments.length];
    const token = i < options.activeSessions ? randomBytes(16).toString("hex") : "";
    return { i, id, name, email, role, deptId: dept.id, token, cookie: token ? `ow_session=${token}` : "" };
  });
  await batchRun(userSeeds, 8, async (entry) => {
    await database.accounts.putUser({ id: entry.id, name: entry.name, email: entry.email }, now, true);
    await database.organization.putMember(WORKSPACE_ID, entry.id, entry.role, "active", "seed", now);
    if (entry.token) {
      await database.accounts.putSession(hashToken(entry.token), entry.id, now, sessionExpiry);
    }
  });
  for (const entry of userSeeds) {
    users.push({ id: entry.id, name: entry.name, email: entry.email, departmentId: entry.deptId, cookie: entry.cookie, origin });
  }
  await database.accounts.addAdministrator(users[0].email, now);
  await database.accounts.claimAdministrator(users[0].email, users[0].id);

  // 2. Seed multi-level department tree, heads, primary/secondary assignments, and workspace groups.
  for (const dept of DEPARTMENT_TREE) {
    await database.organization.createDepartment({
      id: dept.id,
      workspaceId: WORKSPACE_ID,
      parentId: dept.parentId,
      name: dept.name,
      code: dept.code,
      sortOrder: dept.sortOrder,
      path: dept.path,
      state: "active",
      createdAt: now,
      updatedAt: now,
      version: 1,
    });
  }
  for (let i = 0; i < DEPARTMENT_TREE.length; i++) {
    const headUser = users[i % users.length];
    await database.organization.setDepartmentHeads(WORKSPACE_ID, DEPARTMENT_TREE[i].id, [headUser.id]);
  }
  for (let i = 0; i < users.length; i++) {
    const user = users[i];
    const secondary = i % 7 === 0 ? [leafDepartments[(i + 3) % leafDepartments.length].id] : [];
    await database.organization.setMemberDepartments(WORKSPACE_ID, user.id, user.departmentId, secondary, now);
    if (i > 0) {
      const manager = users[Math.floor((i - 1) / 8)];
      await database.organization.updateMemberProfile(WORKSPACE_ID, user.id, {
        title: i < 5 ? "VP Engineering" : i % 5 === 0 ? "Staff Engineer" : "Senior Specialist",
        managerId: manager.id,
        employeeId: `EMP-${String(i + 1).padStart(4, "0")}`,
      });
    }
  }

  const groupIds: string[] = [];
  for (let g = 0; g < GROUP_NAMES.length; g++) {
    const groupId = `grp-${String(g + 1).padStart(2, "0")}`;
    groupIds.push(groupId);
    await database.organization.putGroup({
      id: groupId,
      workspace: WORKSPACE_ID,
      name: GROUP_NAMES[g],
      email: `group-${g + 1}@acme.example`,
      description: `Benchmark group ${GROUP_NAMES[g]}`,
      createdAt: now,
    });
    for (let u = g; u < users.length; u += GROUP_NAMES.length) {
      await database.organization.addGroupMember(WORKSPACE_ID, groupId, "user", users[u].id);
    }
  }

  // 3. Seed Shared drives, 1,500+ Drive files (personal + shared), grants, and file_marks.
  const fileIdsByUser = new Map<string, string[]>();
  const sharedDriveIds: string[] = [];
  const sharedFileIds: string[] = [];
  let totalFiles = 0;
  let totalGrants = 0;

  for (let d = 0; d < options.sharedDrives; d++) {
    const driveId = `sdrive-${String(d + 1).padStart(2, "0")}`;
    sharedDriveIds.push(driveId);
    const driveEntry: WorkspaceFile = {
      id: driveId,
      name: `Department Drive ${d + 1} (${DEPARTMENT_TREE[d % DEPARTMENT_TREE.length].name})`,
      kind: "project",
      parentId: null,
      createdAt: now - 10_000_000 + d * 1000,
      modifiedAt: now - 5_000_000 + d * 1000,
    };
    await database.files.put(WORKSPACE_ID, users[0].id, driveEntry);
    await database.files.createTeamDrive(WORKSPACE_ID, driveId, users[0].id);
    totalFiles++;

    // Add 40 members per shared drive (covering active sessions and broader org).
    for (let m = 1; m < 40 && m < users.length; m++) {
      const member = users[(d * 7 + m) % users.length];
      await database.files.putTeamDriveMember(WORKSPACE_ID, driveId, member.id, m < 5 ? "contentManager" : "contributor");
    }

    // Create 3 folders inside each shared drive and files inside them.
    const folderIds: string[] = [];
    for (let f = 0; f < 3; f++) {
      const folderId = `${driveId}-fld-${f + 1}`;
      folderIds.push(folderId);
      await database.files.put(WORKSPACE_ID, users[0].id, {
        id: folderId,
        name: `Q${f + 1} ${BENCH_KEYWORDS[(d + f) % BENCH_KEYWORDS.length]} workspace`,
        kind: "folder",
        parentId: driveId,
        createdAt: now - 9_000_000 + totalFiles * 100,
        modifiedAt: now - 4_000_000 + totalFiles * 100,
      });
      totalFiles++;
    }

    for (let k = 0; k < options.filesPerSharedDrive; k++) {
      const fileId = `${driveId}-file-${String(k + 1).padStart(3, "0")}`;
      const keyword = BENCH_KEYWORDS[(d + k) % BENCH_KEYWORDS.length];
      const kind = FILE_KINDS[k % FILE_KINDS.length];
      const owner = users[(d * 13 + k) % users.length];
      const parentId = folderIds[k % folderIds.length];
      await database.files.put(WORKSPACE_ID, owner.id, {
        id: fileId,
        name: `${keyword} plan ${d + 1}-${k + 1}`,
        kind,
        parentId,
        createdAt: now - 8_000_000 + totalFiles * 100,
        modifiedAt: now - 1_000_000 + totalFiles * 100,
        preview: `${keyword} summary for ${DEPARTMENT_TREE[d % DEPARTMENT_TREE.length].name}`,
      });
      sharedFileIds.push(fileId);
      totalFiles++;
    }
  }

  // Personal folders + files across all 300 seats.
  const personalBase = totalFiles;
  await batchRun(users, 8, async (user, u) => {
    const owned: string[] = [];
    const personalFolderId = `pfld-${user.id}`;
    const baseOffset = personalBase + u * (options.filesPerUser + 1);
    await database.files.put(WORKSPACE_ID, user.id, {
      id: personalFolderId,
      name: `Projects ${user.id}`,
      kind: "folder",
      parentId: null,
      createdAt: now - 7_000_000 + u * 100,
      modifiedAt: now - 2_000_000 + u * 100,
    });

    for (let f = 0; f < options.filesPerUser; f++) {
      const fileId = `pfile-${user.id}-${f + 1}`;
      const keyword = BENCH_KEYWORDS[(u + f) % BENCH_KEYWORDS.length];
      const kind = FILE_KINDS[(u + f) % FILE_KINDS.length];
      await database.files.put(WORKSPACE_ID, user.id, {
        id: fileId,
        name: `${keyword} notes ${user.id} #${f + 1}`,
        kind,
        parentId: f === 0 ? null : personalFolderId,
        createdAt: now - 6_000_000 + (baseOffset + f + 1) * 50,
        modifiedAt: now - 500_000 + (baseOffset + f + 1) * 50,
        preview: `${keyword} working draft for ${user.name}`,
      });
      owned.push(fileId);

      // Mark some files starred / opened so file_marks has realistic cardinality.
      if (f === 0 && u < options.activeSessions) {
        await database.files.putMark(WORKSPACE_ID, user.id, fileId, { starred: true, openedAt: now - 60_000 });
      }
    }
    fileIdsByUser.set(user.id, owned);

    // Cross-user and group grants on ~150 files for realistic sharing graph.
    if (u < 120 && owned.length > 0) {
      const targetUser = users[(u + 1) % options.activeSessions];
      await database.access.putGrant(WORKSPACE_ID, {
        type: "drive.file",
        resource: owned[0],
        subject: { kind: "user", id: targetUser.id },
        role: "editor",
        grantedBy: user.id,
        grantedAt: now,
      });
      totalGrants++;
    }
    if (u < 30 && owned.length > 1) {
      await database.access.putGrant(WORKSPACE_ID, {
        type: "drive.file",
        resource: owned[1],
        subject: { kind: "group", id: groupIds[u % groupIds.length] },
        role: "viewer",
        grantedBy: user.id,
        grantedAt: now,
      });
      totalGrants++;
    }
  });
  totalFiles += users.length * (options.filesPerUser + 1);

  // 4. Seed Calendar calendars and week-view events across users.
  const weekStartMs = Date.UTC(2031, 5, 9, 0, 0, 0); // Monday 2031-06-09T00:00:00Z
  const weekEndMs = weekStartMs + 7 * 86_400_000;
  const weekStartIso = new Date(weekStartMs).toISOString();
  const weekEndIso = new Date(weekEndMs).toISOString();

  for (let u = 0; u < options.activeSessions; u++) {
    const user = users[u];
    await database.calendar.putCalendar({
      workspace: WORKSPACE_ID,
      id: `cal-${user.id}`,
      owner: user.id,
      primary: true,
      organization: "freeBusy",
      name: `${user.name}'s Calendar`,
      color: "#1a73e8",
      timeZone: "UTC",
      version: 1,
      createdAt: now,
      updatedAt: now,
    });
  }
  const eventIndices = Array.from({ length: options.calendarEvents }, (_, e) => e);
  await batchRun(eventIndices, 8, async (e) => {
    const organizer = users[e % options.activeSessions];
    const dayOffset = e % 5;
    const hourOffset = 9 + (e % 8);
    const startMs = weekStartMs + dayOffset * 86_400_000 + hourOffset * 3_600_000;
    const endMs = startMs + 3_600_000;
    const attendees = [
      users[(e + 1) % options.activeSessions].id,
      users[(e + 2) % options.activeSessions].id,
      users[(e + 5) % options.activeSessions].id,
    ];
    const eventId = `evt-${String(e + 1).padStart(4, "0")}`;
    await database.calendar.putEvent({
      workspace: WORKSPACE_ID,
      id: eventId,
      calendar: `cal-${organizer.id}`,
      series: {
        uid: `${eventId}@acme.example`,
        time: {
          kind: "instant",
          start: new Date(startMs).toISOString(),
          end: new Date(endMs).toISOString(),
        },
      },
      title: `${BENCH_KEYWORDS[e % BENCH_KEYWORDS.length]} sync #${e + 1}`,
      busy: true,
      visibility: "default",
      attendees,
      attachments: [],
      responses: attendees.map((person) => ({ person, response: "accepted" as const, at: now })),
      firstAt: startMs,
      lastAt: endMs,
      version: 1,
      createdBy: organizer.id,
      createdAt: now,
      updatedAt: now,
    });
  });

  // 5. Seed Chat spaces & initial messages via real Chat capabilities (against in-process Matrix stand-in).
  const chatSpaceIds: string[] = [];
  let totalChatMessages = 0;
  const ownerHeaders = { cookie: users[0].cookie, origin };
  const chatMembers = users.slice(1, options.activeSessions).map((u) => u.id);
  for (let s = 0; s < options.chatSpaces; s++) {
    const created = await request("POST", "/workspace-api/capabilities/chat.conversation.create", ownerHeaders, {
      kind: "space",
      name: `${DEPARTMENT_TREE[s % DEPARTMENT_TREE.length].name} Channel ${s + 1}`,
      people: chatMembers,
    });
    if (created.status !== 200) {
      throw new Error(`Failed to seed chat space ${s}: ${created.status} ${created.bodyText}`);
    }
    const space = JSON.parse(created.bodyText) as { id: string };
    chatSpaceIds.push(space.id);

    for (let m = 0; m < options.messagesPerSpace; m++) {
      const sender = users[m % options.activeSessions];
      const keyword = BENCH_KEYWORDS[(s + m) % BENCH_KEYWORDS.length];
      const sent = await request("POST", "/workspace-api/capabilities/chat.message.send", { cookie: sender.cookie, origin }, {
        conversation: space.id,
        text: `${keyword} update #${m + 1} for ${DEPARTMENT_TREE[s % DEPARTMENT_TREE.length].name} team review.`,
      });
      if (sent.status !== 200) {
        throw new Error(`Failed to seed chat message ${s}/${m}: ${sent.status} ${sent.bodyText}`);
      }
      totalChatMessages++;
    }
  }

  // 6. Seed Knowledge search index passages linked to real Shared Drive files with matching Drive revisions.
  let totalPassages = 0;
  const catalogEntries = await database.files.catalog(WORKSPACE_ID);
  const catalogById = new Map(catalogEntries.map((entry) => [entry.id, entry]));
  const indexTargets = sharedFileIds.slice(0, options.indexedPassages);
  for (let i = 0; i < indexTargets.length; i++) {
    const fileId = indexTargets[i];
    const entry = catalogById.get(fileId);
    if (!entry) continue;
    const parents: WorkspaceFile[] = [];
    for (let pid = entry.parentId; pid;) {
      const parent = catalogById.get(pid);
      if (!parent) break;
      parents.unshift(parent);
      pid = parent.parentId;
    }
    const revision = createHash("sha256")
      .update("drive-passages-v2")
      .update(JSON.stringify([entry.kind, entry.name, entry.savedAt ?? entry.createdAt, parents.map((p) => p.id)]))
      .digest("hex");
    const ref = fileRef(WORKSPACE_ID, fileId);
    const places = parents.map((p) => fileRef(WORKSPACE_ID, p.id));
    const kw1 = BENCH_KEYWORDS[i % BENCH_KEYWORDS.length];
    const kw2 = BENCH_KEYWORDS[(i + 3) % BENCH_KEYWORDS.length];
    const text = `Open Workspace ${kw1} and ${kw2} report section ${i + 1} for 300-seat enterprise deployment.`;
    const words = [kw1, kw2, "open", "workspace", "report", "enterprise", "deployment", `section${i + 1}`];
    const generation = await database.knowledge.begin(ref);
    const passageId = `pass-${fileId}-0`;
    await database.knowledge.replace(ref, generation, {
      module: "drive",
      resource: ref,
      places,
      revision,
      updatedAt: entry.modifiedAt,
      passages: [{
        passage: {
          id: passageId,
          resource: ref,
          language: "en-US",
          text,
          field: "body",
          revision,
          updatedAt: entry.modifiedAt,
          anchor: { kind: "file" },
        },
        words,
      }],
    });
    totalPassages++;
  }

  // 7. Seed Meet meetings open to organization members.
  const meetingCodes: string[] = [];
  for (let m = 0; m < options.meetings; m++) {
    const host = users[m % options.activeSessions];
    const res = await request("POST", "/workspace-api/capabilities/meet.meeting.create", { cookie: host.cookie, origin }, {
      title: `${BENCH_KEYWORDS[m % BENCH_KEYWORDS.length]} Standup #${m + 1}`,
      access: "trusted",
    });
    if (res.status !== 200) {
      throw new Error(`Failed to seed meeting ${m}: ${res.status} ${res.bodyText}`);
    }
    const parsed = JSON.parse(res.bodyText) as { meeting: { code: string } };
    meetingCodes.push(parsed.meeting.code);
  }

  const seedDurationMs = Math.round(performance.now() - seedStarted);
  return {
    workspaceId: WORKSPACE_ID,
    users,
    departmentIds: DEPARTMENT_TREE.map((d) => d.id),
    sharedDriveIds,
    fileIdsByUser,
    sharedFileIds,
    chatSpaceIds,
    meetingCodes,
    weekStartIso,
    weekEndIso,
    dataset: {
      users: users.length,
      departments: DEPARTMENT_TREE.length,
      groups: groupIds.length,
      sharedDrives: sharedDriveIds.length,
      files: totalFiles,
      grants: totalGrants,
      calendarEvents: options.calendarEvents,
      chatSpaces: chatSpaceIds.length,
      chatMessages: totalChatMessages,
      indexedPassages: totalPassages,
      meetings: meetingCodes.length,
      seedDurationMs,
    },
  };
}

/** Picks a weighted realistic 300-seat enterprise operation from a uniform random value in [0, 1). */
function pickOperation(roll: number): BenchmarkOperation {
  if (roll < 0.15) return "drive.file.list";
  if (roll < 0.25) return "drive.file.search";
  if (roll < 0.37) return "drive.file.open";
  if (roll < 0.43) return "drive.file.update";
  if (roll < 0.55) return "calendar.event.list";
  if (roll < 0.67) return "chat.message.list";
  if (roll < 0.73) return "chat.message.send";
  if (roll < 0.85) return "directory.lookup";
  if (roll < 0.95) return "knowledge.search";
  return "meet.call.join";
}

/** Executes one operation for a benchmark user and returns HTTP status + body text. */
export async function executeOperation(
  op: BenchmarkOperation,
  userIndex: number,
  step: number,
  seeded: SeededWorkspace,
  request: RequestFn,
): Promise<{ status: number; bodyText: string }> {
  const user = seeded.users[userIndex % seeded.users.filter((u) => u.cookie).length];
  const headers = { cookie: user.cookie, origin: user.origin };
  const keyword = BENCH_KEYWORDS[(userIndex + step) % BENCH_KEYWORDS.length];
  const ownedFiles = seeded.fileIdsByUser.get(user.id) ?? seeded.sharedFileIds;
  const ownedFileId = ownedFiles[step % ownedFiles.length];

  switch (op) {
    case "drive.file.list":
      return request("POST", "/workspace-api/capabilities/drive.file.list", headers, {});
    case "drive.file.search":
      return request("POST", "/workspace-api/capabilities/drive.file.search", headers, { query: keyword, limit: 25 });
    case "drive.file.open":
      return request("GET", `/workspace-api/files/${encodeURIComponent(ownedFileId)}`, headers);
    case "drive.file.update":
      return request("POST", "/workspace-api/capabilities/drive.file.update", headers, {
        id: ownedFileId,
        starred: step % 2 === 0,
      });
    case "calendar.event.list":
      return request("POST", "/workspace-api/capabilities/calendar.event.list", headers, {
        from: seeded.weekStartIso,
        to: seeded.weekEndIso,
      });
    case "chat.message.list": {
      const spaceId = seeded.chatSpaceIds[(userIndex + step) % seeded.chatSpaceIds.length];
      return request("POST", "/workspace-api/capabilities/chat.message.list", headers, {
        conversation: spaceId,
        limit: 25,
      });
    }
    case "chat.message.send": {
      const spaceId = seeded.chatSpaceIds[(userIndex + step) % seeded.chatSpaceIds.length];
      return request("POST", "/workspace-api/capabilities/chat.message.send", headers, {
        conversation: spaceId,
        text: `Load message ${user.id}-${step}: checking ${keyword} milestones.`,
      });
    }
    case "directory.lookup": {
      const variant = step % 3;
      if (variant === 0) {
        return request("POST", "/workspace-api/capabilities/organization.department.list", headers, {});
      }
      if (variant === 1) {
        const deptId = seeded.departmentIds[(userIndex + step) % seeded.departmentIds.length];
        return request("POST", "/workspace-api/capabilities/organization.department.members", headers, {
          id: deptId,
          includeDescendants: true,
        });
      }
      return request("POST", "/workspace-api/capabilities/organization.member.list", headers, {});
    }
    case "knowledge.search":
      return request("POST", "/workspace-api/capabilities/knowledge.search", headers, {
        query: keyword,
        ranking: "keyword",
        limit: 20,
      });
    case "meet.call.join": {
      if (step % 2 === 0) {
        return request("POST", "/workspace-api/capabilities/meet.meeting.list", headers, { limit: 20 });
      }
      const code = seeded.meetingCodes[(userIndex + step) % seeded.meetingCodes.length];
      return request("POST", "/workspace-api/capabilities/meet.session.join", headers, { code, mode: "listen" });
    }
  }
}

/** Runs the full end-to-end 300-seat single-machine benchmark against SQLite or PostgreSQL. */
export async function run300SeatBenchmark(input: BenchmarkOptions): Promise<BenchmarkResult> {
  const options: Required<Omit<BenchmarkOptions, "engine">> = {
    ...DEFAULT_BENCHMARK_OPTIONS,
    ...input,
  };
  const dataDir = mkdtempSync(join(tmpdir(), `ow-bench300-${input.engine}-`));
  const { createHomeserver } = await import(new URL("../../../tests/support/matrix-homeserver.mjs", import.meta.url).href);
  const jwtKey = "bp46-bench-matrix-key";
  const matrix = createHomeserver({
    jwtKey,
    jwtIssuer: "open-workspace",
    jwtAudience: "open-workspace-chat",
    serverName: "chat.bench.test",
  });
  const matrixPort = await matrix.listen(0);

  let postgres: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
  let database: WorkspaceDatabase | undefined;
  let server: Awaited<ReturnType<typeof compose>> | undefined;

  try {
    let databaseUrl: string | undefined;
    if (input.engine === "postgres") {
      postgres = await startTestPostgres();
      databaseUrl = await postgres.database();
    }

    const baseOrigin = "http://127.0.0.1:4999";
    const config = readConfig({
      WORKSPACE_DATA: dataDir,
      WORKSPACE_DATABASE: input.engine,
      ...(databaseUrl ? { WORKSPACE_DATABASE_URL: databaseUrl, WORKSPACE_DATABASE_POOL: String(options.postgresPool) } : {}),
      WORKSPACE_AUTH: "oidc",
      WORKSPACE_URL: baseOrigin,
      WORKSPACE_OIDC_ISSUER: "http://127.0.0.1:9",
      WORKSPACE_OIDC_CLIENT_ID: "workspace",
      WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
      WORKSPACE_WORKER: "off",
      WORKSPACE_LOG_LEVEL: "error",
      WORKSPACE_MODULES: BENCH_MODULES,
      WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${matrixPort}`,
      WORKSPACE_CHAT_MATRIX_JWT_KEY: jwtKey,
    });

    server = await compose(config, undefined, undefined, {
      outsideTransport: async () => { throw new Error("Outside network disabled during benchmark."); },
    });

    let origin = baseOrigin;
    let request: RequestFn;
    if (options.inProcess) {
      const host = new URL(baseOrigin).host;
      request = async (method, path, headers, payload) => {
        const res = await server!.app.inject({
          method,
          url: path,
          headers: { host, ...headers },
          ...(payload !== undefined ? { payload } : {}),
        });
        return { status: res.statusCode, bodyText: res.body };
      };
    } else {
      const address = await server.app.listen({ host: "127.0.0.1", port: 0 });
      origin = address;
      // Align expected Origin checks with the ephemeral loopback address via Host header matching WORKSPACE_URL.
      const configuredHost = new URL(baseOrigin).host;
      request = async (method, path, headers, payload) => {
        const res = await fetch(`${address}${path}`, {
          method,
          headers: {
            host: configuredHost,
            origin: baseOrigin,
            ...(headers.cookie ? { cookie: headers.cookie } : {}),
            ...(payload !== undefined ? { "content-type": "application/json" } : {}),
          },
          ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}),
        });
        const bodyText = await res.text();
        return { status: res.status, bodyText };
      };
    }

    database = await openWorkspaceDatabase(input.engine, {
      directory: dataDir,
      url: databaseUrl,
      ...(input.engine === "postgres" ? { pool: options.postgresPool } : {}),
    });

    const seeded = await seed300SeatWorkspace(database, request, baseOrigin, options);

    // Warmup phase (stabilizes V8 JIT, statement caches, and PostgreSQL connection pool).
    const warmupRng = mulberry32(46_001);
    for (let w = 0; w < options.warmupRequests; w++) {
      const op = pickOperation(warmupRng());
      const res = await executeOperation(op, w % options.activeSessions, w, seeded, request);
      if (res.status !== 200) {
        throw new Error(`Warmup failed for ${op}: status=${res.status} body=${res.bodyText.slice(0, 300)}`);
      }
    }

    const beforeMemory = memorySnapshot();
    const peakMemory: MemorySnapshot = { ...beforeMemory };
    const samplePeak = () => {
      const current = memorySnapshot();
      if (current.rssMb > peakMemory.rssMb) peakMemory.rssMb = current.rssMb;
      if (current.heapUsedMb > peakMemory.heapUsedMb) peakMemory.heapUsedMb = current.heapUsedMb;
      if (current.heapTotalMb > peakMemory.heapTotalMb) peakMemory.heapTotalMb = current.heapTotalMb;
    };
    const memoryTimer = setInterval(samplePeak, 100);
    memoryTimer.unref?.();

    const loopDelay = monitorEventLoopDelay({ resolution: 10 });
    loopDelay.enable();

    const allSamples: number[] = [];
    let totalErrors = 0;
    const errorSamples: string[] = [];
    const opList: BenchmarkOperation[] = [
      "drive.file.list", "drive.file.search", "drive.file.open", "drive.file.update",
      "calendar.event.list", "chat.message.list", "chat.message.send",
      "directory.lookup", "knowledge.search", "meet.call.join",
    ];
    const perOpSamples = new Map<BenchmarkOperation, number[]>(opList.map((op) => [op, []]));
    const perOpErrors = new Map<BenchmarkOperation, number>(opList.map((op) => [op, 0]));

    const loadStarted = performance.now();
    await Promise.all(
      Array.from({ length: options.concurrency }, async (_, workerIndex) => {
        const rng = mulberry32(46_100 + workerIndex * 997);
        for (let step = 0; step < options.requestsPerWorker; step++) {
          const op = pickOperation(rng());
          const started = performance.now();
          try {
            const res = await executeOperation(op, workerIndex, step, seeded, request);
            const elapsed = performance.now() - started;
            if (res.status === 200) {
              allSamples.push(elapsed);
              perOpSamples.get(op)!.push(elapsed);
            } else {
              totalErrors++;
              perOpErrors.set(op, (perOpErrors.get(op) ?? 0) + 1);
              if (errorSamples.length < 10) {
                errorSamples.push(`${op} -> HTTP ${res.status}: ${res.bodyText.slice(0, 180)}`);
              }
            }
          } catch (error) {
            totalErrors++;
            perOpErrors.set(op, (perOpErrors.get(op) ?? 0) + 1);
            if (errorSamples.length < 10) {
              errorSamples.push(`${op} -> ${error instanceof Error ? error.message : String(error)}`);
            }
          }
        }
      }),
    );
    const durationMs = round2(performance.now() - loadStarted);
    clearInterval(memoryTimer);
    samplePeak();
    const afterMemory = memorySnapshot();

    const lag = {
      p50: round2(loopDelay.percentile(50) / 1e6),
      p95: round2(loopDelay.percentile(95) / 1e6),
      p99: round2(loopDelay.percentile(99) / 1e6),
    };
    loopDelay.disable();

    const operations = Object.fromEntries(
      opList.map((op) => [op, summarizeLatencies(perOpSamples.get(op)!, perOpErrors.get(op)!)]),
    ) as Record<BenchmarkOperation, LatencyStats>;

    const totalRequests = options.concurrency * options.requestsPerWorker;
    const cpuList = cpus();
    return {
      engine: input.engine,
      timestamp: new Date().toISOString(),
      machine: {
        platform: process.platform,
        arch: process.arch,
        cpuModel: cpuList[0]?.model ?? "unknown",
        cpuCores: cpuList.length,
        totalMemoryGb: round2(totalmem() / (1024 ** 3)),
        nodeVersion: process.version,
      },
      config: {
        seats: options.seats,
        activeSessions: options.activeSessions,
        concurrency: options.concurrency,
        totalRequests,
        postgresPool: input.engine === "postgres" ? options.postgresPool : null,
      },
      dataset: seeded.dataset,
      durationMs,
      throughputRps: round2((totalRequests / durationMs) * 1000),
      overall: summarizeLatencies(allSamples, totalErrors),
      operations,
      eventLoopLagMs: lag,
      memory: {
        before: beforeMemory,
        peak: peakMemory,
        after: afterMemory,
        rssDeltaMb: round2(afterMemory.rssMb - beforeMemory.rssMb),
        heapDeltaMb: round2(afterMemory.heapUsedMb - beforeMemory.heapUsedMb),
      },
      errorSamples,
    };
  } finally {
    await database?.close().catch(() => {});
    await server?.close().catch(() => {});
    await matrix.close().catch(() => {});
    await postgres?.stop().catch(() => {});
    removeTestDirectory(dataDir);
  }
}

/** Formats one or more 300-seat benchmark results as a Markdown summary table. */
export function formatBenchmarkMarkdown(results: readonly BenchmarkResult[]): string {
  const lines: string[] = ["# Open Workspace 300-Seat Single-Machine Benchmark Report", ""];
  for (const r of results) {
    lines.push(`## Engine: \`${r.engine}\``);
    lines.push("");
    lines.push(`- **Timestamp:** ${r.timestamp}`);
    lines.push(`- **Machine:** ${r.machine.cpuModel} (${r.machine.cpuCores} vCPU, ${r.machine.totalMemoryGb} GB RAM, ${r.machine.platform}/${r.machine.arch}, Node ${r.machine.nodeVersion})`);
    lines.push(`- **Dataset:** ${r.dataset.users} seats, ${r.dataset.departments} departments, ${r.dataset.groups} groups, ${r.dataset.sharedDrives} shared drives, ${r.dataset.files} Drive files, ${r.dataset.calendarEvents} events, ${r.dataset.chatSpaces} chat spaces (${r.dataset.chatMessages} messages), ${r.dataset.indexedPassages} search passages, ${r.dataset.meetings} meetings (seeded in ${r.dataset.seedDurationMs} ms)`);
    lines.push(`- **Load:** ${r.config.concurrency} concurrent active users, ${r.config.totalRequests} mixed HTTP requests in ${r.durationMs} ms (**${r.throughputRps} req/s**, **${(r.overall.errorRate * 100).toFixed(2)}% errors**)`);
    lines.push(`- **Overall latency:** p50 **${r.overall.p50Ms} ms**, p95 **${r.overall.p95Ms} ms**, p99 **${r.overall.p99Ms} ms**, max ${r.overall.maxMs} ms`);
    lines.push(`- **Event-loop lag:** p50 ${r.eventLoopLagMs.p50} ms, p95 ${r.eventLoopLagMs.p95} ms, p99 ${r.eventLoopLagMs.p99} ms`);
    lines.push(`- **Memory:** RSS ${r.memory.before.rssMb} MB → peak ${r.memory.peak.rssMb} MB → after ${r.memory.after.rssMb} MB (Δ ${r.memory.rssDeltaMb} MB); Heap ${r.memory.before.heapUsedMb} MB → ${r.memory.after.heapUsedMb} MB (Δ ${r.memory.heapDeltaMb} MB)`);
    lines.push("");
    lines.push("| Operation | Count | Errors | p50 (ms) | p95 (ms) | p99 (ms) | Max (ms) |");
    lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const [op, stats] of Object.entries(r.operations)) {
      lines.push(`| \`${op}\` | ${stats.count} | ${stats.errors} | ${stats.p50Ms} | ${stats.p95Ms} | ${stats.p99Ms} | ${stats.maxMs} |`);
    }
    if (r.errorSamples.length) {
      lines.push("");
      lines.push("Error samples:");
      for (const sample of r.errorSamples) lines.push(`- ${sample}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}
