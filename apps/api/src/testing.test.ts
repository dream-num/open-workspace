import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { accountsServer } from "./testing.ts";

test("a fixture closes its running server when its second database cannot open", async (context) => {
  let closed = false;
  const probe: ServerModule = {
    manifest: { id: "probe", version: "0.0.0", platform: PLATFORM_API },
    start({ config }) {
      // The server already holds its database. The fixture's next open needs a directory here.
      config.data = join(config.data, "workspace.sqlite");
      return { close() { closed = true; } };
    },
  };
  await context.test("the database open fails", async (fixture) => {
    await assert.rejects(accountsServer(fixture, { WORKSPACE_AUTH: "local" }, [probe]), { code: "EEXIST" });
  });
  assert.equal(closed, true);
});
