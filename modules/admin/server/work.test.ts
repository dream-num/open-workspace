import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { memoryAudit, type AuditRecord } from "@open-workspace/server-core/audit";
import { auditCsv, workCapabilities } from "./work.ts";

/* The audit that answers (ENT-015): filtered by a period, a person, a file and a kind, and exported as CSV or JSON. */

const record = (id: string, change: Partial<AuditRecord> = {}): AuditRecord => ({
  id, workspace: "default", at: Date.UTC(2026, 10, 2), actor: { id: "ada", name: "Ada", kind: "person" }, channel: "http", capability: "drive.file.download",
  outcome: "done", requestId: `r-${id}`, operation: { resource: { workspace: "default", type: "drive.file", id: "file-1" } }, ...change,
});

const context = (role: ExecutionContext["role"]) => ({ workspace: "default", role, scopes: ["read", "write"] }) as unknown as ExecutionContext;

test("an administrator exports the records a period, a person, a file and a kind pick, as CSV and as JSON", async () => {
  const audit = memoryAudit();
  await audit.add(record("a1", { at: Date.UTC(2026, 9, 30) }));
  await audit.add(record("a2"));
  await audit.add(record("a3", { at: Date.UTC(2026, 10, 3), actor: { id: "grace", name: "=HYPERLINK(\"x\")", kind: "person" } }));
  await audit.add(record("a4", { at: Date.UTC(2026, 10, 4), capability: "drive.admin.file.transfer", operation: { resource: { workspace: "default", type: "drive.file", id: "file-2" } } }));
  const run = (id: string, input: object, role: ExecutionContext["role"] = "admin") =>
    workCapabilities({ audit }).find((entry) => entry.definition.id === id)!.run(input as never, context(role));

  const period = { from: Date.UTC(2026, 10, 1), to: Date.UTC(2026, 11, 1) };
  assert.deepEqual((await run("admin.audit.list", { ...period, kind: "drive.file." }) as AuditRecord[]).map((entry) => entry.id), ["a3", "a2"]);
  assert.deepEqual((await run("admin.audit.list", { resource: "file-2" }) as AuditRecord[]).map((entry) => entry.id), ["a4"]);
  assert.deepEqual((await run("admin.audit.list", { actor: "grace" }) as AuditRecord[]).map((entry) => entry.id), ["a3"]);

  const json = await run("admin.audit.export", { format: "json", ...period, resource: "file-1" }) as { name: string; mediaType: string; content: string; count: number; truncated: boolean };
  assert.deepEqual([json.name, json.mediaType, json.count, json.truncated], ["audit-2026-11-02-2026-11-03.json", "application/json", 2, false]);
  assert.deepEqual((JSON.parse(json.content) as AuditRecord[]).map((entry) => entry.id), ["a3", "a2"]);

  const csv = await run("admin.audit.export", { format: "csv", limit: 1 }) as { content: string; count: number; truncated: boolean };
  assert.deepEqual([csv.count, csv.truncated], [1, true]);
  const lines = csv.content.trimEnd().split("\r\n");
  assert.equal(lines[0], "time,actor_id,actor_name,actor_kind,app,channel,capability,outcome,resource_type,resource_id,request_id,correlation_id,task_id,task,operation_id,grant_id,details");
  assert.equal(lines[1], "2026-11-04T00:00:00.000Z,ada,Ada,person,,http,drive.admin.file.transfer,done,drive.file,file-2,r-a4,,,,,,");

  // A member sees no report of the organization.
  await assert.rejects(Promise.resolve().then(() => run("admin.audit.export", { format: "csv" }, "member")), /administrators/);
});

test("a name a spreadsheet would take for a formula is written as text, and quotes are kept", () => {
  const [, row] = auditCsv([record("a1", { actor: { id: "x", name: "=HYPERLINK(\"evil\")", kind: "person" } })]).trimEnd().split("\r\n");
  assert.match(row, /,"'=HYPERLINK\(""evil""\)",/);
});

test("BP37 structured audit family filters and OWASP-safe CSV details work across all 6 families", async () => {
  const audit = memoryAudit();
  await audit.add(record("m1", {
    capability: "mail.message.send",
    operation: {
      service: "mail",
      resource: { workspace: "default", type: "mail.mailbox", id: "ada@acme.example" },
      recipients: ["grace@acme.example"],
      mail: { sender: "ada@acme.example", recipients: ["grace@acme.example"], messageId: "<msg-1@acme.example>", deliveryStatus: "delivered", direction: "outbound" },
    },
  }));
  await audit.add(record("g1", {
    capability: "organization.group.member.add",
    operation: {
      service: "organization",
      resource: { workspace: "default", type: "organization.group", id: "grp-1" },
      groupChange: { groupId: "grp-1", groupName: "Engineering", action: "member_add", memberId: "grace", memberKind: "user", role: "member" },
    },
  }));
  await audit.add(record("s1", {
    capability: "knowledge.search",
    operation: {
      service: "knowledge",
      search: { queryPreview: "=CMD|'calc'!A0", queryHash: "abcd1234abcd1234", scope: ["drive"], resultCount: 4 },
    },
  }));
  await audit.add(record("p1", {
    capability: "admin.setting.change",
    operation: {
      service: "organization",
      resource: { workspace: "default", type: "organization.directory", id: "organization.directoryVisibility" },
      profileChange: { changeKind: "directory_visibility", fields: ["organization.directoryVisibility"], source: "admin" },
    },
  }));
  await audit.add(record("r1", {
    capability: "mail.org.rule.execute",
    outcome: "forbidden",
    operation: {
      service: "mail",
      resource: { workspace: "default", type: "mail.mailbox", id: "ada@acme.example" },
      mail: { sender: "ada@acme.example", recipients: ["ext@other.example"], deliveryStatus: "rejected", direction: "outbound", ruleId: "rule-42" },
      ruleExecution: { engine: "mail_rule", ruleId: "rule-42", ruleName: "Block external", trigger: "mail.outbound", action: "reject", outcome: "blocked" },
    },
  }));
  await audit.add(record("t1", {
    capability: "admin.export.download",
    operation: {
      service: "admin",
      resource: { workspace: "default", type: "admin.export", id: "exp-1" },
      takeout: { exportId: "exp-1", scope: "personal", stage: "downloaded", apps: ["drive", "mail"], usersCount: 1 },
    },
  }));

  const run = (id: string, input: object) =>
    workCapabilities({ audit }).find((entry) => entry.definition.id === id)!.run(input as never, context("admin"));

  assert.deepEqual(((await run("admin.audit.list", { family: "email", sender: "ada@acme.example", deliveryStatus: "delivered" })) as AuditRecord[]).map((r) => r.id), ["m1"]);
  assert.deepEqual(((await run("admin.audit.list", { family: "email", recipient: "grace@acme.example", messageId: "msg-1" })) as AuditRecord[]).map((r) => r.id), ["m1"]);
  assert.deepEqual(((await run("admin.audit.list", { family: "groups", changeKind: "member_add" })) as AuditRecord[]).map((r) => r.id), ["g1"]);
  assert.deepEqual(((await run("admin.audit.list", { family: "search", searchScope: "drive" })) as AuditRecord[]).map((r) => r.id), ["s1"]);
  assert.deepEqual(((await run("admin.audit.list", { family: "profile", changeKind: "directory_visibility" })) as AuditRecord[]).map((r) => r.id), ["p1"]);
  assert.deepEqual(((await run("admin.audit.list", { family: "rules", ruleId: "rule-42" })) as AuditRecord[]).map((r) => r.id), ["r1"]);
  assert.deepEqual(((await run("admin.audit.list", { family: "takeout", exportStage: "downloaded", exportScope: "personal" })) as AuditRecord[]).map((r) => r.id), ["t1"]);

  // CSV details column neutralizes formula-like previews safely, including after leading whitespace.
  await audit.add(record("s2", {
    capability: "knowledge.search",
    actor: { id: "u2", kind: "person", name: "  =HYPERLINK(\"http://evil\")" },
    operation: {
      service: "knowledge",
      search: { queryPreview: "\n+1+1", queryHash: "eeee1234eeee1234", scope: ["drive"], resultCount: 1 },
    },
  }));
  const csv = (await run("admin.audit.export", { format: "csv", family: "search" })) as { content: string };
  assert.match(csv.content, /scope=drive results=4/);
  assert.match(csv.content, /'  =HYPERLINK/);
});
