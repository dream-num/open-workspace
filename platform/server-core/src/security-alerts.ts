import assert from "node:assert/strict";
import { test } from "node:test";
import type {
  SecurityAlert, SecurityAlertKind, SecurityAlertSeverity, SecurityAlertStatus,
} from "@open-workspace/core/admin-reports";
import { token } from "./module.ts";

/*
 * Security alerts repository port, in-memory test implementation and shared database contract (BP16, migration 435).
 * Each alert belongs strictly to one workspace and is deduplicated per `(workspace, dedupeKey)` so repeated
 * evaluations or redelivered events update counts and timestamps without creating duplicate rows.
 */

export interface SecurityAlertListFilter {
  status?: SecurityAlertStatus;
  severity?: SecurityAlertSeverity;
  kind?: SecurityAlertKind;
  actorId?: string;
  limit?: number;
}

export interface SecurityAlertTriagePatch {
  status: SecurityAlertStatus;
  assignee?: string | null;
  resolutionNote?: string | null;
  updatedBy: string;
  updatedAt: number;
}

export interface UpsertSecurityAlertResult {
  alert: SecurityAlert;
  created: boolean;
}

export interface SecurityAlertRepository {
  /**
   * Inserts a new alert or updates the existing alert matching `(workspace, dedupeKey)` with the higher eventCount,
   * latest `lastSeenAt`, and refreshed summary/auditFilter without overwriting administrator triage fields.
   */
  upsert(alert: SecurityAlert): Promise<UpsertSecurityAlertResult>;
  get(workspace: string, id: string): Promise<SecurityAlert | undefined>;
  list(workspace: string, filter?: SecurityAlertListFilter): Promise<SecurityAlert[]>;
  update(workspace: string, id: string, patch: SecurityAlertTriagePatch): Promise<SecurityAlert | undefined>;
  countOpen(workspace: string): Promise<number>;
}

export const SECURITY_ALERT_REPOSITORY = token<SecurityAlertRepository>(
  "admin.security-alert-repository",
  "organization security alerts and administrator triage decisions",
);

const clone = <T>(value: T): T => structuredClone(value);

/** In-memory SecurityAlertRepository for unit tests. */
export function memorySecurityAlerts(): SecurityAlertRepository {
  const byId = new Map<string, SecurityAlert>();
  const byDedupe = new Map<string, string>();
  const idKey = (workspace: string, id: string) => `${workspace}\0${id}`;
  const dedupeKey = (workspace: string, key: string) => `${workspace}\0${key}`;

  return {
    async upsert(incoming) {
      const dk = dedupeKey(incoming.workspace, incoming.dedupeKey);
      const existingId = byDedupe.get(dk);
      if (existingId) {
        const existing = byId.get(idKey(incoming.workspace, existingId))!;
        const merged: SecurityAlert = {
          ...existing,
          summary: incoming.summary,
          eventCount: Math.max(existing.eventCount, incoming.eventCount),
          firstSeenAt: Math.min(existing.firstSeenAt, incoming.firstSeenAt),
          lastSeenAt: Math.max(existing.lastSeenAt, incoming.lastSeenAt),
          updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
          auditFilter: clone(incoming.auditFilter),
        };
        byId.set(idKey(existing.workspace, existing.id), merged);
        return { alert: clone(merged), created: false };
      }
      const stored = clone(incoming);
      byId.set(idKey(stored.workspace, stored.id), stored);
      byDedupe.set(dk, stored.id);
      return { alert: clone(stored), created: true };
    },
    async get(workspace, id) {
      const found = byId.get(idKey(workspace, id));
      return found ? clone(found) : undefined;
    },
    async list(workspace, filter = {}) {
      const limit = filter.limit ?? 50;
      return [...byId.values()]
        .filter((alert) => alert.workspace === workspace
          && (!filter.status || alert.status === filter.status)
          && (!filter.severity || alert.severity === filter.severity)
          && (!filter.kind || alert.kind === filter.kind)
          && (!filter.actorId || alert.actorId === filter.actorId))
        .sort((left, right) => right.lastSeenAt - left.lastSeenAt || left.id.localeCompare(right.id))
        .slice(0, limit)
        .map(clone);
    },
    async update(workspace, id, patch) {
      const key = idKey(workspace, id);
      const existing = byId.get(key);
      if (!existing) return undefined;
      const updated: SecurityAlert = {
        ...existing,
        status: patch.status,
        updatedBy: patch.updatedBy,
        updatedAt: patch.updatedAt,
      };
      if (patch.assignee !== undefined) {
        if (patch.assignee === null || patch.assignee === "") delete updated.assignee;
        else updated.assignee = patch.assignee;
      }
      if (patch.resolutionNote !== undefined) {
        if (patch.resolutionNote === null || patch.resolutionNote === "") delete updated.resolutionNote;
        else updated.resolutionNote = patch.resolutionNote;
      }
      byId.set(key, updated);
      return clone(updated);
    },
    async countOpen(workspace) {
      let count = 0;
      for (const alert of byId.values()) {
        if (alert.workspace === workspace && (alert.status === "open" || alert.status === "acknowledged")) count++;
      }
      return count;
    },
  };
}

/** Shared repository contract test run against memory, SQLite and PostgreSQL implementations. */
export function securityAlertRepositoryContract(name: string, open: () => Promise<SecurityAlertRepository> | SecurityAlertRepository) {
  test(`${name}: upserts, deduplicates, filters, triages and isolates security alerts by workspace`, async () => {
    const repo = await open();
    const base: SecurityAlert = {
      id: "alert-1",
      workspace: "org-a",
      kind: "brute_force_signin",
      severity: "high",
      status: "open",
      title: "Repeated failed sign-ins",
      summary: "5 failed sign-ins in 60 minutes.",
      dedupeKey: "brute_force_signin:u-eve:100",
      actorId: "u-eve",
      actorName: "Eve",
      eventCount: 5,
      firstSeenAt: 1000,
      lastSeenAt: 2000,
      updatedAt: 2000,
      auditFilter: { kind: "identity.", actor: "u-eve", outcome: "forbidden", from: 1000, to: 3000 },
    };

    const first = await repo.upsert(base);
    assert.equal(first.created, true);
    assert.equal(first.alert.id, "alert-1");

    // Same dedupeKey merges without creating a duplicate or changing the original id.
    const second = await repo.upsert({
      ...base,
      id: "alert-duplicate",
      summary: "7 failed sign-ins in 60 minutes.",
      eventCount: 7,
      lastSeenAt: 2500,
      updatedAt: 2500,
    });
    assert.equal(second.created, false);
    assert.equal(second.alert.id, "alert-1");
    assert.equal(second.alert.eventCount, 7);
    assert.equal(second.alert.lastSeenAt, 2500);

    // Second alert in org-a and one in org-b.
    await repo.upsert({
      id: "alert-2", workspace: "org-a", kind: "saml_sso_failure", severity: "critical", status: "open",
      title: "SAML sign-in failed", summary: "Invalid signature.", dedupeKey: "saml:idp-1:100",
      resourceType: "identity.ssoprovider", resourceId: "idp-1", eventCount: 1,
      firstSeenAt: 3000, lastSeenAt: 3000, updatedAt: 3000, auditFilter: { kind: "identity.saml.", resource: "idp-1" },
    });
    await repo.upsert({
      id: "alert-other", workspace: "org-b", kind: "data_export_requested", severity: "medium", status: "open",
      title: "Data export requested", summary: "Export queued.", dedupeKey: "export:exp-9",
      eventCount: 1, firstSeenAt: 4000, lastSeenAt: 4000, updatedAt: 4000, auditFilter: { kind: "admin.export." },
    });

    // Strict workspace isolation.
    assert.equal(await repo.get("org-b", "alert-1"), undefined);
    assert.deepEqual((await repo.list("org-a")).map((a) => a.id), ["alert-2", "alert-1"]);
    assert.deepEqual((await repo.list("org-b")).map((a) => a.id), ["alert-other"]);
    assert.equal(await repo.countOpen("org-a"), 2);
    assert.equal(await repo.countOpen("org-b"), 1);

    // Filter by severity, kind, actor.
    assert.deepEqual((await repo.list("org-a", { severity: "critical" })).map((a) => a.id), ["alert-2"]);
    assert.deepEqual((await repo.list("org-a", { kind: "brute_force_signin" })).map((a) => a.id), ["alert-1"]);
    assert.deepEqual((await repo.list("org-a", { actorId: "u-eve" })).map((a) => a.id), ["alert-1"]);

    // Triage update preserves workspace isolation and updates status, assignee, resolutionNote.
    assert.equal(await repo.update("org-b", "alert-1", { status: "acknowledged", updatedBy: "u-bob", updatedAt: 5000 }), undefined);
    const acked = await repo.update("org-a", "alert-1", {
      status: "acknowledged", assignee: "u-ada", resolutionNote: "Investigating login attempts.", updatedBy: "u-ada", updatedAt: 5000,
    });
    assert.equal(acked?.status, "acknowledged");
    assert.equal(acked?.assignee, "u-ada");
    assert.equal(acked?.resolutionNote, "Investigating login attempts.");
    assert.equal(await repo.countOpen("org-a"), 2); // acknowledged still counts as open/active

    // Re-upserting a triaged alert preserves its triage status and assignee.
    const reupserted = await repo.upsert({ ...base, id: "alert-dup-2", eventCount: 9, lastSeenAt: 5500, updatedAt: 5500 });
    assert.equal(reupserted.created, false);
    assert.equal(reupserted.alert.status, "acknowledged");
    assert.equal(reupserted.alert.assignee, "u-ada");
    assert.equal(reupserted.alert.eventCount, 9);

    // Resolving reduces countOpen and clears assignee when empty string is passed.
    const resolved = await repo.update("org-a", "alert-1", {
      status: "resolved", assignee: "", resolutionNote: "Password rotated.", updatedBy: "u-ada", updatedAt: 6000,
    });
    assert.equal(resolved?.status, "resolved");
    assert.equal(resolved?.assignee, undefined);
    assert.equal(resolved?.resolutionNote, "Password rotated.");
    assert.equal(await repo.countOpen("org-a"), 1);
    assert.deepEqual((await repo.list("org-a", { status: "resolved" })).map((a) => a.id), ["alert-1"]);
  });
}
