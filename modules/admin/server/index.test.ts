import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import type { WorkspaceRole } from "@open-workspace/core/organization";
import { loadDeployment } from "@open-workspace/server-core/config/loader";
import { memoryConfig } from "@open-workspace/server-core/config/memory";
import { sealedSecrets } from "@open-workspace/server-core/config/secrets";
import { createConfiguration } from "@open-workspace/server-core/config/service";
import { adminCapabilities } from "./index.ts";

const uploads: ConfigDefinition = {
  key: "files.maxUploadMegabytes", version: 1, type: "integer", label: "Largest upload", description: "In megabytes.",
  default: 64, minimum: 1, scopes: ["organization"], narrows: true, effect: "live",
};
const storage: ConfigDefinition = {
  key: "files.storageRoot", version: 1, type: "string", label: "Storage", description: "Where bytes are kept.", default: "/srv/data", scopes: [], effect: "restart",
};

function capabilities() {
  const definitions = [uploads, storage];
  const repository = memoryConfig();
  const configuration = createConfiguration({ definitions, deployment: loadDeployment(definitions, {}), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)) });
  const all = adminCapabilities(configuration);
  return (id: string) => all.find((capability) => capability.definition.id === id)!;
}
const as = (role: WorkspaceRole | undefined, deployment = false): ExecutionContext => ({
  workspace: "acme", ...(role ? { role } : {}), actor: { id: "ada", name: "Ada", kind: "person" },
  scopes: deployment ? ["read", "write", "admin"] : ["read", "write"], channel: "page", requestId: "r",
});
const keys = (settings: unknown) => (settings as { key: string }[]).map((setting) => setting.key);

test("an organization's administrators see and change what their organization may set, and nothing of how the deployment runs", async () => {
  const capability = capabilities();
  const list = capability("admin.setting.list");
  assert.deepEqual(keys(await list.run({ scope: "organization" }, as("admin"))), ["files.maxUploadMegabytes"]);
  assert.deepEqual(keys(await list.run({ scope: "organization" }, as("owner"))), ["files.maxUploadMegabytes"]);
  // The deployment's administrators see every setting, its own included.
  assert.deepEqual(keys(await list.run({ scope: "organization" }, as(undefined, true))).sort(), ["files.maxUploadMegabytes", "files.storageRoot"]);
  await assert.rejects(async () => list.run({ scope: "deployment" }, as("owner")), { code: "forbidden" });
  await assert.rejects(async () => list.run({ scope: "organization" }, as("member")), { code: "forbidden" });

  const changed = await capability("admin.setting.change").run({ key: "files.maxUploadMegabytes", value: 10, expectedVersion: 0 }, as("admin")) as { effective: unknown };
  assert.deepEqual(changed.effective, { key: "files.maxUploadMegabytes", value: 10, source: "organization" });
  await assert.rejects(async () => capability("admin.setting.change").run({ key: "files.maxUploadMegabytes", value: 20, expectedVersion: 1 }, as("member")), { code: "forbidden" });
});
