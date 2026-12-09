import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { after, before, beforeEach, test, type TestContext } from "node:test";
import { openPostgres } from "@open-workspace/database/postgres/database";
import { openDatabase } from "@open-workspace/database/sqlite/database";
import { removeTestDirectory } from "@open-workspace/database/testing/directory";
import { startTestPostgres } from "@open-workspace/database/testing/postgres";
import { readConfig } from "@open-workspace/server-core/config";
import { MODEL_ROLES_PORT, type ModelRolesPort } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { installed } from "./modules.ts";
import { compose } from "./server.ts";

/*
 * Part R (BP61 — Models by Role, decision 0078) end-to-end dual-DB acceptance suite across SQLite and PostgreSQL,
 * exercising HTTP and MCP channels:
 * 1. Org with Copilot, Mail writing, and Meeting minutes ON (all following chat role) + 4th use with explicit override
 *    changes Main model once -> all 3 following uses immediately resolve to new model, ONE audit record and ONE
 *    models.use.changed event emitted, explicit override untouched, and pre-save preview reports affected features +
 *    30-day cost delta.
 * 2. Configuring a connection and setting roles turns NOTHING on (decision 0054 point 1); turning a feature on proposes
 *    "follows <role>" (decision 0078) and binds followsRole: true; switching an override back to followsRole: true works.
 * 3. Upgrade migration test (migrations 650-652 + roles.introduce()): existing org matching kind defaults upgrades with
 *    0 overrides; org with a custom-bound use preserves that use as an override while converting matching uses to follow
 *    their role — zero orgs change serving model on upgrade.
 * 4. Release-aware role resolution hook (R.2 Owner Condition for Wave 3 Part M / BP59): candidate release changing only
 *    the chat role rolled out to Sales serves the candidate model for Sales across Copilot/Mail/minutes/fixture while
 *    Engineering keeps baseline, and 1-step rollback restores Sales; A/B arms differing only in chat role serve their
 *    respective users cleanly; narrow use override targets only one use.
 * 5. Role fallback inherited by following uses when primary model fails (HTTP 500).
 */

const KEY = "stub-key-for-tests";
let stub: { port: number; url: string; stop(): void };

before(async () => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../../tests/support/model-stub.mjs", import.meta.url))], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = await new Promise<string[]>((resolve) => createInterface({ input: child.stdout! }).once("line", (text) => resolve([text])));
  const { port } = JSON.parse(line) as { port: number };
  stub = { port, url: `http://127.0.0.1:${port}/v1`, stop: () => child.kill() };
});
after(() => stub.stop());
beforeEach(() => fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" }));

type Kind = "sqlite" | "postgres";
interface Ref { connection: string; model: string }
interface RoleView {
  role: string;
  name: string;
  hidden: boolean;
  mainSupportsVision?: boolean;
  model?: Ref;
  fallback?: Ref;
  source: string;
  version: number;
  followingFeatureCount: number;
  followingUseCount: number;
  followingFeatures: { feature: string; name: string; uses: string[] }[];
  overrides: { use: string; model: Ref; overrideBy?: string; overrideReason?: string }[];
  spend30dMicros: number;
  calls30d: number;
  affectedUses?: string[];
}
interface FeatureView {
  id: string;
  enabled: boolean;
  version: number;
  uses: {
    id: string;
    role: string;
    followsRole: boolean;
    proposalFollowsRole: boolean;
    model?: Ref;
    proposal?: Ref;
    overrideReason?: string;
    overrideBy?: string;
    version: number;
  }[];
}

function scenario(name: string, run: (context: TestContext, kind: Kind, database: Record<string, string>, data: string) => Promise<void>) {
  for (const kind of ["sqlite", "postgres"] as const) {
    test(`${kind}: ${name}`, async (context) => {
      const postgres = kind === "postgres" ? await startTestPostgres() : undefined;
      const data = mkdtempSync(join(tmpdir(), "workspace-model-roles-"));
      try {
        const database: Record<string, string> = {
          WORKSPACE_DATABASE: kind,
          ...(postgres ? { WORKSPACE_DATABASE_URL: await postgres.database() } : {}),
        };
        await run(context, kind, database, data);
      } finally {
        context.after(async () => {
          await postgres?.stop();
          removeTestDirectory(data);
        });
      }
    });
  }
}

async function serve(context: TestContext, database: Record<string, string>, data: string, modules: string) {
  let rolesPort: ModelRolesPort | undefined;
  const probe: ServerModule = {
    manifest: {
      id: "rolesprobe",
      version: "0.1.0",
      platform: PLATFORM_API,
      testing: true,
      requires: [MODEL_ROLES_PORT],
      models: [{ id: "rolesprobe.vision", kind: "vision", sends: ["documents"], label: "Probe image read", description: "Reads images in tests." }],
      aiFeatures: [{ id: "rolesprobe.visionFeature", name: "Probe vision", description: "Reads images.", uses: ["rolesprobe.vision"], runs: "asked" }],
    },
    start(_ctx, services) {
      rolesPort = services.get(MODEL_ROLES_PORT);
      return {};
    },
  };
  const server = await compose(
    readConfig({
      ...database,
      WORKSPACE_DATA: data,
      WORKSPACE_TESTING: "1",
      WORKSPACE_WORKER_INTERVAL: "50",
      WORKSPACE_MODULES: `${modules},rolesprobe`,
    }),
    [...installed, probe],
  );
  let closed = false;
  const close = async () => {
    if (!closed) {
      closed = true;
      await server.close();
    }
  };
  context.after(close);

  const call = async (method: "GET" | "POST", url: string, payload?: object) => {
    const response = await server.app.inject({ method, url, payload });
    return { status: response.statusCode, body: response.body ? response.json() : undefined };
  };
  const capability = (id: string, input: object = {}) => call("POST", `/workspace-api/capabilities/${id}`, input);
  const ok = async <T = any>(id: string, input: object = {}): Promise<T> => {
    const answer = await capability(id, input);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };
  const mcp = async (method: string, params: object) => {
    const response = await server.app.inject({
      method: "POST",
      url: "/workspace-api/mcp?toolsets=all",
      payload: { jsonrpc: "2.0", id: 1, method, params },
      headers: { host: "127.0.0.1:3010", accept: "application/json, text/event-stream" },
    });
    return response.json().result as { tools?: { name: string }[]; nextCursor?: string; content?: { text: string }[]; isError?: boolean };
  };
  const tool = async <T = any>(name: string, input: object = {}): Promise<T> => {
    const answer = await mcp("tools/call", { name, arguments: input });
    assert.ok(!answer.isError, answer.content?.[0]?.text);
    return JSON.parse(answer.content![0].text) as T;
  };
  const openAdministration = async () => {
    const own = (await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }))
      .find((entry) => entry.key === "workspace.mcpAdministration");
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.own?.version ?? 0 });
  };
  const connect = async () => {
    const made = await ok<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "Stand-in",
      address: stub.url,
      key: KEY,
    });
    assert.equal((await ok<{ ok: boolean }>("models.connection.test", { id: made.id })).ok, true);
    return made.id;
  };
  return { server, rolesPort: rolesPort!, call, capability, ok, mcp, tool, openAdministration, connect, close };
}

scenario("R.2 #1: changing Main model updates Copilot, Mail writing, and minutes in one act (1 audit, 1 event), leaves override untouched, and previews 30-day cost delta over HTTP and MCP", async (context, _kind, database, data) => {
  const app = await serve(context, database, data, "admin,organization,authorization,models,copilot,mail,rtc,recording,transcription,minutes,modelsfixture");
  const connection = await app.connect();
  await app.openAdministration();

  // Set prices so 30-day cost delta preview computes real USD estimates:
  // gpt-4.1 = $2 in / $8 out, gpt-4.1-mini = $0.40 in / $1.60 out.
  await app.ok("models.model.update", { connection, model: "gpt-4.1", price: { input: 2, output: 8 } });
  await app.ok("models.model.update", { connection, model: "gpt-4.1-mini", price: { input: 0.4, output: 1.6 } });

  // Configure chat (Main model) to gpt-4.1. Vision ("Images in") hides automatically because gpt-4.1 supports images-in.
  await app.ok("models.role.update", { role: "chat", model: { connection, model: "gpt-4.1" } });
  const initialRoles = (await app.tool<{ roles: RoleView[] }>("models_role_list")).roles;
  assert.equal(initialRoles.find((r) => r.role === "chat")?.mainSupportsVision, true);
  assert.equal(initialRoles.find((r) => r.role === "vision")?.hidden, true);

  // Enable Copilot, Mail writing, Meeting minutes, and fixture summaries all following Main model,
  // plus fixture documents with an explicit override to gpt-4.1.
  const list = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features;
  const versionOf = (id: string) => list.find((f) => f.id === id)!.version;
  for (const id of ["copilot.assistant", "mail.writing", "minutes.meetings", "modelsfixture.summaries"]) {
    await app.ok("models.feature.enable", { feature: id, expectedVersion: versionOf(id) });
  }
  await app.ok("models.feature.enable", {
    feature: "modelsfixture.documents",
    expectedVersion: versionOf("modelsfixture.documents"),
    uses: [{ use: "modelsfixture.document", followsRole: false, model: { connection, model: "gpt-4.1" }, overrideReason: "Pinned contract review model" }],
  });

  // Run real calls on both a following use and the overridden use so usage is recorded.
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "Quarterly update" }), {
    summary: "Answer from gpt-4.1: Quarterly update",
  });
  assert.deepEqual(await app.ok("modelsfixture.document.summarize", { text: "Contract draft" }), {
    summary: "Answer from gpt-4.1: Contract draft",
  });

  // Preview switching Main model from gpt-4.1 to gpt-4.1-mini over MCP!
  const preview = await app.tool<{
    affectedFeatureCount: number;
    affectedFeatures: { feature: string }[];
    unaffectedOverrideCount: number;
    unaffectedOverrides: { use: string; overrideReason?: string }[];
    currentCost30dMicros: number;
    projectedCost30dMicros: number;
    estimatedDeltaMicros: number;
    priceAvailable: boolean;
  }>("models_role_preview", { role: "chat", model: { connection, model: "gpt-4.1-mini" } });

  assert.equal(preview.affectedFeatureCount, 4);
  assert.deepEqual(preview.affectedFeatures.map((f) => f.feature), [
    "copilot.assistant",
    "mail.writing",
    "minutes.meetings",
    "modelsfixture.summaries",
  ]);
  assert.equal(preview.unaffectedOverrideCount, 1);
  assert.equal(preview.unaffectedOverrides[0].use, "modelsfixture.document");
  assert.equal(preview.unaffectedOverrides[0].overrideReason, "Pinned contract review model");
  assert.equal(preview.priceAvailable, true);
  assert.ok(preview.currentCost30dMicros > 0, "30-day usage cost was counted");
  assert.ok(preview.estimatedDeltaMicros < 0, "moving to cheaper model shows negative cost delta");

  // Snapshot existing audit & event counts before the single-act role change.
  const auditsBefore = (await app.ok<{ capability: string }[]>("admin.audit.list", { capability: "models.role.update", limit: 50 })).length;
  const eventsBefore = (await app.ok<{ data: { role?: string } }[]>("admin.event.list", { type: "models.use.changed", limit: 50 })).length;

  // Change Main model ONCE via MCP!
  const roleBefore = await app.ok<RoleView>("models.role.get", { role: "chat" });
  const updated = await app.tool<RoleView>("models_role_update", {
    role: "chat",
    expectedVersion: roleBefore.version,
    model: { connection, model: "gpt-4.1-mini" },
  });
  assert.deepEqual(updated.affectedUses, ["copilot.chat", "mail.compose", "minutes.summary", "modelsfixture.summary"]);

  // Verify ALL 3 product features (Copilot, Mail writing, Meeting minutes) + fixture summary now resolve to gpt-4.1-mini,
  // while the overridden use (modelsfixture.document) STILL keeps gpt-4.1!
  const uses = (await app.ok<{ uses: { id: string; followsRole: boolean; serving: Ref[]; model?: Ref }[] }>("models.use.list")).uses;
  for (const id of ["copilot.chat", "mail.compose", "minutes.summary", "modelsfixture.summary"]) {
    const entry = uses.find((u) => u.id === id)!;
    assert.equal(entry.followsRole, true, `${id} still follows chat role`);
    assert.deepEqual(entry.serving.map((s) => s.model), ["gpt-4.1-mini"], `${id} resolves to new Main model`);
  }
  const overridden = uses.find((u) => u.id === "modelsfixture.document")!;
  assert.equal(overridden.followsRole, false);
  assert.deepEqual(overridden.serving.map((s) => s.model), ["gpt-4.1"]);

  // Real model calls confirm immediate effect without touching the override!
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "After swap" }), {
    summary: "Answer from gpt-4.1-mini: After swap",
  });
  assert.deepEqual(await app.ok("modelsfixture.document.summarize", { text: "Still pinned" }), {
    summary: "Answer from gpt-4.1: Still pinned",
  });

  // Exactly ONE audit record and ONE models.use.changed event were emitted for the role change!
  const auditsAfter = await app.ok<{ capability: string }[]>("admin.audit.list", { capability: "models.role.update", limit: 50 });
  assert.equal(auditsAfter.length - auditsBefore, 1, "exactly one audit record for models.role.update");

  const eventsAfter = await app.ok<{ data: { role?: string; affectedUses?: string[] } }[]>("admin.event.list", { type: "models.use.changed", limit: 50 });
  assert.equal(eventsAfter.length - eventsBefore, 1, "exactly one models.use.changed event for role change");
  assert.equal(eventsAfter[0].data.role, "chat");
  assert.deepEqual(eventsAfter[0].data.affectedUses, ["copilot.chat", "mail.compose", "minutes.summary", "modelsfixture.summary"]);
});

scenario("R.2 #2: configuring a role turns nothing on; turning a feature on proposes follows <role>; resetting an override follows role dynamically", async (context, _kind, database, data) => {
  const app = await serve(context, database, data, "admin,models,modelsfixture");
  const connection = await app.connect();

  // Setting roles via models.role.update and models.setup.main turns NOTHING on (decision 0054 point 1).
  await app.ok("models.setup.main", { main: { connection, model: "gpt-4.1" }, fast: { connection, model: "gpt-4.1-mini" } });
  await app.ok("models.role.update", { role: "embedding", model: { connection, model: "text-embedding-3-small" } });

  const features = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features;
  assert.deepEqual(features.filter((f) => f.enabled), [], "configuring roles turns no feature on");

  const summaries = features.find((f) => f.id === "modelsfixture.summaries")!;
  assert.equal(summaries.uses[0].role, "chat");
  assert.equal(summaries.uses[0].proposalFollowsRole, true, "proposes following Main model");
  assert.equal(summaries.uses[0].proposal?.model, "gpt-4.1");

  // Enable with explicit override first, verify override metadata, then reset to followsRole: true.
  const enabled = await app.ok<FeatureView>("models.feature.enable", {
    feature: "modelsfixture.summaries",
    expectedVersion: summaries.version,
    uses: [{ use: "modelsfixture.summary", followsRole: false, model: { connection, model: "gpt-4.1-mini" }, overrideReason: "Trial cheaper model" }],
  });
  assert.equal(enabled.uses[0].followsRole, false);
  assert.equal(enabled.uses[0].overrideReason, "Trial cheaper model");
  assert.ok(enabled.uses[0].overrideBy);

  // Role lists this override with reason; resetting via models.use.update makes it follow Main model again.
  const chatRole = await app.ok<RoleView>("models.role.get", { role: "chat" });
  assert.equal(chatRole.overrides.length, 1);
  assert.equal(chatRole.overrides[0].overrideReason, "Trial cheaper model");

  await app.ok("models.use.update", {
    use: "modelsfixture.summary",
    expectedVersion: enabled.uses[0].version,
    followsRole: true,
  });
  const afterReset = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features.find((f) => f.id === "modelsfixture.summaries")!;
  assert.equal(afterReset.uses[0].followsRole, true);
  assert.equal(afterReset.uses[0].overrideReason, undefined);
  assert.equal(afterReset.uses[0].model?.model, "gpt-4.1");
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "Back on role" }), {
    summary: "Answer from gpt-4.1: Back on role",
  });
});

scenario("R.2 #3: upgrade migration preserves every organization's serving models (0 overrides when matching default; custom binds stay overrides)", async (context, kind, database, data) => {
  const modules = "admin,models,copilot,modelsfixture";
  const initial = await serve(context, database, data, modules);
  const connection = await initial.connect();
  await initial.ok("models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } });
  await initial.close();

  // Rewind to pre-650 schema and seed two existing organizations:
  // - default: both copilot.chat and modelsfixture.summary bound to kind default (gpt-4.1)
  // - org-custom: copilot.chat bound to kind default (gpt-4.1), modelsfixture.summary custom-bound to gpt-4.1-mini
  const refMain = JSON.stringify({ connection, model: "gpt-4.1" });
  const refCustom = JSON.stringify({ connection, model: "gpt-4.1-mini" });
  const rewind = [
    "DROP TABLE models_role_moves;",
    "DROP TABLE models_role_bindings;",
    "ALTER TABLE models_uses DROP COLUMN follows_role;",
    "ALTER TABLE models_uses DROP COLUMN override_reason;",
    "ALTER TABLE models_uses DROP COLUMN override_by;",
    "ALTER TABLE models_uses DROP COLUMN override_at;",
    "ALTER TABLE models_uses DROP COLUMN reasoning_effort;",
    "DELETE FROM schema_migrations WHERE id IN (650, 651, 652, 699);",
  ].join("\n");

  if (kind === "postgres") {
    const db = await openPostgres(database.WORKSPACE_DATABASE_URL, []);
    try {
      await db.pool.query(rewind);
      await db.pool.query(
        "INSERT INTO workspaces (id, name, created_at, created_by) SELECT 'org-custom', 'Custom Org', 1, created_by FROM workspaces WHERE id = 'default' ON CONFLICT (id) DO NOTHING",
      );
      for (const [ws, useId, ref] of [
        ["default", "copilot.chat", refMain],
        ["default", "modelsfixture.summary", refMain],
        ["org-custom", "copilot.chat", refMain],
        ["org-custom", "modelsfixture.summary", refCustom],
      ]) {
        await db.pool.query(
          `INSERT INTO models_uses (workspace_id, use_id, enabled, model, fallbacks, version, changed_at, changed_by)
           VALUES ($1, $2, 1, $3, '[]', 1, 100, 'ada')
           ON CONFLICT (workspace_id, use_id) DO UPDATE SET enabled = 1, model = excluded.model`,
          [ws, useId, ref],
        );
      }
      await db.pool.query(
        `INSERT INTO models_features (workspace_id, feature_id, enabled, noticed, version, changed_at, changed_by)
         VALUES ('default', 'modelsfixture.summaries', 1, 1, 1, 100, 'ada'),
                ('default', 'copilot.assistant', 1, 1, 1, 100, 'ada'),
                ('org-custom', 'modelsfixture.summaries', 1, 1, 1, 100, 'ada'),
                ('org-custom', 'copilot.assistant', 1, 1, 1, 100, 'ada')
         ON CONFLICT (workspace_id, feature_id) DO UPDATE SET enabled = 1`,
      );
    } finally {
      await db.close();
    }
  } else {
    const db = openDatabase(data, []);
    try {
      db.exec(rewind);
      db.prepare("INSERT OR IGNORE INTO workspaces (id, name, created_at, created_by) SELECT 'org-custom', 'Custom Org', 1, created_by FROM workspaces WHERE id = 'default'").run();
      const insUse = db.prepare(`INSERT INTO models_uses (workspace_id, use_id, enabled, model, fallbacks, version, changed_at, changed_by)
        VALUES (?, ?, 1, ?, '[]', 1, 100, 'ada')
        ON CONFLICT (workspace_id, use_id) DO UPDATE SET enabled = 1, model = excluded.model`);
      insUse.run("default", "copilot.chat", refMain);
      insUse.run("default", "modelsfixture.summary", refMain);
      insUse.run("org-custom", "copilot.chat", refMain);
      insUse.run("org-custom", "modelsfixture.summary", refCustom);
      const insFeat = db.prepare(`INSERT INTO models_features (workspace_id, feature_id, enabled, noticed, version, changed_at, changed_by)
        VALUES (?, ?, 1, 1, 1, 100, 'ada')
        ON CONFLICT (workspace_id, feature_id) DO UPDATE SET enabled = 1`);
      insFeat.run("default", "modelsfixture.summaries");
      insFeat.run("default", "copilot.assistant");
      insFeat.run("org-custom", "modelsfixture.summaries");
      insFeat.run("org-custom", "copilot.assistant");
    } finally {
      db.close();
    }
  }

  // Upgrade: boot server so migrations 650-652 and roles.introduce() execute automatically.
  const upgraded = await serve(context, database, data, modules);

  // Org 1 (default): 0 overrides, both uses follow Main model, serving gpt-4.1 unchanged!
  const defaultChat = await upgraded.ok<RoleView>("models.role.get", { role: "chat" });
  assert.equal(defaultChat.model?.model, "gpt-4.1");
  assert.equal(defaultChat.overrides.length, 0, "org matching kind defaults upgrades with 0 overrides");
  assert.equal(defaultChat.followingUseCount, 2);
  assert.deepEqual(await upgraded.ok("modelsfixture.text.summarize", { text: "Unchanged" }), {
    summary: "Answer from gpt-4.1: Unchanged",
  });

  // Org 2 (org-custom): copilot.chat follows role (gpt-4.1); modelsfixture.summary stayed an explicit override (gpt-4.1-mini)!
  const customCopilot = await upgraded.rolesPort.resolveBindingForCall("org-custom", "copilot.chat");
  assert.equal(customCopilot.source, "role");
  assert.equal(customCopilot.followsRole, true);
  assert.equal(customCopilot.primary?.model, "gpt-4.1");

  const customSummary = await upgraded.rolesPort.resolveBindingForCall("org-custom", "modelsfixture.summary");
  assert.equal(customSummary.source, "use_override");
  assert.equal(customSummary.followsRole, false);
  assert.equal(customSummary.primary?.model, "gpt-4.1-mini");
});

scenario("R.2 #4 (Owner Condition): release-aware role resolution routes Sales rollout & A/B arms across all following uses and rolls back in 1 step", async (context, _kind, database, data) => {
  const app = await serve(context, database, data, "admin,organization,authorization,models,copilot,mail,rtc,recording,transcription,minutes,modelsfixture");
  const connection = await app.connect();
  await app.ok("models.role.update", { role: "chat", model: { connection, model: "gpt-4.1" } });

  const list = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features;
  for (const id of ["copilot.assistant", "mail.writing", "minutes.meetings", "modelsfixture.summaries"]) {
    await app.ok("models.feature.enable", { feature: id, expectedVersion: list.find((f) => f.id === id)!.version });
  }

  // Part A: Department rollout — candidate release changing ONLY the chat role rolled out to Sales.
  let salesRolloutActive = true;
  const deptOf: Record<string, string> = { "sales-alice": "Sales", "eng-bob": "Engineering", "local-user": "Sales" };
  const unregisterDept = app.rolesPort.registerReleaseResolver((call) => {
    if (!salesRolloutActive) return undefined;
    if (deptOf[call.context?.actor?.id ?? ""] === "Sales") {
      return { releaseId: "release-chat-v2", roles: { chat: { model: { connection, model: "gpt-4.1-mini" } } } };
    }
    return undefined;
  });

  // Sales users get gpt-4.1-mini across Copilot, Mail writing, minutes, and fixture summaries; Engineering keeps gpt-4.1.
  for (const useId of ["copilot.chat", "mail.compose", "minutes.summary", "modelsfixture.summary"]) {
    const sales = await app.rolesPort.resolveBindingForCall("default", useId, {
      workspace: "default",
      actor: { id: "sales-alice", name: "Alice", kind: "person" },
    });
    assert.equal(sales.source, "release_role");
    assert.equal(sales.primary?.model, "gpt-4.1-mini");

    const eng = await app.rolesPort.resolveBindingForCall("default", useId, {
      workspace: "default",
      actor: { id: "eng-bob", name: "Bob", kind: "person" },
    });
    assert.equal(eng.source, "role");
    assert.equal(eng.primary?.model, "gpt-4.1");
  }
  // Real HTTP call (local actor mapped to Sales) executes against gpt-4.1-mini!
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "Sales brief" }), {
    summary: "Answer from gpt-4.1-mini: Sales brief",
  });

  // Roll back in 1 step -> Sales immediately returns to gpt-4.1 across all features and real HTTP calls!
  salesRolloutActive = false;
  for (const useId of ["copilot.chat", "mail.compose", "minutes.summary", "modelsfixture.summary"]) {
    const restored = await app.rolesPort.resolveBindingForCall("default", useId, {
      workspace: "default",
      actor: { id: "sales-alice", name: "Alice", kind: "person" },
    });
    assert.equal(restored.source, "role");
    assert.equal(restored.primary?.model, "gpt-4.1");
  }
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "After rollback" }), {
    summary: "Answer from gpt-4.1: After rollback",
  });
  unregisterDept();

  // Part B: Two A/B arms differing only in chat role serve their respective users cleanly.
  const armOf: Record<string, "A" | "B"> = { "user-a": "A", "user-b": "B" };
  const unregisterAb = app.rolesPort.registerReleaseResolver((call) => {
    const arm = armOf[call.context?.actor?.id ?? ""];
    if (arm === "A") return { releaseId: "exp-1", arm: "A", roles: { chat: { model: { connection, model: "gpt-4.1" } } } };
    if (arm === "B") return { releaseId: "exp-1", arm: "B", roles: { chat: { model: { connection, model: "gpt-4.1-mini" } } } };
    return undefined;
  });
  for (const useId of ["copilot.chat", "mail.compose", "minutes.summary"]) {
    const resA = await app.rolesPort.resolveBindingForCall("default", useId, {
      workspace: "default",
      actor: { id: "user-a", name: "User A", kind: "person" },
    });
    const resB = await app.rolesPort.resolveBindingForCall("default", useId, {
      workspace: "default",
      actor: { id: "user-b", name: "User B", kind: "person" },
    });
    assert.deepEqual([resA.arm, resA.primary?.model], ["A", "gpt-4.1"]);
    assert.deepEqual([resB.arm, resB.primary?.model], ["B", "gpt-4.1-mini"]);
  }
  unregisterAb();
});

scenario("R.2 #5: per-role fallback model is inherited automatically by following uses when the primary fails", async (context, _kind, database, data) => {
  const app = await serve(context, database, data, "admin,models,modelsfixture");
  const connection = await app.connect();

  // Set Main model primary = gpt-4.1, fallback = gpt-4.1-mini.
  await app.ok("models.role.update", {
    role: "chat",
    model: { connection, model: "gpt-4.1" },
    fallback: { connection, model: "gpt-4.1-mini" },
  });

  // Turn on modelsfixture.summaries following Main model (no per-use fallback configured).
  const summaries = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features.find((f) => f.id === "modelsfixture.summaries")!;
  await app.ok("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: summaries.version });

  // Verify serving candidates include role fallback automatically.
  const useInfo = (await app.ok<{ uses: { id: string; serving: Ref[] }[] }>("models.use.list")).uses.find((u) => u.id === "modelsfixture.summary")!;
  assert.deepEqual(useInfo.serving.map((s) => s.model), ["gpt-4.1", "gpt-4.1-mini"]);

  // Script primary (gpt-4.1) to fail with HTTP 500 -> following use automatically falls back to gpt-4.1-mini!
  await fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-4.1", responses: [{ status: 500 }] }),
  });
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "Fallback works" }), {
    summary: "Answer from gpt-4.1-mini: Fallback works",
  });
});

scenario("Findings #2 & #6: explicit role unset blocks default fallback in features and survives unrelated connection/model removals", async (context, _kind, database, data) => {
  const app = await serve(context, database, data, "admin,models,modelsfixture");
  const c1 = await app.connect();
  await app.ok("models.default.set", { kind: "chat", model: { connection: c1, model: "gpt-4.1" } });

  // Explicitly unset chat for this organization while deployment default remains set.
  const unset = await app.ok<RoleView>("models.role.update", { role: "chat", model: null });
  assert.equal(unset.source, "unset");
  assert.equal(unset.model, undefined);

  // Finding #6: features.ts must NOT silently fall back to deployment models_defaults when org explicitly unset chat.
  const summaries = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features.find((f) => f.id === "modelsfixture.summaries")!;
  assert.equal(summaries.uses[0].proposal, undefined);
  assert.equal(summaries.uses[0].proposalFollowsRole, false);
  const enableRefused = await app.capability("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: summaries.version });
  assert.equal(enableRefused.status, 400);

  // Finding #2: adding & removing an unrelated connection or model must NOT delete the intentionally unset role row!
  const c2 = await app.connect();
  await app.ok("models.connection.remove", { id: c2 });
  const afterUnrelatedConn = await app.ok<RoleView>("models.role.get", { role: "chat" });
  assert.equal(afterUnrelatedConn.source, "unset");
  assert.equal(afterUnrelatedConn.model, undefined);
  const afterRemoveSummary = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features.find((f) => f.id === "modelsfixture.summaries")!;
  assert.equal(afterRemoveSummary.uses[0].proposal, undefined);
});

scenario("Findings #3 & #4: role preview/update enforce connection/model enabled & allowedModels policy, and release_role beats BP54 rollout", async (context, _kind, database, data) => {
  const app = await serve(context, database, data, "admin,models,modelsfixture");
  const c1 = await app.connect();

  // Finding #3a: models.policy.allowedModels enforced on both preview and update.
  const policySetting = (await app.ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }))
    .find((entry) => entry.key === "models.policy.allowedModels");
  await app.ok("admin.setting.change", {
    key: "models.policy.allowedModels",
    value: [`${c1}/gpt-4.1`],
    expectedVersion: policySetting?.own?.version ?? 0,
  });
  assert.equal((await app.capability("models.role.preview", { role: "chat", model: { connection: c1, model: "gpt-4.1-mini" } })).status, 403);
  assert.equal((await app.capability("models.role.update", { role: "chat", model: { connection: c1, model: "gpt-4.1-mini" } })).status, 403);
  await app.ok("models.role.update", { role: "chat", model: { connection: c1, model: "gpt-4.1" } });

  // Clear allowedModels restriction, then verify disabled model and disabled connection are rejected.
  const policyAfter = (await app.ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }))
    .find((entry) => entry.key === "models.policy.allowedModels");
  await app.ok("admin.setting.change", { key: "models.policy.allowedModels", expectedVersion: policyAfter!.own!.version });

  await app.ok("models.model.update", { connection: c1, model: "gpt-4.1-mini", enabled: false });
  assert.equal((await app.capability("models.role.preview", { role: "chat", model: { connection: c1, model: "gpt-4.1-mini" } })).status, 400);
  assert.equal((await app.capability("models.role.update", { role: "chat", model: { connection: c1, model: "gpt-4.1-mini" } })).status, 400);
  await app.ok("models.model.update", { connection: c1, model: "gpt-4.1-mini", enabled: true });

  const c2 = await app.connect();
  const c2Info = (await app.ok<{ id: string; version: number }[]>("models.connection.list")).find((entry) => entry.id === c2)!;
  await app.ok("models.connection.update", { id: c2, expectedVersion: c2Info.version, enabled: false });
  assert.equal((await app.capability("models.role.preview", { role: "chat", model: { connection: c2, model: "gpt-4.1" } })).status, 400);
  assert.equal((await app.capability("models.role.update", { role: "chat", model: { connection: c2, model: "gpt-4.1" } })).status, 400);

  // Finding #4: Part R/M release_role must take precedence over BP54 learning gradual rollouts.
  const summaries = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features.find((f) => f.id === "modelsfixture.summaries")!;
  await app.ok("models.feature.enable", { feature: "modelsfixture.summaries", expectedVersion: summaries.version });
  await app.ok("admin.featureSuites.set", { suiteId: "ai.operations", enabled: true });
  await app.ok("models.learning.rollout.create", {
    useId: "modelsfixture.summary",
    candidateModel: { connection: c1, model: "gpt-4.1-mini" },
    baselineModel: { connection: c1, model: "gpt-4.1" },
    percentage: 100,
  });
  // Without release resolver, BP54 rollout serves gpt-4.1-mini.
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "BP54 active" }), {
    summary: "Answer from gpt-4.1-mini: BP54 active",
  });
  // With Part R/M release_role routing chat to gpt-4.1, release_role takes precedence over BP54 rollout!
  const unregister = app.rolesPort.registerReleaseResolver(() => ({
    releaseId: "rel-partm",
    arm: "A",
    roles: { chat: { model: { connection: c1, model: "gpt-4.1" } } },
  }));
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "Release wins" }), {
    summary: "Answer from gpt-4.1: Release wins",
  });
  unregister();
  // After unregistering release resolver, BP54 rollout applies again.
  assert.deepEqual(await app.ok("modelsfixture.text.summarize", { text: "BP54 back" }), {
    summary: "Answer from gpt-4.1-mini: BP54 back",
  });
});

scenario("Findings #5 & #11: setup.main avoids redundant vision & self-fallback, and Main model swaps update/report folded vision uses", async (context, _kind, database, data) => {
  const app = await serve(context, database, data, "admin,models,modelsfixture");
  const c1 = await app.connect();

  // Seed chat with gpt-4.1 as fallback first, then call models.setup.main with main = gpt-4.1 & vision = gpt-4.1.
  await app.ok("models.role.update", {
    role: "chat",
    model: { connection: c1, model: "gpt-4.1-mini" },
    fallback: { connection: c1, model: "gpt-4.1" },
  });
  await app.ok("models.setup.main", {
    main: { connection: c1, model: "gpt-4.1" },
    vision: { connection: c1, model: "gpt-4.1" },
  });
  const chatAfterSetup = await app.ok<RoleView>("models.role.get", { role: "chat" });
  assert.equal(chatAfterSetup.model?.model, "gpt-4.1");
  assert.equal(chatAfterSetup.fallback, undefined, "setup.main cleared fallback matching new primary (Finding #11)");
  const visionAfterSetup = await app.ok<RoleView>("models.role.get", { role: "vision" });
  assert.equal(visionAfterSetup.hidden, true);
  assert.equal(visionAfterSetup.source, "main_model", "no redundant vision org row persisted");

  // Enable probe vision feature following vision (folded into Main model).
  const probeFeat = (await app.ok<{ features: FeatureView[] }>("models.feature.list")).features.find((f) => f.id === "rolesprobe.visionFeature")!;
  await app.ok("models.feature.enable", { feature: "rolesprobe.visionFeature", expectedVersion: probeFeat.version });
  assert.equal((await app.rolesPort.resolveBindingForCall("default", "rolesprobe.vision")).primary?.model, "gpt-4.1");

  // Transition 1 (vision -> vision): give gpt-4.1-mini vision capability and switch Main model to it.
  await app.ok("models.model.update", {
    connection: c1,
    model: "gpt-4.1-mini",
    capabilities: ["chat", "tools", "structured-output", "images-in"],
  });
  const swap1 = await app.ok<RoleView>("models.role.update", {
    role: "chat",
    expectedVersion: chatAfterSetup.version,
    model: { connection: c1, model: "gpt-4.1-mini" },
  });
  assert.ok(swap1.affectedUses?.includes("rolesprobe.vision"), "vision->vision includes folded vision use");
  assert.equal((await app.rolesPort.resolveBindingForCall("default", "rolesprobe.vision")).primary?.model, "gpt-4.1-mini");

  // Transition 2 (vision -> text-only): strip images-in from gpt-4.1 and switch Main model to text-only gpt-4.1.
  await app.ok("models.model.update", {
    connection: c1,
    model: "gpt-4.1",
    capabilities: ["chat", "tools", "structured-output"],
  });
  const swap2 = await app.ok<RoleView>("models.role.update", {
    role: "chat",
    expectedVersion: swap1.version,
    model: { connection: c1, model: "gpt-4.1" },
  });
  assert.ok(swap2.affectedUses?.includes("rolesprobe.vision"), "vision->text-only includes newly-broken vision use");
  const events = await app.ok<{ data: { role?: string; affectedUses?: string[] } }[]>("admin.event.list", { type: "models.use.changed", limit: 10 });
  assert.ok(events[0].data.affectedUses?.includes("rolesprobe.vision"), "models.use.changed includes vision use");
  assert.equal((await app.ok<RoleView>("models.role.get", { role: "vision" })).hidden, false);
});
