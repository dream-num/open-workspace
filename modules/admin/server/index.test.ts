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

test("a group's administrators set their group's settings within the organization's locks, and nothing of another group (W16, WAT-25)", async () => {
  const rule: ConfigDefinition = {
    key: "copilot.acts.external", version: 1, type: "enum", label: "Acts that leave the workspace", description: "Allowed, asked first or forbidden.",
    options: ["allowed", "ask", "forbidden"], default: "allowed", scopes: ["organization", "group", "user"], narrows: true, effect: "live",
  };
  const definitions = [uploads, rule];
  const groups: Record<string, string[]> = { grace: ["sales"], ada: ["sales", "finance"] };
  const repository = memoryConfig();
  const configuration = createConfiguration({
    definitions, deployment: loadDeployment(definitions, {}), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)),
    groupsOf: async (_organization, user) => groups[user] ?? [],
  });
  const memberships = {
    groupsAdministered: async (_workspace: string, user: string) => user === "grace" ? ["sales"] : [],
    hasGroup: async (_workspace: string, id: string) => ["sales", "finance"].includes(id),
    people: async (_workspace: string, ids: string[]) => ids.filter((id) => ["ada", "grace"].includes(id)).map((id) => ({ id, name: id })),
  } as unknown as Parameters<typeof adminCapabilities>[2];
  const all = adminCapabilities(configuration, undefined, memberships);
  const capability = (id: string) => all.find((entry) => entry.definition.id === id)!;
  const grace: ExecutionContext = { ...as("member"), actor: { id: "grace", name: "Grace", kind: "person" } };

  // The organization asks before anything leaves the workspace, and locks the upload limit.
  await capability("admin.setting.change").run({ key: rule.key, value: "ask", expectedVersion: 0 }, as("admin"));
  await assert.rejects(async () => capability("admin.setting.list").run({ scope: "organization" }, grace), { code: "forbidden" });
  // Grace sees the settings groups may set, for Sales alone, and may only make them stricter.
  const listed = await capability("admin.setting.list").run({ scope: "group", group: "sales" }, grace) as { key: string; effective: { value: unknown; source: string } }[];
  assert.deepEqual(listed.map(({ key, effective }) => [key, effective.value, effective.source]), [[rule.key, "ask", "organization"]]);
  await assert.rejects(async () => capability("admin.setting.change").run({ key: rule.key, scope: "group", group: "sales", value: "allowed", expectedVersion: 0 }, grace),
    /may only be made stricter/);
  const preview = await capability("admin.setting.preview").run({ key: rule.key, scope: "group", group: "sales", value: "forbidden", expectedVersion: 0 }, grace);
  assert.deepEqual(preview, { key: rule.key, value: "forbidden", source: "group", group: "sales" });
  const changed = await capability("admin.setting.change").run({ key: rule.key, scope: "group", group: "sales", value: "forbidden", lock: "Sales asks the team lead", expectedVersion: 0 }, grace) as { effective: unknown };
  assert.deepEqual(changed.effective, { key: rule.key, value: "forbidden", source: "group", group: "sales", locked: { by: "group", reason: "Sales asks the team lead", group: "sales" } });
  // Nothing of another group, nothing the organization keeps, no setting groups may not set.
  await assert.rejects(async () => capability("admin.setting.change").run({ key: rule.key, scope: "group", group: "finance", value: "forbidden", expectedVersion: 0 }, grace), { code: "forbidden" });
  await assert.rejects(async () => capability("admin.setting.change").run({ key: rule.key, value: "forbidden", expectedVersion: 1 }, grace), { code: "forbidden" });
  await assert.rejects(async () => capability("admin.setting.change").run({ key: uploads.key, scope: "group", group: "sales", value: 1, expectedVersion: 0 }, grace),
    /cannot be set for a group/);
  await assert.rejects(async () => capability("admin.setting.list").run({ scope: "group", group: "nowhere" }, as("admin")), { code: "not_found" });
  assert.equal((await capability("admin.setting.history").run({ key: rule.key, scope: "group", group: "sales" }, grace) as unknown[]).length, 1);

  // An organization's administrator asks why Ada's agent may not send outside: the Sales group, locked.
  const explained = await capability("admin.setting.explain").run({ key: rule.key, userId: "ada" }, as("admin")) as { value: string; source: string; group: string; layers: { layer: string; group?: string; applied: boolean }[] };
  assert.deepEqual([explained.value, explained.source, explained.group], ["forbidden", "group", "sales"]);
  assert.deepEqual(explained.layers.map(({ layer, group: id, applied }) => [layer, id ?? null, applied]), [["default", null, true], ["organization", null, true], ["group", "sales", true]]);
  await assert.rejects(async () => capability("admin.setting.explain").run({ key: rule.key, userId: "ada" }, grace), { code: "forbidden" });
  await assert.rejects(async () => capability("admin.setting.explain").run({ key: rule.key, userId: "mallory" }, as("admin")), { code: "not_found" });
  assert.equal((await capability("admin.setting.explain").run({ key: rule.key, group: "sales" }, grace) as { value: string }).value, "forbidden");
});
