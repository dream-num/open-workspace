import assert from "node:assert/strict";
import { test } from "node:test";
import type { LegalHold, LegalHoldState, RetentionApp, RetentionRule } from "@open-workspace/core/retention";
import { token } from "../module.ts";

/*
 * Retention rules and legal holds repository port, in-memory test implementation and shared database contract
 * (BP21; RET-001 to RET-004, migration 450). Every rule and hold is strictly scoped to one workspace.
 */

export interface RetentionRuleFilter {
  app?: RetentionApp;
  enabled?: boolean;
}

export interface LegalHoldFilter {
  app?: RetentionApp;
  state?: LegalHoldState;
}

export interface SaveRetentionRuleResult {
  rule: RetentionRule;
  created: boolean;
}

export interface ReleaseLegalHoldPatch {
  releasedBy: string;
  releasedAt: number;
  releaseReason?: string;
}

export interface RetentionRepository {
  listRules(workspace: string, filter?: RetentionRuleFilter): Promise<RetentionRule[]>;
  getRule(workspace: string, id: string): Promise<RetentionRule | undefined>;
  saveRule(rule: RetentionRule): Promise<SaveRetentionRuleResult>;
  deleteRule(workspace: string, id: string): Promise<RetentionRule | undefined>;
  listHolds(workspace: string, filter?: LegalHoldFilter): Promise<LegalHold[]>;
  getHold(workspace: string, id: string): Promise<LegalHold | undefined>;
  createHold(hold: LegalHold): Promise<LegalHold>;
  releaseHold(workspace: string, id: string, patch: ReleaseLegalHoldPatch): Promise<LegalHold | undefined>;
}

export const RETENTION_REPOSITORY = token<RetentionRepository>(
  "workspace.retention-repository",
  "organization retention rules and legal holds store",
);

const clone = <T>(value: T): T => structuredClone(value);

/** In-memory RetentionRepository for unit tests. */
export function memoryRetentionRepository(): RetentionRepository {
  const rules = new Map<string, RetentionRule>();
  const holds = new Map<string, LegalHold>();
  const key = (workspace: string, id: string) => `${workspace}\0${id}`;

  return {
    async listRules(workspace, filter = {}) {
      return [...rules.values()]
        .filter((rule) => rule.workspace === workspace
          && (filter.app === undefined || rule.app === filter.app)
          && (filter.enabled === undefined || rule.enabled === filter.enabled))
        .sort((left, right) => left.app.localeCompare(right.app) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
        .map(clone);
    },
    async getRule(workspace, id) {
      const found = rules.get(key(workspace, id));
      return found ? clone(found) : undefined;
    },
    async saveRule(rule) {
      const k = key(rule.workspace, rule.id);
      const existing = rules.get(k);
      const stored: RetentionRule = existing
        ? { ...clone(rule), createdBy: existing.createdBy, createdAt: existing.createdAt }
        : clone(rule);
      rules.set(k, stored);
      return { rule: clone(stored), created: !existing };
    },
    async deleteRule(workspace, id) {
      const k = key(workspace, id);
      const existing = rules.get(k);
      if (!existing) return undefined;
      rules.delete(k);
      return clone(existing);
    },
    async listHolds(workspace, filter = {}) {
      return [...holds.values()]
        .filter((hold) => hold.workspace === workspace
          && (filter.app === undefined || hold.app === filter.app)
          && (filter.state === undefined || hold.state === filter.state))
        .sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
        .map(clone);
    },
    async getHold(workspace, id) {
      const found = holds.get(key(workspace, id));
      return found ? clone(found) : undefined;
    },
    async createHold(hold) {
      const k = key(hold.workspace, hold.id);
      if (holds.has(k)) throw new Error(`Legal hold ${hold.id} already exists in ${hold.workspace}.`);
      const stored = clone(hold);
      holds.set(k, stored);
      return clone(stored);
    },
    async releaseHold(workspace, id, patch) {
      const k = key(workspace, id);
      const existing = holds.get(k);
      if (!existing) return undefined;
      if (existing.state === "released") return clone(existing);
      const updated: LegalHold = {
        ...existing,
        state: "released",
        releasedBy: patch.releasedBy,
        releasedAt: patch.releasedAt,
        ...(patch.releaseReason ? { releaseReason: patch.releaseReason } : {}),
      };
      holds.set(k, updated);
      return clone(updated);
    },
  };
}

/** Shared repository contract test run against memory, SQLite and PostgreSQL implementations. */
export function retentionRepositoryContract(name: string, open: () => Promise<RetentionRepository> | RetentionRepository) {
  test(`${name}: saves, lists, filters, updates, deletes retention rules and manages legal holds with workspace isolation`, async () => {
    const repo = await open();

    // Create rules in org-a and org-b.
    const createdChat = await repo.saveRule({
      id: "rule-chat", workspace: "org-a", app: "chat", name: "Chat 30d expiry",
      retentionDays: 30, action: "expire", enabled: true, scope: "space-1",
      createdBy: "u-ada", createdAt: 1000, updatedBy: "u-ada", updatedAt: 1000,
    });
    assert.equal(createdChat.created, true);
    assert.equal(createdChat.rule.scope, "space-1");

    const createdMail = await repo.saveRule({
      id: "rule-mail", workspace: "org-a", app: "mail", name: "Mail 7y keep",
      retentionDays: 2555, action: "keep", enabled: false,
      createdBy: "u-ada", createdAt: 1100, updatedBy: "u-ada", updatedAt: 1100,
    });
    assert.equal(createdMail.created, true);
    assert.equal(createdMail.rule.scope, undefined);

    await repo.saveRule({
      id: "rule-other", workspace: "org-b", app: "chat", name: "Other org rule",
      retentionDays: 7, action: "expire", enabled: true,
      createdBy: "u-bob", createdAt: 1200, updatedBy: "u-bob", updatedAt: 1200,
    });

    // Strict workspace isolation on rules.
    assert.equal(await repo.getRule("org-b", "rule-chat"), undefined);
    assert.deepEqual((await repo.listRules("org-a")).map((r) => r.id), ["rule-chat", "rule-mail"]);
    assert.deepEqual((await repo.listRules("org-a", { app: "chat" })).map((r) => r.id), ["rule-chat"]);
    assert.deepEqual((await repo.listRules("org-a", { enabled: true })).map((r) => r.id), ["rule-chat"]);
    assert.deepEqual((await repo.listRules("org-a", { enabled: false })).map((r) => r.id), ["rule-mail"]);
    assert.deepEqual((await repo.listRules("org-b")).map((r) => r.id), ["rule-other"]);

    // Updating a rule preserves createdBy / createdAt and updates mutable fields.
    const updatedChat = await repo.saveRule({
      id: "rule-chat", workspace: "org-a", app: "chat", name: "Chat 60d expiry",
      retentionDays: 60, action: "expire", enabled: true,
      createdBy: "u-grace", createdAt: 9999, updatedBy: "u-grace", updatedAt: 2000,
    });
    assert.equal(updatedChat.created, false);
    assert.equal(updatedChat.rule.name, "Chat 60d expiry");
    assert.equal(updatedChat.rule.retentionDays, 60);
    assert.equal(updatedChat.rule.scope, undefined);
    assert.equal(updatedChat.rule.createdBy, "u-ada");
    assert.equal(updatedChat.rule.createdAt, 1000);
    assert.equal(updatedChat.rule.updatedBy, "u-grace");
    assert.equal(updatedChat.rule.updatedAt, 2000);

    // Deleting a rule is workspace-scoped.
    assert.equal(await repo.deleteRule("org-b", "rule-chat"), undefined);
    const deleted = await repo.deleteRule("org-a", "rule-mail");
    assert.equal(deleted?.id, "rule-mail");
    assert.equal(await repo.getRule("org-a", "rule-mail"), undefined);

    // Create legal holds in org-a and org-b.
    const hold1 = await repo.createHold({
      id: "hold-1", workspace: "org-a", name: "Litigation 2026-01", app: "chat",
      targetUsers: ["u-grace"], targetResources: ["space-1"], reason: "Preserve chat logs for discovery",
      state: "active", createdBy: "u-ada", createdAt: 3000,
    });
    assert.deepEqual(hold1.targetUsers, ["u-grace"]);
    assert.deepEqual(hold1.targetResources, ["space-1"]);
    assert.equal(hold1.state, "active");

    await repo.createHold({
      id: "hold-2", workspace: "org-a", name: "All apps audit hold", app: "all",
      reason: "Regulatory audit", state: "active", createdBy: "u-ada", createdAt: 4000,
    });
    await repo.createHold({
      id: "hold-other", workspace: "org-b", name: "Org B hold", app: "all",
      reason: "Org B preservation", state: "active", createdBy: "u-bob", createdAt: 5000,
    });

    // Strict workspace isolation and ordering (newest first) on holds.
    assert.equal(await repo.getHold("org-b", "hold-1"), undefined);
    assert.deepEqual((await repo.listHolds("org-a")).map((h) => h.id), ["hold-2", "hold-1"]);
    assert.deepEqual((await repo.listHolds("org-a", { app: "chat" })).map((h) => h.id), ["hold-1"]);
    assert.deepEqual((await repo.listHolds("org-a", { state: "active" })).map((h) => h.id), ["hold-2", "hold-1"]);
    assert.deepEqual((await repo.listHolds("org-b")).map((h) => h.id), ["hold-other"]);

    // Releasing a hold is workspace-scoped, preserves record and is idempotent.
    assert.equal(await repo.releaseHold("org-b", "hold-1", { releasedBy: "u-bob", releasedAt: 6000 }), undefined);
    const released = await repo.releaseHold("org-a", "hold-1", {
      releasedBy: "u-ada", releasedAt: 6000, releaseReason: "Matter closed",
    });
    assert.equal(released?.state, "released");
    assert.equal(released?.releasedBy, "u-ada");
    assert.equal(released?.releasedAt, 6000);
    assert.equal(released?.releaseReason, "Matter closed");

    const releasedAgain = await repo.releaseHold("org-a", "hold-1", {
      releasedBy: "u-grace", releasedAt: 7000, releaseReason: "Ignored second release",
    });
    assert.equal(releasedAgain?.releasedBy, "u-ada");
    assert.equal(releasedAgain?.releasedAt, 6000);
    assert.equal(releasedAgain?.releaseReason, "Matter closed");

    assert.deepEqual((await repo.listHolds("org-a", { state: "active" })).map((h) => h.id), ["hold-2"]);
    assert.deepEqual((await repo.listHolds("org-a", { state: "released" })).map((h) => h.id), ["hold-1"]);
  });
}
