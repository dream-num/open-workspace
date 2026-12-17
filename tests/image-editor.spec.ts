import { crc32, deflateSync } from "node:zlib";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { actions, cell, menu, menuItem, saved, SERVER, startEmpty, openDriveDocument } from "./support/workspace";

/*
 * The image editor (modules/media, P1.1; decision 0092), from Drive's viewer to a download:
 *  1. "Edit" on an uploaded picture asks first, then adds an image file next to it and opens it; the upload stays as it is.
 *  2. "Crop and rotate" sets the frame: a proportion, a quarter turn, the rotation ruler, Reset.
 *  3. The frame is kept with the file, and the upload's bytes are a part of the file that its content names (OD2,
 *     decision 0093): the content carries no picture.
 *  4. File > Download writes the result as PNG at the frame's size.
 *  5. A copy made in Drive owns the part too, and opens with its picture.
 * And a file of content version 1, which keeps its picture inside: someone who may edit it puts the picture as a part
 * when they open it, and their first save writes version 2 naming it; an opening saves nothing, so it moves no date
 * and makes nobody else's page stale. Someone who may only view it leaves it as it is.
 */

test.beforeEach(startEmpty);

/** A PNG `width` by `height`: its left half red, its right half blue. */
function picture(width: number, height: number) {
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    rows.set(x < width / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], y * (width * 4 + 1) + 1 + x * 4);
  }
  const chunk = (name: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(name, "latin1"), data]), framed = Buffer.alloc(body.length + 8);
    framed.writeUInt32BE(data.length, 0);
    body.copy(framed, 4);
    framed.writeUInt32BE(crc32(body), body.length + 4);
    return framed;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))]);
}

type Listed = { id: string; name: string; kind: string };
type Kept = { version: number; source: { type: string; width: number; height: number; part?: string; data?: string }; transform: { turns: number; angle: number; frame: { width: number; height: number } } };
type Part = { name: string; sha256: string; size: number; mediaType: string };

const content = async (request: APIRequestContext, id: string) => await (await request.get(`${SERVER}/workspace-api/files/${id}/content`)).json() as Kept;
const partsOf = async (request: APIRequestContext, id: string) => await (await request.get(`${SERVER}/workspace-api/files/${id}/parts`)).json() as Part[];
const partBytes = async (request: APIRequestContext, id: string, name: string) => await (await request.get(`${SERVER}/workspace-api/files/${id}/parts/${name}`)).body();
/** The shell has mounted the editor: its menus are there once the editor has finished opening. */
const opened = (page: Page) => expect(page.getByRole("menubar").getByRole("menuitem", { name: "Image", exact: true })).toBeVisible({ timeout: 30_000 });

test("a picture in Drive is opened for editing as an image file, its frame is set, and the result is downloaded", async ({ page, request }) => {
  test.setTimeout(120_000);
  const original = picture(160, 100);
  const files = async () => await (await request.get(`${SERVER}/workspace-api/files`)).json() as Listed[];

  // 1. Drive's viewer offers Edit on the picture, and asks before it adds a file.
  await page.goto("/#/files");
  await page.getByLabel("Apps", { exact: true }).click();
  const launcher = page.locator(".apps-card");
  await expect(launcher.getByRole("link", { name: "Drive", exact: true })).toBeVisible();
  await expect(launcher.locator('a[href="#/media"]')).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByLabel("File upload").setInputFiles({ name: "picture.png", mimeType: "image/png", buffer: original });
  await expect(cell(page, "picture.png")).toBeVisible();
  await cell(page, "picture.png").dblclick();
  await page.getByTestId("drive-preview-edit-btn").click();
  await expect(page.getByTestId("drive-edit-copy-dialog")).toBeVisible();
  await page.getByTestId("drive-edit-copy-confirm").click();

  const canvas = page.getByTestId("image-canvas");
  await expect(page.getByTestId("image-editor")).toBeVisible({ timeout: 30_000 });
  await expect(canvas).toHaveAttribute("data-width", "160");
  await expect(canvas).toHaveAttribute("data-height", "100");

  // 2. The frame: a proportion keeps the most of the picture it can, a quarter turn turns the result as a whole.
  await page.getByRole("button", { name: "Crop and rotate", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Transform", exact: true })).toBeVisible();
  await expect(page.getByTestId("image-reset")).toBeDisabled();
  await page.getByRole("button", { name: "1:1", exact: true }).click();
  await expect(canvas).toHaveAttribute("data-width", "100");
  await expect(canvas).toHaveAttribute("data-height", "100");
  await expect(page.getByTestId("image-ratio-lock")).toHaveAttribute("aria-pressed", "true");
  await page.getByTestId("image-turn").click();
  await page.getByRole("button", { name: "16:9", exact: true }).click();
  // Turned, the picture is 100 wide and 160 high: the widest 16:9 frame on it is 100 by 56.
  await expect(canvas).toHaveAttribute("data-width", "100");
  await expect(canvas).toHaveAttribute("data-height", "56");
  // A turn of the ruler makes the frame smaller, so that no corner leaves the picture.
  await page.getByTestId("image-angle").focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.getByTestId("image-angle")).toHaveValue("1");
  expect(Number(await canvas.getAttribute("data-width"))).toBeLessThan(100);

  // Reset returns to the whole picture, and Undo to the frame before it.
  await page.getByTestId("image-reset").click();
  await expect(canvas).toHaveAttribute("data-width", "160");
  await expect(page.getByTestId("image-reset")).toBeDisabled();
  await page.getByRole("button", { name: "1:1", exact: true }).click();
  await page.getByTestId("image-done").click();
  await expect(page.getByRole("heading", { name: "Transform", exact: true })).toHaveCount(0);
  await expect(canvas).toHaveAttribute("data-width", "100");
  await saved(page, 30_000);

  // 3. The image file is beside the upload, which is as it arrived; the file keeps the frame, and the upload's bytes
  // as a part of it that its content names. The content carries no picture.
  const listed = await files();
  const upload = listed.find((file) => file.name === "picture.png"), image = listed.find((file) => file.kind === "image");
  expect(upload?.kind).toBe("upload");
  expect(image?.name).toBe("picture");
  expect(Buffer.compare(await (await request.get(`${SERVER}/workspace-api/files/${upload!.id}/content`)).body(), original)).toBe(0);
  const kept = await content(request, image!.id);
  expect(kept).toMatchObject({ version: 2, source: { type: "image/png", width: 160, height: 100 }, transform: { turns: 0, angle: 0 } });
  expect(kept.transform.frame.width).toBeCloseTo(100, 3);
  expect(kept.transform.frame.height).toBeCloseTo(100, 3);
  expect(kept.source.data).toBeUndefined();
  expect(JSON.stringify(kept)).not.toContain(original.toString("base64").slice(0, 24));
  const owned = await partsOf(request, image!.id);
  expect(owned).toEqual([expect.objectContaining({ name: kept.source.part, size: original.length, mediaType: "image/png" })]);
  expect(Buffer.compare(await partBytes(request, image!.id, kept.source.part!), original)).toBe(0);

  // The file opens again with its frame, on a server too, where the editor reads the file's own content.
  await page.reload();
  await expect(canvas).toHaveAttribute("data-width", "100", { timeout: 30_000 });

  // 4. The result is downloaded at the frame's size.
  const download = page.waitForEvent("download");
  await menu(page, "File", "Download", "PNG image (.png)");
  const file = await download;
  expect(file.suggestedFilename()).toBe("picture.png");
  const stream = await file.createReadStream(), parts: Buffer[] = [];
  for await (const part of stream) parts.push(part as Buffer);
  const result = Buffer.concat(parts);
  expect(result.subarray(1, 4).toString("latin1")).toBe("PNG");
  expect([result.readUInt32BE(16), result.readUInt32BE(20)]).toEqual([100, 100]);

  // 5. A copy made in Drive owns a copy of the part, under the same name, and opens with its picture and its frame.
  await page.goto("/#/files");
  await actions(page, "picture").click();
  await menuItem(page, "Make a copy").click();
  await expect(cell(page, "Copy of picture")).toBeVisible();
  const copy = (await files()).find((file) => file.name === "Copy of picture")!;
  expect(await content(request, copy.id)).toEqual(kept);
  expect((await partsOf(request, copy.id)).map((part) => part.name)).toEqual([kept.source.part]);
  const editor = await openDriveDocument(cell(page, "Copy of picture"));
  await expect(editor.getByTestId("image-canvas")).toHaveAttribute("data-width", "100", { timeout: 30_000 });
  await expect(editor.getByTestId("image-canvas")).toHaveAttribute("data-height", "100");
  await opened(editor);
});

/** A file of content version 1, as the editor wrote before its pictures became parts, made through the API. */
async function earlierFile(request: APIRequestContext, original: Buffer, name = "Earlier picture") {
  const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "image", name, parentId: null } });
  expect(made.status()).toBe(201);
  const { id } = await made.json() as { id: string };
  const earlier = { version: 1, source: { type: "image/png", data: original.toString("base64"), width: 120, height: 80 }, transform: { turns: 0, angle: 0, frame: { cx: 60, cy: 40, width: 80, height: 80 } } };
  expect((await request.put(`${SERVER}/workspace-api/files/${id}/content`, { data: { content: earlier, preview: "" } })).status()).toBe(200);
  return { id, earlier };
}
/** What a page sends that writes to the file `id`, other than noting that it was opened. */
function writesTo(page: Page, id: string) {
  const writes: string[] = [];
  page.on("request", (sent) => {
    const path = new URL(sent.url()).pathname;
    if (sent.method() !== "GET" && path.includes(`/files/${id}/`) && !path.endsWith("/opened")) writes.push(`${sent.method()} ${path}`);
  });
  return writes;
}
/** Holds the page's puts of a part of the file `id` until `release` is called. */
async function holdParts(page: Page, id: string) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let held = 0;
  await page.route((url) => url.pathname === `/workspace-api/files/${id}/parts`, async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    held++;
    await released;
    await route.continue();
  });
  return { release, held: () => held };
}
const turn = (page: Page) => page.getByRole("button", { name: "Rotate 90° counterclockwise", exact: true }).click();

test("a file that keeps its picture inside is upgraded by the first save of someone who may edit it, never by an opening, and left as it is for a viewer", async ({ page, request }) => {
  test.setTimeout(120_000);
  const original = picture(120, 80);
  const { id, earlier } = await earlierFile(request, original);
  const canvas = page.getByTestId("image-canvas");

  // Someone who may only view the file: the server says so in the file's entry, which is answered here as it is for
  // a viewer, since this test server has one person. The picture shows, and nothing is put or saved.
  const entry = (url: URL) => url.pathname === "/workspace-api/files" || url.pathname === `/workspace-api/files/${id}`;
  await page.route(entry, async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const answer = await response.json() as Listed & { capabilities?: object } | (Listed & { capabilities?: object })[];
    const viewer = (file: Listed & { capabilities?: object }) => file.id === id ? { ...file, capabilities: { ...file.capabilities, canEdit: false, canComment: false } } : file;
    await route.fulfill({ response, json: Array.isArray(answer) ? answer.map(viewer) : viewer(answer) });
  });
  const writes = writesTo(page, id);
  await page.goto(`/#/file/${id}`);
  await expect(canvas).toHaveAttribute("data-width", "80", { timeout: 30_000 });
  await opened(page);
  await expect(page.getByText("View only", { exact: true })).toBeVisible();
  expect(writes).toEqual([]);
  expect(await content(request, id)).toEqual(earlier);
  expect(await partsOf(request, id)).toEqual([]);

  // Someone who may edit it: opening puts the picture as a part of the file and saves nothing, so the content, its
  // revision and the file's date are as they were.
  await page.unroute(entry);
  const dates = async () => {
    const { modifiedAt, savedAt } = await (await request.get(`${SERVER}/workspace-api/files/${id}`)).json() as { modifiedAt: number; savedAt: number };
    return { modifiedAt, savedAt };
  };
  const before = await dates();
  await page.reload();
  await opened(page);
  await expect.poll(async () => (await partsOf(request, id)).length, { timeout: 30_000 }).toBe(1);
  const [part] = await partsOf(request, id);
  expect(Buffer.compare(await partBytes(request, id, part.name), original)).toBe(0);
  await page.waitForTimeout(1_000);
  expect(writes).toEqual([`POST /workspace-api/files/${id}/parts`]);
  expect(await content(request, id)).toEqual(earlier);
  expect(await dates()).toEqual(before);

  // The person's first change is saved as version 2, which names the part: the frame turned, the picture's size
  // and the part as they were.
  await turn(page);
  await expect.poll(async () => (await content(request, id)).version, { timeout: 30_000 }).toBe(2);
  await saved(page, 30_000);
  const upgraded = await content(request, id);
  expect(upgraded).toMatchObject({ version: 2, source: { type: "image/png", width: 120, height: 80, part: part.name }, transform: { turns: 1 } });
  expect(upgraded.source.data).toBeUndefined();
  expect(writes.filter((write) => write.startsWith("PUT "))).toEqual([`PUT /workspace-api/files/${id}/content`]);

  // From then on the picture is drawn from the part.
  await page.reload();
  await expect(canvas).toHaveAttribute("data-width", "80", { timeout: 30_000 });
  await expect(canvas).toHaveAttribute("data-height", "80");
  await opened(page);
  expect(await content(request, id)).toEqual(upgraded);
});

test("the editor's menus do not wait for the picture's part, and a change made before it lands is saved once it has, naming it", async ({ page, request }) => {
  test.setTimeout(120_000);
  const original = picture(120, 80);
  const { id, earlier } = await earlierFile(request, original);
  const writes = writesTo(page, id);
  const put = await holdParts(page, id);

  // The part is held on its way; the editor opens with its menus all the same.
  await page.goto(`/#/file/${id}`);
  await opened(page);
  await expect(page.getByTestId("image-canvas")).toHaveAttribute("data-width", "80");
  expect(put.held()).toBe(1);

  // A change made meanwhile waits for the part: nothing is saved yet, and the content is as it was.
  await turn(page);
  await page.waitForTimeout(1_500);
  expect(writes).toEqual([`POST /workspace-api/files/${id}/parts`]);
  expect(await content(request, id)).toEqual(earlier);

  // Once the part has landed the change is saved, as version 2 naming it.
  put.release();
  await expect.poll(async () => (await content(request, id)).version, { timeout: 30_000 }).toBe(2);
  await saved(page, 30_000);
  const [part] = await partsOf(request, id);
  expect(await content(request, id)).toMatchObject({ version: 2, source: { type: "image/png", width: 120, height: 80, part: part.name }, transform: { turns: 1 } });
  expect(Buffer.compare(await partBytes(request, id, part.name), original)).toBe(0);
});

test("a picture whose part cannot be put stays inside its content, and the change is saved all the same", async ({ page, request }) => {
  test.setTimeout(120_000);
  const original = picture(120, 80);
  const { id, earlier } = await earlierFile(request, original);
  // The server refuses the part, as it does over the largest part or the quota.
  await page.route((url) => url.pathname === `/workspace-api/files/${id}/parts`, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 413, json: { code: "too_large", message: "The part is larger than this organization allows." } }) : route.continue());
  await page.goto(`/#/file/${id}`);
  await opened(page);
  await expect(page.getByTestId("image-canvas")).toHaveAttribute("data-width", "80");
  await turn(page);
  await expect.poll(async () => (await content(request, id)).transform.turns, { timeout: 30_000 }).toBe(1);
  await saved(page, 30_000);
  expect(await content(request, id)).toMatchObject({ version: 1, source: earlier.source, transform: { turns: 1 } });
  expect(await partsOf(request, id)).toEqual([]);
});

test("two people open the same file that keeps its picture inside, and the change of the one whose part landed last is saved", async ({ browser, page, request }) => {
  test.setTimeout(120_000);
  const { id, earlier } = await earlierFile(request, picture(120, 80));
  const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
  const second = await other.newPage();

  // The second person opens it first, reading its revision, and the part their page puts is held on its way.
  const put = await holdParts(second, id);
  await second.goto(`/#/file/${id}`);
  await expect.poll(put.held, { timeout: 30_000 }).toBe(1);

  // The first person opens it and changes nothing: their part lands, and nothing is saved.
  await page.goto(`/#/file/${id}`);
  await opened(page);
  await expect.poll(async () => (await partsOf(request, id)).length, { timeout: 30_000 }).toBe(1);
  await page.waitForTimeout(1_000);
  expect(await content(request, id)).toEqual(earlier);

  // The second person's part lands too, the same bytes under the same name, and their first change is saved, since
  // nobody else changed anything: it is not taken for a change made somewhere else.
  put.release();
  await opened(second);
  await expect.poll(async () => (await partsOf(request, id)).length).toBe(1);
  await turn(second);
  await expect.poll(async () => (await content(request, id)).version, { timeout: 30_000 }).toBe(2);
  await saved(second, 30_000);
  await expect(second.getByText("changed somewhere else", { exact: false })).toHaveCount(0);
  const [part] = await partsOf(request, id);
  expect(await content(request, id)).toMatchObject({ version: 2, source: { part: part.name }, transform: { turns: 1 } });
  await other.close();
});

/** Chooses Edit on an uploaded picture in Drive, and confirms. */
async function edit(page: Page, name: string, mimeType: string, buffer: Buffer) {
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name, mimeType, buffer });
  await cell(page, name).dblclick();
  await page.getByTestId("drive-preview-edit-btn").click();
  await page.getByTestId("drive-edit-copy-confirm").click();
}
const imageFiles = async (request: APIRequestContext) => (await (await request.get(`${SERVER}/workspace-api/files`)).json() as Listed[]).filter((file) => file.kind === "image");

test("a picture the editor refuses is refused with the reason, and leaves no image file that cannot open", async ({ page, request }) => {
  // An animated PNG says so in an `acTL` chunk before its picture data; the editor shows one frame, so it refuses it.
  const still = picture(8, 8), marker = Buffer.from([0, 0, 0, 8, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
  await edit(page, "moving.png", "image/png", Buffer.concat([still.subarray(0, 33), marker, still.subarray(33)]));
  const dialog = page.getByTestId("drive-edit-copy-dialog");
  await expect(dialog.getByRole("alert")).toHaveText("A moving picture cannot be edited here: only its first frame would be kept.");
  await expect(page.getByTestId("image-editor")).toHaveCount(0);
  expect(await imageFiles(request)).toEqual([]);
});

test("a picture that may not be a part of a file is refused with Drive's reason before there is an image file", async ({ page, request }) => {
  let asked: unknown;
  await page.route("**/workspace-api/files/*/conversion", (route) => {
    asked = route.request().postDataJSON();
    return route.fulfill({ status: 400, json: { code: "invalid_input", message: "The part is larger than 1 MB, the largest part a file here takes." } });
  });
  await edit(page, "large.png", "image/png", picture(64, 48));
  await expect(page.getByTestId("drive-edit-copy-dialog").getByRole("alert")).toHaveText("The part is larger than 1 MB, the largest part a file here takes.");
  expect(asked).toEqual({ kind: "image", asPart: true });
  expect(await imageFiles(request)).toEqual([]);
});

test("a picture the browser cannot decode shows no preview rather than a broken one, and is not edited", async ({ page, request }) => {
  // Named a PNG and begun as a HEIC, as some phones' pictures arrive after they were renamed.
  await edit(page, "phone.png", "image/png", Buffer.from("\0\0\0\x18ftypheic\0\0\0\0mif1heic", "latin1"));
  await expect(page.getByTestId("drive-edit-copy-dialog").getByRole("alert")).toHaveText("This workspace has no reader for HEIC pictures. An administrator can add one, or you can save the picture as JPEG or PNG and upload that.");
  expect(await imageFiles(request)).toEqual([]);
  await expect(page.getByText("No preview available", { exact: true })).toBeVisible();
  await expect(page.locator(".dv-stage img")).toHaveCount(0);
});

test("an uploaded vector picture has a small picture in the file grid, drawn without running what is inside it", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (sent) => { if (sent.url().includes("beyond-the-picture")) asked.push(sent.url()); });
  await page.goto("/#/files");
  const vector = '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 20" width="40" height="20" onload="top.ran = true"><script>top.ran = true</script>'
    + '<image href="/beyond-the-picture.png" width="5" height="5"/><rect width="40" height="20" fill="#1e8e3e"/></svg>';
  // With no type, as a browser leaves it for many files.
  await page.getByLabel("File upload").setInputFiles({ name: "logo.svg", mimeType: "", buffer: Buffer.from(vector) });
  const shown = cell(page, "logo.svg").locator('img[src^="data:image/webp"]').first();
  await expect(shown).toBeVisible();
  expect(await shown.evaluate((image: HTMLImageElement) => {
    const context = Object.assign(document.createElement("canvas"), { width: image.naturalWidth, height: image.naturalHeight }).getContext("2d")!;
    context.drawImage(image, 0, 0);
    const [red, green, blue] = context.getImageData(image.naturalWidth / 2, image.naturalHeight / 2, 1, 1).data;
    return { size: [image.naturalWidth, image.naturalHeight], green: green > red + 60 && green > blue + 40 };
  })).toEqual({ size: [416, 208], green: true });
  expect(await page.evaluate(() => "ran" in window)).toBe(false);
  expect(asked).toEqual([]);
});
