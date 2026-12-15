import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { localizationContextSchema } from "@open-workspace/core/localization";
import { localizationSettingKeys as keys } from "@open-workspace/core/localization-settings";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS, type Tasks } from "@open-workspace/server-core/tasks";
import { compose, installed, type WorkspaceServer } from "./server.ts";
import { accountsServer } from "./testing.ts";

const get = "localization.preferences.get";
const update = "localization.preferences.update";
const reset = "localization.preferences.reset";
const admin = "admin.setting.change";
const defaults = { WORKSPACE_MODULES: "organization,admin,localization", WORKSPACE_TESTING: "1" };

test("personal preferences resolve field by field, with locks, narrowing and versioned resets (GAT-01, GAT-06)", async (context) => {
  const { capability, database, person } = await accountsServer(context, { ...defaults, WORKSPACE_I18N_DEFAULT_FORMAT_LOCALE: "en-GB" });
  const ada = await person("ada", "owner");
  const grace = await person("grace", "member");
  const set = (input: object) => capability(update, input, grace);
  const zone = { value: "Asia/Tokyo", expectedVersion: 0 };
  assert.equal((await set({ changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 }, timeZone: zone } })).status, 200);
  assert.equal((await capability(admin, { key: keys.formatLocale, value: "de-DE", expectedVersion: 0 }, ada)).status, 200);
  const before = (await capability(get, {}, grace)).body;
  assert.deepEqual([before.context.uiLocale, before.context.formatLocale, before.context.timeZone], ["zh-CN", "de-DE", "Asia/Tokyo"]);
  assert.equal(before.preferences.formatLocale.source, "organization");
  assert.equal((await capability(admin, { key: keys.timeZone, value: "UTC", lock: "Working hours", expectedVersion: 0 }, ada)).status, 200);
  const locked = (await capability("localization.resolution.explain", {}, grace)).body;
  assert.deepEqual(locked.trace.find(({ field }: { field: string }) => field === "timeZone"), {
    field: "timeZone", source: "organization", effectiveValue: "UTC", requestedValue: "Asia/Tokyo", locked: true,
    fallbackReason: "Working hours", skipped: [{ source: "user", reason: "Working hours" }],
  });
  assert.equal((await set({ changes: { formatLocale: { value: "fr-FR", expectedVersion: 0 }, timeZone: { ...zone, expectedVersion: 1 } } })).status, 403);
  assert.equal((await capability(get, {}, grace)).body.preferences.formatLocale.own, undefined);
  assert.equal((await capability(admin, { key: keys.uiLocale, value: "zh-CN", expectedVersion: 0 }, ada)).status, 200);
  assert.equal((await capability(admin, { key: keys.allowedUiLocales, value: ["en-US"], expectedVersion: 0 }, ada)).status, 200);
  const narrowed = (await capability("localization.resolution.explain", {}, grace)).body;
  assert.equal(narrowed.context.uiLocale, "en-US");
  assert.equal(narrowed.trace[0].skipped[0].source, "user");
  const settings = (await capability("admin.setting.list", { scope: "organization" }, ada)).body;
  const shown = settings.find(({ key }: { key: string }) => key === keys.uiLocale);
  assert.equal(shown.own.value, "zh-CN");
  assert.equal(shown.effective.value, "en-US");
  const cleared = await capability(reset, { expectedVersions: { uiLocale: 1 } }, grace);
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.preferences.uiLocale.version, 2);
  assert.equal(cleared.body.preferences.uiLocale.own, undefined);
  assert.equal((await set({ changes: { uiLocale: { value: "en-US", expectedVersion: 0 } } })).status, 409);
  const events = await database.work.outbox.list({ workspace: "default", type: "localization.preferences.changed", limit: 20 });
  assert.equal(events.length, 6);
  assert.equal(events.filter(({ actorid }) => actorid === "grace").length, 2);
  assert.ok(events.some(({ data }) => JSON.stringify(data) === JSON.stringify({ scope: "user", versions: { uiLocale: 2 } })));
  assert.ok(events.every(({ data }) => !JSON.stringify(data).includes("Asia/Tokyo")));
});

test("two organizations and an MCP caller resolve independently, and stale administrators cannot overwrite a newer save (GAT-05, GAT-08)", async (context) => {
  const { capability, call, organization, person, app, mcp } = await accountsServer(context, defaults);
  await organization("other", "Other");
  const ada = await person("ada", "owner");
  const hedy = await person("hedy", "admin");
  const grace = await person("grace", "owner", "other");
  const program = await app("Ada's settings tool", ada);
  const [first, second] = await Promise.all([
    capability(admin, { key: keys.timeZone, value: "Asia/Tokyo", expectedVersion: 0 }, ada),
    capability(admin, { key: keys.timeZone, value: "Europe/Berlin", expectedVersion: 0 }, hedy),
  ]);
  assert.deepEqual([first.status, second.status].sort(), [200, 409]);
  const winningZone = (first.status === 200 ? first : second).body.effective.value;
  await capability(admin, { key: keys.timeZone, value: "America/New_York", expectedVersion: 0 }, grace);
  const [a, b] = await Promise.all([
    mcp("tools/call", { name: "localization_preferences_get", arguments: {} }, program.headers),
    capability(get, {}, grace),
  ]);
  assert.equal(JSON.parse(a.body.result.content[0].text).context.timeZone, winningZone);
  assert.equal(b.body.context.timeZone, "America/New_York");
  const updated = await mcp("tools/call", { name: "localization_preferences_update", arguments: { changes: {
    timeZone: { value: "UTC", expectedVersion: 0 }, followDevice: { value: true, expectedVersion: 0 },
  } } }, program.headers);
  assert.ok(!updated.body.result.isError, updated.body.result.content[0].text);
  const devices = await Promise.all(["Europe/London", "Asia/Tokyo"].map((deviceTimeZone) => capability(get, { deviceTimeZone }, ada)));
  assert.deepEqual(devices.map(({ body }) => body.context.timeZone), ["Europe/London", "Asia/Tokyo"]);
  assert.equal((await capability(get, {}, ada)).body.context.timeZone, "UTC");
  await person("ada", "admin", "other");
  assert.equal((await call("PUT", "/workspace-api/session/workspace", { workspace: "other" }, ada)).status, 200);
  assert.equal((await capability(update, { expectedWorkspace: "default", changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, ada)).status, 409);
  assert.equal((await capability(admin, { expectedWorkspace: "default", key: keys.formatLocale, value: "de-DE", expectedVersion: 0 }, ada)).status, 409);
  const switched = (await capability(get, {}, ada)).body;
  assert.equal(switched.workspace, "other");
  assert.equal(switched.preferences.uiLocale.own, undefined);
  assert.equal(switched.context.timeZone, "America/New_York");

  // The cached runtime details still carry the current version when a saved value matches the inherited one.
  const saved = await capability(update, { expectedWorkspace: "other", changes: {
    timeZone: { value: switched.context.timeZone, expectedVersion: switched.preferences.timeZone.version },
  } }, ada);
  assert.equal(saved.status, 200);
  const current = (await capability(get, {}, ada)).body;
  assert.notEqual(current.context.configRevision, switched.context.configRevision);
  assert.deepEqual(current.context, { ...switched.context, configRevision: current.context.configRevision });
  assert.equal(current.preferences.timeZone.source, "user");
});

async function localServer(context: TestContext, variables: Record<string, string>, available = installed) {
  const data = mkdtempSync(join(tmpdir(), "workspace-localization-"));
  let service: WorkspaceServer | undefined;
  context.after(async () => {
    await service?.close();
    removeTestDirectory(data);
  });
  service = await compose(readConfig({ WORKSPACE_DATA: data, WORKSPACE_WORKER: "off", ...defaults, ...variables }), available);
  return service;
}

for (const database of ["sqlite", "postgres"] as const) test(`${database}: concurrent tasks keep each caller's localization after preferences change (GAT-05, GAT-07)`, async (context) => {
  let tasks: Tasks | undefined;
  let executing = 0;
  let release!: () => void;
  const overlap = new Promise<void>((resolve) => { release = resolve; });
  const probe: ServerModule = {
    manifest: { id: "probe", version: "0.1.0", platform: PLATFORM_API, requires: [TASKS] },
    start(_context, services) {
      tasks = services.get(TASKS);
      return { capabilities: [{
        definition: { acts: [{ act: "read", resource: "workspace.task" }], id: "probe.context.read", version: 1, module: "probe", kind: "query", description: "Reads the task context.",
          input: { type: "object" }, output: { type: "object", properties: {
            workspace: { type: "string" }, user: { type: "string" }, task: { type: "string" }, localization: localizationContextSchema,
          }, required: ["workspace", "user", "task", "localization"] },
          channels: ["http"], requires: { scopes: ["read"] }, effect: "none", execution: "task", idempotent: true },
        async run(_input, execution) {
          executing++;
          await overlap;
          return { workspace: execution.workspace, user: execution.actor.id, task: execution.taskId, localization: execution.localization };
        },
      }] };
    },
  };
  const pg = database === "postgres" ? await startTestPostgres() : undefined;
  const { capability, organization, person } = await accountsServer(context, {
    ...defaults, WORKSPACE_MODULES: "organization,localization,probe",
    ...(pg ? { WORKSPACE_DATABASE: database, WORKSPACE_DATABASE_URL: await pg.database() } : {}),
  }, [...installed, probe]).finally(() => { if (pg) context.after(() => pg.stop()); });
  await organization("other", "Other");
  const people = [
    { id: "ada", workspace: "default", uiLocale: "zh-CN", formatLocale: "de-DE", timeZone: "Asia/Tokyo" },
    { id: "grace", workspace: "other", uiLocale: "en-US", formatLocale: "fr-FR", timeZone: "Europe/Paris" },
  ];
  const callers = await Promise.all(people.map(({ id, workspace }) => person(id, "owner", workspace)));
  const queued = await Promise.all(people.map(async ({ uiLocale, formatLocale, timeZone }, index) => {
    const saved = await capability(update, { changes: {
      uiLocale: { value: uiLocale, expectedVersion: 0 }, formatLocale: { value: formatLocale, expectedVersion: 0 }, timeZone: { value: timeZone, expectedVersion: 0 },
    } }, callers[index]);
    assert.equal(saved.status, 200);
    assert.deepEqual([saved.body.context.uiLocale, saved.body.context.formatLocale, saved.body.context.timeZone], [uiLocale, formatLocale, timeZone]);
    const task = await capability("probe.context.read", {}, callers[index]);
    assert.equal(task.status, 200);
    return { id: task.body.id, localization: saved.body.context };
  }));

  try {
    for (const caller of callers) {
      const changed = await capability(update, { changes: { timeZone: { value: "UTC", expectedVersion: 1 } } }, caller);
      assert.equal(changed.status, 200);
      assert.equal(changed.body.context.timeZone, "UTC");
    }
    await tasks!.tick();
    await context.waitFor(() => assert.equal(executing, 2), { timeout: 10_000 });
  } finally {
    release();
    await tasks!.idle();
  }
  for (const [index, { id, localization }] of queued.entries()) {
    const finished = await tasks!.get(id);
    assert.equal(finished?.state, "done", JSON.stringify(finished?.error));
    assert.deepEqual(finished.output, { workspace: people[index].workspace, user: people[index].id, task: id, localization });
  }
});

test("deployment startup refuses invalid settings before they reach a request (GLB-018)", async (context) => {
  const invalid: Record<string, string>[] = [
    { WORKSPACE_I18N_DEFAULT_UI_LOCALE: "xx-XY" },
    { WORKSPACE_I18N_DEFAULT_FORMAT_LOCALE: "zz-ZZ" },
    { WORKSPACE_TIME_DEFAULT_ZONE: "City/Nowhere" },
    { WORKSPACE_I18N_FALLBACK_UI_LOCALE: "ja-JP" },
    { WORKSPACE_I18N_SUPPORTED_UI_LOCALES: "" },
  ];
  for (const variables of invalid) {
    const [name] = Object.keys(variables);
    await assert.rejects(localServer(context, variables), (error: unknown) => error instanceof Error && error.message.includes(name));
  }
});

test("Admin settings and AI features ship Chinese labels and descriptions (GLB-021)", async (context) => {
  const { capability, person } = await accountsServer(context, {}, installed.filter((module) => !module.manifest.id.endsWith("fixture")));
  const owner = await person("owner", "owner");
  const settings = await capability("admin.setting.list", { scope: "organization" }, owner);
  assert.equal(settings.status, 200);
  assert.ok(settings.body.length);
  for (const setting of settings.body) {
    const text = setting.translations?.["zh-CN"];
    assert.ok(text?.label && text.description, setting.key);
    for (const option of Object.keys(setting.optionLabels ?? {})) {
      assert.ok(text.options?.[option], `${setting.key}.${option}`);
    }
  }

  const features = await capability("models.feature.list", {}, owner);
  assert.equal(features.status, 200);
  assert.ok(features.body.features.length);
  for (const feature of features.body.features) {
    const text = feature.translations?.["zh-CN"];
    assert.ok(text?.name && text.description, feature.id);
  }
});
