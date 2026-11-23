import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { routes } from "../platform/core/src/api.ts";
import { startTestPostgres } from "../platform/database/src/testing/postgres.ts";

test("CL-11: the console link opens the workspace for the first administrator, once", async ({ page }) => {
  test.setTimeout(150000);
  const postgres = process.env.WORKSPACE_DATABASE === "postgres" ? await startTestPostgres(process.env.WORKSPACE_DATABASE_URL) : undefined;
  const data = await mkdtemp(join(tmpdir(), "workspace-installed-browser-"));
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("A TCP port is required.");
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const port = String(address.port), origin = "http://127.0.0.1:" + port;
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "apps/api/src/main.ts"], {
    env: { ...process.env, PORT: port, HOST: "127.0.0.1", WORKSPACE_DATA: data, WORKSPACE_URL: origin,
      WORKSPACE_AUTH: "local", OPEN_WORKSPACE_LOCAL_INSTALLATION: "first", WORKSPACE_WEB_ROOT: "dist",
      WORKSPACE_MODULES: "organization,authorization,files,drive", WORKSPACE_WORKER: "off", ...(postgres && { WORKSPACE_DATABASE_URL: await postgres.database() }) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const ended = once(child, "exit");
  let output = "";
  child.stdout.on("data", chunk => { output = (output + chunk).slice(-16000); });
  const link = () => /Set up the first administrator: (http:\/\/[^\s]+)/u.exec(output)?.[1];
  try {
    await expect.poll(() => Boolean(link()), { timeout: 60000 }).toBe(true);
    const url = link()!;
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(origin + routes.installationSignIn);
    await page.getByRole("button", { name: "Sign in as the installation administrator" }).click();
    await expect(page).toHaveURL(new RegExp("^" + origin + "/(?:#.*)?$"));
    const visible = page.locator("#root");
    await expect(visible).not.toBeEmpty({ timeout: 60000 });
    const session = (await (await page.request.get(origin + routes.session)).json()).principal;
    expect(session.workspace.role).toBe("owner");
    expect(session.scopes).toContain("admin");
    await page.context().clearCookies();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.getByRole("button").click();
    await expect(page.getByRole("status")).toHaveText(/link could not be used/u);
    expect((await (await page.request.get(origin + routes.session)).json()).principal).toBeNull();
  } finally {
    child.kill("SIGTERM");
    const deadline = setTimeout(() => child.kill("SIGKILL"), 10000);
    try {
      // Windows terminates a child sent SIGTERM; POSIX runs the server's graceful shutdown handler.
      expect(await ended).toEqual(process.platform === "win32" ? [null, "SIGTERM"] : [0, null]);
    } finally {
      clearTimeout(deadline);
      await postgres?.stop();
      await rm(data, { recursive: true, force: true });
    }
  }
});
