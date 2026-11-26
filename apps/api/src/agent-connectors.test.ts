import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";

const fixture = fileURLToPath(new URL("./agent-connectors.testing.ts", import.meta.url));
for (const engine of ["sqlite", "postgres"]) {
  test(engine + ": AP6 admits a reviewed A2A card by audience and place over HTTP and MCP (AGP-080 to AGP-083)", async (t) => {
    // libSQL can retain a closed file handle on Windows until process exit. The parent owns and removes the test data.
    const directory = await mkdtemp(join(tmpdir(), "workspace-agent-card-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const env = { ...process.env };
    // Report fixture failures as text instead of inheriting the parent runner's binary reporter.
    delete env.NODE_TEST_CONTEXT;
    if (engine === "postgres") {
      const pg = await startTestPostgres();
      t.after(() => pg.stop());
      env.WORKSPACE_TEST_DATABASE_URL = await pg.database();
    }
    try {
      await promisify(execFile)(process.execPath, ["--experimental-strip-types", "--test-force-exit", fixture, engine, directory], { env });
    } catch (error) {
      const failure = error as Error & { stdout?: string; stderr?: string };
      assert.fail(failure.stdout || failure.stderr || failure.message);
    }
  });
}
