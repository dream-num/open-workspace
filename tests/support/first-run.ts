import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { openBlobStores } from "../../connectors/storage/index.ts";
import { removeTestDirectory } from "../../platform/database/src/testing/directory.ts";
import { startTestPostgres } from "../../platform/database/src/testing/postgres.ts";
import { readConfig } from "../../platform/server-core/src/config.ts";
import type { BlobStores } from "../../platform/server-core/src/storage.ts";

export const CORE = "admin,organization,authorization,region,localization";
export const WITH_AI = `${CORE},files,drive,office,exchange,covers,features,models,copilot,mail`;
const PASSWORD = "copper lantern orchard river";

export async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("A TCP port is required.");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return String(address.port);
}

/** A fresh workspace serving the built page and its setup link, or its home in local mode. */
export async function freshServer(modules = WITH_AI, worker: "off" | "embedded" = "off", environment: Record<string, string> = {}) {
  const engine = environment.WORKSPACE_DATABASE ?? process.env.WORKSPACE_DATABASE;
  const postgres = engine === "postgres" ? await startTestPostgres(environment.WORKSPACE_DATABASE_URL ?? process.env.WORKSPACE_DATABASE_URL) : undefined;
  const data = await mkdtemp(join(tmpdir(), "workspace-setup-browser-"));
  const databaseUrl = await postgres?.database();
  const port = await freePort(), origin = `http://127.0.0.1:${port}`;
  const local = environment.WORKSPACE_AUTH === "local";
  const env = {
    ...process.env, ...environment, PORT: port, HOST: "127.0.0.1", WORKSPACE_DATA: data, WORKSPACE_URL: environment.WORKSPACE_URL ?? origin, WORKSPACE_AUTH: local ? "local" : "accounts", WORKSPACE_WEB_ROOT: "dist",
    WORKSPACE_MODULES: modules, WORKSPACE_WORKER: worker, WORKSPACE_WORKER_INTERVAL: environment.WORKSPACE_WORKER_INTERVAL ?? "50", WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
    ...(postgres && { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl }),
  };
  const child: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "apps/api/src/main.ts"], {
    env, stdio: ["ignore", "pipe", "inherit"],
  });
  let output = "";
  child.stdout!.on("data", (chunk) => { output = (output + chunk).slice(-16000); });
  const link = () => {
    if (local) return output.includes("Workspace server is running at ") ? origin : undefined;
    return /Set up the workspace: (https?:\/\/\S+)/u.exec(output)?.[1];
  };
  await expect.poll(() => Boolean(link()), { timeout: 90_000 }).toBe(true);
  let blobs: BlobStores | undefined;
  return {
    origin, link: link()!, data, databaseUrl,
    get blobs() {
      return blobs ??= openBlobStores(readConfig(env).storage, data).stores;
    },
    async stop() {
      child.kill("SIGTERM");
      await once(child, "exit");
      await blobs?.close();
      await postgres?.stop();
      removeTestDirectory(data);
    },
  };
}

/** The administrator's page as a person fills it in, with a password. */
export async function makeAdministrator(page: Page) {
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

/** Completes the optional Workspace starter pack (and multi-pack layout) steps with defaults when no model step precedes them. */
export async function skipStarterPack(page: Page) {
  await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Continue with Clean Slate" }).click();
  const layoutBtn = page.getByTestId("setup-interface-continue");
  const nextHeading = page.getByRole("heading", { name: /Your workspace is ready|Meet your Workspace Agent|A model that works/ });
  await expect(layoutBtn.or(nextHeading).first()).toBeVisible({ timeout: 30_000 });
  if (await layoutBtn.isVisible()) {
    await layoutBtn.click();
  }
}
