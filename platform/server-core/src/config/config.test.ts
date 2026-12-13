import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConfigDefinition } from "@open-workspace/core/configuration";
import { envName } from "@open-workspace/core/configuration";
import { DeploymentError, loadDeployment, readDeploymentFile } from "./loader.ts";
import { memoryConfig } from "./memory.ts";
import { platformSettings } from "./platform.ts";
import { sealedSecrets, secretKey } from "./secrets.ts";
import { createConfiguration } from "./service.ts";
import { configRepositoryContract } from "./testing.ts";
import { fromText } from "./values.ts";

/* The configuration service (service.ts) and what it is built on: the scenarios AT-41 to AT-46 of the requirements. */

configRepositoryContract("memory", () => memoryConfig());

const uploads: ConfigDefinition = {
  key: "files.maxUploadMegabytes", version: 1, type: "integer", label: "Largest upload", description: "In megabytes.",
  default: 64, minimum: 1, scopes: ["organization"], narrows: true, effect: "live",
};
const theme: ConfigDefinition = {
  key: "workspace.theme", version: 1, type: "enum", label: "Theme", description: "Light or dark.", options: ["light", "dark"],
  default: "light", scopes: ["organization", "user"], effect: "live",
};
const sharing: ConfigDefinition = {
  key: "files.outsideSharing", version: 1, type: "boolean", label: "Sharing outside", description: "Whether files may be shared outside.",
  default: true, scopes: ["organization", "user"], narrows: true, effect: "live",
};
const token: ConfigDefinition = {
  key: "office.apiToken", version: 1, type: "secret", label: "Token", description: "A token.", scopes: ["organization"], effect: "live",
};
const workers: ConfigDefinition = {
  key: "office.workers", version: 1, type: "integer", label: "Workers", description: "How many.", default: 2, scopes: ["organization"], effect: "restart",
};
const definitions = [uploads, theme, sharing, token, workers];

function configuration(context: TestContext, env: Record<string, string> = {}, startedAt = 1_000) {
  const directory = mkdtempSync(join(tmpdir(), "workspace-config-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = memoryConfig();
  let clock = 2_000;
  const service = createConfiguration({
    definitions, deployment: loadDeployment(definitions, env), repository,
    secrets: sealedSecrets(repository, secretKey(undefined, join(directory, "secret.key"))), startedAt, now: () => clock++,
  });
  return { service, repository, directory };
}
const org = { organization: "acme" };
const ada = { organization: "acme", user: "ada" };

test("a narrowed list keeps its intersection when the deployment removes an entry", async () => {
  const definition: ConfigDefinition = {
    key: "workspace.allowed", version: 1, type: "list", narrows: true, label: "Allowed options", description: "Options the organization can use.",
    scopes: ["organization"], effect: "live",
  };
  const repository = memoryConfig();
  const configured = (allowed: string) => createConfiguration({ definitions: [definition], repository,
    deployment: loadDeployment([definition], { WORKSPACE_WORKSPACE_ALLOWED: allowed }), secrets: sealedSecrets(repository, Buffer.alloc(32)) });
  await configured("en,zh,ja").change(definition.key, "organization", org, { value: ["en", "ja"], expectedVersion: 0, actor: "ada" });
  assert.deepEqual(await configured("en,zh").value(definition.key, org), ["en"]);
  assert.deepEqual(await configured("zh").value(definition.key, org), []);
});

test("a value from the environment and an organization's own are each in effect where they apply, with their source (AT-41)", async (context) => {
  const { service } = configuration(context, { WORKSPACE_WORKSPACE_THEME: "dark" });
  assert.deepEqual(await service.resolve("workspace.theme"), { key: "workspace.theme", value: "dark", source: "environment" });
  await service.change("workspace.theme", "organization", org, { value: "light", expectedVersion: 0, actor: "ada" });
  assert.deepEqual(await service.resolve("workspace.theme", org), { key: "workspace.theme", value: "light", source: "organization" });
  assert.deepEqual(await service.resolve("workspace.theme", { organization: "other" }), { key: "workspace.theme", value: "dark", source: "environment" });
  await service.change("workspace.theme", "user", ada, { value: "dark", expectedVersion: 0, actor: "ada" });
  assert.equal((await service.resolve("workspace.theme", ada)).source, "user");
  assert.equal(await service.value("workspace.theme", ada), "dark");
});

test("a limit only narrows on the way down, and a change that would widen it is refused with the reason (AT-42)", async (context) => {
  const { service } = configuration(context, { WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: "100" });
  await assert.rejects(service.change("files.maxUploadMegabytes", "organization", org, { value: 500, expectedVersion: 0, actor: "ada" }),
    /may only be made stricter here: the environment allows 100/);
  await service.change("files.maxUploadMegabytes", "organization", org, { value: 20, expectedVersion: 0, actor: "ada" });
  assert.deepEqual(await service.resolve("files.maxUploadMegabytes", org), { key: "files.maxUploadMegabytes", value: 20, source: "organization" });
  // A switch that allows something may be turned off below, never on.
  const { service: switches } = configuration(context, { WORKSPACE_FILES_OUTSIDE_SHARING: "false" });
  await assert.rejects(switches.change("files.outsideSharing", "organization", org, { value: true, expectedVersion: 0, actor: "ada" }), /only be made stricter/);
  // A lock keeps the places below from changing a setting at all.
  await service.change("workspace.theme", "organization", org, { value: "dark", lock: "The brand is dark", expectedVersion: 0, actor: "ada" });
  await assert.rejects(service.change("workspace.theme", "user", ada, { value: "light", expectedVersion: 0, actor: "ada" }), /locked by the organization: The brand is dark/);
  assert.deepEqual((await service.resolve("workspace.theme", ada)).locked, { by: "organization", reason: "The brand is dark" });
  // The deployment's own settings are not changed in Admin.
  const { service: platform } = configuration(context);
  await assert.rejects(platform.change("workspace.theme", "installation", { installation: "x" }, { value: "dark", expectedVersion: 0, actor: "ada" }), /cannot be set for an installation/);
});

test("a variable's text has one meaning per type, and anything else stops the server with every reason (AT-43)", () => {
  assert.equal(fromText(sharing, "false"), false);
  assert.equal(fromText(sharing, " OFF "), false);
  assert.equal(fromText(sharing, "1"), true);
  assert.equal(fromText(sharing, ""), undefined, "an empty variable is not set");
  assert.throws(() => fromText(sharing, "nope"), /is a switch: write true or false, not "nope"/);
  assert.equal(fromText(uploads, "12"), 12);
  assert.throws(() => fromText(uploads, "12abc"), /is a whole number, not "12abc"/);
  assert.throws(() => fromText(uploads, "0"), /is at least 1/);
  assert.throws(() => loadDeployment(definitions, { WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: "lots", WORKSPACE_WORKSPACE_THEME: "blue" }), (error: Error) => {
    assert.ok(error instanceof DeploymentError);
    assert.match(error.message, /WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: files.maxUploadMegabytes is a whole number, not "lots"/);
    assert.match(error.message, /WORKSPACE_WORKSPACE_THEME: workspace.theme is one of light, dark/);
    return true;
  });
  // A variable no setting reads is reported, with the one it was probably meant to be.
  assert.deepEqual(loadDeployment(definitions, { WORKSPACE_FILES_MAX_UPLOAD_MEGABYTE: "1", WORKSPACE_SERVER: "x" }).unknown,
    ["WORKSPACE_FILES_MAX_UPLOAD_MEGABYTE is not a setting of this server; did you mean WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES?"]);
});

test("the deployment file comes first and the environment overrides it", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "workspace-config-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "workspace.json");
  writeFileSync(file, JSON.stringify({ "workspace.theme": "dark", "files.maxUploadMegabytes": 10 }));
  const values = loadDeployment(definitions, { WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: "5" }, readDeploymentFile(file)).values;
  assert.deepEqual(Object.fromEntries(values), { "workspace.theme": { value: "dark", source: "file" }, "files.maxUploadMegabytes": { value: 5, source: "environment" } });
  writeFileSync(file, "{ not json");
  assert.throws(() => readDeploymentFile(file), /could not be read as JSON/);
});

test("a secret is written and rotated, and no read, history or error gives it back (AT-44)", async (context) => {
  const { service, repository, directory } = configuration(context);
  const first = await service.change("office.apiToken", "organization", org, { value: "s3cret-one", expectedVersion: 0, actor: "ada" });
  assert.deepEqual({ set: first.set, version: first.version }, { set: true, version: 1 });
  assert.equal(await service.secret("office.apiToken", org), "s3cret-one");
  await service.change("office.apiToken", "organization", org, { value: "s3cret-two", expectedVersion: 1, actor: "ada" });
  assert.equal(await service.secret("office.apiToken", org), "s3cret-two");
  const seen = JSON.stringify([
    await service.resolve("office.apiToken", org), await service.stored("office.apiToken", "organization", org),
    await service.history("office.apiToken", "organization", org), await repository.list("organization", "acme"),
    await repository.history("organization", "acme", "office.apiToken"),
  ]);
  assert.doesNotMatch(seen, /s3cret/);
  await assert.rejects(service.change("office.apiToken", "organization", org, { value: "s3cret-three", expectedVersion: 1, actor: "ada" }),
    (error: Error) => !/s3cret/.test(error.message));
  const file = join(directory, "secret.key");
  // Windows controls access through ACLs, which Node's filesystem API does not expose.
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o077, 0);
  const key = Buffer.from(readFileSync(file, "utf8"), "base64");
  assert.equal(key.length, 32);
  assert.ok(secretKey(undefined, file).equals(key));
  assert.throws(() => secretKey("short", join(directory, "unused")), /32 bytes in base64/);
});

test("two people saving the same version: the second is refused, and the first change stands (AT-45)", async (context) => {
  const { service } = configuration(context);
  const read = (await service.stored("workspace.theme", "organization", org)).version;
  await service.change("workspace.theme", "organization", org, { value: "dark", expectedVersion: read, actor: "ada" });
  await assert.rejects(service.change("workspace.theme", "organization", org, { value: "light", expectedVersion: read, actor: "grace" }),
    /was changed by someone else since it was read \(version 1, read at 0\)/);
  assert.equal(await service.value("workspace.theme", org), "dark");
  const history = await service.history("workspace.theme", "organization", org);
  assert.deepEqual(history.map((entry) => [entry.value, entry.changedBy]), [["dark", "ada"]]);
});

test("a setting that takes effect on restart says it is pending, not that it is applied (AT-46)", async (context) => {
  const { service } = configuration(context, {}, 1_000);
  assert.equal((await service.resolve("office.workers", org)).pending, undefined);
  await service.change("office.workers", "organization", org, { value: 4, expectedVersion: 0, actor: "ada" });
  assert.deepEqual(await service.resolve("office.workers", org), { key: "office.workers", value: 4, source: "organization", pending: true });
  // A server started after the change has applied it.
  const later = createConfiguration({ definitions, deployment: loadDeployment(definitions, {}), repository: memoryConfig(), secrets: sealedSecrets(memoryConfig(), Buffer.alloc(32)), startedAt: 10_000 });
  assert.equal((await later.resolve("office.workers", org)).pending, undefined);
});

test("a preview says what a change would bring about, and keeps nothing", async (context) => {
  const { service } = configuration(context, { WORKSPACE_FILES_MAX_UPLOAD_MEGABYTES: "100" });
  assert.deepEqual(await service.preview("files.maxUploadMegabytes", "organization", org, { value: 10, expectedVersion: 0, actor: "ada" }),
    { key: "files.maxUploadMegabytes", value: 10, source: "organization" });
  assert.equal(await service.value("files.maxUploadMegabytes", org), 100);
  await assert.rejects(service.preview("files.maxUploadMegabytes", "organization", org, { value: 200, expectedVersion: 0, actor: "ada" }), /only be made stricter/);
});

test("resetting a place's own value lets it inherit again, and the history keeps the reset", async (context) => {
  const { service } = configuration(context);
  await service.change("workspace.theme", "organization", org, { value: "dark", expectedVersion: 0, actor: "ada" });
  await service.change("workspace.theme", "organization", org, { expectedVersion: 1, actor: "ada" });
  assert.deepEqual(await service.resolve("workspace.theme", org), { key: "workspace.theme", value: "light", source: "default" });
  assert.deepEqual((await service.history("workspace.theme", "organization", org)).map((entry) => entry.value ?? null), [null, "dark"]);
});

test("what the modules declare is checked when the server starts", () => {
  assert.throws(() => createConfiguration({
    definitions: [theme, theme, { ...theme, key: "files.x", type: "string", narrows: true }, { ...uploads, key: "files.y", default: 0 }],
    deployment: { values: new Map(), unknown: [] }, repository: memoryConfig(), secrets: sealedSecrets(memoryConfig(), Buffer.alloc(32)),
  }), (error: Error) => {
    assert.match(error.message, /workspace.theme is declared twice/);
    assert.match(error.message, /files.x cannot be a limit/);
    assert.match(error.message, /The default of files.y is at least 1/);
    return true;
  });
});

test("every variable the server reads is a platform setting, so none is reported as unknown", () => {
  const source = readFileSync(new URL("../config.ts", import.meta.url), "utf8");
  const read = [...source.matchAll(/env\.(WORKSPACE_[A-Z0-9_]+)/g)].map((match) => match[1]);
  const declared = new Set(platformSettings.map(envName));
  assert.ok(read.length > 5);
  assert.deepEqual(read.filter((name) => !declared.has(name)), []);
});

test("only settings that declare the group scope can be set for a named group of one organization", async () => {
  const scoped = { key: "example.groupLimit", version: 1, type: "integer", label: "Limit", description: "A limit.",
    default: 5, scopes: ["organization", "group", "user"], effect: "live", narrows: true } satisfies ConfigDefinition;
  const legacy = { ...scoped, key: "example.organizationLimit", scopes: ["organization"] } satisfies ConfigDefinition;
  const repository = memoryConfig();
  const definitions = [scoped, legacy];
  const config = createConfiguration({ definitions, deployment: loadDeployment(definitions, {}), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)) });
  const at = { organization: "north", group: "sales" };
  const request = { actor: "grace", value: 2, expectedVersion: 0 };
  await config.change(scoped.key, "group", at, request);
  assert.deepEqual(await config.resolve(scoped.key, at), { key: scoped.key, source: "group", value: 2, sourceGroups: ["sales"] });
  assert.equal(await config.value(scoped.key, { organization: "south", group: "sales" }), 5);
  await assert.rejects(config.change(legacy.key, "group", at, request), { code: "forbidden" });
  await assert.rejects(config.change(scoped.key, "group", { group: "sales" }, request), { code: "invalid_input" });
});

test("personal snapshots skip unrelated memberships, retain revisions and reject unrequested keys", async () => {
  const repository = memoryConfig();
  const grouped: ConfigDefinition = { ...sharing, scopes: ["organization", "group", "user"] };
  const definitions = [theme, grouped];
  const config = createConfiguration({ definitions, deployment: loadDeployment(definitions, {}), repository,
    secrets: sealedSecrets(repository, Buffer.alloc(32)),
    groupsOf: async () => assert.fail("unrelated group lookup"),
    departmentChainOf: async () => assert.fail("unrelated department lookup"),
  });
  const before = await config.snapshot(ada, [theme.key]);
  await config.change(theme.key, "user", ada, { actor: "ada", value: "dark", expectedVersion: 0 });
  assert.equal((await before.resolve(theme.key, ada)).value, "light");
  assert.equal((await before.stored(theme.key, "user", ada)).version, 0);
  await assert.rejects(before.resolve(grouped.key, ada), /not requested/);
  await assert.rejects(before.stored(grouped.key, "user", ada), /not requested/);
  const after = await config.snapshot(ada, [theme.key]);
  assert.equal((await after.resolve(theme.key, ada)).value, "dark");
  assert.equal((await after.stored(theme.key, "user", ada)).version, 1);
});

test("group ceilings intersect before group locks, in a stable membership snapshot", async () => {
  const common = { version: 1, label: "Group rule", description: "A narrowing rule.", narrows: true,
    scopes: ["organization", "group", "user"], effect: "live" } satisfies Partial<ConfigDefinition>;
  const definitions: ConfigDefinition[] = [
    { ...common, key: "sample.limit", type: "number", default: 10 },
    { ...common, key: "sample.apps", type: "list", default: ["Mail", "Chat", "Drive"] },
    { ...common, key: "sample.online", type: "boolean", default: true },
    { ...common, key: "sample.actions", type: "enum", options: ["forbid", "ask", "allow"], default: "allow" },
  ];
  const repository = memoryConfig();
  const member = { organization: "home", user: "lee" };
  let groups = ["sales", "finance", "sales"];
  const config = createConfiguration({ definitions, deployment: loadDeployment(definitions, {}), repository,
    secrets: sealedSecrets(repository, Buffer.alloc(32)), groupsOf: async (workspace, user) => workspace === "home" && user === "lee" ? groups : [] });
  const sales = { organization: "home", group: "sales" }, finance = { organization: "home", group: "finance" };
  const update = (value: unknown, lock?: string) => ({ actor: "admin", value, expectedVersion: 0, lock });
  await config.change("sample.limit", "group", finance, update(8, "Group ceiling"));
  await config.change("sample.limit", "group", sales, update(2));
  await config.change("sample.apps", "group", sales, update(["Mail", "Chat"]));
  await config.change("sample.apps", "group", finance, update(["Chat", "Drive"]));
  await config.change("sample.online", "group", sales, update(false));
  await config.change("sample.actions", "group", sales, update("ask"));
  await config.change("sample.actions", "user", member, update("forbid"));
  const snapshot = await config.snapshot(member);
  const restricted = await config.snapshot(member, ["sample.limit"]);
  assert.equal((await restricted.resolve("sample.limit", member)).value, 2);
  assert.equal((await snapshot.resolve("sample.limit", member)).value, 2);
  assert.deepEqual((await snapshot.resolve("sample.apps", member)).value, ["Chat"]);
  assert.equal(await config.value("sample.online", member), false);
  assert.equal(await config.value("sample.actions", member), "forbid");
  assert.equal(await config.value("sample.actions", { ...member, organization: "elsewhere" }), "allow");
  await assert.rejects(config.change("sample.limit", "user", member, update(1)), { code: "forbidden" });
  await assert.rejects(config.change("sample.online", "user", member, update(true)), { code: "forbidden" });
  groups = ["finance"];
  assert.equal(await config.value("sample.limit", member), 8);
  assert.equal((await snapshot.resolve("sample.limit", member)).value, 2);
});

test("department layer inherits down the ancestor chain, locks stop layers below, ordered group exceptions override in either direction, and safety floors never loosen (DEP-013..DEP-017)", async () => {
  const budget: ConfigDefinition = {
    key: "sample.budget", version: 1, type: "integer", label: "Budget", description: "Daily budget.",
    default: 100, minimum: 0, scopes: ["organization", "group", "user"], narrows: true, effect: "live",
  };
  const floorRule: ConfigDefinition = {
    key: "sample.external", version: 1, type: "enum", label: "External", description: "External actions.",
    options: ["forbidden", "ask", "allowed"], default: "allowed", scopes: ["organization", "group", "user"],
    narrows: true, floor: true, effect: "live",
  };
  const repository = memoryConfig();
  const chains: Record<string, string[]> = {
    top: ["top"],
    mid: ["top", "mid"],
    leaf: ["top", "mid", "leaf"],
  };
  let userDept = "leaf";
  let userGroups: string[] = [];
  const config = createConfiguration({
    definitions: [budget, floorRule],
    deployment: loadDeployment([budget, floorRule], {}),
    repository,
    secrets: sealedSecrets(repository, Buffer.alloc(32)),
    departmentChainOf: async (_org, target) => chains[target.department ?? userDept] ?? [],
    groupsOf: async () => userGroups,
  });
  // Group-scoped settings automatically support department scope.
  assert.ok(config.definition(budget.key)!.scopes.includes("department"));
  assert.ok(config.definition(floorRule.key)!.scopes.includes("department"));

  // Top department setting inherits three levels down to leaf.
  await config.change(budget.key, "department", { organization: "acme", department: "top" }, { value: 30, expectedVersion: 0, actor: "admin" });
  assert.deepEqual(await config.resolve(budget.key, { organization: "acme", user: "lee" }), {
    key: budget.key, value: 30, source: "department", sourceDepartment: "top",
  });

  // Group exception loosens department setting (30 -> 80), and exception order picks highest-ranked group.
  await config.change(budget.key, "group", { organization: "acme", group: "vip" }, { value: 80, expectedVersion: 0, actor: "admin" });
  await config.change(budget.key, "group", { organization: "acme", group: "pilots" }, { value: 50, expectedVersion: 0, actor: "admin" });
  userGroups = ["vip", "pilots"];
  await config.setExceptionOrder("acme", budget.key, { groupIds: ["vip", "pilots"], expectedVersion: 0, actor: "admin" });
  assert.deepEqual(await config.resolve(budget.key, { organization: "acme", user: "lee" }), {
    key: budget.key, value: 80, source: "group", sourceGroups: ["vip"], sourceGroupRank: 1,
  });
  await config.setExceptionOrder("acme", budget.key, { groupIds: ["pilots", "vip"], expectedVersion: 1, actor: "admin" });
  assert.deepEqual(await config.resolve(budget.key, { organization: "acme", user: "lee" }), {
    key: budget.key, value: 50, source: "group", sourceGroups: ["pilots"], sourceGroupRank: 1,
  });

  // Group lock tracking lists active exception keys and unlocks once cleared.
  assert.deepEqual(await config.groupExceptions("acme", "vip"), [budget.key]);
  await config.change(budget.key, "group", { organization: "acme", group: "vip" }, { expectedVersion: 1, actor: "admin" });
  assert.deepEqual(await config.groupExceptions("acme", "vip"), []);

  // Organization lock stops department and group overrides.
  await config.change(budget.key, "organization", { organization: "acme" }, { value: 20, lock: "Finance cap", expectedVersion: 0, actor: "admin" });
  await assert.rejects(
    config.change(budget.key, "department", { organization: "acme", department: "mid" }, { value: 15, expectedVersion: 0, actor: "dept-admin" }),
    /locked by the organization: Finance cap/,
  );
  assert.deepEqual(await config.resolve(budget.key, { organization: "acme", user: "lee" }), {
    key: budget.key, value: 20, source: "organization", locked: { by: "organization", reason: "Finance cap" },
  });

  // Safety floor cannot be loosened by department or group exception, and strictest wins across groups regardless of order.
  await config.change(floorRule.key, "organization", { organization: "acme" }, { value: "ask", expectedVersion: 0, actor: "admin" });
  await assert.rejects(
    config.change(floorRule.key, "department", { organization: "acme", department: "top" }, { value: "allowed", expectedVersion: 0, actor: "admin" }),
    /safety floor/,
  );
  await config.change(floorRule.key, "department", { organization: "acme", department: "top" }, { value: "forbidden", expectedVersion: 0, actor: "admin" });
  // Group exception cannot loosen org floor ("ask" -> "allowed") at write time...
  await assert.rejects(
    config.change(floorRule.key, "group", { organization: "acme", group: "vip" }, { value: "allowed", expectedVersion: 0, actor: "admin" }),
    /safety floor/,
  );
  // ...and even a group exception valid at org level ("ask") cannot loosen lee's department floor ("forbidden") at resolve time!
  await config.change(floorRule.key, "group", { organization: "acme", group: "vip" }, { value: "ask", expectedVersion: 0, actor: "admin" });
  await config.setExceptionOrder("acme", floorRule.key, { groupIds: ["vip", "pilots"], expectedVersion: 0, actor: "admin" });
  assert.deepEqual(await config.resolve(floorRule.key, { organization: "acme", user: "lee" }), {
    key: floorRule.key, value: "forbidden", source: "department", sourceDepartment: "top",
  });
  // Reset top dept so group floor test compares two groups directly: strictest ("forbidden") wins even if "ask" is ranked #1.
  await config.change(floorRule.key, "department", { organization: "acme", department: "top" }, { expectedVersion: 1, actor: "admin" });
  await config.change(floorRule.key, "group", { organization: "acme", group: "pilots" }, { value: "forbidden", expectedVersion: 0, actor: "admin" });
  assert.deepEqual(await config.resolve(floorRule.key, { organization: "acme", user: "lee" }), {
    key: floorRule.key, value: "forbidden", source: "group", sourceGroups: ["pilots"],
  });
  userDept = "top";
  assert.equal((await config.resolve(floorRule.key, { organization: "acme", user: "lee" })).value, "forbidden");
});

test("organizationMayLoosenDefault lets org opt into direct over conservative pending default while never letting lower layers loosen (BP60 N.3)", async () => {
  const autonomousMode: ConfigDefinition & { organizationMayLoosenDefault?: boolean } = {
    key: "copilot.pendingChanges.autonomous", version: 1, type: "enum", label: "Autonomous changes",
    description: "Pending or direct.", options: ["pending", "direct"], default: "pending",
    scopes: ["organization", "group", "user"], narrows: true, floor: true, organizationMayLoosenDefault: true, effect: "live",
  };
  const repository = memoryConfig();
  const config = createConfiguration({
    definitions: [autonomousMode],
    deployment: loadDeployment([autonomousMode], {}),
    repository,
    secrets: sealedSecrets(repository, Buffer.alloc(32)),
    departmentChainOf: async () => ["eng"],
    groupsOf: async () => ["pilots"],
  });

  // Public definition strips internal server-only flag.
  assert.equal("organizationMayLoosenDefault" in config.definition(autonomousMode.key)!, false);
  assert.equal(await config.value(autonomousMode.key, { organization: "acme", user: "lee" }), "pending");

  // Lower layers CANNOT loosen the conservative "pending" default to "direct".
  await assert.rejects(
    config.change(autonomousMode.key, "department", { organization: "acme", department: "eng" }, { value: "direct", expectedVersion: 0, actor: "dept-admin" }),
    /safety floor/,
  );
  await assert.rejects(
    config.change(autonomousMode.key, "group", { organization: "acme", group: "pilots" }, { value: "direct", expectedVersion: 0, actor: "admin" }),
    /safety floor/,
  );
  await assert.rejects(
    config.change(autonomousMode.key, "user", { organization: "acme", user: "lee" }, { value: "direct", expectedVersion: 0, actor: "lee" }),
    /safety floor/,
  );

  // Organization admin CAN opt into "direct" when deployment has not set a stricter override.
  await config.change(autonomousMode.key, "organization", { organization: "acme" }, { value: "direct", expectedVersion: 0, actor: "admin" });
  assert.equal(await config.value(autonomousMode.key, { organization: "acme", user: "lee" }), "direct");

  // Once org sets "direct", a department can narrow back to "pending", and user/group cannot loosen it again.
  await config.change(autonomousMode.key, "department", { organization: "acme", department: "eng" }, { value: "pending", expectedVersion: 0, actor: "dept-admin" });
  assert.equal(await config.value(autonomousMode.key, { organization: "acme", user: "lee" }), "pending");
  await assert.rejects(
    config.change(autonomousMode.key, "user", { organization: "acme", user: "lee" }, { value: "direct", expectedVersion: 0, actor: "lee" }),
    /safety floor/,
  );

  // If deployment explicitly pins "pending", even organization admin cannot loosen it to "direct".
  const envRepo = memoryConfig();
  const pinned = createConfiguration({
    definitions: [autonomousMode],
    deployment: loadDeployment([autonomousMode], { WORKSPACE_COPILOT_PENDING_CHANGES_AUTONOMOUS: "pending" }),
    repository: envRepo,
    secrets: sealedSecrets(envRepo, Buffer.alloc(32)),
  });
  await assert.rejects(
    pinned.change(autonomousMode.key, "organization", { organization: "acme" }, { value: "direct", expectedVersion: 0, actor: "admin" }),
    /safety floor/,
  );
});
