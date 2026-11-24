import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { outboxContract } from "@open-workspace/server-core/events/testing";
import { taskRepositoryContract } from "@open-workspace/server-core/tasks/testing";
import { auditContract, idempotencyContract } from "@open-workspace/server-core/work/testing";
import { workspaceMigrations } from "../schema/index.ts";
import { openDatabase } from "./database.ts";
import { sqliteAudit, sqliteIdempotency, sqliteOutbox, sqliteTasks } from "./work.ts";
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
const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });
function database() {
  const directory = mkdtempSync(join(tmpdir(), "workspace-work-"));
  directories.push(directory);
  const opened = openDatabase(directory, workspaceMigrations);
  // The tests' organizations.
  opened.exec("INSERT INTO workspaces (id, name, join_policy, created_at, created_by) VALUES ('other', 'Other', 'invitation', 1, 'system')");
  return opened;
}

taskRepositoryContract("sqlite", () => sqliteTasks(database()));
outboxContract("sqlite", () => sqliteOutbox(database()));
auditContract("sqlite", () => sqliteAudit(database()));
idempotencyContract("sqlite", () => sqliteIdempotency(database()));
automationRepositoryContract("sqlite", () => sqliteAutomation(database()));
calendarRepositoryContract("sqlite", () => sqliteCalendar(database()));
regionRepositoryContract("sqlite", () => sqliteRegions(database()));
voiceAuditContract("sqlite", () => sqliteAudit(database()));
modelsRepositoryContract("sqlite", () => sqliteModels(database()));
copilotRepositoryContract("sqlite", () => sqliteCopilot(database()));
