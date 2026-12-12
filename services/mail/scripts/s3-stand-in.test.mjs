import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";
import { startS3StandIn, STAND_IN_KEY } from "../../../tests/support/s3-server.mjs";

const run = promisify(execFile);

test("native mail cleans up only its own objects in a path-style S3 bucket", async (t) => {
  let failReads = false;
  const gateway = await startS3StandIn({
    beforeRequest(method, path) {
      if (failReads && method === "GET" && path.startsWith("/workspace/mail-native-test/")) {
        assert.fail("Simulate an unavailable object");
      }
    },
  });
  t.after(() => gateway.close());
  const sibling = "mail-native-test/another-run/keep";
  const seeded = await fetch(`${gateway.url}/workspace/${sibling}`, {
    method: "PUT",
    headers: { Authorization: `AWS4-HMAC-SHA256 Credential=${STAND_IN_KEY.accessKeyId}/stand-in` },
    body: "keep",
  });
  assert.ok(seeded.ok);

  const verify = (overrides = {}) => run("cargo", [
    "test", "--locked", "-p", "open-workspace-mail", "--test", "stage2_verify",
    "live_s3_blob_store_zstd_dedup_range_bomb_and_gc", "--", "--exact",
  ], {
    cwd: import.meta.dirname + "/..",
    env: {
      ...process.env,
      WORKSPACE_TEST_REQUIRE_S3: "1",
      WORKSPACE_TEST_S3_ENDPOINT: gateway.url,
      WORKSPACE_TEST_S3_BUCKET: "workspace",
      WORKSPACE_TEST_S3_REGION: "us-east-1",
      WORKSPACE_TEST_S3_FORCE_PATH_STYLE: "true",
      WORKSPACE_TEST_S3_ACCESS_KEY_ID: STAND_IN_KEY.accessKeyId,
      WORKSPACE_TEST_S3_SECRET_ACCESS_KEY: STAND_IN_KEY.secretAccessKey,
      ...overrides,
    },
  });
  // A partial test configuration must never pick up a deployment endpoint.
  await assert.rejects(verify({ WORKSPACE_TEST_S3_ENDPOINT: undefined, WORKSPACE_S3_ENDPOINT: gateway.url }), {
    stdout: /WORKSPACE_TEST_S3_.* credentials are required/,
  });
  assert.match((await verify()).stdout, /1 passed/);
  const requests = await (await fetch(`${gateway.url}/_stand-in/requests`)).json();
  const writes = requests.filter(({ method, key }) => method === "PUT" && key !== sibling);
  assert.ok(writes.length > 0);
  assert.ok(writes.every(({ key }) => key.startsWith("mail-native-test/")));
  assert.deepEqual(gateway.objects("workspace"), { [sibling]: 4 });

  // The Rust test must report the original error and clean up its writes after a panic.
  failReads = true;
  await assert.rejects(verify(), { stdout: /S3 transient status 500/ });
  assert.deepEqual(gateway.objects("workspace"), { [sibling]: 4 });
});
