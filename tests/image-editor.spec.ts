import { crc32, deflateSync } from "node:zlib";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { actions, cell, menu, menuItem, saved, SERVER, startEmpty } from "./support/workspace";

/*
 * The image editor (modules/media, P1.1; decision 0092), from Drive's viewer to a download:
 *  1. "Edit" on an uploaded picture asks first, then adds an image file next to it and opens it; the upload stays as it is.
 *  2. "Crop and rotate" sets the frame: a proportion, a quarter turn, the rotation ruler, Reset.
 *  3. The frame is kept with the file, and the upload's bytes are a part of the file that its content names (OD2,
 *     decision 0093): the content carries no picture.
 *  4. File > Download writes the result as PNG at the frame's size.
 *  5. A copy made in Drive owns the part too, and opens with its picture.
 * And a file of content version 1, which keeps its picture inside, is upgraded when someone who may edit it opens it,
 * and left as it is for someone who may only view it.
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
  await cell(page, "Copy of picture").dblclick();
  await expect(canvas).toHaveAttribute("data-width", "100", { timeout: 30_000 });
  await expect(canvas).toHaveAttribute("data-height", "100");
  await opened(page);
});

test("a file that keeps its picture inside is upgraded when an editor opens it, and left as it is for a viewer", async ({ page, request }) => {
  test.setTimeout(120_000);
  // A file of content version 1, as the editor wrote before its pictures became parts, made through the API.
  const original = picture(120, 80);
  const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "image", name: "Earlier picture", parentId: null } });
  expect(made.status()).toBe(201);
  const { id } = await made.json() as { id: string };
  const frame = { cx: 60, cy: 40, width: 80, height: 80 };
  const earlier = { version: 1, source: { type: "image/png", data: original.toString("base64"), width: 120, height: 80 }, transform: { turns: 0, angle: 0, frame } };
  expect((await request.put(`${SERVER}/workspace-api/files/${id}/content`, { data: { content: earlier, preview: "" } })).status()).toBe(200);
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
  const writes: string[] = [];
  page.on("request", (sent) => { if (sent.method() !== "GET" && sent.url().includes(`/files/${id}/`)) writes.push(`${sent.method()} ${new URL(sent.url()).pathname}`); });
  await page.goto(`/#/file/${id}`);
  await expect(canvas).toHaveAttribute("data-width", "80", { timeout: 30_000 });
  await opened(page);
  await expect(page.getByText("View only", { exact: true })).toBeVisible();
  expect(writes.filter((write) => !write.endsWith("/opened"))).toEqual([]);
  expect(await content(request, id)).toEqual(earlier);
  expect(await partsOf(request, id)).toEqual([]);

  // Someone who may edit it: on opening, the picture becomes a part of the file and version 2 names it. The frame
  // stays, and the picture is drawn from the part from then on.
  await page.unroute(entry);
  await page.reload();
  await opened(page);
  await expect.poll(async () => (await content(request, id)).version, { timeout: 30_000 }).toBe(2);
  const upgraded = await content(request, id);
  expect(upgraded.source).toMatchObject({ type: "image/png", width: 120, height: 80 });
  expect(upgraded.source.data).toBeUndefined();
  expect(upgraded.transform).toEqual(earlier.transform);
  expect((await partsOf(request, id)).map((part) => part.name)).toEqual([upgraded.source.part]);
  expect(Buffer.compare(await partBytes(request, id, upgraded.source.part!), original)).toBe(0);
  await page.reload();
  await expect(canvas).toHaveAttribute("data-width", "80", { timeout: 30_000 });
  await expect(canvas).toHaveAttribute("data-height", "80");
  await opened(page);
  expect(await content(request, id)).toEqual(upgraded);
});

test("a moving picture is refused with the reason", async ({ page }) => {
  // An animated PNG says so in an `acTL` chunk before its picture data; the editor shows one frame, so it refuses it.
  const still = picture(8, 8), marker = Buffer.from([0, 0, 0, 8, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]);
  const moving = Buffer.concat([still.subarray(0, 33), marker, still.subarray(33)]);
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "moving.png", mimeType: "image/png", buffer: moving });
  await cell(page, "moving.png").dblclick();
  await page.getByTestId("drive-preview-edit-btn").click();
  await page.getByTestId("drive-edit-copy-confirm").click();
  await expect(page.getByText("A moving picture cannot be edited here: only its first frame would be kept.")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId("image-editor")).toHaveCount(0);
});
