import assert from "node:assert/strict";
import { test } from "node:test";
import { SYSTEM_ACTOR, type ExecutionContext } from "@open-workspace/core/context";
import { createTasks } from "@open-workspace/server-core/tasks";
import { outboxContract } from "@open-workspace/server-core/events/testing";
import { requestRepositoryContract } from "@open-workspace/server-core/requests/testing";
import { taskRepositoryContract } from "@open-workspace/server-core/tasks/testing";
import { auditContract, idempotencyContract } from "@open-workspace/server-core/work/testing";
import { openTestDatabase } from "../testing/sqlite.ts";
import { sqliteAudit, sqliteIdempotency, sqliteOutbox, sqliteRequests, sqliteTasks } from "./work.ts";
import { automationRepositoryContract } from "@open-workspace/automation-server/testing";
import { sqliteAutomation } from "./automation.ts";
import { calendarRepositoryContract } from "@open-workspace/calendar-server/testing";
import { sqliteCalendar } from "./calendar.ts";
import { regionRepositoryContract } from "@open-workspace/region-server/testing";
import { sqliteRegions } from "./region.ts";
import { modelsRepositoryContract, voiceAuditContract } from "@open-workspace/models-server/testing";
import { sqliteModels } from "./models.ts";
import { copilotRepositoryContract } from "@open-workspace/copilot-server/testing";
import { sqliteCopilot } from "./copilot.ts";

/* The platform's stores in SQLite keep the contracts their memory stores keep. */
function database() {
  const opened = openTestDatabase("workspace-work-");
  // The tests' organizations.
  opened.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return opened;
}

taskRepositoryContract("sqlite", () => sqliteTasks(database()));

test("sqlite: outbox deliveries share capacity checks, deduplicate replays and roll back the whole page", async () => {
  const repository = sqliteTasks(database());
  const tasks = createTasks({ repository, now: () => 1000 });
  tasks.defineQueue({ name: "events", concurrency: 1, organizationShare: 1, maxWaiting: 3, maxWaitingPerOrganization: 2, timeoutMs: 5000 });
  const kind = "workspace.event.deliver";
  tasks.define({ kind, queue: "events", description: "Deliver a test event.", async run() {} });
  const delivery = (workspace: string, key: string) => {
    const context: ExecutionContext = { workspace, actor: SYSTEM_ACTOR, scopes: [], channel: "automation", requestId: key };
    return { context, key, input: { event: key, subscriber: "test" } };
  };
  const first = delivery("default", "a");
  const second = delivery("default", "b");
  const other = delivery("other", "a");
  assert.ok(tasks.enqueueDeliveries);
  await tasks.enqueueDeliveries(kind, [first, first, second]);
  assert.deepEqual(await repository.due("events", 1000, 10, ["default"]), []);
  await assert.rejects(tasks.enqueueDeliveries(kind, [other, delivery("default", "c")]), { code: "rate_limited" });
  assert.equal(await repository.waiting("events", "other"), 0);
  await tasks.enqueueDeliveries(kind, [first, other]);
  await tasks.enqueueDeliveries(kind, [first, second, other]);
  await assert.rejects(tasks.enqueueDeliveries(kind, [first, delivery("other", "b")]), { code: "rate_limited" });
  assert.equal(await repository.waiting("events"), 3);
  assert.equal(await repository.waiting("events", "other"), 1);
  assert.deepEqual((await repository.due("events", 1000, 10, ["default"])).map(task => task.workspace), ["other"]);
  assert.equal((await repository.due("events", 1000, 10, ["other"])).length, 2);
});

requestRepositoryContract("sqlite", () => sqliteRequests(database()));
outboxContract("sqlite", () => sqliteOutbox(database()));
auditContract("sqlite", () => sqliteAudit(database()));
idempotencyContract("sqlite", () => sqliteIdempotency(database()));
automationRepositoryContract("sqlite", () => sqliteAutomation(database()));
calendarRepositoryContract("sqlite", () => sqliteCalendar(database()));
regionRepositoryContract("sqlite", () => sqliteRegions(database()));
voiceAuditContract("sqlite", () => sqliteAudit(database()));
modelsRepositoryContract("sqlite", () => sqliteModels(database()));
copilotRepositoryContract("sqlite", () => sqliteCopilot(database()));
