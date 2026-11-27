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
