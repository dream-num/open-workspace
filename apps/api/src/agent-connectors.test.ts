import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";

function scenario(engine: string, title: string, file: string, ...args: string[]) {
  const fixture = fileURLToPath(new URL(file, import.meta.url));
  test(engine + ": " + title, async (t) => {
    // libSQL can retain a closed file handle on Windows until process exit. The parent owns and removes the test data.
    const directory = await mkdtemp(join(tmpdir(), "workspace-connector-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const env = { ...process.env };
    // Report fixture failures as text instead of inheriting the parent runner's binary reporter.
    delete env.NODE_TEST_CONTEXT;
    if (engine === "postgres") {
      const pg = await startTestPostgres();
      t.after(() => pg.stop());
      env.WORKSPACE_TEST_DATABASE_URL = await pg.database();
    }
    // Use a file for child output. Windows can deny creation of the anonymous pipes used by execFile.
    const log = join(directory, "fixture.log");
    const output = await open(log, "w");
    try {
      const child = spawn(process.execPath, ["--experimental-strip-types", "--test-force-exit", fixture, engine, directory, ...args], {
        env, windowsHide: true, stdio: ["ignore", output.fd, output.fd],
      });
      const [code] = await once(child, "exit");
      if (code !== 0) assert.fail(await readFile(log, "utf8"));
    } finally {
      await output.close();
    }
  });
}

for (const engine of ["sqlite", "postgres"]) {
  scenario(engine, "AP6 admits a reviewed A2A card by audience and place over HTTP and MCP (AGP-080 to AGP-083)", "./agent-connectors.testing.ts");
  for (const order of ["tasks-first", "chat-first"]) {
    scenario(engine, `Chat delivers fresh mentions and rechecks app posts over HTTP and MCP (${order}, CAT-60, CAT-61, CAT-65)`, "./chat-mentions.testing.ts", order);
  }
  scenario(engine, "Chat leaves connector admission untouched without a task handler over HTTP and MCP", "./chat-mentions.testing.ts", "no-tasks");
  scenario(engine, "A mentioned outside agent runs as its requester over HTTP and MCP (AGP-AT-07, AGP-AT-08, CAT-60 to CAT-66)", "./mention-task.testing.ts");
}
