import { expect, test } from "@playwright/test";
import { cell, saved, madeSheet, openProduct, startEmpty, openDriveDocument, tool } from "./support/workspace";

// The covers the server draws of files. Use the explicit Drive route because a pack can land on Chat.
test.beforeEach(startEmpty);
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGOsNvrAQApgIkn1qIZRDUNKAwAhfAG9746y8gAAAABJRU5ErkJggg==", "base64");

test("the same saved cover appears in Drive, recent files and linked project materials", async ({ page, request }) => {
  const { book } = await madeSheet(request);
  const project = await tool(request, "projects_project_create", { title: "Budget review" });
  try {
    await tool(request, "projects_project_bind", {
      projectId: project.id, resource: { workspace: project.workspaceId, type: "drive.file", id: book.id }, bindingRole: "supporting",
    });
    const updated = await request.patch("/workspace-api/files/" + book.id, { data: { openedAt: Date.now() } });
    expect(updated.ok()).toBe(true);
    await page.route("**/workspace-api/server", async route => {
      const response = await route.fetch();
      const status = await response.json();
      status.modules.covers = { ready: true };
      await route.fulfill({ response, json: status });
    });
    await page.route("**/workspace-api/files/" + book.id + "/cover", route => route.fulfill({ contentType: "image/png", body: png }));
    await page.goto("/#/");
    await expect(cell(page, "Budget").locator("img.file-cover")).toBeVisible();
    await page.goto("/#/workbench");
    const recent = page.getByRole("region", { name: "Recent files" });
    await expect(recent.locator("img.file-cover")).toBeVisible();
    await page.goto("/#/projects/p/" + project.id);
    const cover = page.getByRole("listitem").filter({ hasText: "Budget" }).locator("img.file-cover");
    await expect(cover).toBeVisible();
    expect(await cover.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(16);

    // The current file's cached thumbnail must not stand in for the older linked version.
    await tool(request, "office_sheet_write", { id: book.id, cell: "A1", rows: [["New item"]] });
    await page.reload();
    await expect(page.getByRole("link", { name: "View linked version" })).toBeVisible();
    await expect(cover).toHaveCount(0);
  } finally {
    // Shared servers show an active project in the header of every subsequent app.
    await tool(request, "projects_project_archive", { projectId: project.id });
  }
});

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
  await page.getByRole("button", { name: /^Sales targets/ }).click();
  await saved(page);
  const name = page.getByLabel("File name");
  await name.fill("Cover check");
  await name.press("Enter");
  // The tab title follows the catalog, so it changes once the new name is stored.
  await expect(page).toHaveTitle(/Cover check/);
  await saved(page);
  expect(drawn).toEqual([]);

  // Leaving the editor asks for the cover; Drive shows it in place of the drawn miniature when it arrives.
  await page.goto("/#/");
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
  const editor = await openDriveDocument(cell(page, "Cover check"));
  await saved(editor);
  await editor.close();
  await page.goto("/#/");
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
  await page.route("**/workspace-api/files/*/cover", (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.route("**/workspace-api/cover/sheet", (route) => route.fulfill({ contentType: "image/png", body: png }));
  await page.goto("/#/");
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

  await page.goto("/#/");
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

test("an open Sites list follows the saved home revision", async ({ page, request }) => {
  const create = await request.post("/workspace-api/capabilities/sites.project.create", { data: {
    name: "Home cover revision", files: [{ path: "index.html", content: "<h1>First home</h1>" }],
  } });
  expect(create.ok()).toBe(true);
  const { id, version } = await create.json();
  await page.goto("/#/sites");
  const card = page.locator(".ph-card").filter({ hasText: "Home cover revision" });
  await expect(card).toBeVisible();
  const status = await request.get("/workspace-api/server").then(response => response.json());
  if (!status.modules.covers?.ready) {
    await expect(card.locator("svg").first()).toBeVisible();
    return;
  }
  const image = card.locator("img.file-cover");
  const pixels = () => image.evaluate((img: HTMLImageElement) => {
    if (!img.complete || img.naturalWidth !== 960 || img.naturalHeight !== 720) return "";
    const canvas = document.createElement("canvas");
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL();
  });
  await expect.poll(pixels, { timeout: 35_000 }).not.toBe("");
  const before = await pixels();
  const update = await request.post("/workspace-api/capabilities/sites.draft.update", { data: {
    site: id, baseVersion: version, put: [{ path: "index.html", content: "<h1>Second home</h1>" }],
  } });
  expect(update.ok()).toBe(true);
  await expect.poll(async () => { const after = await pixels(); return Boolean(after && before !== after); }, { timeout: 35_000 }).toBe(true);
  const saved = await request.get("/workspace-api/files/" + id + "/cover");
  expect(saved.headers()["content-type"]).toBe("image/webp");
  expect(saved.headers()["x-cover-revision"]).toBe(String(version + 1));
});

test("Forms and Drive show the same persisted image after a question or header is edited", async ({ page, context, request }) => {
  test.setTimeout(90_000);
  const create = await request.post("/workspace-api/capabilities/forms.form.create", { data: {
    title: "Event registration", templateId: "event-registration",
  } });
  expect(create.ok()).toBe(true);
  const form = await create.json();
  const url = "/workspace-api/files/" + form.fileId + "/cover";
  await page.goto("/#/forms");
  const formCard = page.locator(".fm-form-card").filter({ has: page.getByRole("link", { name: form.title, exact: true }) });
  await expect(formCard).toBeVisible();
  const initial = await request.get(url);
  if (initial.status() === 503 && process.env.WORKSPACE_TEST_EXPECT_COVERS !== "ready") {
    await expect(formCard.locator(".fm-form-card-top svg")).toBeVisible();
    return;
  }
  expect(initial.status()).toBe(200);
  expect(initial.headers()["content-type"]).toBe("image/webp");
  expect(initial.headers()["x-cover-revision"]).toBe(String(form.version));

  const drive = await context.newPage();
  await drive.goto("/#/");
  const grid = drive.getByRole("button", { name: "Grid layout", exact: true });
  if (await grid.count()) await grid.click();
  const formImage = formCard.locator("img.file-cover");
  const driveImage = cell(drive, form.title).locator("img.file-cover");
  const pixels = (image: typeof formImage) => image.evaluate((img: HTMLImageElement) => {
    if (!img.complete || img.naturalWidth !== 960 || img.naturalHeight !== 720) return "";
    const canvas = document.createElement("canvas");
    canvas.getContext("2d")!.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL();
  });
  await expect.poll(() => pixels(formImage)).not.toBe("");
  const before = await pixels(formImage);
  await expect.poll(() => pixels(driveImage)).toBe(before);
  const template = page.getByRole("button", { name: /Event registration/ }).locator(".fm-template-preview");
  await template.locator("img").evaluate((img: HTMLImageElement) => img.decode());
  // Compare the actual crops, allowing for the WebP encoder and different system fonts.
  const preview = await template.screenshot();
  const difference = await formImage.evaluate(async (img: HTMLImageElement, data) => {
    const canvas = document.createElement("canvas");
    canvas.width = 80;
    canvas.height = 60;
    const ctx = canvas.getContext("2d")!;
    ctx.drawImage(img, 0, 0, 80, 60);
    const saved = ctx.getImageData(0, 0, 80, 60).data;
    const gallery = document.createElement("img");
    gallery.src = data;
    await gallery.decode();
    ctx.drawImage(gallery, 1, 1, gallery.width - 2, gallery.height - 2, 0, 0, 80, 60);
    const shown = ctx.getImageData(0, 0, 80, 60).data;
    return [0, 20].map((row, i) => {
      const from = row * 80 * 4;
      const to = i ? saved.length : 20 * 80 * 4;
      let distance = 0;
      for (let n = from; n < to; n++) distance += Math.abs(saved[n] - shown[n]);
      return distance / (to - from);
    });
  }, "data:image/png;base64," + preview.toString("base64"));
  expect(difference[0]).toBeLessThan(20);
  expect(difference[1]).toBeLessThan(15);
  await test.info().attach("template-and-saved-form", { contentType: "image/png", body: await page.screenshot() });

  const questions = form.questions.map((q: { title: string }, i: number) => i ? q : { ...q, title: "Department and contact" });
  const changed = await request.post("/workspace-api/capabilities/forms.form.update", { data: {
    id: form.id, expectedVersion: form.version, questions,
  } });
  expect(changed.ok()).toBe(true);
  const expectRefresh = (previous: string) => expect.poll(async () => {
    const current = await pixels(formImage);
    return Boolean(current && current !== previous && current === await pixels(driveImage));
  }, { timeout: 30_000 }).toBe(true);
  await expectRefresh(before);
  const saved = await request.get(url);
  expect(saved.headers()["x-cover-revision"]).toBe(String(form.version + 1));
  expect(await saved.body()).not.toEqual(await initial.body());
  const after = await pixels(formImage);
  await Promise.all([page.reload(), drive.reload()]);
  await expect.poll(() => pixels(formImage)).toBe(after);
  await expect.poll(() => pixels(driveImage)).toBe(after);
  await tool(request, "forms_form_update", { id: form.id, theme: { headerArtwork: null, headerImageData: "data:image/png;base64," + png.toString("base64") } });
  await expectRefresh(after);
  const custom = await pixels(formImage);
  await tool(request, "forms_form_update", { id: form.id, theme: { headerImageData: null } });
  await expectRefresh(custom);
});
