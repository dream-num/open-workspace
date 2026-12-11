import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { nodeFilePath, readNodeFile } from "@open-workspace/server-core/cluster/node-file";
import { enrollLocalService, localServiceMembership, runCluster } from "./cluster-cli.ts";

for (const engine of ["sqlite", "postgres"] as const) {
  test(`N0: the private recorder uses one role-limited cluster admission, and removal stops it (${engine})`, async t => {
    const data = await mkdtemp(join(tmpdir(), "workspace-recorder-membership-"));
    t.after(() => removeTestDirectory(data));
    const pg = engine === "postgres" ? await startTestPostgres() : undefined;
    if (pg) t.after(() => pg.stop());
    const env = { WORKSPACE_DATA: data, WORKSPACE_DATABASE: engine, ...(pg && { WORKSPACE_DATABASE_URL: await pg.database() }) };
    const config = readConfig(env);
    const directory = join(data, "services", "recorder");
    await mkdir(directory, { recursive: true });
    const add = () => enrollLocalService(config, "recorder", 3040);
    assert.equal(await localServiceMembership(config, "recorder"), undefined);
    await assert.rejects(enrollLocalService(config, "recorder", config.port), /different from the workspace API port/);
    await add();
    await assert.rejects(localServiceMembership({ ...config, port: 3040 }, "recorder"), /API now uses the enrolled recorder port/);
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
    const admitted = await localServiceMembership(config, "recorder");
    assert.ok(admitted);
    t.after(admitted.close);
    assert.equal(await admitted.heartbeat(), true);
    assert.equal(await runCluster(["node", "remove", original.node], env, terminal), 0);
    assert.equal(await admitted.heartbeat(), false);
    assert.equal(await localServiceMembership(config, "recorder"), undefined);
    await add();
    assert.notEqual(readNodeFile(directory)?.node, original.node);
    const media = join(data, "services", "media");
    await mkdir(media, { recursive: true });
    await assert.rejects(enrollLocalService(config, "media", 3040), /recorder already uses this port/);
    // Simulate an interrupted install after admission and before the node file reached disk.
    output.length = 0;
    await runCluster(["token", "list"], env, terminal);
    await rename(nodeFilePath(directory), nodeFilePath(directory) + ".lost");
    await writeFile(join(directory, "joining"), output[0].split(" ")[0]);
    await add();
    const recovered = await localServiceMembership(config, "recorder");
    assert.ok(recovered);
    try { assert.equal(await recovered.heartbeat(), true); } finally { await recovered.close(); }
    await enrollLocalService(config, "media", 3030);
    assert.deepEqual(readNodeFile(media)?.roles, ["media"]);
    assert.deepEqual(readNodeFile(media)?.environment, {});
    assert.notEqual(readNodeFile(media)?.node, recovered.file.node);
    await mkdir(join(data, "services", "speech"), { recursive: true });
    await assert.rejects(enrollLocalService(config, "speech", 3030), /media already uses this port/);
    await enrollLocalService(config, "speech", 3050);
    const speech = await localServiceMembership(config, "speech");
    assert.ok(speech);
    try {
      assert.deepEqual(speech.file.roles, ["speech"]);
      assert.deepEqual(speech.file.environment, {});
      await assert.rejects(enrollLocalService(config, "media", 3050), /speech already uses this port/);
      assert.equal(await runCluster(["node", "remove", speech.file.node], env, terminal), 0);
      assert.equal(await speech.heartbeat(), false);
    } finally { await speech.close(); }
    const mediaMember = await localServiceMembership(config, "media");
    assert.ok(mediaMember);
    try {
      assert.equal(await runCluster(["node", "remove", recovered.file.node], env, terminal), 0);
      assert.equal(await mediaMember.heartbeat(), true);
    } finally { await mediaMember.close(); }
  });
}
