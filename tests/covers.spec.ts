import { expect, test } from "@playwright/test";
import { cell, saved, madeSheet, openProduct, startEmpty } from "./support/workspace";

// The covers the server draws of files.
test.beforeEach(startEmpty);

test("draws a file's cover on the server once the file is left, not when it is opened", async ({ page, request }) => {
  const status = await request.get("/workspace-api/server").then((response) => response.json());
  const ready = status.modules.covers?.ready;
  if (process.env.WORKSPACE_TEST_EXPECT_COVERS === "ready") expect(ready).toBe(true);
  const drawn: string[] = [];
  page.on("request", (sent) => {
    const pathname = new URL(sent.url()).pathname;
    if (pathname.includes("/workspace-api/cover/") || /^\/workspace-api\/files\/[^/]+\/cover$/.test(pathname)) {
      drawn.push(pathname);
    }
  });

  await openProduct(page, "Sheets");
  await page.getByRole("button", { name: /^Budget tracker/ }).click();
  await saved(page);
  const name = page.getByLabel("File name");
  await name.fill("Cover check");
  await name.press("Enter");
  // The tab title follows the catalog, so it changes once the new name is stored.
  await expect(page).toHaveTitle(/Cover check/);
  await saved(page);
  expect(drawn).toEqual([]);

  // Leaving the editor asks for the cover; Drive shows it in place of the drawn miniature when it arrives.
  await page.goto("/");
  const cover = cell(page, "Cover check").locator("img.file-cover");
  if (!ready) {
    await expect(cell(page, "Cover check").locator(".file-cover-icon")).toBeVisible();
    await expect(cover).toHaveCount(0);
    expect(drawn).toEqual([]);
    return;
  }
  // The first cover also starts the server's browser, which takes a few seconds; a busy server is asked once more.
  await expect(cover).toBeVisible({ timeout: 60_000 });
  expect(drawn.length).toBeGreaterThan(0);
  expect(drawn.every((path) => /^\/workspace-api\/files\/[^/]+\/cover$/.test(path))).toBe(true);
  const requests = drawn.length;
  // The stored cover is the top-left block of the sheet at the crisp 960px HiDPI width covers are kept at.
  expect(await cover.evaluate((image: HTMLImageElement) => image.decode().then(() => image.naturalWidth))).toBe(960);

  // A cover belongs to the saved content: opening the file again and leaving it unchanged draws nothing.
  await cell(page, "Cover check").dblclick();
  await saved(page);
  await page.goto("/");
  await expect(cover).toBeVisible();
  await page.waitForTimeout(2500);
  expect(drawn).toHaveLength(requests);
});

test("a visible Drive card acquires its cover when the provider returns after two failed health checks", async ({ page, request }) => {
  await madeSheet(request);
  let ready = false;
  let probes = 0;
  await page.route("**/workspace-api/server", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    probes++;
    status.modules.covers = ready ? { ready: true } : { ready: false, reason: "unavailable" };
    await route.fulfill({ response, json: status });
  });
  // A local PNG keeps the provider's timing deterministic. The enabled-service case above draws the real file.
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==", "base64");
  await page.route("**/workspace-api/files/*/cover", (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.route("**/workspace-api/cover/sheet", (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.goto("/");
  const card = cell(page, "Budget");
  await expect(card.locator(".file-cover-icon")).toBeVisible();
  const initial = probes;
  await expect.poll(() => probes, { timeout: 12_000 }).toBeGreaterThan(initial);
  ready = true;
  const image = card.locator("img.file-cover");
  await expect(image).toBeVisible({ timeout: 25_000 });
  expect(await image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(16);
});

test("uploaded Office originals and PDFs render persisted covers in Drive and Search results", async ({ page, request }) => {
  // Upload a PDF and an XLSX original through the server API.
  const pdf = await request.post("/workspace-api/files", {
    data: { kind: "upload", name: "Handbook.pdf", parentId: null, mediaType: "application/pdf", size: 14 },
  }).then((r) => r.json());
  await request.put(`/workspace-api/files/${pdf.id}/bytes`, {
    headers: { "content-type": "application/octet-stream" },
    data: Buffer.from("%PDF-1.4\n%%EOF"),
  });
  const xlsx = await request.post("/workspace-api/files", {
    data: { kind: "upload", name: "Pricing.xlsx", parentId: null, mediaType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", size: 8 },
  }).then((r) => r.json());
  await request.put(`/workspace-api/files/${xlsx.id}/bytes`, {
    headers: { "content-type": "application/octet-stream" },
    data: Buffer.from("PK\x03\x04test"),
  });

  const requested: string[] = [];
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==", "base64");
  await page.route("**/workspace-api/server", async (route) => {
    const response = await route.fetch();
    const status = await response.json();
    status.modules.covers = { ready: true };
    await route.fulfill({ response, json: status });
  });
  await page.route("**/workspace-api/files/*/cover", (route) => {
    requested.push(new URL(route.request().url()).pathname);
    return route.fulfill({ contentType: "image/png", body: png });
  });

  await page.goto("/");
  await expect(cell(page, "Handbook.pdf").locator("img.file-cover")).toBeVisible({ timeout: 15_000 });
  await expect(cell(page, "Pricing.xlsx").locator("img.file-cover")).toBeVisible({ timeout: 15_000 });
  expect(requested).toContain(`/workspace-api/files/${pdf.id}/cover`);
  expect(requested).toContain(`/workspace-api/files/${xlsx.id}/cover`);

  // Search results grid shows the same covers without losing them.
  const search = page.getByRole("searchbox", { name: "Search in Drive" });
  await search.fill("Handbook");
  await search.press("Enter");
  await expect(cell(page, "Handbook.pdf").locator("img.file-cover")).toBeVisible({ timeout: 15_000 });
});
