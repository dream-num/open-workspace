import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { request, type RequestListener } from "node:http";
import { createServer as httpsServer } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { startTestPostgres } from "../platform/database/src/testing/postgres.ts";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

/*
 * The set-up pages (FR1; docs/requirements-first-run.md, SUT-01 to SUT-04, SUT-06 and SUT-12 as a person sees them):
 * a server of the test's own, with accounts of the workspace's own and nobody named, prints its link; the pages show
 * the steps of what it loaded. At 1440x900 and at 390x844, with motion and with reduced motion. The model is the
 * stand-in of tests/support; its key is no real key. The server sides are apps/api/src/setup.test.ts.
 */

const CORE = "admin,organization,authorization,region,localization";
const WITH_AI = `${CORE},files,drive,office,exchange,covers,features,models,copilot,mail`;
const PASSWORD = "copper lantern orchard river";

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("A TCP port is required.");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return String(address.port);
}

/** A workspace server nobody set up yet, serving the built page, and the link it printed. */
async function freshServer(modules = WITH_AI, distribution = "dist") {
  const postgres = process.env.WORKSPACE_DATABASE === "postgres" ? await startTestPostgres(process.env.WORKSPACE_DATABASE_URL) : undefined;
  const data = await mkdtemp(join(tmpdir(), "workspace-setup-browser-"));
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const child: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "apps/api/src/main.ts"], {
    env: {
      ...process.env, PORT: port, HOST: "127.0.0.1", WORKSPACE_DATA: data, WORKSPACE_URL: origin, WORKSPACE_AUTH: "accounts", WORKSPACE_WEB_ROOT: distribution,
      WORKSPACE_MODULES: modules, WORKSPACE_WORKER: "off", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
      ...(postgres && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: await postgres.database() }),
    },
    stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  child.stdout!.on("data", (chunk) => { output = (output + chunk).slice(-16000); });
  const link = () => /Set up the workspace: (http:\/\/\S+)/u.exec(output)?.[1];
  await expect.poll(() => Boolean(link()), { timeout: 90_000 }).toBe(true);
  return {
    origin, link: link()!,
    async stop() {
      child.kill("SIGTERM");
      await once(child, "exit");
      await postgres?.stop();
      await rm(data, { recursive: true, force: true });
    },
  };
}

/** The administrator's page as a person fills it in, with a password. */
async function makeAdministrator(page: Page) {
  await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toBeVisible();
  await page.getByLabel("Your name").fill("Ada Lovelace");
  await page.getByLabel("Your email address").fill("ada@example.com");
  const instead = page.getByRole("button", { name: "Use a password instead" });
  if (await instead.isVisible()) await instead.click();
  await page.getByLabel("Create a password").fill(PASSWORD);
  await page.getByLabel("Confirm", { exact: true }).fill(PASSWORD);
  await page.getByLabel("Organization name").fill("Analytical Engines");
  await page.getByRole("button", { name: "Create account" }).click();
}

test("SUT-01, SUT-03, SUT-04, SUT-06: the link opens the steps of what was installed once, a model is kept once it answered, and what is left is in Admin", async ({ page, browser }) => {
  test.setTimeout(240_000);
  const stub = await startModelStub();
  const server = await freshServer();
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    // The link is out of the address at once (SET-051), and the steps of what was installed are shown.
    await expect(page).toHaveURL(`${server.origin}/#/setup`);
    const steps = page.getByRole("navigation", { name: "Steps of the set-up" });
    await expect(steps).toContainText("The administrator and the organization");
    await expect(steps).toContainText("A model that works");
    await expect(steps).toContainText("A model for speech");
    await expect(steps).toContainText("Features, the few that matter");
    await expect(page.getByText("Formats")).toBeVisible();
    await makeAdministrator(page);

    // A wrong key is not kept and says why; the right one brings the agent's first words, and only then the main model.
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible({ timeout: 30_000 });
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

    // Speech is left for later; the features are confirmed as proposed.
    await expect(page.getByRole("heading", { name: "A model for speech" })).toBeVisible();
    await page.getByRole("button", { name: "Later" }).click();
    await expect(page.getByRole("heading", { name: "Features, the few that matter" })).toBeVisible();
    await expect(page.getByRole("checkbox", { name: "Copilot", exact: true })).toBeChecked();
    await page.getByRole("button", { name: /^Turn on \d+ features$/ }).click();
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    await expect(page.getByText("Steps left for later: 1.")).toBeVisible();

    // Admin lists what is left, with what it keeps waiting, and opens the step again.
    await page.goto(`${server.origin}/#/admin`);
    const left = page.getByRole("region", { name: "Set up your workspace" });
    await expect(left).toContainText("A model for speech");
    await expect(left).toContainText("Left for later");
    await expect(left).toContainText("Voice input");
    await left.getByRole("link", { name: "Continue" }).click();
    await expect(page.getByRole("heading", { name: "A model for speech" })).toBeVisible();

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

test("SUT-02: with only Drive and Office the workspace opens after the administrator's page", async ({ page }) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,covers,features`);
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    const steps = page.getByRole("navigation", { name: "Steps of the set-up" });
    await expect(steps).toContainText("The administrator and the organization");
    await expect(steps).not.toContainText("A model that works");
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible({ timeout: 30_000 });
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await expect(page).toHaveURL(`${server.origin}/#/`);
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
    await rail.getByRole("button", { name: "A model for speech" }).click();
    await expect(step.getByRole("heading", { name: "A model for speech" })).toBeVisible();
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

test("NIT-04 real transport on the pre-change and integrated production pages", async ({ page }) => {
  test.setTimeout(120_000);
  const material = process.env.RUNNER_TEMP!;
  await mkdir("transport-captures", { recursive: true });
  for (const version of ["before", "after"]) {
    const server = await freshServer(CORE, "dist-" + version);
    const forward: RequestListener = (req, res) => {
      const upstream = request(new URL(req.url!, server.origin), { method: req.method, headers: { ...req.headers, host: new URL(server.origin).host } }, (result) => {
        res.writeHead(result.statusCode!, result.headers);
        result.pipe(res);
      });
      upstream.on("error", error => res.destroy(error));
      req.pipe(upstream);
    };
    const tls = httpsServer({ key: await readFile(join(material, "leaf.key")), cert: await readFile(join(material, "leaf.pem")) }, forward);
    try {
      tls.listen(0, "127.0.0.1");
      await once(tls, "listening");
      const address = tls.address();
      if (!address || typeof address === "string") throw new Error("Fixture must bind a port");
      const origins = [server.origin.replace("127.0.0.1", "first-run.test"), "https://first-run.test:" + address.port, server.origin];
      for (const origin of origins) {
        const response = await page.goto(origin + "/#/setup");
        expect(response?.status()).toBe(200);
        await expect(page.getByRole("navigation", { name: "Steps of the set-up" })).toBeVisible();
        const secure = origin !== origins[0];
        expect(await page.evaluate(() => isSecureContext)).toBe(secure);
        const notice = page.getByRole("note").filter({ hasText: "camera and microphone" });
        await expect(notice).toHaveCount(version === "after" && !secure ? 1 : 0);
        if (origin.startsWith("https:")) {
          expect((await response!.securityDetails())?.issuer).toBe("OWS transport fixture");
        }
        if (!secure) {
          for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
            await page.setViewportSize(viewport);
            await page.screenshot({ path: "transport-captures/" + version + "-" + viewport.width + ".png" });
          }
        }
      }
    } finally {
      tls.closeAllConnections();
      await new Promise<void>((resolve) => tls.close(() => resolve()));
      await server.stop();
    }
  }
});
