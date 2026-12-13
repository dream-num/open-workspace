import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { after, before, test, type TestContext } from "node:test";
import {
  accountProfileSettings,
  accountRoutes,
  type ActivationSummary,
  type AvatarView,
  type IssueActivationBatchOutput,
  type ProfileView,
} from "@open-workspace/core/accounts";
import { memberWelcome, memberWelcomeSettings } from "@open-workspace/core/organization";
import {
  platformSteps,
  setupRoutes,
  type PersonalOnboardingView,
  type SetupStepView,
  type SetupView,
} from "@open-workspace/core/setup";
import {
  skillWelcomeDepartmentSetting,
  type SkillView,
} from "@open-workspace/core/skills";
import type {
  AppliedStarterPack,
  StarterPackPreview,
} from "@open-workspace/core/starter-packs";
import { teamDriveOperations } from "@open-workspace/core/team-drives";
import { startTestPostgres, type TestPostgres } from "@open-workspace/database/testing/postgres";
import { accountsServer, PAGE, suiteDirectories, type Headers } from "./testing.ts";

/*
 * End-to-end server integration suite for the Open Workspace onboarding redesign, exercising the real wired
 * apps/api server over both HTTP (/workspace-api/...) and MCP (JSON-RPC tools/call) on SQLite and PostgreSQL:
 *
 * 1. Setup step order, speech step metadata, and scope fields (deployment / organization / personal).
 * 2. DeepSeek model catalog (tools + structured-output), models.setup.main reasoningEffort, and feature readiness.
 * 3. In-place speech verification (models.setup.connectspeech): failing probe keeps nothing; passing probe persists.
 * 4. Enterprise Starter Packs (organization.starterpack.{list,preview,apply,remove}) with zero AI models (BP70).
 * 5. Self-service profile & raster avatar upload/serving/removal + admin edit locks + cross-org isolation.
 * 6. Personal onboarding progress lifecycle (identity.onboarding.{get,step.complete,defer,finish}).
 * 7. Bulk/CSV activation codes (identity.account.activation.{batch,list,revoke} + public activate/{lookup,complete}).
 * 8. Localized enterprise skill creation (zh-CN vs en-US) + department-filtered welcome skills.
 */

const KEY = "stub-key-for-onboarding-tests";
const PASSWORD = "copper lantern orchard river";
const CORE = "admin,organization,authorization,region,localization";
const FULL_MODULES = `${CORE},files,drive,office,exchange,covers,features,models,copilot,approvals,automation,mail`;
const ENGINES = ["sqlite", "postgres"] as const;
type Engine = (typeof ENGINES)[number];
const page: Headers = { origin: PAGE };
const directory = suiteDirectories("workspace-onboarding-redesign-");

/** Minimal valid 1x1 transparent PNG (67 bytes, exact PNG magic header 89 50 4E 47 0D 0A 1A 0A). */
const VALID_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
const FAKE_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const SVG_PAYLOAD = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', "utf8");

interface MockProvider {
  url: string;
  requests: Array<{ method: string; path: string; model?: string; fileSize?: number }>;
  setSpeechMode(mode: "ok" | "fail-500" | "fail-404"): void;
  reset(): void;
  stop(): Promise<void>;
}

function readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => resolve(Buffer.concat(chunks)));
    request.on("error", reject);
  });
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

async function startMockProvider(models: readonly string[]): Promise<MockProvider> {
  const requests: MockProvider["requests"] = [];
  let speechMode: "ok" | "fail-500" | "fail-404" = "ok";

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const authorized = request.headers.authorization === `Bearer ${KEY}`;

      if (request.method === "GET" && url.pathname === "/v1/models") {
        requests.push({ method: "GET", path: url.pathname });
        if (!authorized) return sendJson(response, 401, { error: { message: "Incorrect API key provided." } });
        return sendJson(response, 200, {
          object: "list",
          data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "mock" })),
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        const raw = await readBody(request);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) as { model?: string } : {};
        requests.push({ method: "POST", path: url.pathname, model: body.model });
        if (!authorized) return sendJson(response, 401, { error: { message: "Incorrect API key provided." } });
        return sendJson(response, 200, {
          id: "chatcmpl-mock",
          object: "chat.completion",
          created: 0,
          model: body.model ?? models[0],
          choices: [{
            index: 0,
            message: { role: "assistant", content: "Hello from DeepSeek. I am ready to help once setup finishes." },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 12, completion_tokens: 14, total_tokens: 26 },
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
        if (!authorized) return sendJson(response, 401, { error: { message: "Incorrect API key provided." } });
        const raw = await readBody(request);
        const form = await new Response(raw, {
          headers: { "content-type": String(request.headers["content-type"] ?? "") },
        }).formData();
        const model = String(form.get("model") ?? "");
        const file = form.get("file");
        const fileSize = file && typeof file !== "string" ? file.size : 0;
        requests.push({ method: "POST", path: url.pathname, model, fileSize });
        if (speechMode === "fail-500") {
          return sendJson(response, 500, { error: { message: "Speech backend unavailable." } });
        }
        if (speechMode === "fail-404") {
          return sendJson(response, 404, { error: { message: "Model not found for transcription." } });
        }
        if (!file || typeof file === "string" || fileSize === 0) {
          return sendJson(response, 400, { error: { message: "Audio file is required." } });
        }
        return sendJson(response, 200, {
          task: "transcribe",
          text: "",
          language: "en",
          duration: 0.5,
          segments: [],
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/audio/speech") {
        if (!authorized) return sendJson(response, 401, { error: { message: "Incorrect API key provided." } });
        const raw = await readBody(request);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) as { model?: string; input?: string } : {};
        requests.push({ method: "POST", path: url.pathname, model: body.model });
        if (speechMode === "fail-500") {
          return sendJson(response, 500, { error: { message: "TTS backend unavailable." } });
        }
        if (speechMode === "fail-404") {
          return sendJson(response, 404, { error: { message: "TTS model not found." } });
        }
        const fakeMp3 = Buffer.from([0xff, 0xfb, 0x90, 0x64, 0x00, 0x00, 0x00, 0x00]);
        response.writeHead(200, { "Content-Type": "audio/mpeg", "Content-Length": String(fakeMp3.byteLength) });
        response.end(fakeMp3);
        return;
      }

      return sendJson(response, 404, { error: { message: "Not found." } });
    } catch (error) {
      return sendJson(response, 500, { error: { message: error instanceof Error ? error.message : String(error) } });
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    setSpeechMode(mode) { speechMode = mode; },
    reset() { requests.length = 0; speechMode = "ok"; },
    stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

let sharedPostgres: TestPostgres | undefined;
let deepseekMock: MockProvider;
let speechMock: MockProvider;

before(async () => {
  sharedPostgres = await startTestPostgres();
  deepseekMock = await startMockProvider(["deepseek-chat", "deepseek-reasoner"]);
  speechMock = await startMockProvider(["whisper-1", "gpt-4o-mini-tts"]);
});

after(async () => {
  await Promise.all([
    deepseekMock?.stop(),
    speechMock?.stop(),
    sharedPostgres?.stop(),
  ]);
});

async function place(engine: Engine): Promise<Record<string, string>> {
  return {
    WORKSPACE_DATA: directory(engine),
    WORKSPACE_AUTH: "accounts",
    WORKSPACE_OIDC_ISSUER: "",
    WORKSPACE_OIDC_CLIENT_ID: "",
    ...(engine === "postgres" && sharedPostgres
      ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await sharedPostgres.database() }
      : {}),
  };
}

async function workspace(context: TestContext, engine: Engine, modules = FULL_MODULES) {
  const server = await accountsServer(context, {
    ...(await place(engine)),
    WORKSPACE_WORKER: "embedded",
    WORKSPACE_WORKER_INTERVAL: "50",
    WORKSPACE_MODULES: modules,
  });

  const ok = async <T = Record<string, unknown>>(id: string, input: object, who: Headers): Promise<T> => {
    const answer = await server.capability(id, input, who);
    assert.equal(answer.status, 200, `${id}: ${JSON.stringify(answer.body)}`);
    return answer.body as T;
  };

  const tool = async <T = Record<string, unknown>>(name: string, args: object, who: Headers) => {
    const answer = await server.mcp("tools/call", { name, arguments: args }, who);
    assert.equal(answer.status, 200, `${name}: ${JSON.stringify(answer.body)}`);
    const result = answer.body.result as { content?: { text: string }[]; isError?: boolean; structuredContent?: unknown } | undefined;
    if (!result) {
      return { error: true, body: (answer.body.error?.message ?? JSON.stringify(answer.body)) as unknown as T };
    }
    const text = result.content?.[0]?.text ?? "";
    if (result.isError) return { error: true, body: text as unknown as T };
    let parsed: unknown = result.structuredContent;
    if (parsed === undefined) {
      try { parsed = JSON.parse(text); } catch { parsed = text; }
    }
    return { error: false, body: parsed as T };
  };

  const sessionOf = (response: { headers: Record<string, unknown> }): Headers => {
    const cookie = [response.headers["set-cookie"]]
      .flat()
      .map((value) => String(value).split(";")[0])
      .find((value) => value.startsWith("ow_session=") && value.length > 11);
    assert.ok(cookie, "expected ow_session cookie");
    return { cookie, origin: PAGE };
  };

  const bootstrapAdmin = async (input: object = {}) => {
    const line = (await server.server.notes()).find((entry) => entry.startsWith("Set up the workspace: "));
    const token = line && /#\/setup\/([\w-]+)$/.exec(line)?.[1];
    assert.ok(token, "setup link was printed");
    const begun = await server.call("POST", setupRoutes.begin, { token }, page);
    assert.equal(begun.status, 200, JSON.stringify(begun.body));
    const setupSession = sessionOf(begun);
    await ok("identity.setup.administrator", {
      name: "Ada Lovelace",
      email: "ada@example.com",
      organization: "Analytical Engines",
      uiLocale: "en-US",
      formatLocale: "en-US",
      timeZone: "UTC",
      ...input,
    }, setupSession);
    const chosen = await server.call("PUT", accountRoutes.setPassword, { password: PASSWORD }, setupSession);
    assert.equal(chosen.status, 200, JSON.stringify(chosen.body));
    const signedIn = await server.call("POST", accountRoutes.password, { email: "ada@example.com", password: PASSWORD }, page);
    assert.equal(signedIn.status, 200, JSON.stringify(signedIn.body));
    return sessionOf(signedIn);
  };

  const openAdministration = async (who: Headers) => {
    const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who);
    const own = list.find((entry) => entry.key === "workspace.mcpAdministration");
    await ok("admin.setting.change", { key: "workspace.mcpAdministration", value: true, expectedVersion: own?.own?.version ?? 0 }, who);
  };

  const setOrgSetting = async (key: string, value: unknown, who: Headers) => {
    const list = await ok<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" }, who);
    const own = list.find((entry) => entry.key === key);
    await ok("admin.setting.change", { key, value, expectedVersion: own?.own?.version ?? 0 }, who);
  };

  return { ...server, ok, tool, sessionOf, bootstrapAdmin, openAdministration, setOrgSetting };
}

for (const engine of ENGINES) {
  test(`${engine}: 1. setup step order, speech metadata, and scope fields over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    const ws = await workspace(context, engine);

    // Pre-bootstrap public setup state lists every installed step in exact redesigned order.
    const before = await ws.call("GET", setupRoutes.state);
    assert.equal(before.status, 200);
    assert.equal(before.body.administrator, false);
    const expectedIds = [
      platformSteps.administrator,
      platformSteps.connection,
      platformSteps.speech,
      platformSteps.features,
      platformSteps.starterPack,
      platformSteps.interface,
      platformSteps.agent,
    ];
    assert.deepEqual((before.body.steps as { id: string }[]).map((step) => step.id), expectedIds);

    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);

    const httpView = await ws.ok<SetupView>("admin.setup.get", {}, admin);
    const mcpView = await ws.tool<SetupView>("admin_setup_get", {}, admin);
    assert.equal(mcpView.error, false, String(mcpView.body));
    assert.deepEqual(mcpView.body, httpView);

    assert.deepEqual(httpView.steps.map((step) => step.id), expectedIds);
    assert.deepEqual(httpView.steps.map((step) => step.order), [10, 20, 25, 30, 35, 37, 40]);

    const byId = new Map<string, SetupStepView>(httpView.steps.map((step) => [step.id, step]));
    assert.equal(byId.get(platformSteps.administrator)!.scope, "deployment");
    assert.equal(byId.get(platformSteps.connection)!.scope, "deployment");
    assert.equal(byId.get(platformSteps.speech)!.scope, "deployment");
    assert.equal(byId.get(platformSteps.features)!.scope, "organization");
    assert.equal(byId.get(platformSteps.starterPack)!.scope, "organization");
    assert.equal(byId.get(platformSteps.interface)!.scope, "organization");
    assert.equal(byId.get(platformSteps.agent)!.scope, "personal");

    // Verify speech step title and capabilities include in-place connectspeech.
    const speech = byId.get(platformSteps.speech)!;
    assert.equal(speech.title, "Speech-to-text model");
    assert.deepEqual(speech.capabilities, ["models.model.list", "models.setup.speech", "models.setup.connectspeech"]);
    assert.deepEqual(speech.after, [platformSteps.connection]);

    // A non-deployment organization owner only sees organization and personal steps (not deployment-scoped model connections).
    const orgOwner = await ws.person("olga", "owner");
    const ownerView = await ws.ok<SetupView>("admin.setup.get", {}, orgOwner);
    assert.deepEqual(
      ownerView.steps.map((step) => step.id),
      [platformSteps.administrator, platformSteps.features, platformSteps.starterPack, platformSteps.interface, platformSteps.agent],
    );
  });

  test(`${engine}: 2. DeepSeek catalog capabilities, models.setup.main reasoningEffort, and feature readiness over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    deepseekMock.reset();
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);

    // Connect a DeepSeek provider pointing at the local DeepSeek-compatible mock.
    const connected = await ws.ok<{
      connection: { id: string; preset: string; models: number };
      greeting: string;
      proposal: { main: { connection: string; model: string } };
    }>("models.setup.connect", { preset: "deepseek", name: "DeepSeek Mock", address: deepseekMock.url, key: KEY }, admin);

    assert.equal(connected.connection.preset, "deepseek");
    assert.equal(connected.connection.models, 2);
    assert.match(connected.greeting, /DeepSeek/);
    assert.equal(connected.proposal.main.model, "deepseek-chat");

    // Verify model catalog capabilities for both deepseek-chat and deepseek-reasoner over HTTP and MCP.
    interface ListedModel { connection: string; model: string; capabilities: string[] }
    const httpModels = await ws.ok<ListedModel[]>("models.model.list", { connection: connected.connection.id }, admin);
    const mcpModels = await ws.tool<ListedModel[]>("models_model_list", { connection: connected.connection.id }, admin);
    assert.equal(mcpModels.error, false, String(mcpModels.body));
    assert.deepEqual(mcpModels.body, httpModels);

    const chatModel = httpModels.find((entry) => entry.model === "deepseek-chat");
    const reasonerModel = httpModels.find((entry) => entry.model === "deepseek-reasoner");
    assert.ok(chatModel, "deepseek-chat listed");
    assert.ok(reasonerModel, "deepseek-reasoner listed");
    assert.ok(chatModel.capabilities.includes("tools"), `deepseek-chat needs tools: ${chatModel.capabilities}`);
    assert.ok(chatModel.capabilities.includes("structured-output"), `deepseek-chat needs structured-output: ${chatModel.capabilities}`);
    assert.ok(reasonerModel.capabilities.includes("tools"), `deepseek-reasoner needs tools: ${reasonerModel.capabilities}`);
    assert.ok(reasonerModel.capabilities.includes("structured-output"), `deepseek-reasoner needs structured-output: ${reasonerModel.capabilities}`);
    assert.ok(reasonerModel.capabilities.includes("reasoning"), `deepseek-reasoner needs reasoning: ${reasonerModel.capabilities}`);

    // Invalid reasoningEffort value is refused over HTTP and MCP.
    const badHttp = await ws.capability("models.setup.main", { main: connected.proposal.main, reasoningEffort: "turbo" }, admin);
    assert.equal(badHttp.status, 400);
    const badMcp = await ws.tool("models_setup_main", { main: connected.proposal.main, reasoningEffort: "extreme" }, admin);
    assert.equal(badMcp.error, true);

    // Valid reasoningEffort "medium" is accepted and persisted on the chat role binding.
    const mainSet = await ws.tool<{ main: { connection: string; model: string }; reasoningEffort?: string }>(
      "models_setup_main",
      { main: connected.proposal.main, reasoningEffort: "medium" },
      admin,
    );
    assert.equal(mainSet.error, false, String(mainSet.body));
    assert.equal(mainSet.body.reasoningEffort, "medium");

    const chatRole = await ws.ok<{ role: string; model?: { model: string }; reasoningEffort?: string }>("models.role.get", { role: "chat" }, admin);
    assert.equal(chatRole.model?.model, "deepseek-chat");
    assert.equal(chatRole.reasoningEffort, "medium");

    // Verify models.feature.list proposes deepseek-chat for core features requiring structured-output (not stuck missing proposals).
    interface FeatureItem {
      id: string;
      proposed: boolean;
      enabled: boolean;
      availability: { state: string; reason?: string };
      uses: { id: string; needs: string[]; proposal?: { connection: string; model: string }; availability: { state: string } }[];
    }
    const beforeConfirm = await ws.ok<{ features: FeatureItem[] }>("models.feature.list", {}, admin);
    const mcpBeforeConfirm = await ws.tool<{ features: FeatureItem[] }>("models_feature_list", {}, admin);
    assert.equal(mcpBeforeConfirm.error, false, String(mcpBeforeConfirm.body));
    assert.equal(mcpBeforeConfirm.body.features.length, beforeConfirm.features.length);

    const copilotAssistant = beforeConfirm.features.find((feature) => feature.id === "copilot.assistant");
    assert.ok(copilotAssistant, "copilot.assistant feature exists");
    assert.equal(copilotAssistant.uses.every((use) => use.proposal?.model === "deepseek-chat"), true);

    // Confirm all proposed features plus at least one structured-output-requiring feature.
    const structuredFeature = beforeConfirm.features.find((feature) =>
      feature.uses.some((use) => use.needs.includes("structured-output"))
      && feature.uses.every((use) => use.proposal !== undefined),
    );
    assert.ok(structuredFeature, "at least one structured-output feature has ready proposals with deepseek-chat");

    const toConfirm = [...new Set([
      ...beforeConfirm.features.filter((feature) => feature.proposed).map((feature) => feature.id),
      structuredFeature.id,
    ])];
    const confirmed = await ws.tool<{ enabled: string[] }>("models_setup_confirm", { features: toConfirm }, admin);
    assert.equal(confirmed.error, false, String(confirmed.body));
    assert.ok(confirmed.body.enabled.includes("copilot.assistant"));
    assert.ok(confirmed.body.enabled.includes(structuredFeature.id));

    const afterConfirm = await ws.ok<{ features: FeatureItem[] }>("models.feature.list", {}, admin);
    for (const id of ["copilot.assistant", structuredFeature.id]) {
      const feature = afterConfirm.features.find((entry) => entry.id === id)!;
      assert.equal(feature.enabled, true, `${id} should be enabled`);
      assert.equal(feature.availability.state, "ready", `${id} should report availability state ready`);
    }
  });

  test(`${engine}: 3. in-place speech verification (models.setup.connectspeech) keeps nothing on failure and persists on success over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    speechMock.reset();
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);

    // Verify models.preset.list exposes curated speechModels and ttsModels over both HTTP and MCP.
    interface PresetView {
      id: string;
      speechModels?: Array<{ id: string; note: string; recommended?: boolean }>;
      ttsModels?: Array<{ id: string; note: string; recommended?: boolean }>;
    }
    const httpPresets = await ws.ok<PresetView[]>("models.preset.list", {}, admin);
    const mcpPresets = await ws.tool<PresetView[]>("models_preset_list", {}, admin);
    assert.equal(mcpPresets.error, false, String(mcpPresets.body));
    assert.deepEqual(mcpPresets.body, httpPresets);
    assert.equal(httpPresets.find((p) => p.id === "openai")?.speechModels?.find((m) => m.recommended)?.id, "gpt-4o-mini-transcribe");
    assert.equal(httpPresets.find((p) => p.id === "google")?.ttsModels?.find((m) => m.recommended)?.id, "gemini-3.8-flash-tts");
    assert.equal(httpPresets.find((p) => p.id === "openrouter")?.ttsModels?.find((m) => m.recommended)?.id, "google/gemini-3.8-flash-tts");

    // Speech-incompatible preset (deepseek) is rejected before probing or persisting.
    const incompatible = await ws.capability("models.setup.connectspeech", { preset: "deepseek", address: speechMock.url, key: KEY }, admin);
    assert.equal(incompatible.status, 400);

    // Failing live transcription probe (500) over HTTP persists ZERO connections and ZERO transcription role/defaults.
    speechMock.setSpeechMode("fail-500");
    const failedHttp = await ws.capability("models.setup.connectspeech", {
      preset: "openai-compatible",
      name: "Speech Stub",
      address: speechMock.url,
      key: KEY,
    }, admin);
    assert.equal(failedHttp.status, 412, JSON.stringify(failedHttp.body));
    assert.match(String(failedHttp.body.message), /Nothing was kept/i);
    assert.deepEqual(await ws.ok("models.connection.list", {}, admin), []);
    const roleUnconfigured = await ws.capability("models.role.get", { role: "transcription" }, admin);
    assert.deepEqual([roleUnconfigured.status, roleUnconfigured.body.code], [503, "not_configured"]);
    assert.deepEqual(await ws.database.models.defaults(), []);
    assert.equal(await ws.database.models.role("default", "transcription"), undefined);

    // Failing live transcription probe (404) over MCP also keeps nothing.
    speechMock.setSpeechMode("fail-404");
    const failedMcp = await ws.tool("models_setup_connectspeech", {
      preset: "openai-compatible",
      name: "Speech Stub",
      address: speechMock.url,
      key: KEY,
    }, admin);
    assert.equal(failedMcp.error, true);
    assert.match(String(failedMcp.body), /Nothing was kept/i);
    assert.deepEqual(await ws.ok("models.connection.list", {}, admin), []);
    const setupBefore = await ws.ok<SetupView>("admin.setup.get", {}, admin);
    assert.equal(setupBefore.steps.find((step) => step.id === platformSteps.speech)!.state, "todo");

    // Passing live transcription probe over MCP persists the connection, binds transcription role, and marks models.speech done.
    speechMock.reset();
    speechMock.setSpeechMode("ok");
    const passed = await ws.tool<{
      connection: { id: string; name: string; preset: string; models: number };
      model: { connection: string; model: string };
      probe: { ok: boolean; latencyMs: number };
    }>("models_setup_connectspeech", {
      preset: "openai-compatible",
      name: "Speech Stub",
      address: speechMock.url,
      key: KEY,
      language: "en-US",
    }, admin);
    assert.equal(passed.error, false, JSON.stringify(passed.body));
    assert.equal(passed.body.model.model, "whisper-1");
    assert.equal(passed.body.probe.ok, true);
    assert.ok(passed.body.probe.latencyMs >= 0);

    // Confirm the probe actually sent audio bytes to /v1/audio/transcriptions.
    const probeCall = speechMock.requests.find((req) => req.path === "/v1/audio/transcriptions");
    assert.ok(probeCall, "live transcription probe hit /v1/audio/transcriptions");
    assert.equal(probeCall.model, "whisper-1");
    assert.ok((probeCall.fileSize ?? 0) > 1000, "probe uploaded non-empty PCM/WAV audio");

    const connections = await ws.ok<{ id: string; keySet: boolean; health: { ok: boolean } }[]>("models.connection.list", {}, admin);
    assert.equal(connections.length, 1);
    assert.equal(connections[0].id, passed.body.connection.id);
    assert.equal(connections[0].keySet, true);
    assert.equal(JSON.stringify(connections).includes(KEY), false, "secret key never returned");

    const role = await ws.ok<{ role: string; model?: { connection: string; model: string } }>("models.role.get", { role: "transcription" }, admin);
    assert.deepEqual(role.model, { connection: passed.body.connection.id, model: "whisper-1" });

    const setupAfter = await ws.ok<SetupView>("admin.setup.get", {}, admin);
    assert.equal(setupAfter.steps.find((step) => step.id === platformSteps.speech)!.state, "done");

    // Text-to-speech (kind="speech") live probe also keeps nothing on failure and persists speech role on success over HTTP & MCP.
    speechMock.reset();
    speechMock.setSpeechMode("fail-500");
    const failedTts = await ws.capability("models.setup.connectspeech", {
      preset: "openai-compatible",
      kind: "speech",
      name: "TTS Stub",
      address: speechMock.url,
      key: KEY,
      model: "gpt-4o-mini-tts",
    }, admin);
    assert.equal(failedTts.status, 412, JSON.stringify(failedTts.body));
    assert.match(String(failedTts.body.message), /Nothing was kept/i);
    assert.equal((await ws.ok<unknown[]>("models.connection.list", {}, admin)).length, 1);

    speechMock.reset();
    speechMock.setSpeechMode("ok");
    const passedTts = await ws.tool<{
      kind: string;
      connection: { id: string };
      model: { connection: string; model: string };
      probe: { ok: boolean; latencyMs: number };
    }>("models_setup_connectspeech", {
      preset: "openai-compatible",
      kind: "speech",
      name: "TTS Stub",
      address: speechMock.url,
      key: KEY,
      model: "gpt-4o-mini-tts",
    }, admin);
    assert.equal(passedTts.error, false, JSON.stringify(passedTts.body));
    assert.equal(passedTts.body.kind, "speech");
    assert.equal(passedTts.body.model.model, "gpt-4o-mini-tts");
    assert.equal(passedTts.body.probe.ok, true);
    assert.ok(speechMock.requests.some((req) => req.path === "/v1/audio/speech" && req.model === "gpt-4o-mini-tts"));
    const speechRole = await ws.ok<{ role: string; model?: { connection: string; model: string } }>("models.role.get", { role: "speech" }, admin);
    assert.deepEqual(speechRole.model, { connection: passedTts.body.connection.id, model: "gpt-4o-mini-tts" });
  });

  test(`${engine}: 4. enterprise starter packs (list, preview, apply, remove) work with zero AI models (BP70) over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);
    const member = await ws.person("bob", "member");

    // Verify ZERO AI model connections exist (BP70 model-free guarantee).
    assert.deepEqual(await ws.ok("models.connection.list", {}, admin), []);

    // Non-admins are refused.
    assert.equal((await ws.capability("organization.starterpack.list", {}, member)).status, 403);

    // List returns all 16 starter packs including blank, finance, simulated-company, and vertical industry packs over HTTP and MCP.
    const listedHttp = await ws.ok<{ packs: { id: string; applied?: AppliedStarterPack }[] }>("organization.starterpack.list", {}, admin);
    const listedMcp = await ws.tool<{ packs: { id: string; applied?: AppliedStarterPack }[] }>("organization_starterpack_list", {}, admin);
    assert.equal(listedMcp.error, false, String(listedMcp.body));
    assert.equal(listedHttp.packs.length, 16);
    assert.equal(listedMcp.body.packs.length, 16);
    const packIds = listedHttp.packs.map((pack) => pack.id);
    for (const id of ["blank", "finance", "simulated-company", "consulting-agency", "marketing-brand", "logistics-supply", "construction-engineering", "healthcare-clinic", "education-training"]) {
      assert.ok(packIds.includes(id), `pack ${id} present`);
    }

    // Preview returns localized dry-run items (zh-CN vs en-US) without mutating workspace DB.
    const previewEn = await ws.ok<StarterPackPreview>("organization.starterpack.preview", { packId: "finance", locale: "en-US" }, admin);
    const previewZh = await ws.tool<StarterPackPreview>("organization_starterpack_preview", { packId: "finance", locale: "zh-CN" }, admin);
    assert.equal(previewZh.error, false, String(previewZh.body));
    assert.equal(previewEn.items.policiesDriveName, "Policies");
    assert.equal(previewZh.body.items.policiesDriveName, "制度与规范");
    assert.notDeepEqual(previewZh.body.items.departments, previewEn.items.departments);
    assert.notDeepEqual(previewZh.body.items.policyDocs, previewEn.items.policyDocs);
    assert.equal((await ws.ok<{ departments: unknown[] }>("organization.department.list", {}, admin)).departments.length, 0);
    assert.equal((await ws.ok<unknown[]>("drive.file.list", {}, admin)).length, 0);

    // Apply "finance" pack with zero models configured.
    const applied = await ws.ok<AppliedStarterPack>("organization.starterpack.apply", { packId: "finance", locale: "en-US" }, admin);
    assert.equal(applied.status, "applied");
    assert.ok(applied.resources.departmentIds.length > 0, "departments created");
    assert.ok(applied.resources.orgRoleIds.length > 0, "org roles created");
    assert.ok(applied.resources.policiesDriveId, "Z.16 Policies Team Drive created");
    assert.ok(applied.resources.policyFileIds.length > 0, "starter policy docs created");
    assert.ok(applied.resources.skillIds.length > 0, "organization skills seeded without a model");
    assert.ok(applied.resources.approvalTemplateIds.length > 0, "approval templates created");
    assert.ok(applied.resources.sampleFileIds.length > 0, "sample files created");

    // Re-applying over MCP is idempotent and keeps the exact recorded resources.
    const reapplied = await ws.tool<AppliedStarterPack>("organization_starterpack_apply", { packId: "finance", locale: "en-US" }, admin);
    assert.equal(reapplied.error, false, String(reapplied.body));
    assert.deepEqual(reapplied.body.resources, applied.resources);

    // Verify setup step organization.starterPack is marked done.
    const setupView = await ws.ok<SetupView>("admin.setup.get", {}, admin);
    assert.equal(setupView.steps.find((step) => step.id === platformSteps.starterPack)!.state, "done");

    // Verify Policies Team Drive exists and regular member can read its policy documents.
    const teamDrives = await ws.ok<{ id: string; name: string }[]>(teamDriveOperations.list.id, {}, admin);
    assert.ok(teamDrives.some((drive) => drive.id === applied.resources.policiesDriveId && drive.name === "Policies"));
    const memberPolicies = await ws.ok<{ id: string; name: string }[]>("drive.file.list", { folder: applied.resources.policiesDriveId }, member);
    assert.equal(memberPolicies.length, applied.resources.policyFileIds.length);

    // Create an extra user-owned file in Drive before removing the pack.
    const userFile = await ws.ok<{ id: string; name: string }>(
      "office.document.create",
      { kind: "doc", name: "User Owned Q4 Notes", text: "Keep this file intact after pack removal." },
      admin,
    );

    // Remove pack over MCP: tracked pack resources are removed while user-created file stays intact.
    const removed = await ws.tool<AppliedStarterPack>("organization_starterpack_remove", { packId: "finance" }, admin);
    assert.equal(removed.error, false, String(removed.body));
    assert.equal(removed.body.status, "removed");
    assert.ok(typeof removed.body.removedAt === "number");

    const remainingFiles = await ws.ok<{ id: string; name: string }[]>("drive.file.list", {}, admin);
    assert.ok(remainingFiles.some((file) => file.id === userFile.id), "user-created file is preserved");
    for (const sampleId of applied.resources.sampleFileIds) {
      assert.equal(remainingFiles.some((file) => file.id === sampleId), false, `pack sample ${sampleId} was trashed`);
    }

    const remainingDrives = await ws.ok<{ id: string }[]>(teamDriveOperations.list.id, {}, admin);
    assert.equal(remainingDrives.some((drive) => drive.id === applied.resources.policiesDriveId), false, "empty Policies Drive removed");

    const remainingDepts = await ws.ok<{ departments: { id: string; state: string }[] }>("organization.department.list", {}, admin);
    assert.equal(remainingDepts.departments.filter((dept) => dept.state === "active").length, 0, "pack departments archived");

    const remainingApprovals = await ws.ok<{ templates: { id: string; status: string }[] }>("approvals.template.list", { includeAll: true }, admin);
    for (const templateId of applied.resources.approvalTemplateIds) {
      const tpl = remainingApprovals.templates.find((entry) => entry.id === templateId);
      assert.equal(tpl?.status, "archived", `approval template ${templateId} archived`);
    }

    const remainingOrgSkills = (await ws.database.copilot.skills("default")).filter((entry) => entry.scope === "organization");
    assert.equal(remainingOrgSkills.length, 0, "pack org skills removed");
  });

  test(`${engine}: 5. self-service profile, raster avatar validation/isolation, and admin locks over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    const bob = await ws.person("bob", "member");
    const carol = await ws.person("carol", "member");
    await ws.organization("other-org", "Other Organization");
    const outsider = await ws.person("mallory", "member", "other-org");

    await ws.setOrgSetting(accountProfileSettings.defaultAvatarStyle, "initials", admin);
    assert.equal((await ws.call("GET", "/workspace-api/session", undefined, bob)).body.defaultAvatarStyle, "initials");
    assert.equal((await ws.call("GET", "/workspace-api/session", undefined, outsider)).body.defaultAvatarStyle, "portraits");

    // 1. Display name self-edit works over HTTP and MCP when acting in person.
    const updatedHttp = await ws.ok<ProfileView>("identity.account.profile.update", { name: "Bob Builder" }, bob);
    assert.deepEqual([updatedHttp.name, updatedHttp.nameCustomized], ["Bob Builder", true]);

    const updatedMcp = await ws.tool<ProfileView>("identity_account_profile_update", { name: "Bob Architect" }, bob);
    assert.equal(updatedMcp.error, false, String(updatedMcp.body));
    assert.deepEqual([updatedMcp.body.name, updatedMcp.body.nameCustomized], ["Bob Architect", true]);

    // Delegated OAuth app cannot change a person's profile on their behalf (must act in person).
    const bobApp = await ws.app("Bob's CLI", bob);
    const delegatedUpdate = await ws.tool("identity_account_profile_update", { name: "Hijacked" }, bobApp.headers);
    assert.equal(delegatedUpdate.error, true);

    // Admin locks identity.memberCanEditName = false -> refused with forbidden over HTTP and MCP.
    await ws.setOrgSetting(accountProfileSettings.memberCanEditName, false, admin);
    const lockedNameHttp = await ws.capability("identity.account.profile.update", { name: "Blocked" }, bob);
    assert.deepEqual([lockedNameHttp.status, lockedNameHttp.body.code], [403, "forbidden"]);
    const lockedNameMcp = await ws.tool("identity_account_profile_update", { name: "Blocked" }, bob);
    assert.equal(lockedNameMcp.error, true);

    const profileRoute = await ws.call("GET", "/workspace-api/identity/profile", undefined, bob);
    assert.equal(profileRoute.status, 200);
    assert.deepEqual(
      [profileRoute.body.name, profileRoute.body.nameCustomized, profileRoute.body.canEditName, profileRoute.body.canEditAvatar],
      ["Bob Architect", true, false, true],
    );

    // 2. Avatar upload rejects SVG media type and mismatched magic bytes.
    const svgType = await ws.capability("identity.account.avatar.set", {
      mediaType: "image/svg+xml",
      dataBase64: SVG_PAYLOAD.toString("base64"),
    }, bob);
    assert.equal(svgType.status, 400);

    const svgDisguised = await ws.capability("identity.account.avatar.set", {
      mediaType: "image/png",
      dataBase64: SVG_PAYLOAD.toString("base64"),
    }, bob);
    assert.equal(svgDisguised.status, 400);

    const jpegAsPng = await ws.capability("identity.account.avatar.set", {
      mediaType: "image/png",
      dataBase64: FAKE_JPEG.toString("base64"),
    }, bob);
    assert.equal(jpegAsPng.status, 400);

    // Valid PNG upload succeeds over HTTP and serves exact bytes to same-org members.
    const uploaded = await ws.ok<AvatarView>("identity.account.avatar.set", {
      mediaType: "image/png",
      dataBase64: VALID_PNG.toString("base64"),
    }, bob);
    const expectedSha = createHash("sha256").update(VALID_PNG).digest("hex");
    assert.equal(uploaded.mediaType, "image/png");
    assert.equal(uploaded.sha256, expectedSha);
    assert.equal(uploaded.avatarCustomized, true);
    assert.ok(uploaded.picture?.startsWith("/workspace-api/identity/avatar/bob"));

    const host = new URL(PAGE).host;
    // Same-org colleague (carol) receives the exact PNG bytes and security headers.
    const colleagueFetch = await ws.server.app.inject({
      method: "GET",
      url: "/workspace-api/identity/avatar/bob",
      headers: { host, ...carol },
    });
    assert.equal(colleagueFetch.statusCode, 200);
    assert.equal(colleagueFetch.headers["content-type"], "image/png");
    assert.equal(colleagueFetch.headers["x-content-type-options"], "nosniff");
    assert.equal(colleagueFetch.headers.etag, `"${expectedSha}"`);
    assert.deepEqual(colleagueFetch.rawPayload, VALID_PNG);

    // Conditional ETag returns 304.
    const cachedFetch = await ws.server.app.inject({
      method: "GET",
      url: "/workspace-api/identity/avatar/bob",
      headers: { host, ...carol, "if-none-match": `"${expectedSha}"` },
    });
    assert.equal(cachedFetch.statusCode, 304);

    // Outsider in another organization cannot read bob's avatar (404).
    const outsiderFetch = await ws.server.app.inject({
      method: "GET",
      url: "/workspace-api/identity/avatar/bob",
      headers: { host, ...outsider },
    });
    assert.equal(outsiderFetch.statusCode, 404);

    // Unauthenticated request is rejected (401).
    const anonFetch = await ws.server.app.inject({
      method: "GET",
      url: "/workspace-api/identity/avatar/bob",
      headers: { host },
    });
    assert.equal(anonFetch.statusCode, 401);

    const picked = await ws.tool<AvatarView>("identity_account_avatar_set", { portraitId: 62 }, bob);
    assert.equal(picked.error, false);
    assert.equal(picked.body.picture, "/avatars/avatarly/62.webp");
    assert.equal(picked.body.avatarCustomized, true);
    assert.equal((await ws.call("GET", "/workspace-api/identity/avatar/bob", undefined, carol)).status, 404);
    assert.equal((await ws.capability("identity.account.avatar.set", { portraitId: 9999 }, bob)).status, 400);
    assert.equal((await ws.capability("identity.account.avatar.set", { portraitId: 62, mediaType: "image/png" }, bob)).status, 400);
    assert.equal((await ws.capability("identity.account.avatar.set", { portraitId: 62, dataBase64: "AAAA" }, bob)).status, 400);
    assert.equal((await ws.capability("identity.account.avatar.set", { mediaType: "image/png" }, bob)).status, 400);
    assert.equal((await ws.capability("identity.account.avatar.set", {}, bob)).status, 400);

    // Admin locks identity.memberCanEditAvatar = false -> set and remove are both refused with forbidden.
    await ws.setOrgSetting(accountProfileSettings.memberCanEditAvatar, false, admin);
    const lockedSet = await ws.capability("identity.account.avatar.set", {
      mediaType: "image/png",
      dataBase64: VALID_PNG.toString("base64"),
    }, bob);
    assert.deepEqual([lockedSet.status, lockedSet.body.code], [403, "forbidden"]);
    assert.equal((await ws.capability("identity.account.avatar.set", { portraitId: 2 }, bob)).status, 403);
    const lockedRemove = await ws.capability("identity.account.avatar.remove", {}, bob);
    assert.deepEqual([lockedRemove.status, lockedRemove.body.code], [403, "forbidden"]);

    // Unlock and remove avatar over MCP -> cleans up stored bytes so GET returns 404.
    await ws.setOrgSetting(accountProfileSettings.memberCanEditAvatar, true, admin);
    const removed = await ws.tool<AvatarView>("identity_account_avatar_remove", {}, bob);
    assert.equal(removed.error, false, String(removed.body));
    assert.equal(removed.body.avatarCustomized, false);
    assert.equal(removed.body.picture, undefined);

    const afterRemove = await ws.server.app.inject({
      method: "GET",
      url: "/workspace-api/identity/avatar/bob",
      headers: { host, ...carol },
    });
    assert.equal(afterRemove.statusCode, 404);
  });

  test(`${engine}: 6. personal onboarding progress lifecycle (get, step.complete, defer, finish) over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    const bob = await ws.person("bob", "member");
    const carol = await ws.person("carol", "member");

    // Starts pending with all 3 steps remaining over both HTTP and MCP.
    const startHttp = await ws.ok<PersonalOnboardingView>("identity.onboarding.get", {}, bob);
    const startMcp = await ws.tool<PersonalOnboardingView>("identity_onboarding_get", {}, bob);
    assert.equal(startMcp.error, false, String(startMcp.body));
    assert.deepEqual(startHttp, {
      workspace: "default",
      userId: "bob",
      state: "pending",
      completedSteps: [],
      remainingSteps: ["profile", "agent", "skills"],
    });
    assert.deepEqual(startMcp.body, startHttp);

    // Completing "profile" transitions state to in_progress.
    const afterProfile = await ws.ok<PersonalOnboardingView>("identity.onboarding.step.complete", { step: "profile" }, bob);
    assert.equal(afterProfile.state, "in_progress");
    assert.deepEqual(afterProfile.completedSteps, ["profile"]);
    assert.deepEqual(afterProfile.remainingSteps, ["agent", "skills"]);
    assert.ok(typeof afterProfile.updatedAt === "number");

    // Deferring over MCP marks state deferred while keeping completed steps intact.
    const deferred = await ws.tool<PersonalOnboardingView>("identity_onboarding_defer", {}, bob);
    assert.equal(deferred.error, false, String(deferred.body));
    assert.equal(deferred.body.state, "deferred");
    assert.deepEqual(deferred.body.completedSteps, ["profile"]);
    assert.deepEqual(deferred.body.remainingSteps, ["agent", "skills"]);

    // Finishing over HTTP marks state completed even with optional steps skipped.
    const finished = await ws.ok<PersonalOnboardingView>("identity.onboarding.finish", {}, bob);
    assert.equal(finished.state, "completed");
    assert.deepEqual(finished.completedSteps, ["profile"]);
    assert.deepEqual(finished.remainingSteps, ["agent", "skills"]);

    // Completing all three steps for carol automatically reaches completed with zero remaining steps.
    await ws.tool<PersonalOnboardingView>("identity_onboarding_step_complete", { step: "profile" }, carol);
    await ws.ok<PersonalOnboardingView>("identity.onboarding.step.complete", { step: "agent" }, carol);
    const allDone = await ws.tool<PersonalOnboardingView>("identity_onboarding_step_complete", { step: "skills" }, carol);
    assert.equal(allDone.error, false, String(allDone.body));
    assert.equal(allDone.body.state, "completed");
    assert.deepEqual(allDone.body.completedSteps, ["profile", "agent", "skills"]);
    assert.deepEqual(allDone.body.remainingSteps, []);

    // Admin advances their own onboarding to verify actor-scoped identity.onboarding.changed events.
    await ws.ok<PersonalOnboardingView>("identity.onboarding.step.complete", { step: "profile" }, admin);
    const events = await ws.ok<{ type: string; data: { userId: string; state: string; step?: string } }[]>(
      "admin.event.list",
      { type: "identity.onboarding.changed", limit: 20 },
      admin,
    );
    assert.ok(events.some((event) => event.data.userId === "local-user" && event.data.state === "in_progress" && event.data.step === "profile"));
    // Because identity.onboarding.changed has audience: "actor", bob's personal onboarding events stay private to bob.
    assert.equal(events.some((event) => event.data.userId === "bob"), false);
  });

  test(`${engine}: 7. CSV bulk activation codes (batch, secret-free list, public lookup/complete, employeeId check, single-use, revoke) over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);

    // Pre-create three organization members without credentials (as bulk CSV import creates them).
    const now = Date.now();
    for (const [id, name] of [["emp1", "Employee One"], ["emp2", "Employee Two"], ["emp3", "Employee Three"]] as const) {
      await ws.database.accounts.putUser({ id, name, email: `${id}@example.com` }, now, true);
      await ws.database.organization.putMember("default", id, "member", "active", "csv-import", now);
    }
    await ws.ok("organization.member.profile.update", { userId: "emp1", employeeId: "EMP-1001" }, admin);

    // Issue batch activation codes: emp1 requires employeeId, emp2 does not (HTTP), emp3 via MCP.
    const batch1 = await ws.ok<IssueActivationBatchOutput>("identity.account.activation.batch", {
      items: [
        { userId: "emp1", email: "emp1@example.com", requireEmployeeId: true },
        { userId: "emp2", email: "emp2@example.com", requireEmployeeId: false },
      ],
      expiresInHours: 48,
    }, admin);
    assert.equal(batch1.issued.length, 2);
    const issued1 = batch1.issued.find((item) => item.userId === "emp1")!;
    const issued2 = batch1.issued.find((item) => item.userId === "emp2")!;
    assert.equal(issued1.code.length, 8);
    assert.equal(issued1.requireEmployeeId, true);
    assert.match(issued1.link, /#\/activate\/[\w-]+$/);

    const batch2 = await ws.tool<IssueActivationBatchOutput>("identity_account_activation_batch", {
      items: [{ userId: "emp3", email: "emp3@example.com" }],
    }, admin);
    assert.equal(batch2.error, false, String(batch2.body));
    const issued3 = batch2.body.issued[0]!;

    // identity.account.activation.list (HTTP & MCP) NEVER exposes plaintext codes, links, tokens, or hashes.
    const listHttp = await ws.ok<{ activations: ActivationSummary[] }>("identity.account.activation.list", {}, admin);
    const listMcp = await ws.tool<{ activations: ActivationSummary[] }>("identity_account_activation_list", {}, admin);
    assert.equal(listMcp.error, false, String(listMcp.body));
    assert.deepEqual(listMcp.body, listHttp);
    assert.equal(listHttp.activations.length, 3);

    const serialized = JSON.stringify(listHttp);
    for (const issued of [issued1, issued2, issued3]) {
      const linkToken = /#\/activate\/([\w-]+)$/.exec(issued.link)![1]!;
      assert.equal(serialized.includes(issued.code), false, "list must never leak plaintext code");
      assert.equal(serialized.includes(issued.link), false, "list must never leak activation link");
      assert.equal(serialized.includes(linkToken), false, "list must never leak link token");
      assert.equal(serialized.includes(createHash("sha256").update(issued.code).digest("hex")), false, "list must never leak code hash");
      assert.equal(serialized.includes(createHash("sha256").update(linkToken).digest("hex")), false, "list must never leak link hash");
    }

    // Public lookup validates emp1 code without consuming it.
    const lookup1 = await ws.call("POST", accountRoutes.activateLookup, { email: "emp1@example.com", code: issued1.code }, page);
    assert.equal(lookup1.status, 200, JSON.stringify(lookup1.body));
    assert.deepEqual(
      [lookup1.body.workspace, lookup1.body.email, lookup1.body.requireEmployeeId],
      ["default", "emp1@example.com", true],
    );

    // Completing emp1 without employeeId or with wrong employeeId is refused with 403 and does NOT consume the code.
    const empPassword = "velvet compass cedar river";
    const missingEmpId = await ws.call("POST", accountRoutes.activateComplete, {
      email: "emp1@example.com",
      code: issued1.code,
      password: empPassword,
    }, page);
    assert.deepEqual([missingEmpId.status, missingEmpId.body.reason], [403, "wrong"]);

    const wrongEmpId = await ws.call("POST", accountRoutes.activateComplete, {
      email: "emp1@example.com",
      code: issued1.code,
      employeeId: "EMP-9999",
      password: empPassword,
    }, page);
    assert.deepEqual([wrongEmpId.status, wrongEmpId.body.reason], [403, "wrong"]);

    // Correct employeeId (case-insensitive) activates emp1, sets password, starts a signed-in session, and marks code used.
    const completed1 = await ws.call("POST", accountRoutes.activateComplete, {
      email: "emp1@example.com",
      code: issued1.code,
      employeeId: "emp-1001",
      password: empPassword,
    }, page);
    assert.equal(completed1.status, 200, JSON.stringify(completed1.body));
    assert.deepEqual(completed1.body, { step: "done", joinedWorkspace: "default" });

    const emp1Session = ws.sessionOf(completed1);
    const sessionCheck = await ws.call("GET", "/workspace-api/session", undefined, emp1Session);
    assert.equal(sessionCheck.body.principal?.user.id, "emp1");

    // Replaying emp1's activation code or looking it up again is refused with 404 (used).
    const replay = await ws.call("POST", accountRoutes.activateComplete, {
      email: "emp1@example.com",
      code: issued1.code,
      employeeId: "EMP-1001",
      password: empPassword,
    }, page);
    assert.deepEqual([replay.status, replay.body.reason], [404, "used"]);
    const lookupUsed = await ws.call("POST", accountRoutes.activateLookup, { email: "emp1@example.com", code: issued1.code }, page);
    assert.deepEqual([lookupUsed.status, lookupUsed.body.reason], [404, "used"]);

    // emp2 (requireEmployeeId: false) activates via link token without supplying employeeId, then signs in with password.
    const token2 = /#\/activate\/([\w-]+)$/.exec(issued2.link)![1]!;
    const lookup2 = await ws.call("POST", accountRoutes.activateLookup, { token: token2 }, page);
    assert.equal(lookup2.status, 200);
    assert.equal(lookup2.body.requireEmployeeId, false);

    const emp2Password = "amber harbor willow stone";
    const completed2 = await ws.call("POST", accountRoutes.activateComplete, {
      token: token2,
      password: emp2Password,
    }, page);
    assert.equal(completed2.status, 200, JSON.stringify(completed2.body));
    const signIn2 = await ws.call("POST", accountRoutes.password, { email: "emp2@example.com", password: emp2Password }, page);
    assert.equal(signIn2.status, 200, JSON.stringify(signIn2.body));

    // Revoking emp3's unused activation code over MCP invalidates it immediately.
    const revoked = await ws.tool<{ revoked: boolean }>("identity_account_activation_revoke", { id: issued3.id }, admin);
    assert.equal(revoked.error, false, String(revoked.body));
    assert.equal(revoked.body.revoked, true);

    const lookupRevoked = await ws.call("POST", accountRoutes.activateLookup, { email: "emp3@example.com", code: issued3.code }, page);
    assert.deepEqual([lookupRevoked.status, lookupRevoked.body.reason], [404, "used"]);

    const afterList = await ws.ok<{ activations: ActivationSummary[] }>("identity.account.activation.list", {}, admin);
    const statuses = Object.fromEntries(afterList.activations.map((entry) => [entry.userId, entry.status]));
    assert.deepEqual(statuses, { emp1: "used", emp2: "used", emp3: "revoked" });
  });

  test(`${engine}: 8. localized enterprise skill creation (zh-CN vs en-US) and department-filtered welcome skills over HTTP and MCP`, { timeout: 120_000 }, async (context) => {
    deepseekMock.reset();
    const ws = await workspace(context, engine);
    const admin = await ws.bootstrapAdmin();
    await ws.openAdministration(admin);

    // Connect DeepSeek mock as main chat model so copilot.skill.* capabilities are available.
    const connected = await ws.ok<{ proposal: { main: { connection: string; model: string } } }>(
      "models.setup.connect",
      { preset: "deepseek", name: "DeepSeek Mock", address: deepseekMock.url, key: KEY },
      admin,
    );
    await ws.ok("models.setup.main", { main: connected.proposal.main }, admin);

    const zhMember = await ws.person("lin", "member");
    const enMember = await ws.person("grace", "member");
    const finMember = await ws.person("fiona", "member");
    const engMember = await ws.person("evan", "member");

    // Set UI locales for zh-CN and en-US members.
    await ws.ok("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: 0 } } }, zhMember);
    await ws.ok("localization.preferences.update", { changes: { uiLocale: { value: "en-US", expectedVersion: 0 } } }, enMember);

    // Creating a skill from template "meeting-actions" produces Chinese for zh-CN caller and English for en-US caller.
    const zhSkill = await ws.ok<SkillView>("copilot.skill.create", { template: "meeting-actions" }, zhMember);
    assert.equal(zhSkill.name, "会议纪要与行动项");
    assert.match(zhSkill.description, /会议纪要/);
    assert.match(zhSkill.instructions, /关键决议/);
    assert.match(zhSkill.instructions, /行动项/);

    const zhReadMcp = await ws.tool<SkillView>("copilot_skill_get", { id: zhSkill.id }, zhMember);
    assert.equal(zhReadMcp.error, false, String(zhReadMcp.body));
    assert.equal(zhReadMcp.body.name, "会议纪要与行动项");

    const enSkillMcp = await ws.tool<SkillView>("copilot_skill_create", { template: "meeting-actions" }, enMember);
    assert.equal(enSkillMcp.error, false, String(enSkillMcp.body));
    assert.equal(enSkillMcp.body.name, "Meeting notes & actions");
    assert.match(enSkillMcp.body.description, /meeting minutes/i);
    assert.match(enSkillMcp.body.instructions, /Key decisions/);
    assert.match(enSkillMcp.body.instructions, /Action items/);

    // Department-targeted welcome skills filtering via organization.welcomeSkillDepartments.
    const financeDept = await ws.ok<{ id: string }>("organization.department.create", { name: "Finance", code: "FIN" }, admin);
    const engineeringDept = await ws.ok<{ id: string }>("organization.department.create", { name: "Engineering", code: "ENG" }, admin);
    await ws.ok("organization.member.departments.set", { userId: "fiona", primaryDepartmentId: financeDept.id }, admin);
    await ws.ok("organization.member.departments.set", { userId: "evan", primaryDepartmentId: engineeringDept.id }, admin);

    const globalDraft = await ws.ok<SkillView>("copilot.skill.create", {
      name: "Company Writing Style",
      description: "When drafting internal updates.",
      instructions: "Keep messages concise, factual, and clear.",
    }, admin);
    const globalSkill = await ws.ok<SkillView>("copilot.skill.publish", { id: globalDraft.id }, admin);

    const financeDraft = await ws.ok<SkillView>("copilot.skill.create", {
      name: "Finance Invoice Review",
      description: "When checking invoices and expense claims.",
      instructions: "Verify tax ID, amount, cost center, and approval limit.",
    }, admin);
    const financeSkill = await ws.ok<SkillView>("copilot.skill.publish", { id: financeDraft.id }, admin);

    await ws.setOrgSetting(memberWelcomeSettings.skills, [globalSkill.id, financeSkill.id], admin);
    await ws.setOrgSetting(
      skillWelcomeDepartmentSetting,
      JSON.stringify({ [financeSkill.id]: [financeDept.id] }),
      admin,
    );

    interface WelcomeView { workspace: string; skills: { id: string; name: string }[] }
    const finHttp = await ws.ok<WelcomeView>(memberWelcome.id, {}, finMember);
    const finMcp = await ws.tool<WelcomeView>("organization_welcome_get", {}, finMember);
    assert.equal(finMcp.error, false, String(finMcp.body));
    assert.deepEqual(finMcp.body, finHttp);
    assert.deepEqual(finHttp.skills.map((skill) => skill.id), [globalSkill.id, financeSkill.id]);

    const engHttp = await ws.ok<WelcomeView>(memberWelcome.id, {}, engMember);
    const engMcp = await ws.tool<WelcomeView>("organization_welcome_get", {}, engMember);
    assert.equal(engMcp.error, false, String(engMcp.body));
    assert.deepEqual(engMcp.body, engHttp);
    assert.deepEqual(engHttp.skills.map((skill) => skill.id), [globalSkill.id]);

    const adminHttp = await ws.ok<WelcomeView>(memberWelcome.id, {}, admin);
    const adminMcp = await ws.tool<WelcomeView>("organization_welcome_get", {}, admin);
    assert.equal(adminMcp.error, false, String(adminMcp.body));
    assert.deepEqual(adminMcp.body, adminHttp);
    assert.deepEqual(adminHttp.skills.map((skill) => skill.id), [globalSkill.id, financeSkill.id]);
  });
}
