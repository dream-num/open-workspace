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
  assert.equal(lines[0], "time,actor_id,actor_name,actor_kind,app,channel,capability,outcome,resource_type,resource_id,request_id,correlation_id,task_id,task,operation_id,grant_id");
  assert.equal(lines[1], "2026-11-04T00:00:00.000Z,ada,Ada,person,,http,drive.admin.file.transfer,done,drive.file,file-2,r-a4,,,,,");

  // A member sees no report of the organization.
  await assert.rejects(Promise.resolve().then(() => run("admin.audit.export", { format: "csv" }, "member")), /administrators/);
});

test("a name a spreadsheet would take for a formula is written as text, and quotes are kept", () => {
  const [, row] = auditCsv([record("a1", { actor: { id: "x", name: "=HYPERLINK(\"evil\")", kind: "person" } })]).trimEnd().split("\r\n");
  assert.match(row, /,"'=HYPERLINK\(""evil""\)",/);
});
