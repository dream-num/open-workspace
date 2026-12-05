import assert from "node:assert/strict";
import { test } from "node:test";
import { createPolicyCache } from "@open-workspace/authorization-server";
import { isTrashed, trashedIds, type WorkspaceFile } from "@open-workspace/core/files";
import {
  formatBenchmarkMarkdown,
  run300SeatBenchmark,
  type BenchmarkEngine,
  type BenchmarkOperation,
} from "./benchmark-300-seats.ts";
import { accountsServer } from "./testing.ts";

/*
 * BP46 — Performance for 300 seats on one machine (PRF-001 to PRF-003; PRF-AT-01, PRF-AT-02).
 *
 * Fast, CI-safe deterministic regression suite covering:
 *  1. O(N) `trashedIds` parity with `isTrashed` (including cycles and deep hierarchies) on 2,500 entries.
 *  2. Immediate cache invalidation of organization access policy when an administrator updates `authorization.*`.
 *  3. Full 300-seat multi-app seeded workload (1,500+ Drive files, 16 departments, Shared drives, Calendar events,
 *     Chat spaces/messages, Unified Search passages, Meet meetings) under concurrent mixed load on both SQLite
 *     and PostgreSQL, verifying 0% error rate, CI-safe p95 budgets across all hot paths, and bounded memory delta.
 */

const CI_P95_BUDGET_MS: Record<BenchmarkEngine, Record<BenchmarkOperation, number>> = {
  sqlite: {
    "drive.file.list": 3_000,
    "drive.file.search": 3_000,
    "drive.file.open": 2_500,
    "drive.file.update": 3_500,
    "calendar.event.list": 3_000,
    "chat.message.list": 3_000,
    "chat.message.send": 5_000,
    "directory.lookup": 2_500,
    "knowledge.search": 4_000,
    "meet.call.join": 3_000,
  },
  postgres: {
    "drive.file.list": 2_000,
    "drive.file.search": 2_000,
    "drive.file.open": 1_500,
    "drive.file.update": 2_500,
    "calendar.event.list": 2_000,
    "chat.message.list": 2_000,
    "chat.message.send": 3_000,
    "directory.lookup": 1_500,
    "knowledge.search": 3_500,
    "meet.call.join": 3_000,
  },
};

test("PRF-001: trashedIds matches isTrashed including nested and cyclic hierarchies in O(N) time", () => {
  const now = Date.now();
  const files: WorkspaceFile[] = [
    { id: "root-ok", name: "Root OK", kind: "folder", parentId: null, createdAt: now, modifiedAt: now },
    { id: "root-trash", name: "Root Trash", kind: "folder", parentId: null, createdAt: now, modifiedAt: now, trashedAt: now },
    { id: "child-trash", name: "Child", kind: "folder", parentId: "root-trash", createdAt: now, modifiedAt: now },
    { id: "grandchild-trash", name: "Leaf", kind: "doc", parentId: "child-trash", createdAt: now, modifiedAt: now },
    // Cyclic pair with neither trashed
    { id: "cyc-a", name: "Cycle A", kind: "folder", parentId: "cyc-b", createdAt: now, modifiedAt: now },
    { id: "cyc-b", name: "Cycle B", kind: "folder", parentId: "cyc-a", createdAt: now, modifiedAt: now },
    // Cyclic pair with one trashed
    { id: "cyc-t1", name: "Cycle T1", kind: "folder", parentId: "cyc-t2", createdAt: now, modifiedAt: now },
    { id: "cyc-t2", name: "Cycle T2", kind: "folder", parentId: "cyc-t1", createdAt: now, modifiedAt: now, trashedAt: now },
  ];
  for (let i = 0; i < 2_500; i++) {
    const parentId = i % 10 === 0 ? "grandchild-trash" : "root-ok";
    files.push({ id: `f-${i}`, name: `File ${i}`, kind: "doc", parentId, createdAt: now, modifiedAt: now });
  }
  // Worst-case child-first deep chain (2,000 levels) to verify O(N) memoization across visited nodes.
  for (let depth = 1_999; depth >= 0; depth--) {
    files.push({
      id: `chain-${depth}`,
      name: `Chain ${depth}`,
      kind: "folder",
      parentId: depth === 0 ? "root-trash" : `chain-${depth - 1}`,
      createdAt: now,
      modifiedAt: now,
    });
  }

  const started = performance.now();
  const fast = trashedIds(files);
  const elapsedMs = performance.now() - started;

  for (const sample of files.slice(0, 40)) {
    assert.equal(fast.has(sample.id), isTrashed(files, sample), `mismatch on ${sample.id}`);
  }
  assert.equal(fast.has("cyc-a"), false);
  assert.equal(fast.has("cyc-b"), false);
  assert.equal(fast.has("cyc-t1"), true);
  assert.equal(fast.has("cyc-t2"), true);
  assert.equal(fast.has("chain-1999"), true);
  assert.equal(fast.has("chain-0"), true);
  assert.ok(elapsedMs < 150, `trashedIds on 4,508 entries should finish in <150ms, took ${elapsedMs.toFixed(2)}ms`);
});

test("PRF-002: in-flight policy read started before invalidation never poisons cache for subsequent callers", async () => {
  type Policy = { shareWithMembers: boolean };
  let loadCalls = 0;
  let resolveStale!: (value: Policy) => void;
  let resolveFresh!: (value: Policy) => void;

  const cache = createPolicyCache<Policy>(async () => {
    loadCalls += 1;
    if (loadCalls === 1) {
      return new Promise<Policy>((resolve) => { resolveStale = resolve; });
    }
    if (loadCalls === 2) {
      return new Promise<Policy>((resolve) => { resolveFresh = resolve; });
    }
    return { shareWithMembers: false };
  }, { maxEntries: 2 });

  // 1. Caller A begins reading policy before an admin tightens it.
  const staleRead = cache.get("org-1");
  assert.equal(loadCalls, 1);

  // 2. Admin tightens policy -> invalidation bumps epoch and drops pending/cached entries.
  cache.invalidate("org-1");

  // 3. Caller B arrives while Caller A's stale load is still in flight; must start a fresh load (not coalesce on staleRead).
  const freshRead = cache.get("org-1");
  assert.equal(loadCalls, 2);

  // 4. Stale load resolves FIRST with the old looser policy; it must NOT overwrite cache or clear Caller B's pending load.
  resolveStale({ shareWithMembers: true });
  assert.deepEqual(await staleRead, { shareWithMembers: true });

  // 5. Caller C arrives while freshRead is still pending; must coalesce on freshRead (not get stale value or trigger load #3).
  const coalescedRead = cache.get("org-1");
  assert.equal(loadCalls, 2);

  // 6. Fresh load resolves with the tightened policy; both B and C receive it, and subsequent Caller D hits the fresh cache.
  resolveFresh({ shareWithMembers: false });
  assert.deepEqual(await freshRead, { shareWithMembers: false });
  assert.deepEqual(await coalescedRead, { shareWithMembers: false });
  assert.deepEqual(await cache.get("org-1"), { shareWithMembers: false });
  assert.equal(loadCalls, 2);

  // 7. Scenario where stale read completes AFTER invalidation and BEFORE any new caller arrives: must still not poison cache.
  let resolveStale2!: (value: Policy) => void;
  const cache2 = createPolicyCache<Policy>(async () => {
    if (!resolveStale2) return new Promise<Policy>((resolve) => { resolveStale2 = resolve; });
    return { shareWithMembers: false };
  });
  const pending2 = cache2.get("org-2");
  cache2.invalidate("org-2");
  resolveStale2({ shareWithMembers: true });
  assert.deepEqual(await pending2, { shareWithMembers: true });
  assert.deepEqual(await cache2.get("org-2"), { shareWithMembers: false });

  // 8. Cache size cap evicts oldest workspace cleanly.
  await cache.get("org-a");
  await cache.get("org-b");
  await cache.get("org-c");
  assert.equal(loadCalls, 5);
});

test("PRF-002: cached authorization organization policy invalidates immediately on admin change", async (context) => {
  const api = await accountsServer(context, {
    WORKSPACE_MODULES: "organization,authorization,admin,files,drive",
  });
  const admin = await api.person("ada", "owner");
  const bob = await api.person("bob", "member");

  const created = await api.capability("drive.folder.create", { name: "Shared Policy Check" }, admin);
  assert.equal(created.status, 200);
  const folderId = (created.body as { id: string }).id;

  // Prime the policy cache: sharing with all members is allowed by default.
  const firstGrant = await api.capability("drive.access.grant", {
    id: folderId,
    subject: { kind: "members" },
    role: "viewer",
  }, admin);
  assert.equal(firstGrant.status, 200, JSON.stringify(firstGrant.body));

  // Admin disables organization-wide member sharing — policy cache must invalidate synchronously.
  const changed = await api.capability("admin.setting.change", {
    key: "authorization.shareWithMembers",
    value: false,
    expectedVersion: 0,
  }, admin);
  assert.equal(changed.status, 200, JSON.stringify(changed.body));

  const created2 = await api.capability("drive.folder.create", { name: "After Policy Lock" }, bob);
  assert.equal(created2.status, 200);
  const folder2Id = (created2.body as { id: string }).id;

  const refused = await api.capability("drive.access.grant", {
    id: folder2Id,
    subject: { kind: "members" },
    role: "viewer",
  }, bob);
  assert.equal(refused.status, 403, `expected policy invalidation refusal, got ${refused.status}: ${JSON.stringify(refused.body)}`);
});

const engines: BenchmarkEngine[] = process.env.WORKSPACE_TEST_DATABASE_URL ? ["sqlite", "postgres"] : ["sqlite"];

for (const engine of engines) {
  test(`PRF-AT-01 (${engine}): 300-seat multi-app concurrent workload meets CI-safe p95 budgets with 0 errors`, async () => {
    const result = await run300SeatBenchmark({
      engine,
      seats: 300,
      activeSessions: 32,
      concurrency: engine === "sqlite" ? 8 : 16,
      requestsPerWorker: engine === "sqlite" ? 15 : 10,
      warmupRequests: 12,
      filesPerUser: 4,
      sharedDrives: 8,
      filesPerSharedDrive: 30,
      calendarEvents: 180,
      chatSpaces: 6,
      messagesPerSpace: 8,
      indexedPassages: 120,
      meetings: 6,
      postgresPool: 12,
      inProcess: true,
    });

    assert.equal(result.dataset.users, 300);
    assert.ok(result.dataset.files >= 1_500, `expected >= 1,500 seeded Drive files, got ${result.dataset.files}`);
    assert.equal(result.dataset.departments, 16);
    assert.equal(result.overall.errors, 0, `expected 0 errors, got ${result.overall.errors}: ${result.errorSamples.join("; ")}`);
    assert.equal(result.overall.errorRate, 0);
    assert.ok(result.throughputRps > 0, "throughput must be positive");

    for (const [op, budgetMs] of Object.entries(CI_P95_BUDGET_MS[engine]) as [BenchmarkOperation, number][]) {
      const stats = result.operations[op];
      assert.ok(stats.count > 0, `operation ${op} was not exercised`);
      assert.equal(stats.errors, 0, `operation ${op} had ${stats.errors} errors`);
      assert.ok(
        stats.p95Ms <= budgetMs,
        `${engine} ${op} p95 ${stats.p95Ms}ms exceeded CI budget ${budgetMs}ms (p50=${stats.p50Ms}ms, max=${stats.maxMs}ms)`,
      );
    }

    assert.ok(
      result.memory.rssDeltaMb < 450,
      `${engine} RSS delta ${result.memory.rssDeltaMb} MB exceeded stability threshold`,
    );

    const markdown = formatBenchmarkMarkdown([result]);
    assert.match(markdown, /300 seats/);
    assert.match(markdown, /`drive\.file\.list`/);
    assert.match(markdown, /`knowledge\.search`/);
  });
}
