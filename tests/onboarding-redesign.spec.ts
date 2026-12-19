import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { deflateSync } from "node:zlib";
import { expect, test, type Page } from "@playwright/test";
import { CORE, freshServer, makeAdministrator, skipStarterPack, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * End-to-end Chrome verification of the Open Workspace onboarding redesign:
 * 1. Split-stage Sign-in visual stage (light/dark themes + prefers-reduced-motion) & Track A Setup
 *    (track headers, progress bar, 680px column, DeepSeek tiers, in-place speech verification,
 *    on-demand vs background feature grouping, merged Org AI Safety Boundaries, and Starter Pack apply/cleanup).
 * 2. Redesigned Agent Identity card (directly editable Name, no nested fieldset, 7 single-row swatches,
 *    collapsed More appearance drawer) & SkillPickerModal (search, categories, live SKILL.md preview).
 * 3. Track B Personal Onboarding (#/onboarding), raster PNG avatar upload + inline profile editing,
 *    BP70 model-free graceful card, and Admin Directory Settings name-edit lock enforcement.
 * 4. Admin Bulk CSV Import + one-time 8-character activation code & #/activate/<token> link end-to-end.
 */

const MOCK_KEY = "onboarding-redesign-stub-key";
const MEMBER_PASSWORD = "meadow lantern river stone";

/** Builds a valid 16x16 solid-blue PNG buffer so browser canvas cropping & magic-byte validation both succeed. */
function makeSolidPng(width = 16, height = 16): Buffer {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const out = Buffer.alloc(body.length + 8);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), body.length + 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, Buffer.from([26, 115, 232]))]);
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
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

async function startOnboardingMockProvider(models: readonly string[]) {
  let speechMode: "ok" | "fail-500" = "ok";
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      const authorized = request.headers.authorization === `Bearer ${MOCK_KEY}`;

      if (request.method === "GET" && url.pathname === "/v1/models") {
        if (!authorized) return sendJson(response, 401, { error: { message: "Incorrect API key provided." } });
        return sendJson(response, 200, {
          object: "list",
          data: models.map((id) => ({ id, object: "model", created: 0, owned_by: "mock" })),
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/chat/completions") {
        if (!authorized) return sendJson(response, 401, { error: { message: "Incorrect API key provided." } });
        const raw = await readBody(request);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) as { model?: string } : {};
        return sendJson(response, 200, {
          id: "chatcmpl-onboarding-mock",
          object: "chat.completion",
          created: 0,
          model: body.model ?? models[0],
          choices: [{
            index: 0,
            message: { role: "assistant", content: "Hello from DeepSeek. I am ready to help once setup finishes." },
            finish_reason: "stop",
          }],
          usage: { prompt_tokens: 10, completion_tokens: 12, total_tokens: 22 },
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/audio/transcriptions") {
        if (!authorized) return sendJson(response, 401, { error: { message: "Incorrect API key provided." } });
        const raw = await readBody(request);
        const form = await new Response(raw, {
          headers: { "content-type": String(request.headers["content-type"] ?? "") },
        }).formData();
        const file = form.get("file");
        if (speechMode === "fail-500") {
          return sendJson(response, 500, { error: { message: "Speech backend temporarily unavailable." } });
        }
        if (!file || typeof file === "string" || file.size === 0) {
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
        if (speechMode === "fail-500") {
          return sendJson(response, 500, { error: { message: "TTS backend temporarily unavailable." } });
        }
        if (!body.model || !body.input) {
          return sendJson(response, 400, { error: { message: "Model and input are required." } });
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
    setSpeechMode(mode: "ok" | "fail-500") { speechMode = mode; },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

function capabilityCaller(page: Page, origin: string) {
  return async <T = unknown>(id: string, data: object = {}): Promise<T> => {
    const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, {
      data,
      headers: { origin },
    });
    expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
    return response.json() as Promise<T>;
  };
}

test("Track A setup visual stage, dual-theme & reduced motion, DeepSeek tiers, in-place speech probe, feature grouping & safety boundaries, and starter pack apply/cleanup", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const deepseekMock = await startOnboardingMockProvider(["deepseek-chat", "deepseek-reasoner"]);
  const speechMock = await startOnboardingMockProvider(["whisper-1"]);
  const server = await freshServer(`${WITH_AI},approvals`, "embedded");
  try {
    const call = capabilityCaller(page, server.origin);

    // 1. Track A #/setup shows split track headers, progress bar, and 680px desktop content column.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(`${server.origin}/#/setup`);
    await expect(page.locator(".setup .atmo-aurora")).toBeVisible();
    await expect(page.locator(".setup .atmo-spotlight")).toBeVisible();
    await expect(page.locator(".setup .atmo-hairline-svg")).toBeVisible();

    const rail = page.getByRole("navigation", { name: "Steps of the set-up" });
    await expect(rail.locator(".setup-track-label")).toHaveText(["Workspace", "Your agent"]);
    await expect(rail.locator(".setup-progress")).toContainText("0 of 7 done");
    await expect(rail.locator(".setup-progress-track")).toBeVisible();
    const contentWidth = Math.round((await page.locator(".setup-content").boundingBox())!.width);
    expect(contentWidth).toBe(680);

    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible({ timeout: 30_000 });
    await expect(rail.locator(".setup-progress")).toContainText("1 of 7 done");

    // 2. Sign-in split-stage (.sign-in-staged) renders aurora, hairline, and spotlight in light/dark themes and respects reduced motion.
    const anonCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const signInPage = await anonCtx.newPage();
    try {
      await signInPage.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await expect(signInPage.locator("main.sign-in.sign-in-staged")).toBeVisible({ timeout: 20_000 });
      await expect(signInPage.locator(".sign-in-staged .atmo-aurora")).toBeVisible();
      await expect(signInPage.locator(".sign-in-staged .atmo-hairline-svg")).toBeVisible();
      await expect(signInPage.locator(".sign-in-staged .atmo-spotlight")).toBeVisible();

      const lightBg = await signInPage.locator("main.sign-in").evaluate((el) => getComputedStyle(el).backgroundColor);
      await signInPage.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
      await expect.poll(async () =>
        signInPage.locator("main.sign-in").evaluate((el) => getComputedStyle(el).backgroundColor),
      ).not.toBe(lightBg);

      await signInPage.emulateMedia({ reducedMotion: "reduce" });
      await expect(signInPage.locator(".atmo-aurora-field-a")).toHaveCSS("animation-name", "none");
      await expect(signInPage.locator(".atmo-hairline-layer").first()).toHaveCSS("transition-duration", "0s");
    } finally {
      await anonCtx.close();
    }

    // 3. Step O2 (models.connection): Plan A exposes direct Primary + Fast model selectors (no static 3-tier list or unsupported reasoning effort on DeepSeek).
    await page.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
    await page.getByLabel("Address of its API").fill(deepseekMock.url);
    await page.getByLabel("API key, if it needs one").fill(MOCK_KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.locator(".setup-typed")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
    await expect(page.locator(".setup-typed")).toContainText("DeepSeek");
    await expect(page.getByRole("heading", { name: "The main model" })).toBeVisible();
    await expect(page.getByLabel("Primary model")).toBeVisible();
    await expect(page.getByLabel("Fast model (optional)")).toBeVisible();
    await expect(page.getByLabel("Reasoning effort")).toHaveCount(0);
    await expect(page.locator(".md-tier-list")).toHaveCount(0);
    await page.getByRole("button", { name: "Confirm the main model" }).click();

    // 4. Step O3 (models.speech): DeepSeek has no transcription or TTS model -> curated built-in dropdowns + custom ID + in-place live probes.
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();
    await expect(page.getByText(/DeepSeek and Anthropic do not provide \/audio\/transcriptions/)).toBeVisible();

    // Verify OpenAI pre-selects its curated recommended STT model, and Custom model ID reveals a free-text input.
    const sttModelSelect = page.getByLabel("Transcription model");
    await expect(sttModelSelect).toHaveValue("gpt-4o-mini-transcribe");
    await sttModelSelect.selectOption("__custom__");
    await expect(page.getByLabel("Custom transcription model ID")).toBeVisible();

    await page.getByLabel("Speech-to-text provider").selectOption({ label: "OpenAI-compatible server" });
    await expect(sttModelSelect).toHaveValue("");
    await expect(sttModelSelect.locator("option")).toContainText(["Auto-detect from provider", "whisper-large-v3-turbo", "whisper-1", "Custom model ID…"]);
    await page.getByLabel("Address of its API").fill(speechMock.url);
    await page.getByLabel("API key, if it needs one").fill(MOCK_KEY);

    speechMock.setSpeechMode("fail-500");
    await page.getByRole("button", { name: "Verify and connect" }).click();
    await expect(page.getByRole("alert")).toContainText("Nothing was kept");
    expect((await call<{ id: string }[]>("models.connection.list")).length).toBe(1);

    speechMock.setSpeechMode("ok");
    await page.getByRole("button", { name: "Verify and connect" }).click();
    await expect(page.locator(".md-speech-verified")).toContainText("Speech-to-text model verified");
    await expect(page.locator(".md-speech-verified")).toContainText("whisper-1");
    expect((await call<{ id: string }[]>("models.connection.list")).length).toBe(2);

    // Verify Reading aloud (text-to-speech) section is clearly prompted with None (skip for now) default + curated presets & live probe.
    const ttsRegion = page.getByRole("region", { name: "Reading aloud (text-to-speech)" });
    await expect(ttsRegion).toBeVisible();
    const ttsSelect = ttsRegion.getByLabel("Reading-aloud model");
    await expect(ttsSelect).toHaveValue("");
    await ttsSelect.selectOption("__connect__");
    const ttsForm = ttsRegion.locator("form.md-tts-form");
    const ttsProvider = ttsForm.getByLabel("Text-to-speech provider");
    const ttsModelSelect = ttsForm.getByLabel("Text-to-speech model");
    await expect(ttsModelSelect).toHaveValue("gpt-4o-mini-tts");
    await ttsProvider.selectOption({ label: "Google Gemini" });
    await expect(ttsModelSelect).toHaveValue("gemini-3.8-flash-tts");
    await ttsProvider.selectOption({ label: "OpenRouter" });
    await expect(ttsModelSelect).toHaveValue("google/gemini-3.8-flash-tts");

    await ttsProvider.selectOption({ label: "OpenAI-compatible server" });
    await ttsForm.getByLabel("Text-to-speech API address").fill(speechMock.url);
    await ttsForm.getByLabel("Text-to-speech API key, if needed").fill(MOCK_KEY);
    await ttsModelSelect.selectOption("gpt-4o-mini-tts");
    speechMock.setSpeechMode("fail-500");
    await ttsForm.getByRole("button", { name: "Verify and connect voice" }).click();
    await expect(ttsRegion.getByRole("alert")).toContainText("Nothing was kept");
    expect((await call<{ id: string }[]>("models.connection.list")).length).toBe(2);

    speechMock.setSpeechMode("ok");
    await ttsForm.getByRole("button", { name: "Verify and connect voice" }).click();
    await expect(ttsRegion.locator(".md-speech-verified")).toContainText("Reading-aloud model verified");
    await expect(ttsRegion.locator(".md-speech-verified")).toContainText("gpt-4o-mini-tts");
    expect((await call<{ id: string }[]>("models.connection.list")).length).toBe(3);

    await page.getByRole("button", { name: "Continue", exact: true }).click();

    // 5. Step O4 (models.features): On-demand vs Background grouping, Select All / Clear, & merged Org AI Safety Boundaries.
    await expect(page.getByRole("heading", { name: "Features, the few that matter" })).toBeVisible();
    const onDemand = page.getByRole("region", { name: "On-demand AI features" });
    const background = page.getByRole("region", { name: "Automatic background features" });
    await expect(onDemand).toBeVisible();
    await expect(onDemand.getByRole("checkbox", { name: "Copilot", exact: true })).toBeChecked();

    if (await background.count()) {
      const bgBoxes = background.getByRole("checkbox");
      const bgCount = await bgBoxes.count();
      for (let i = 0; i < bgCount; i++) await expect(bgBoxes.nth(i)).not.toBeChecked();
    }

    await page.getByRole("button", { name: "Clear all", exact: true }).click();
    await expect(page.locator(".md-batch-count")).toContainText(/^0 of \d+ ready selected$/);
    await onDemand.getByRole("button", { name: "Select all On-demand AI features" }).click();
    await expect(onDemand.getByRole("checkbox", { name: "Copilot", exact: true })).toBeChecked();
    await onDemand.getByRole("button", { name: "Clear On-demand AI features" }).click();
    await expect(onDemand.getByRole("checkbox", { name: "Copilot", exact: true })).not.toBeChecked();
    await page.getByRole("button", { name: "Recommended", exact: true }).click();
    await expect(onDemand.getByRole("checkbox", { name: "Copilot", exact: true })).toBeChecked();

    const boundaries = page.getByRole("region", { name: "Organization AI safety boundaries" });
    await expect(boundaries).toBeVisible();
    await expect(boundaries).not.toContainText("Saved version");
    await expect(boundaries.getByLabel("Agent autonomy ceiling")).toBeVisible();
    await expect(boundaries.getByLabel("Proactive background check-ins")).toBeVisible();
    await boundaries.getByLabel("Member-created personal skills").selectOption("true");
    await expect(boundaries.getByRole("status")).toContainText("Will take effect on confirm:");
    await page.getByRole("button", { name: /^Turn on \d+ features$/ }).click();

    // 6. Step O5 (organization.starterPack): apply Finance pack, verify Policies Drive, and safely remove pack preserving user files.
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible();
    await page.getByRole("group", { name: "Filter starter packs by category" })
      .getByRole("button", { name: "Finance & Legal", exact: true }).click();
    await page.getByRole("list", { name: "Available starter packs" })
      .getByRole("listitem").filter({ hasText: "Finance, Expense & Compliance" }).click();
    const preview = page.getByRole("region", { name: "Finance, Expense & Compliance" });
    await expect(preview).toBeVisible();
    await expect(preview.getByLabel(/Policies Team Drive/)).toBeChecked();
    await page.getByRole("button", { name: "Apply starter pack", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Choose your workspace layout" })).toBeVisible({ timeout: 30_000 });
    await page.getByTestId("setup-interface-continue").click();
    await expect(page.getByRole("heading", { name: "Meet your Workspace Agent" })).toBeVisible({ timeout: 30_000 });

    // Create a user-owned document before cleanup to confirm 1-click removal never touches real user data.
    const userDoc = await call<{ id: string }>("office.document.create", {
      kind: "doc",
      name: "Board Notes To Keep",
      text: "Important real workspace data.",
    });

    await page.goto(`${server.origin}/#/shared-drives`, { waitUntil: "domcontentloaded" });
    await expect(page.getByText("Policies", { exact: true }).first()).toBeVisible({ timeout: 20_000 });

    await page.goto(`${server.origin}/#/admin/p/organization.starterPacks`, { waitUntil: "domcontentloaded" });
    const appliedSection = page.getByRole("region", { name: "Applied starter packs" });
    await expect(appliedSection).toContainText("Finance, Expense & Compliance");
    await appliedSection.getByRole("button", { name: "Remove starter pack", exact: true }).click();
    await expect(page.getByRole("status")).toContainText("Removed starter pack");
    await expect(appliedSection).toHaveCount(0);

    const remainingFiles = await call<{ id: string }[]>("drive.file.list");
    expect(remainingFiles.some((file) => file.id === userDoc.id)).toBe(true);
    const remainingDrives = await call<{ name: string }[]>("drive.drive.list");
    expect(remainingDrives.some((drive) => drive.name === "Policies")).toBe(false);
  } finally {
    await server.stop();
    await deepseekMock.close();
    await speechMock.close();
  }
});

test("Redesigned agent identity card and SkillPickerModal search, category filters, and live SKILL.md preview", async ({ page }) => {
  test.setTimeout(120_000);
  const stub = await startModelStub();
  const server = await freshServer(WITH_AI);
  try {
    const call = capabilityCaller(page, server.origin);
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible({ timeout: 30_000 });

    const connection = await call<{ id: string }>("models.connection.create", {
      preset: "openai-compatible",
      name: "Agent Stub",
      address: stub.url,
      key: STUB_KEY,
    });
    await call("models.connection.test", { id: connection.id });
    await call("models.setup.main", { main: { connection: connection.id, model: "gpt-4.1" } });

    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByRole("navigation", { name: "Steps of the set-up" })
      .getByRole("button", { name: "Meet your Workspace Agent" }).click();
    await expect(page.getByRole("heading", { name: "Meet your Workspace Agent" })).toBeVisible({ timeout: 30_000 });

    // Agent Name input is directly editable and Face controls have no nested <fieldset>.
    const nameInput = page.getByLabel("Name", { exact: true });
    await expect(nameInput).toBeVisible();
    await expect(nameInput).toBeEditable();
    await nameInput.fill("Atlas Prime");
    await expect(page.locator(".cp-identity-card fieldset")).toHaveCount(0);

    // Primary color row shows exactly 7 swatches on a single row; More appearance drawer starts collapsed.
    const primarySwatches = page.getByRole("radiogroup", { name: "Color", exact: true }).getByRole("radio");
    await expect(primarySwatches).toHaveCount(7);
    const swatchYs = await primarySwatches.evaluateAll((nodes) => nodes.map((n) => Math.round(n.getBoundingClientRect().y)));
    expect(new Set(swatchYs).size).toBe(1);

    const moreDrawer = page.locator("details.cp-face-more");
    await expect(moreDrawer).not.toHaveAttribute("open", "");
    await page.getByText("More appearance", { exact: true }).click();
    await expect(moreDrawer).toHaveAttribute("open", "");
    await expect(page.getByRole("combobox", { name: "Shape" })).toBeVisible();
    await expect(page.getByRole("radiogroup", { name: "Eyes", exact: true })).toBeVisible();

    // Compact 2-row summary card -> SkillPickerModal with search, category filters, live SKILL.md preview, and active summary update.
    const prefRegion = page.getByRole("region", { name: "How should your agent work?" });
    await expect(prefRegion.locator(".cp-pref-row")).toHaveCount(2);
    await prefRegion.getByRole("button", { name: "Choose skills…" }).click();

    const modal = page.getByRole("dialog", { name: "Choose agent skills" });
    await expect(modal).toBeVisible();
    await expect(modal.getByRole("tab", { name: "Enterprise templates (28)" })).toHaveAttribute("aria-selected", "true");
    await expect(modal.getByRole("tab", { name: "Import SKILL.md" })).toBeVisible();

    const categories = modal.getByRole("group", { name: "Template categories" });
    await expect(categories.getByRole("button", { name: "Marketing & Data", exact: true })).toBeVisible();
    await categories.getByRole("button", { name: "Finance & Legal", exact: true }).click();
    const skillList = modal.getByRole("region", { name: "Available skills" });
    await expect(skillList).toContainText("Expense & quote check");
    await expect(skillList).toContainText("Contract risk brief");
    await expect(skillList).not.toContainText("Project summary");

    await modal.getByRole("searchbox", { name: "Search skills by name or outcome…" }).fill("Contract");
    await expect(skillList.getByRole("listitem")).toHaveCount(1);
    await skillList.getByRole("button", { name: /Contract risk brief/ }).click();

    const detail = modal.getByRole("region", { name: "Skill details" });
    await expect(detail.locator(".cp-picker-md")).toContainText("---");
    await expect(detail.locator(".cp-picker-md")).toContainText("name: contract-risk-brief");
    await expect(detail.locator(".cp-picker-md")).toContainText('title: "Contract risk brief"');

    const listSwitch = skillList.getByRole("switch", { name: "Turn on Contract risk brief" });
    const detailSwitch = detail.getByRole("switch");
    for (const control of [listSwitch, detailSwitch]) {
      await expect(control).not.toBeChecked();
      await expect(control).toHaveCSS("width", "44px");
      await expect(control).toHaveCSS("height", "26px");
    }
    await listSwitch.click();
    await expect(detailSwitch).toBeChecked();
    await expect(modal.getByRole("status")).toContainText("1 skill active");

    // Verify 1-click open-source SKILL.md import tab parses and activates a pasted SKILL.md.
    await modal.getByRole("tab", { name: "Import SKILL.md" }).click();
    await modal.getByRole("textbox").fill([
      "---",
      "name: vendor-sla-check",
      "description: >-",
      "  Review vendor SLAs for uptime, penalty credits, and escalation paths.",
      "metadata:",
      '  title: "Vendor SLA check"',
      "---",
      "",
      "List uptime target, response SLA, service credits, and termination clauses.",
    ].join("\n"));
    await modal.getByRole("button", { name: "Import & turn on" }).click();
    await expect(modal.locator(".cp-picker-import-ok")).toContainText('Imported and turned on "Vendor SLA check".');
    await expect(modal.locator(".cp-picker-count")).toContainText("2 skills active");

    await modal.getByRole("button", { name: "Done", exact: true }).click();
    await expect(modal).toHaveCount(0);

    await expect(prefRegion.getByRole("list", { name: "Active agent skills" })).toContainText("Contract risk brief");
    await expect(prefRegion.getByRole("list", { name: "Active agent skills" })).toContainText("Vendor SLA check");

    await page.getByRole("button", { name: "Keep this identity and continue" }).click();
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();
    expect((await call<{ name: string }>("copilot.agent.get")).name).toBe("Atlas Prime");
  } finally {
    await server.stop();
    await stub.close();
  }
});

test("Track B personal onboarding (#/onboarding), raster PNG avatar upload, BP70 model-free card, and Directory Settings name-edit lock", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,features,models,copilot`);
  const memberCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const memberPage = await memberCtx.newPage();
  try {
    const adminCall = capabilityCaller(page, server.origin);

    // Admin sets up workspace without configuring any AI model (BP70 model-free mode) and invites Bob.
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible({ timeout: 30_000 });
    const invite = await adminCall<{ link: string }>("organization.invitation.create", {
      email: "bob@example.com",
      link: true,
    });

    // Bob creates his account and navigates to Track B Personal Onboarding (#/onboarding).
    await memberPage.goto(invite.link, { waitUntil: "domcontentloaded" });
    await memberPage.getByLabel("Your name").fill("Bob Initial");
    const usePassword = memberPage.getByRole("button", { name: "Use a password instead" });
    if (await usePassword.isVisible()) await usePassword.click();
    await memberPage.getByLabel("Create a password").fill(MEMBER_PASSWORD);
    await memberPage.getByLabel("Confirm", { exact: true }).fill(MEMBER_PASSWORD);
    await memberPage.getByRole("button", { name: "Create account" }).click();
    await expect(memberPage.getByRole("heading", { name: "Welcome, Bob Initial" })).toBeVisible({ timeout: 20_000 });

    await memberPage.goto(`${server.origin}/#/onboarding`, { waitUntil: "domcontentloaded" });
    await expect(memberPage.getByRole("heading", { name: "Set up your profile" })).toBeVisible();
    const obRail = memberPage.getByRole("navigation", { name: "Personal onboarding steps" });
    await expect(obRail).toContainText("Your profile");
    await expect(obRail).toContainText("Meet your agent");
    await expect(obRail).toContainText("Work & skills");

    // P1 Profile: upload a valid PNG raster avatar and edit display name.
    await memberPage.locator('input[type="file"][aria-label="Upload photo"]').setInputFiles({
      name: "bob-avatar.png",
      mimeType: "image/png",
      buffer: makeSolidPng(24, 24),
    });
    await expect(memberPage.getByRole("status")).toContainText("Profile updated");
    const previewImg = memberPage.locator(".ob-avatar-preview img.avatar");
    await expect(previewImg).toBeVisible();
    await expect.poll(async () => previewImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

    await memberPage.getByLabel("Display name").fill("Bob Builder");
    await memberPage.getByRole("button", { name: "Continue", exact: true }).click();

    // P2 Agent: BP70 model-free graceful card (zero AI model configured).
    await expect(memberPage.getByRole("heading", { name: "This workspace runs without a built-in AI model" })).toBeVisible();
    await expect(memberPage.locator(".ob-no-model")).toContainText("Analytical Engines");
    await memberPage.getByRole("button", { name: "Next", exact: true }).click();

    // P3 Work & Skills: graceful completion card -> enter workspace cleanly.
    await expect(memberPage.getByRole("heading", { name: "You're ready to get started" })).toBeVisible();
    await memberPage.getByRole("button", { name: "Enter workspace", exact: true }).click();
    await expect(memberPage).toHaveURL(`${server.origin}/#/`);

    // Header & AccountPanel display updated name and uploaded raster avatar.
    const accountTrigger = memberPage.getByRole("button", { name: /^Account: Bob Builder/ });
    await expect(accountTrigger).toBeVisible({ timeout: 20_000 });
    const headerAvatar = accountTrigger.locator("img.avatar");
    await expect(headerAvatar).toHaveAttribute("src", /\/workspace-api\/identity\/avatar\//);
    await expect.poll(async () => headerAvatar.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

    await accountTrigger.click();
    const accountPanel = memberPage.locator(".account-panel");
    await expect(accountPanel).toContainText("Bob Builder");
    await expect(accountPanel.locator(".account-person img.avatar")).toBeVisible();
    await expect(accountPanel.getByRole("link", { name: "First-time setup", exact: true })).toHaveCount(0);

    // Admin locks identity.memberCanEditName = false in Directory Settings.
    await page.goto(`${server.origin}/#/admin/p/organization.directorySettings`, { waitUntil: "domcontentloaded" });
    const allowNameEdit = page.getByLabel("Allow members to edit their display name");
    await expect(allowNameEdit).toBeChecked();
    await allowNameEdit.uncheck();
    await expect(page.getByRole("region", { name: "Account identity editing" }).getByRole("status")).toContainText("Saved");

    // Member sees organization-managed lock badge and disabled display name input in both AccountPanel and #/onboarding.
    await memberPage.reload({ waitUntil: "domcontentloaded" });
    await memberPage.getByRole("button", { name: /^Account: Bob Builder/ }).click();
    await memberPage.getByRole("button", { name: "Edit profile", exact: true }).click();
    const editRegion = memberPage.getByRole("region", { name: "Edit profile" });
    await expect(editRegion.getByLabel("Display name")).toBeDisabled();
    await expect(editRegion).toContainText("Managed by your organization");

    await memberPage.goto(`${server.origin}/#/onboarding?step=profile`, { waitUntil: "domcontentloaded" });
    await expect(memberPage.getByLabel("Display name")).toBeDisabled();
    await expect(memberPage.locator(".ob-lock-badge")).toContainText("Managed by your organization");
  } finally {
    await memberCtx.close();
    await server.stop();
  }
});

test("CSV bulk import and one-time account activation via 8-character code and direct #/activate/<token> link", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,features`);
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();

    // 1. Admin runs Bulk CSV Import for two employees and generates one-time activation codes & links.
    await page.goto(`${server.origin}/#/admin/p/organization.csvImport`, { waitUntil: "domcontentloaded" });
    const csvContent = [
      "email,name,role,status,title,department,groups,employee_id,cost_center",
      "carol@example.com,Carol Lin,member,active,Lead Analyst,/Finance,Finance,EMP-42,CC-FIN",
      "dave@example.com,Dave Park,member,active,Operations Lead,/Ops,Ops,EMP-43,CC-OPS",
    ].join("\n");
    await page.getByLabel("CSV content").fill(csvContent);
    await page.getByRole("button", { name: "Preview import (dry run)" }).click();
    await expect(page.getByRole("status")).toContainText("2 to create");
    await page.getByRole("button", { name: "Apply 2 change(s)" }).click();
    await expect(page.getByRole("heading", { name: "Import applied" })).toBeVisible();

    const activationCard = page.getByRole("region", { name: "Activate newly imported members" });
    await expect(activationCard).toBeVisible();
    await activationCard.getByLabel("Require employee ID check during activation").check();
    await activationCard.getByRole("button", { name: "Generate one-time activation links & codes" }).click();
    await expect(activationCard.getByRole("alert")).toContainText("Shown once only");

    const table = activationCard.getByRole("table", { name: "Activate newly imported members" });
    const carolRow = table.locator("tbody tr", { hasText: "carol@example.com" });
    const daveRow = table.locator("tbody tr", { hasText: "dave@example.com" });
    const carolCode = (await carolRow.locator("td").nth(2).innerText()).trim();
    const daveLink = (await daveRow.locator("td").nth(3).innerText()).trim();
    expect(carolCode).toMatch(/^[A-Z0-9]{8}$/);
    expect(daveLink).toContain("#/activate/");

    // 2. Carol opens "Activate a new account" on Sign-in, enters her email + 8-character code + Employee ID, sets a password, lands in #/onboarding, and signs back in cleanly.
    const carolCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const carolPage = await carolCtx.newPage();
    try {
      await carolPage.goto(`${server.origin}/#/`, { waitUntil: "domcontentloaded" });
      await carolPage.getByRole("button", { name: "Activate a new account" }).click();
      await expect(carolPage.getByRole("heading", { name: "Activate your account" })).toBeVisible();
      await carolPage.getByLabel("Email").fill("carol@example.com");
      await carolPage.getByLabel("Activation code").fill(carolCode);
      await carolPage.getByRole("button", { name: "Next", exact: true }).click();

      await expect(carolPage.getByRole("heading", { name: "Activate Analytical Engines account" })).toBeVisible();
      await carolPage.getByLabel("Employee ID").fill("EMP-42");
      const carolUsePwd = carolPage.getByRole("button", { name: "Use a password instead" });
      if (await carolUsePwd.isVisible()) await carolUsePwd.click();
      await carolPage.getByLabel("Create a password").fill(MEMBER_PASSWORD);
      await carolPage.getByLabel("Confirm", { exact: true }).fill(MEMBER_PASSWORD);
      await carolPage.getByRole("button", { name: "Activate account" }).click();

      await expect(carolPage).toHaveURL(`${server.origin}/#/onboarding`, { timeout: 20_000 });
      await expect(carolPage.getByRole("heading", { name: "Set up your profile" })).toBeVisible();
      await carolPage.getByRole("button", { name: "Skip for now" }).click();
      await expect(carolPage.getByRole("button", { name: /^Account: Carol Lin/ })).toBeVisible({ timeout: 20_000 });

      // Sign out and sign back in with the newly set password.
      await carolPage.getByRole("button", { name: /^Account: Carol Lin/ }).click();
      await carolPage.getByRole("button", { name: "Sign out", exact: true }).click();
      await expect(carolPage.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 20_000 });
      await carolPage.getByLabel("Email").fill("carol@example.com");
      await carolPage.getByRole("button", { name: "Next", exact: true }).click();
      await expect(carolPage.getByRole("heading", { name: "Welcome", exact: true })).toBeVisible({ timeout: 20_000 });
      const enterPwdBtn = carolPage.getByRole("button", { name: "Enter your password" });
      if (await enterPwdBtn.isVisible()) await enterPwdBtn.click();
      await carolPage.getByLabel("Enter your password").fill(MEMBER_PASSWORD);
      await carolPage.getByRole("button", { name: "Next", exact: true }).click();
      await expect(carolPage.getByRole("button", { name: /^Account: Carol Lin/ })).toBeVisible({ timeout: 20_000 });
    } finally {
      await carolCtx.close();
    }

    // 3. Dave opens his one-time #/activate/<token> link directly, strips token from URL, completes activation, and lands in #/onboarding.
    const daveCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const davePage = await daveCtx.newPage();
    try {
      await davePage.goto(daveLink, { waitUntil: "domcontentloaded" });
      await expect(davePage.getByRole("heading", { name: "Activate Analytical Engines account" })).toBeVisible({ timeout: 20_000 });
      expect(davePage.url()).not.toContain("#/activate/");
      await davePage.getByLabel("Employee ID").fill("EMP-43");
      const daveUsePwd = davePage.getByRole("button", { name: "Use a password instead" });
      if (await daveUsePwd.isVisible()) await daveUsePwd.click();
      await davePage.getByLabel("Create a password").fill(MEMBER_PASSWORD);
      await davePage.getByLabel("Confirm", { exact: true }).fill(MEMBER_PASSWORD);
      await davePage.getByRole("button", { name: "Activate account" }).click();

      await expect(davePage).toHaveURL(`${server.origin}/#/onboarding`, { timeout: 20_000 });
      await expect(davePage.getByRole("heading", { name: "Set up your profile" })).toBeVisible();
    } finally {
      await daveCtx.close();
    }
  } finally {
    await server.stop();
  }
});

test("Admin Users & CSV onboarding UX: mail-aware invitations, link regeneration, per-member activation/revocation, batch activation from Users, and mobile layout", async ({ page, browser }) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,features`);
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();

    // 1. Admin › Directory › Users: mail-aware invite dialog + link regeneration invalidates prior link.
    await page.goto(`${server.origin}/#/admin/p/organization.users`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("table", { name: "Users" })).toBeVisible();

    await page.getByRole("button", { name: "Invite new user" }).click();
    const inviteDialog = page.getByRole("dialog", { name: "Invite new user" });
    await inviteDialog.getByLabel("Email", { exact: true }).fill("erin@example.com");
    const linkToggle = inviteDialog.getByRole("checkbox", { name: "Create a link to share instead of sending an email" });
    await expect(linkToggle).toBeChecked();
    await linkToggle.uncheck();
    await expect(inviteDialog.getByRole("alert")).toContainText("Workspace mail is not configured");
    await linkToggle.check();
    await inviteDialog.getByRole("button", { name: "Create link" }).click();

    const firstShown = page.getByRole("dialog", { name: "Share this invitation link" });
    const firstLink = await firstShown.getByLabel("Link", { exact: true }).inputValue();
    expect(firstLink).toContain("#/join/");
    await expect(firstShown.getByRole("button", { name: "Copy link" })).toBeVisible();
    await expect(firstShown.getByRole("button", { name: "Copy message" })).toBeVisible();
    await firstShown.getByRole("button", { name: "Done" }).click();

    const invRow = page.getByRole("table", { name: "Invitations" }).getByRole("row", { name: /erin@example\.com/ });
    await expect(invRow).toBeVisible();
    await invRow.getByRole("button", { name: "New link" }).click();
    const renewedShown = page.getByRole("dialog", { name: "Share this invitation link" });
    const renewedLink = await renewedShown.getByLabel("Link", { exact: true }).inputValue();
    expect(renewedLink).toContain("#/join/");
    expect(renewedLink).not.toBe(firstLink);
    await renewedShown.getByRole("button", { name: "Done" }).click();

    // Old link is rejected; renewed link opens the join form cleanly.
    const erinCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const erinPage = await erinCtx.newPage();
    try {
      await erinPage.goto(firstLink, { waitUntil: "domcontentloaded" });
      await expect(erinPage.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
      await erinPage.goto(renewedLink, { waitUntil: "domcontentloaded" });
      await expect(erinPage.getByRole("heading", { name: /^Join / })).toBeVisible();
    } finally {
      await erinCtx.close();
    }

    // 2. Bulk CSV import with mixed employee_id rows + template download button + partial employee_id warning.
    await page.goto(`${server.origin}/#/admin/p/organization.csvImport`, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("button", { name: "Download template CSV" })).toBeVisible();
    const mixedCsv = [
      "email,name,role,status,title,department,employee_id",
      "fiona@example.com,Fiona Wu,member,active,Analyst,/Finance,EMP-77",
      "george@example.com,George Li,member,active,Designer,/Design,",
    ].join("\n");
    await page.getByLabel("CSV content", { exact: true }).fill(mixedCsv);
    await page.getByRole("button", { name: "Preview import (dry run)" }).click();
    await expect(page.getByRole("status")).toContainText("2 to create");
    await page.getByRole("button", { name: "Apply 2 change(s)" }).click();
    await expect(page.getByRole("heading", { name: "Import applied" })).toBeVisible();

    const csvActivationCard = page.getByRole("region", { name: "Activate newly imported members" });
    await csvActivationCard.getByLabel("Require employee ID check during activation").check();
    await expect(csvActivationCard).toContainText("1 of 2 selected member(s) have no employee ID");
    await expect(csvActivationCard.getByLabel("Send activation emails automatically (when mail is configured)")).toBeDisabled();

    // 3. Navigate away to Users WITHOUT generating codes on CSV page: Users shows Pending activation banner, badges, search, single-user issue/revoke, and batch issue.
    await page.getByRole("link", { name: "Directory › Users" }).click();
    const pendingBanner = page.getByRole("region", { name: "Accounts pending activation" });
    await expect(pendingBanner).toContainText("2 members haven't activated their accounts yet");

    const usersTable = page.getByRole("table", { name: "Users" });
    const fionaRow = usersTable.getByRole("row", { name: /Fiona Wu/ });
    const georgeRow = usersTable.getByRole("row", { name: /George Li/ });
    await expect(fionaRow).toContainText("Pending activation");
    await expect(fionaRow).toContainText("No code issued");
    await expect(georgeRow).toContainText("Pending activation");

    // Search narrows cleanly by employee ID and name.
    const searchInput = page.getByLabel("Filter users by name or email");
    await searchInput.fill("EMP-77");
    await expect(fionaRow).toBeVisible();
    await expect(georgeRow).toHaveCount(0);
    await searchInput.fill("");
    await expect(georgeRow).toBeVisible();

    // Issue, revoke, and reissue Fiona's activation code directly from Users.
    await fionaRow.getByRole("button", { name: "Activation code" }).click();
    let fionaDialog = page.getByRole("dialog", { name: "Activation code for Fiona Wu" });
    await expect(fionaDialog.getByLabel("Require employee ID check during activation")).toBeEnabled();
    await fionaDialog.getByLabel("Activation link & code validity").selectOption("24");
    await fionaDialog.getByRole("button", { name: "Generate activation code" }).click();
    const revokedLink = await fionaDialog.getByLabel("Activation link", { exact: true }).inputValue();
    expect(revokedLink).toContain("#/activate/");
    await expect(fionaDialog.getByRole("button", { name: "Copy message" })).toBeVisible();
    await fionaDialog.getByRole("button", { name: "Done" }).click();
    await expect(fionaRow).toContainText("Code expires");

    await fionaRow.getByRole("button", { name: "Activation code" }).click();
    fionaDialog = page.getByRole("dialog", { name: "Activation code for Fiona Wu" });
    await expect(fionaDialog).toContainText("1 pending activation code");
    await fionaDialog.getByRole("button", { name: "Revoke" }).click();
    await expect(fionaDialog).not.toContainText("1 pending activation code");
    await fionaDialog.getByRole("button", { name: "Generate activation code" }).click();
    const fionaFreshLink = await fionaDialog.getByLabel("Activation link", { exact: true }).inputValue();
    await fionaDialog.getByRole("button", { name: "Done" }).click();

    // Fiona's revoked link fails; her fresh link activates cleanly.
    const fionaCtx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const fionaPage = await fionaCtx.newPage();
    try {
      await fionaPage.goto(revokedLink, { waitUntil: "domcontentloaded" });
      await expect(fionaPage.getByRole("alert")).toBeVisible();

      await fionaPage.goto(fionaFreshLink, { waitUntil: "domcontentloaded" });
      await expect(fionaPage.getByRole("heading", { name: "Activate Analytical Engines account" })).toBeVisible({ timeout: 20_000 });
      const usePwd = fionaPage.getByRole("button", { name: "Use a password instead" });
      if (await usePwd.isVisible()) await usePwd.click();
      await fionaPage.getByLabel("Create a password").fill(MEMBER_PASSWORD);
      await fionaPage.getByLabel("Confirm", { exact: true }).fill(MEMBER_PASSWORD);
      await fionaPage.getByRole("button", { name: "Activate account" }).click();
      await expect(fionaPage).toHaveURL(`${server.origin}/#/onboarding`, { timeout: 20_000 });
    } finally {
      await fionaCtx.close();
    }

    // Reload Users: Fiona is now Active with Recovery link; George remains pending and can be batch-issued from the banner.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(pendingBanner).toContainText("1 member hasn't activated their account yet");
    await expect(fionaRow).toContainText("Active");
    await fionaRow.getByRole("button", { name: /More actions for/ }).click();
    await expect(page.getByRole("menuitem", { name: "Recovery link" })).toBeVisible();
    await page.keyboard.press("Escape");

    await pendingBanner.getByRole("button", { name: "Issue activation codes" }).click();
    const batchDialog = page.getByRole("dialog", { name: "Issue activation codes" });
    await expect(batchDialog.getByLabel("Require employee ID check during activation")).toBeDisabled();
    await batchDialog.getByRole("button", { name: "Generate for 1 member(s)" }).click();
    await expect(batchDialog.getByRole("button", { name: "Download one-time distribution CSV" })).toBeVisible();
    await batchDialog.getByRole("button", { name: "Done" }).click();

    // 4. Mobile 390x844 viewport check: zero horizontal overflow on Users & Bulk CSV import.
    await page.setViewportSize({ width: 390, height: 844 });
    for (const route of ["#/admin/p/organization.users", "#/admin/p/organization.csvImport"]) {
      await page.goto(`${server.origin}/${route}`, { waitUntil: "domcontentloaded" });
      await expect(page.locator(".ad-main h1")).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow).toBeLessThanOrEqual(2);
    }
  } finally {
    await server.stop();
  }
});
