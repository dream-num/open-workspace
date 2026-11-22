import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, expect } from "@playwright/test";
import { startTestPostgres, type TestPostgres } from "../platform/database/src/testing/postgres.ts";
import { cell } from "./support/workspace";

test("a deployed company extension brands Drive and runs its eligible file action (AT-11/26)", async ({ page, request }) => {
  test.setTimeout(90_000);
  const data = await mkdtemp(join(tmpdir(), "workspace-extension-browser-"));
  let server: ChildProcess | undefined;
  let database: TestPostgres | undefined;
  try {
    execFileSync(process.execPath, ["--experimental-strip-types", "scripts/extensions.ts", "install", "--data", data, "apps/sdk/example/northstar.json"]);
    const probe = createServer();
    const port = await new Promise<number>((resolve, reject) => probe.once("error", reject).listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    }));
    const origin = "http://127.0.0.1:" + port;
    const env = { ...process.env, PORT: String(port), WORKSPACE_DATA: data, WORKSPACE_STORAGE: "local", WORKSPACE_WEB_ROOT: "dist",
      WORKSPACE_MODULES: "organization,authorization,files,localization,northstar", WORKSPACE_TESTING: "1", WORKSPACE_AUTH: "local", WORKSPACE_WORKER: "off" };
    if (process.env.WORKSPACE_DATABASE === "postgres") {
      database = await startTestPostgres(process.env.WORKSPACE_DATABASE_URL);
      Object.assign(env, { WORKSPACE_DATABASE_URL: await database.database() });
    }
    server = spawn(process.execPath, ["--experimental-strip-types", "apps/api/src/main.ts"], { env, stdio: ["ignore", "ignore", "inherit"] });
    await expect.poll(async () => (await fetch(origin + "/workspace-api/server").catch(() => undefined))?.status, { timeout: 45_000 }).toBe(200);
    for (const [kind, name] of [["doc", "Board agenda"], ["folder", "Archive"]]) {
      expect((await request.post(origin + "/workspace-api/files", { data: { kind, name, parentId: null } })).status()).toBe(201);
    }
    await page.goto(origin + "/#/files");
    await expect(page.locator(".dr-logo")).toHaveText("Northstar");
    await expect(page.getByRole("link", { name: "Review files" })).toHaveAttribute("href", "#/files");
    await cell(page, "Archive").click({ button: "right" });
    await expect(page.getByRole("menu")).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Create review copy" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await cell(page, "Board agenda").click({ button: "right" });
    await page.getByRole("menuitem", { name: "Create review copy" }).click();
    await expect(cell(page, "Review — Board agenda")).toBeVisible();

    const capability = origin + "/workspace-api/capabilities/localization.preferences.";
    const settings = await (await request.post(capability + "get", { data: {} })).json();
    const updated = await request.post(capability + "update", { data: { changes: { uiLocale: { value: "zh-CN", expectedVersion: settings.preferences.uiLocale.version } } } });
    expect(updated.ok()).toBeTruthy();
    await page.reload();
    await expect(page.locator(".dr-logo")).toHaveText("北辰");
    await expect(page.getByRole("link", { name: "审阅文件" })).toBeVisible();
    await cell(page, "Board agenda").click({ button: "right" });
    await page.getByRole("menuitem", { name: "创建审阅副本" }).click();
    await expect(cell(page, "审阅 — Board agenda")).toBeVisible();
  } finally {
    if (server && server.exitCode === null && server.signalCode === null) {
      const closed = new Promise<void>(resolve => server!.once("exit", () => resolve()));
      server.kill();
      await closed;
    }
    await database?.stop();
    await rm(data, { recursive: true, force: true });
  }
});
