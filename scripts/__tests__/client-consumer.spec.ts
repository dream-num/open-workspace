import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { compose } from "../../apps/api/src/server.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const project = await mkdtemp(join(tmpdir(), "workspace-client-consumer-"));
const document = JSON.parse(await readFile(join(root, "packages/client/dist/openapi.json"), "utf8"));
let exercise: typeof import("../client-consumer.js").exercise;

before(async () => {
  // Installing the tarball also checks its exports and that nothing from the workspace is needed at runtime.
  const [packed] = JSON.parse(execFileSync("npm", ["pack", "--cache", join(project, "npm-cache"), "--ignore-scripts", "--json", "--pack-destination", project], {
    cwd: join(root, "packages/client"), encoding: "utf8",
  }));
  await writeFile(join(project, "package.json"), JSON.stringify({ private: true, type: "module" }));
  execFileSync("npm", ["install", "--cache", join(project, "npm-cache"), "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--package-lock=false", join(project, packed.filename)], { cwd: project });
  await copyFile(join(root, "scripts/client-consumer.ts"), join(project, "consumer.ts"));
  execFileSync(process.execPath, [fileURLToPath(new URL("bin/tsrs", import.meta.resolve("tsrs/package.json"))), "--ignoreConfig", "--strict", "--skipLibCheck", "--module", "NodeNext", "--target", "ES2022", "consumer.ts"], { cwd: project, stdio: "inherit" });
  ({ exercise } = await import(pathToFileURL(join(project, "consumer.js")).href));
});
after(() => rm(project, { recursive: true, force: true }));

for (const database of ["sqlite", "postgres"] as const) {
  test(`the published client repeats a command once and follows a cursor on ${database} (AGT-09)`, async (context) => {
    const data = await mkdtemp(join(tmpdir(), "workspace-client-test-"));
    let postgres: Awaited<ReturnType<typeof startTestPostgres>> | undefined;
    let server: Awaited<ReturnType<typeof compose>> | undefined;
    context.after(async () => {
      try { await server?.close(); } finally {
        try { await postgres?.stop(); } finally { await rm(data, { recursive: true, force: true }); }
      }
    });
    postgres = database === "postgres" ? await startTestPostgres() : undefined;
    server = await compose(readConfig({
      WORKSPACE_DATA: data, WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await postgres?.database(),
      WORKSPACE_MODULES: "files,organization,authorization,admin", WORKSPACE_WORKER: "off",
    }));
    const running = (await server.app.inject("/workspace-api/openapi.json")).json();
    for (const id of ["drive.folder.create", "drive.admin.file.search"]) {
      const path = "/workspace-api/capabilities/" + id;
      assert.deepEqual(document.paths[path].post, running.paths[path].post);
    }
    const baseUrl = await server.app.listen({ host: "127.0.0.1", port: 0 });
    const { first, repeated, second, rows, pageSizes } = await exercise({ baseUrl });
    assert.deepEqual(repeated, first);
    assert.deepEqual(pageSizes, [1, 1, 0]);
    assert.deepEqual(rows.sort(), [first.id, second.id].sort());
  });
}
