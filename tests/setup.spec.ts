import { expect, test } from "@playwright/test";
import { agentColors } from "../platform/core/src/agent-face.ts";
import { CORE, freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { menuItem, row, side } from "./support/workspace";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * The set-up pages (FR1; docs/requirements-first-run.md, SUT-01 to SUT-04, SUT-06 and SUT-12 as a person sees them):
 * a server of the test's own, with accounts of the workspace's own and nobody named, prints its link; the pages show
 * the steps of what it loaded. At 1440x900 and at 390x844, with motion and with reduced motion. The model is the
 * stand-in of tests/support; its key is no real key. The server sides are apps/api/src/setup.test.ts.
 */

test("SUT-01, SUT-03, SUT-04, SUT-05, SUT-06: the link opens the steps of what was installed once, a model is kept once it answered, and what is left is in Admin", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const stub = await startModelStub();
  const server = await freshServer(WITH_AI, "embedded");
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    // The link is out of the address at once (SET-051), and reloading before submitting still keeps setup open.
    await expect(page).toHaveURL(`${server.origin}/#/setup`);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(`${server.origin}/#/setup`);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toBeVisible();
    const steps = page.getByRole("navigation", { name: "Steps of the set-up" });
    await expect(steps).toContainText("The administrator and the organization");
    await expect(steps).toContainText("A model that works");
    await expect(steps).toContainText("Speech-to-text model");
    await expect(steps).toContainText("Features, the few that matter");
    await expect(steps).toContainText("Workspace starter pack");
    await expect(steps).toContainText("Choose your workspace layout");
    await expect(steps).toContainText("Meet your Workspace Agent");
    await expect(page.getByText("Formats")).toBeVisible();
    await makeAdministrator(page);

    // A wrong key is not kept and says why; the right one brings the agent's first words, and only then the main model.
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible({ timeout: 30_000 });
    expect(await page.evaluate(() => window.sessionStorage.getItem("ow:setup:pending-token"))).toBeNull();
    await page.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
    await page.getByLabel("Address of its API").fill(stub.url);
    await page.getByLabel("API key, if it needs one").fill("not-the-key");
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.getByRole("alert")).toContainText("refused the key");
    await expect(page.getByRole("heading", { name: "The main model" })).toHaveCount(0);
    await page.getByLabel("API key, if it needs one").fill(STUB_KEY);
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(page.locator(".setup-typed")).toHaveAttribute("aria-busy", "false", { timeout: 30_000 });
    await expect(page.locator(".setup-typed")).not.toBeEmpty();
    await expect(page.locator("main.setup")).toHaveClass(/setup-alive/);
    await expect(page.getByRole("heading", { name: "The main model" })).toBeVisible();
    await expect(page.getByLabel("API key, if it needs one")).toHaveCount(0);
    await page.getByRole("button", { name: "Confirm the main model" }).click();

    // Speech is left for later; features are confirmed as proposed; starter pack stays Clean Slate; then the agent.
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();
    await page.getByRole("button", { name: "Later" }).click();
    await expect(page.getByRole("heading", { name: "Features, the few that matter" })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Copilot", exact: true })).toBeChecked();
    await page.getByRole("button", { name: /^Turn on \d+ features$/ }).click();
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible();
    await page.getByRole("button", { name: "Continue with Clean Slate" }).click();

    // Multi-pack deployment offers interactive layout selection before the personal agent step.
    await expect(page.getByRole("heading", { name: "Choose your workspace layout" })).toBeVisible();
    await expect(page.getByTestId("setup-interface-pack-google")).toBeVisible();
    await expect(page.getByTestId("setup-interface-pack-slack")).toBeVisible();
    await page.getByTestId("setup-interface-continue").click();

    await expect(page.getByRole("heading", { name: "Meet your Workspace Agent" })).toBeVisible();
    const face = page.getByRole("img", { name: /Ada.*agent/ });
    await expect(face).toBeVisible();
    await expect(face).toHaveAttribute("data-state", "idle");
    const bounds = await face.boundingBox();
    expect(bounds?.width).toBe(112);
    expect(bounds?.height).toBe(112);
    await expect(page.getByLabel("Persona", { exact: true })).toBeVisible();
    await test.info().attach("first-run-agent-wide", { body: await page.locator(".setup-frame").screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(face).toHaveAttribute("data-still", "true");
    expect(await steps.getByRole("listitem").evaluateAll((items) => items.every((item) => item.scrollWidth <= item.clientWidth))).toBe(true);
    expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(390);
    await test.info().attach("first-run-agent-phone", { body: await page.locator(".setup-frame").screenshot(), contentType: "image/png" });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await page.setViewportSize({ width: 1440, height: 900 });
    const readAgent = async () => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/copilot.agent.get", { data: {} });
      expect(response.ok()).toBe(true);
      return response.json() as Promise<{ face: { shape: string; color: string; eyes: string }; firstFace: { shape: string }; version: number }>;
    };
    const initial = await readAgent();
    const different = initial.face.shape === "ghost" ? "star" : "ghost";
    await page.getByText("More appearance", { exact: true }).click();
    const shape = page.getByRole("combobox", { name: "Shape" });
    await shape.selectOption(different);
    await expect(face).toHaveAttribute("data-shape", different);
    expect((await readAgent()).version).toBe(initial.version);
    await page.getByRole("button", { name: "Skip changes" }).click();
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    expect((await readAgent()).face).toEqual(initial.face);

    await steps.getByRole("button", { name: "Meet your Workspace Agent" }).click();
    await page.getByText("More appearance", { exact: true }).click();
    await page.getByRole("radio", { name: "Light eyes" }).click();
    await page.getByRole("button", { name: "Shuffle", exact: true }).click();
    await expect(page.getByRole("radio", { name: "Dark eyes" })).toHaveAttribute("aria-checked", "true");
    await page.getByRole("button", { name: "Reset", exact: true }).click();
    await expect(face).toHaveAttribute("data-shape", initial.firstFace.shape);
    await shape.selectOption(different);
    // Another caller changes the same identity while the preview is open. Its version survives the stale save.
    const renamed = await page.request.post(server.origin + "/workspace-api/capabilities/copilot.agent.update", { data: { name: "Juniper Grove", expectedVersion: initial.version } });
    expect(renamed.ok()).toBe(true);
    await page.getByRole("button", { name: "Keep this identity and continue" }).click();
    await expect(page.getByRole("alert")).toContainText("changed since it was read");
    await expect(page.getByLabel("Name", { exact: true })).toHaveValue("Juniper Grove");
    await expect(face).toHaveAttribute("data-shape", initial.face.shape);
    await shape.selectOption(different);
    const red = page.getByRole("radiogroup", { name: "Color", exact: true }).getByRole("radio", { name: "Red", exact: true });
    const redColor = agentColors.find((entry) => entry.name === "red")!.value;
    await red.click();
    const eyes = page.getByRole("radio", { name: "Light eyes" });
    await eyes.click();
    await expect(red).toHaveAttribute("aria-checked", "true");
    await expect(eyes).toHaveAttribute("aria-checked", "true");
    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(face.locator("svg")).toBeVisible();
    expect(await face.locator("svg").innerHTML()).toContain(redColor);
    expect((await face.locator("svg").innerHTML()).toLowerCase()).toContain("#ffffff");
    await expect(page.locator('input[type="file"]')).toHaveCount(0);
    await page.getByRole("button", { name: "Keep this identity and continue" }).click();
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    expect((await readAgent()).face).toEqual({ shape: different, color: redColor, eyes: "#ffffff" });
    await expect(page.getByText("Steps left for later: 1.")).toBeVisible();

    // Admin lists what is left, with what it keeps waiting, and opens the step again.
    await page.goto(`${server.origin}/#/admin`);
    const left = page.getByRole("region", { name: "Set up your workspace" });
    await expect(left).toContainText("Speech-to-text model");
    await expect(left).toContainText("Left for later");
    await expect(left).toContainText("Voice input");
    await left.getByRole("link", { name: "Continue" }).click();
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();

    // A second use of the link: nobody new gets in by it.
    const other = await browser.newContext();
    const second = await other.newPage();
    await second.goto(server.link, { waitUntil: "domcontentloaded" });
    await expect(second.getByRole("heading", { name: "Sign in to go on with the set-up" })).toBeVisible();
    await other.close();
  } finally {
    await server.stop();
    await stub.close();
  }
});

test("SUT-06: a worker that is off explains why the connected model cannot run features", async ({ page }) => {
  test.setTimeout(120_000);
  const stub = await startModelStub();
  const server = await freshServer(WITH_AI, "off");
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await page.getByLabel("Provider").selectOption({ label: "OpenAI-compatible server" });
    await page.getByLabel("Address of its API").fill(stub.url);
    await page.getByLabel("API key, if it needs one").fill(STUB_KEY);
    await page.getByRole("button", { name: "Connect", exact: true }).click();
    await page.getByRole("button", { name: "Confirm the main model" }).click();
    await expect(page.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();
    await page.getByRole("button", { name: "Later" }).click();
    await expect(page.getByRole("status").filter({ hasText: /Enable the worker/ })).toBeVisible();
    await expect(page.getByRole("button", { name: "Recommended", exact: true })).toHaveCount(0);
    await page.locator(".setup-fold").filter({ hasText: "Copilot" }).locator("summary").click();
    await expect(page.getByRole("checkbox", { name: "Copilot", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Later" }).click();
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible();
  } finally {
    await server.stop();
    await stub.close();
  }
});

test("SUT-02: with only Drive and Office the workspace opens after the administrator's page", async ({ page }) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,covers,features`);
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    const steps = page.getByRole("navigation", { name: "Steps of the set-up" });
    await expect(steps).toContainText("The administrator and the organization");
    await expect(steps).not.toContainText("A model that works");
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Continue with Clean Slate" }).click();
    await expect(page.getByRole("heading", { name: "Choose your workspace layout" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("setup-interface-pack-google")).toBeVisible();
    await expect(page.getByTestId("setup-interface-pack-slack")).toBeVisible();
    await page.getByTestId("setup-interface-continue").click();
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await expect(page).toHaveURL(`${server.origin}/#/`);
  } finally {
    await server.stop();
  }
});

test("SUT-10: the first administrator creates the two samples without a model and opens both native editors", async ({ page }, testInfo) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,covers,features`, "embedded");
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Continue with Clean Slate" }).click();
    await expect(page.getByRole("heading", { name: "Choose your workspace layout" })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByTestId("setup-interface-pack-google")).toBeVisible();
    await expect(page.getByTestId("setup-interface-pack-slack")).toBeVisible();
    await page.getByTestId("setup-interface-continue").click();
    const samples = page.getByRole("region", { name: "Samples in My Drive" });
    const create = samples.getByRole("button", { name: "Create sample files" });
    await expect(create).toBeVisible();
    await testInfo.attach("first-day-before", { body: await page.screenshot(), contentType: "image/png" });
    await create.click();
    const guide = samples.getByRole("link", { name: "Getting-started document" });
    const checklist = samples.getByRole("link", { name: "Setup checklist sheet" });
    await expect(guide).toBeVisible({ timeout: 30_000 });
    const first = await guide.getAttribute("href"), second = await checklist.getAttribute("href");
    expect(first).not.toEqual(second);
    await testInfo.attach("first-day-samples", { body: await page.screenshot(), contentType: "image/png" });
    const screen = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(checklist).toBeInViewport();
    expect(await samples.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await testInfo.attach("first-day-phone", { body: await page.screenshot(), contentType: "image/png" });
    if (screen) await page.setViewportSize(screen);
    await guide.click();
    await expect(page).toHaveTitle(/Getting started \(sample\)/);
    await expect(page.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await page.goBack();
    await expect(checklist).toHaveAttribute("href", second!);
    await checklist.click();
    await expect(page).toHaveTitle(/Setup checklist \(sample\)/);
    await expect(page.locator("canvas:visible").first()).toBeVisible({ timeout: 60_000 });
    await page.goBack();
    const setup = page.url();
    await page.goto(`${server.origin}/#/files`);
    await side(page, "My files").click();
    await page.getByRole("radio", { name: "List layout" }).click();
    const original = row(page, "Getting started (sample)");
    await expect(original).toHaveAccessibleDescription("Sample");
    await original.hover();
    await original.getByRole("button", { name: "Rename", exact: true }).click();
    await page.getByLabel("Name", { exact: true }).fill("My onboarding notes");
    await page.getByRole("button", { name: "OK", exact: true }).click();
    const renamed = row(page, "My onboarding notes");
    await expect(renamed.getByText("Sample", { exact: true })).toBeVisible();
    await renamed.click({ button: "right" });
    await menuItem(page, "Make a copy").click();
    await expect(row(page, "Copy of My onboarding notes")).toBeVisible();
    await expect(row(page, "Copy of My onboarding notes").getByText("Sample", { exact: true })).toHaveCount(0);
    await testInfo.attach("drive-original-and-copy", { body: await page.screenshot(), contentType: "image/png" });
    await page.getByRole("radio", { name: "Grid layout" }).click();
    const card = page.getByRole("gridcell", { name: "My onboarding notes", exact: true });
    await expect(card.getByText("Sample", { exact: true })).toBeVisible();
    await page.goto(setup);
    const remove = samples.getByRole("button", { name: "Move samples to Trash" });
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(remove).toBeInViewport();
    await testInfo.attach("withdrawal-button-measurement", { body: JSON.stringify(await remove.boundingBox()), contentType: "application/json" });
    await testInfo.attach("first-day-before-withdrawal", { body: await page.screenshot(), contentType: "image/png" });
    await remove.focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "Samples removed from setup" })).toBeVisible();
    await expect(samples).toHaveCount(0);
    await testInfo.attach("first-day-after-withdrawal", { body: await page.screenshot(), contentType: "image/png" });
    const loaded = page.waitForResponse(response => response.url().endsWith("/drive.samples.get") && response.ok());
    await page.reload();
    await loaded;
    await expect(samples).toHaveCount(0);
    if (screen) await page.setViewportSize(screen);
    await page.goto(`${server.origin}/#/files`);
    await side(page, "Trash").click();
    await page.getByRole("radio", { name: "List layout" }).click();
    await expect(row(page, "Setup checklist (sample)")).toBeVisible();
    await row(page, "My onboarding notes").click();
    await page.getByRole("toolbar").getByRole("button", { name: "Restore" }).click();
    await side(page, "My files").click();
    await expect(row(page, "My onboarding notes")).toBeVisible();
    await expect(row(page, "My onboarding notes").getByText("Sample", { exact: true })).toHaveCount(0);
  } finally {
    await server.stop();
  }
});

test("SET-023: a Drive-only server finishes setup without querying Office samples", async ({ page }) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive`);
  const calls: string[] = [];
  page.on("request", request => { if (request.url().includes("/drive.samples.")) calls.push(request.url()); });
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Continue with Clean Slate" }).click();
    await expect(page.getByRole("heading", { name: "Choose your workspace layout" })).toBeVisible({ timeout: 30_000 });
    const listed = page.waitForResponse(response => response.url().endsWith("/workspace.module.list") && response.ok());
    await page.getByTestId("setup-interface-continue").click();
    await listed;
    await expect(page.getByRole("region", { name: "Samples in My Drive" })).toHaveCount(0);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await expect(page).toHaveURL(`${server.origin}/#/`);
    expect(calls).toEqual([]);
  } finally {
    await server.stop();
  }
});

test("SUT-12: with reduced motion every step is still and complete; without it, steps turn into one another", async ({ page }) => {
  test.setTimeout(180_000);
  const server = await freshServer();
  try {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toBeVisible();
    await makeAdministrator(page);
    const rail = page.getByRole("navigation", { name: "Steps of the set-up" });
    const step = page.locator(".setup-page");
    await rail.getByRole("button", { name: "Speech-to-text model" }).click();
    await expect(step.getByRole("heading", { name: "Speech-to-text model" })).toBeVisible();
    expect(await step.evaluate((element) => element.getAnimations().length)).toBe(0);

    await page.emulateMedia({ reducedMotion: "no-preference" });
    await rail.getByRole("button", { name: "A model that works" }).click();
    await expect(step.getByRole("heading", { name: "A model that works" })).toBeVisible();
    await expect(step).toHaveCSS("animation-name", "setup-turn");
    await expect(step).toHaveCSS("animation-duration", "0.24s");
    await step.evaluate(async (element) => {
      await Promise.all(element.getAnimations().map((animation) => animation.finished));
    });
    await expect(step).toHaveCSS("opacity", "1");
    await expect(step).toHaveCSS("transform", /^(?:none|matrix\(1, 0, 0, 1, 0, 0\))$/);
  } finally {
    await server.stop();
  }
});

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 } });
  test("the administrator's page fits the width, with the steps above it", async ({ page }) => {
    test.setTimeout(180_000);
    const server = await freshServer();
    try {
      await page.goto(server.link, { waitUntil: "domcontentloaded" });
      await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toBeVisible();
      expect(await page.evaluate(() => document.scrollingElement!.scrollWidth)).toBeLessThanOrEqual(390);
      const rail = await page.getByRole("navigation", { name: "Steps of the set-up" }).boundingBox();
      const heading = await page.getByRole("heading", { name: "The administrator and the organization" }).boundingBox();
      expect(rail!.y).toBeLessThan(heading!.y);
    } finally {
      await server.stop();
    }
  });
});

test("NIT-04: first run explains unavailable capture on LAN HTTP, and asks for no device", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await freshServer(CORE);
  try {
    // Serve the same production page at two test origins. Chromium evaluates the security of each origin.
    await page.route(/^https?:\/\/first-run\.test\//, async (route) => {
      const url = new URL(route.request().url());
      const response = await route.fetch({ url: server.origin + url.pathname + url.search });
      await route.fulfill({ response });
    });
    await page.addInitScript(() => {
      if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = async () => {
        document.documentElement.dataset.captureRequested = "true";
        throw new Error("Setup must not request a camera or microphone.");
      };
    });
    for (const origin of ["http://first-run.test", "https://first-run.test", server.origin]) {
      await page.goto(origin + "/#/setup");
      await expect(page.getByRole("navigation", { name: "Steps of the set-up" })).toBeVisible();
      const secure = origin !== "http://first-run.test";
      expect(await page.evaluate(() => window.isSecureContext)).toBe(secure);
      const notice = page.getByRole("note").filter({ hasText: "camera and microphone" });
      if (secure) await expect(notice).toHaveCount(0);
      else await expect(notice).toContainText("trusted HTTPS");
      await expect(page.locator("html")).not.toHaveAttribute("data-capture-requested", "true");
    }
  } finally {
    await server.stop();
  }
});
