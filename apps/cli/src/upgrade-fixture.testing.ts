import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openWorkspaceDatabase } from "@open-workspace/database/open";
import { readDeploymentSettings } from "./operations.ts";

// The deployment that writes the live database is stopped before the CLI moves its directory.
const config = readDeploymentSettings(process.env);
if (config.database !== "sqlite" && config.database !== "postgres") throw new Error("Unknown test database.");
const db = await openWorkspaceDatabase(config.database, { directory: config.data, ...(config.databaseUrl ? { url: config.databaseUrl } : {}) });
try {
  const now = Date.now();
  switch (process.argv[2]) {
    case "seed":
      await db.accounts.putUser({ id: "ada", name: "Ada", email: "ada@example.com" }, now, true);
      await db.organization.putMember("default", "ada", "owner", "active", "test", now);
      break;
    case "mutate":
      await db.accounts.putUser({ id: "corrupt-user", name: "Corrupt", email: "corrupt@example.com" }, now, true);
      writeFileSync(join(config.data, "blobs", "plan-1"), "CORRUPTED-BY-FAILED-UPGRADE");
      writeFileSync(join(config.mailBackupDir!, "attachments", "receipt.bin"), "CORRUPTED-MAIL");
      break;
    case "check":
      assert.equal(await db.accounts.hasUser("ada"), true);
      assert.equal(await db.accounts.hasUser("corrupt-user"), false);
      break;
    default:
      throw new Error("Unknown upgrade fixture operation.");
  }
} finally {
  await db.close();
}
