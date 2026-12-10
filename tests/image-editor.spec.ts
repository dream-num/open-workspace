import { crc32, deflateSync } from "node:zlib";
import { expect, test } from "@playwright/test";
import { cell, menu, saved, SERVER, startEmpty } from "./support/workspace";

/*
 * The image editor (modules/media, P1.1; decision 0091), from Drive's viewer to a download:
 *  1. "Edit" on an uploaded picture asks first, then adds an image file next to it and opens it; the upload stays as it is.
 *  2. "Crop and rotate" sets the frame: a proportion, a quarter turn, the rotation ruler, Reset.
 *  3. The frame is kept with the file, and the source inside it is the upload's bytes.
 *  4. File > Download writes the result as PNG at the frame's size.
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
type Kept = { version: number; source: { type: string; width: number; height: number; data: string }; transform: { turns: number; angle: number; frame: { width: number; height: number } } };

test("a picture in Drive is opened for editing as an image file, its frame is set, and the result is downloaded", async ({ page, request }) => {
  test.setTimeout(120_000);
  const original = picture(160, 100);
  const files = async () => await (await request.get(`${SERVER}/workspace-api/files`)).json() as Listed[];
  const content = async (id: string) => await (await request.get(`${SERVER}/workspace-api/files/${id}/content`)).json() as Kept;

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

  // 3. The image file is beside the upload, which is as it arrived; the file keeps the upload's bytes and the frame.
  const listed = await files();
  const upload = listed.find((file) => file.name === "picture.png"), image = listed.find((file) => file.kind === "image");
  expect(upload?.kind).toBe("upload");
  expect(image?.name).toBe("picture");
  expect(Buffer.compare(await (await request.get(`${SERVER}/workspace-api/files/${upload!.id}/content`)).body(), original)).toBe(0);
  const kept = await content(image!.id);
  expect(kept).toMatchObject({ version: 1, source: { type: "image/png", width: 160, height: 100 }, transform: { turns: 0, angle: 0 } });
  expect(kept.transform.frame.width).toBeCloseTo(100, 3);
  expect(kept.transform.frame.height).toBeCloseTo(100, 3);
  expect(Buffer.compare(Buffer.from(kept.source.data, "base64"), original)).toBe(0);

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
