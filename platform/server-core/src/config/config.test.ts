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
  // The key a server keeps for itself is its owner's to read.
  assert.equal(statSync(join(directory, "secret.key")).mode & 0o077, 0);
  assert.equal(Buffer.from(readFileSync(join(directory, "secret.key"), "utf8"), "base64").length, 32);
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
  const read = [...source.matchAll(/env\.(WORKSPACE_[A-Z_]+)/g)].map((match) => match[1]);
  const declared = new Set(platformSettings.map(envName));
  assert.ok(read.length > 5);
  assert.deepEqual(read.filter((name) => !declared.has(name)), []);
});

/* Groups as a layer (W16, decision 0042): each group's administrators narrow what the organization leaves open. */
const deleting: ConfigDefinition = {
  key: "copilot.acts.destructive", version: 1, type: "enum", label: "Acts that cannot be undone", description: "Allowed, asked first or forbidden.",
  options: ["allowed", "ask", "forbidden"], default: "allowed", scopes: ["organization", "group", "user"], narrows: true, effect: "live",
};
const budget: ConfigDefinition = {
  key: "copilot.budget", version: 1, type: "number", label: "Daily budget", description: "In dollars.", default: 10, scopes: ["organization", "group", "user"], narrows: true, effect: "live",
};
const apps: ConfigDefinition = {
  key: "copilot.apps", version: 1, type: "list", label: "Apps", description: "Which apps.", default: ["drive", "chat", "mail"], scopes: ["organization", "group", "user"], narrows: true, effect: "live",
};

function grouped(context: TestContext, membership: Record<string, string[]>) {
  const repository = memoryConfig();
  const all = [deleting, budget, apps];
  const service = createConfiguration({
    definitions: all, deployment: loadDeployment(all, {}), repository, secrets: sealedSecrets(repository, Buffer.alloc(32)),
    groupsOf: async (_organization, user) => membership[user] ?? [],
  });
  return service;
}

test("a person in several groups gets the strictest of their groups, within the organization's locks (WAT-25)", async (context) => {
  const service = grouped(context, { ada: ["sales", "projects"], bob: ["sales"] });
  const sales = { organization: "acme", group: "sales" };
  const projects = { organization: "acme", group: "projects" };
  // The organization asks first before deleting and locks the daily budget's ceiling; groups narrow below it.
  await service.change(deleting.key, "organization", org, { value: "ask", expectedVersion: 0, actor: "admin" });
  await service.change(budget.key, "organization", org, { value: 5, lock: "Set by finance", expectedVersion: 0, actor: "admin" });
  await assert.rejects(service.change(budget.key, "group", sales, { value: 2, expectedVersion: 0, actor: "grace" }), /locked by the organization: Set by finance/);
  await assert.rejects(service.change(deleting.key, "group", sales, { value: "allowed", expectedVersion: 0, actor: "grace" }),
    /may only be made stricter here: the organization allows "ask"/);
  await service.change(deleting.key, "group", sales, { value: "forbidden", expectedVersion: 0, actor: "grace" });
  await service.change(deleting.key, "group", projects, { value: "ask", expectedVersion: 0, actor: "linus" });
  await service.change(apps.key, "group", sales, { value: ["drive", "chat"], expectedVersion: 0, actor: "grace" });
  await service.change(apps.key, "group", projects, { value: ["chat", "mail"], expectedVersion: 0, actor: "linus" });

  // Ada is in both: the stricter of every rule, and of lists what both allow; the source names the group.
  assert.deepEqual(await service.resolve(deleting.key, { organization: "acme", user: "ada" }),
    { key: deleting.key, value: "forbidden", source: "group", group: "sales" });
  assert.deepEqual((await service.resolve(apps.key, { organization: "acme", user: "ada" })).value, ["chat"]);
  assert.deepEqual(await service.resolve(budget.key, { organization: "acme", user: "ada" }),
    { key: budget.key, value: 5, source: "organization", locked: { by: "organization", reason: "Set by finance" } });
  // A person cannot loosen what a group of theirs set, and a group's lock holds for its members.
  await assert.rejects(service.change(deleting.key, "user", { organization: "acme", user: "ada" }, { value: "ask", expectedVersion: 0, actor: "ada" }),
    /may only be made stricter here: the group allows "forbidden"/);
  await service.change(apps.key, "group", projects, { value: ["chat", "mail"], lock: "Projects use chat and mail", expectedVersion: 1, actor: "linus" });
  assert.deepEqual((await service.resolve(apps.key, { organization: "acme", user: "ada" })).locked, { by: "group", reason: "Projects use chat and mail", group: "projects" });
  await assert.rejects(service.change(apps.key, "user", { organization: "acme", user: "ada" }, { value: ["chat"], expectedVersion: 0, actor: "ada" }), /locked by the group/);
  // Someone in no group has the organization's; a group's own reading shows that group alone.
  assert.equal(await service.value(deleting.key, { organization: "acme", user: "carol" }), "ask");
  assert.equal(await service.value(deleting.key, projects), "ask");
  assert.equal(await service.value(deleting.key, { organization: "acme", user: "bob" }), "forbidden");
  // A snapshot reads the person's groups once, and answers the same.
  const snapshot = await service.snapshot({ organization: "acme", user: "ada" });
  assert.equal((await snapshot.resolve(deleting.key, { organization: "acme", user: "ada" })).value, "forbidden");
  assert.deepEqual((await snapshot.resolve(apps.key, { organization: "acme", user: "ada" })).value, ["chat"]);
});

test("the explanation of a setting names each layer, each group apart, and why a value did not apply (WSA-064)", async (context) => {
  const service = grouped(context, { ada: ["sales", "projects"] });
  await service.change(deleting.key, "organization", org, { value: "ask", expectedVersion: 0, actor: "admin" });
  await service.change(deleting.key, "group", { organization: "acme", group: "sales" }, { value: "forbidden", expectedVersion: 0, actor: "grace" });
  await service.change(deleting.key, "group", { organization: "acme", group: "projects" }, { value: "ask", expectedVersion: 0, actor: "linus" });
  const explained = await service.explain(deleting.key, { organization: "acme", user: "ada" });
  assert.equal(explained.value, "forbidden");
  assert.deepEqual(explained.layers.map(({ layer, group, value, applied, passed }) => [layer, group ?? null, value, applied, passed ?? null]), [
    ["default", null, "allowed", true, null],
    ["organization", null, "ask", true, null],
    ["group", "sales", "forbidden", true, null],
    ["group", "projects", "ask", false, "looser"],
  ]);
  // Below a lock nothing applies.
  await service.change(deleting.key, "organization", org, { value: "ask", lock: "Ask first, always", expectedVersion: 1, actor: "admin" });
  const locked = await service.explain(deleting.key, { organization: "acme", user: "ada" });
  assert.equal(locked.value, "ask");
  assert.deepEqual(locked.layers.filter(({ layer }) => layer === "group").map(({ passed }) => passed), ["locked", "locked"]);
});

test("a setting set per group must be a limit, and a choice that narrows lists its options", () => {
  assert.throws(() => createConfiguration({
    definitions: [{ ...theme, key: "files.z", scopes: ["organization", "group"] }, { ...deleting, key: "files.w", options: [] }],
    deployment: { values: new Map(), unknown: [] }, repository: memoryConfig(), secrets: sealedSecrets(memoryConfig(), Buffer.alloc(32)),
  }), (error: Error) => {
    assert.match(error.message, /files.z is set per group and is not a limit/);
    assert.match(error.message, /files.w is a limit among choices and names none/);
    return true;
  });
});
