import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { startTestPostgres, type TestPostgres } from "../platform/database/src/testing/postgres.ts";
import { startS3StandIn, STAND_IN_KEY } from "./support/s3-server.mjs";
import { cell, downloadSnapshot, firstSheet, saved, SERVER } from "./support/workspace";

/*
 * Shared storage (N1; connectors/storage): the same Drive and the same editors on the data directory, which the
 * tests' workspace server uses, and on an S3-compatible object store, the stand-in of tests/support, which a second
 * workspace server started here uses and which serves the built page itself. On each, a person uploads a file, reads
 * it, opens it with Sheets, which converts it through the Univer SDK's File Service, edits it and finds the edit
 * after a reload, and downloads the upload as it arrived.
 */

const freePort = () => new Promise<number>((resolve, reject) => {
  const probe = createServer().once("error", reject).listen(0, "127.0.0.1", () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => resolve(port));
  });
});

type StandIn = { url: string; objects(bucket: string): Record<string, number>; close(): Promise<void> };
const A1 = { x: 76, y: 35 };
const csv = "Item,Quantity\nPens,82\nCards,42\n";

async function sameOnEveryStore(page: Page, request: APIRequestContext, origin: string, server: string) {
  expect((await request.post(`${server}/workspace-api/testing/reset`)).status()).toBe(204);
  await page.goto(`${origin}/#/files`);
  await page.getByLabel("File upload").setInputFiles({ name: "stock.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
  await cell(page, "stock.csv").dblclick();
  await expect(page.locator(".dv-paper pre")).toContainText("Pens,82");
  // Editing an uploaded file asks to create a collaborative copy on the server; the editor works on it through collaboration.
  await page.getByTestId("drive-preview-edit-btn").click();
  await page.getByRole("button", { name: "Create copy & edit" }).click();
  await expect(page.getByLabel("File name")).toHaveValue("stock");
  await saved(page, 30_000);
  expect(firstSheet(await downloadSnapshot(page))[2][0].v).toBe("Cards");
  await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: A1 });
  await page.keyboard.type("Checked");
  await page.keyboard.press("Enter");
  await expect.poll(async () => firstSheet(await downloadSnapshot(page))[0]?.[0]?.v, { timeout: 20_000 }).toBe("Checked");
  await page.reload();
  await saved(page, 30_000);
  expect(firstSheet(await downloadSnapshot(page))[0][0].v).toBe("Checked");
  // The upload stays as it arrived.
  const files = await (await request.get(`${server}/workspace-api/files`)).json() as { id: string; name: string }[];
  const upload = files.find((file) => file.name === "stock.csv")!;
  expect(await (await request.get(`${server}/workspace-api/files/${upload.id}/content`)).text()).toBe(csv);
}

test("uploads, conversions and editing the same on both stores: the data directory", async ({ page, request }) => {
  test.setTimeout(120_000);
  await sameOnEveryStore(page, request, "", SERVER);
});

test("a preview opened during an upload displays the content when it arrives", async ({ page, request }) => {
  await request.post(`${SERVER}/workspace-api/testing/reset`);
  let resume!: () => void;
  const uploading = new Promise<void>((resolve) => { resume = resolve; });
  await page.route("**/workspace-api/files/*/bytes", async (route) => { await uploading; await route.continue(); });
  try {
    await page.goto("/#/files");
    await page.getByLabel("File upload").setInputFiles({ name: "delayed.csv", mimeType: "text/csv", buffer: Buffer.from(csv) });
    await cell(page, "delayed.csv").dblclick();
    await expect(page.getByRole("progressbar", { name: "Waiting for file contents…" })).toBeVisible();
    await expect(page.getByTestId("drive-preview-edit-btn")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
  } finally { resume(); }
  await expect(page.locator(".dv-paper pre")).toHaveText(csv.trim(), { timeout: 20_000 });
  await expect(page.getByTestId("drive-preview-edit-btn")).toBeEnabled();
  await expect(page.getByRole("button", { name: "Download", exact: true })).toBeEnabled();
});

test("an unavailable upload shows an error and cannot be converted", async ({ page, request }) => {
  const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "upload", name: "private.csv", parentId: null, mediaType: "text/csv" } });
  expect(made.status()).toBe(201);
  const { id } = await made.json();
  const bytes = await request.put(`${SERVER}/workspace-api/files/${id}/bytes`, { data: Buffer.from(csv), headers: { "content-type": "application/octet-stream" } });
  expect(bytes.status()).toBe(200);
  const content = `**/workspace-api/files/${id}/content`;
  for (const status of [404, 403, 503]) {
    await page.route(content, (route) => route.fulfill({ status }));
    await page.goto(`/#/file/${id}`);
    await page.reload();
    await expect(page.getByRole("alert")).toContainText(status === 404 ? "The uploaded file is unavailable." : String(status));
    await expect(page.getByRole("progressbar", { name: "Waiting for file contents…" })).toHaveCount(0);
    await expect(page.getByTestId("drive-preview-edit-btn")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Download", exact: true })).toBeDisabled();
    await page.unroute(content);
  }
});

test.describe("object storage", () => {
  let standIn: StandIn;
  let child: ChildProcess | undefined;
  let origin: string;
  let data: string;
  let database: TestPostgres | undefined;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    standIn = await startS3StandIn() as StandIn;
    const port = await freePort();
    data = mkdtempSync(join(tmpdir(), "workspace-browser-s3-"));
    // The main test server may already be using PostgreSQL. Give this deployment its own database and SDK layout.
    const dbEnv: Record<string, string> = {};
    if (process.env.WORKSPACE_DATABASE === "postgres") {
      database = await startTestPostgres(process.env.WORKSPACE_DATABASE_URL);
      dbEnv.WORKSPACE_DATABASE_URL = await database.database();
    }
    child = spawn(process.execPath, ["--env-file-if-exists=.env.local", "--experimental-strip-types", "--no-warnings", "apps/api/src/main.ts"], {
      stdio: ["ignore", "ignore", "inherit"],
      env: {
        ...process.env, ...dbEnv, PORT: String(port), WORKSPACE_DATA: data, WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "200", WORKSPACE_WEB_ROOT: "dist",
        WORKSPACE_EXCHANGE_UNIT_RUNTIME: "in-process",
        WORKSPACE_STORAGE: "s3", WORKSPACE_S3_ENDPOINT: standIn.url, WORKSPACE_S3_BUCKET: "workspace", WORKSPACE_S3_PREFIX: "e2e",
        WORKSPACE_S3_ACCESS_KEY_ID: STAND_IN_KEY.accessKeyId, WORKSPACE_S3_SECRET_ACCESS_KEY: STAND_IN_KEY.secretAccessKey,
      },
    });
    origin = `http://127.0.0.1:${port}`;
    await expect.poll(async () => (await fetch(`${origin}/workspace-api/server`).catch(() => undefined))?.status, { timeout: 90_000 }).toBe(200);
  });
  test.afterAll(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child!.once("exit", () => resolve()));
      child.kill();
      await exited;
    }
    await standIn?.close();
    await database?.stop();
    if (data) rmSync(data, { recursive: true, force: true });
  });

  test("uploads, conversions and editing the same on both stores: an object store (AT-14)", async ({ page, request }) => {
    test.setTimeout(120_000);
    await sameOnEveryStore(page, request, origin, origin);
    // The upload's bytes, the copy the editor file held until it was converted, and the SDK's own files are objects.
    const keys = Object.keys(standIn.objects("workspace"));
    expect(keys.filter((key) => key.startsWith("e2e/blobs/")).length).toBeGreaterThan(0);
    expect(keys.filter((key) => key.startsWith("e2e/univer/files/")).length).toBeGreaterThan(0);
    // None of it is in the data directory, which keeps the databases.
    const kept = (folder: string) => { try { return readdirSync(`${data}/${folder}`).filter((name) => !name.startsWith(".")); } catch { return []; } };
    expect([...kept("blobs"), ...kept("files")]).toEqual([]);
  });
});
