import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { nodeFilePath, readNodeFile } from "@open-workspace/server-core/cluster/node-file";
import { enrollLocalRecorder, localRecorderMembership, runCluster } from "./cluster-cli.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`N0: the private recorder uses one role-limited cluster admission, and removal stops it (${engine})`, async t => {
    const data = await mkdtemp(join(tmpdir(), "workspace-recorder-membership-"));
    t.after(() => rm(data, { recursive: true, force: true }));
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const env = { WORKSPACE_DATA: data, WORKSPACE_DATABASE: engine, ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }) };
    const config = readConfig(env);
    const directory = join(data, "services", "recorder");
    await mkdir(directory, { recursive: true });
    const add = () => enrollLocalRecorder(config, directory, 3040);
    assert.equal(await localRecorderMembership(config, directory), undefined);
    await assert.rejects(enrollLocalRecorder(config, directory, config.port), /different from the workspace API port/);
    await add();
    await assert.rejects(localRecorderMembership({ ...config, port: 3040 }, directory), /API now uses the enrolled recorder port/);
    const original = readNodeFile(directory)!;
    assert.deepEqual(original.roles, ["recorder"]);
    assert.deepEqual(original.environment, {});
    await add();
    assert.equal(readNodeFile(directory)?.node, original.node);
    const output: string[] = [];
    const terminal = { out: (line: string) => output.push(line), err: () => {}, fetch };
    assert.equal(await runCluster(["token", "list"], env, terminal), 0);
    assert.equal(output.length, 1);
    assert.match(output[0], /used\s+recorder/);
    const admitted = await localRecorderMembership(config, directory);
    assert.ok(admitted);
    t.after(admitted.close);
    assert.equal(await admitted.heartbeat(), true);
    assert.equal(await runCluster(["node", "remove", original.node], env, terminal), 0);
    assert.equal(await admitted.heartbeat(), false);
    assert.equal(await localRecorderMembership(config, directory), undefined);
    await add();
    assert.notEqual(readNodeFile(directory)?.node, original.node);
    // Simulate an interrupted install after admission and before the node file reached disk.
    output.length = 0;
    await runCluster(["token", "list"], env, terminal);
    await rename(nodeFilePath(directory), nodeFilePath(directory) + ".lost");
    await writeFile(join(directory, "joining"), output[0].split(" ")[0]);
    await add();
    const recovered = await localRecorderMembership(config, directory);
    assert.ok(recovered);
    try { assert.equal(await recovered.heartbeat(), true); } finally { await recovered.close(); }
  });
}
