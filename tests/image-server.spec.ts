import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { cell, menu, SERVER, startEmpty } from "./support/workspace";

/*
 * Image files on the server (modules/media, P1.3; decision 0100), beside the page:
 *  1. What `media.image.export` writes is what the page's own Download gives for the same content, pixel by pixel.
 *  2. A program's change shows in Drive's list without anyone opening the file.
 *  3. A TIFF, which no browser shows, has no preview in Drive and opens in the editor as a PNG of it.
 *  4. So does a HEIC where the service's operator added a reader for it. WORKSPACE_PICTURES_HEIC_DECODER names the
 *     stand-in tests/support/heic-reader.sh, for the service and, so that it knows, for this spec.
 * The drawing needs the optional covers service, as tests/covers.spec.ts does. Without it what is checked is that the
 * workspace says so: the export names what is missing, and Edit on a TIFF says why it cannot.
 */

test.beforeEach(startEmpty);

const drawing = async (request: APIRequestContext) => {
  const catalog = await (await request.get(`${SERVER}/workspace-api/capabilities`)).json() as { id: string; availability: { state: string } }[];
  const ready = catalog.find((entry) => entry.id === "media.image.export")?.availability.state === "ready";
  if (process.env.WORKSPACE_TEST_EXPECT_COVERS === "ready") expect(ready).toBe(true);
  return ready;
};
type Image = { id: string; source: { type: string }; output: { width: number; height: number } };
type Task = { id: string; state: string; output: unknown; error?: { message: string } };
/** Runs a capability, to its task's end when it answers with one. */
async function run<T>(request: APIRequestContext, id: string, input: object): Promise<T> {
  const answer = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(answer.ok(), await answer.text()).toBe(true);
  const first = await answer.json() as T & Task & { kind?: string };
  if (first.kind !== "workspace.capability.run") return first;
  let task: Task = first;
  await expect.poll(async () => {
    task = await (await request.post(`${SERVER}/workspace-api/capabilities/workspace.task.get`, { data: { id: task.id } })).json() as Task;
    return ["done", "failed", "cancelled"].includes(task.state);
  }, { timeout: 60_000 }).toBe(true);
  expect(task.state, JSON.stringify(task.error)).toBe("done");
  return task.output as T;
}

/** A picture with edges, slopes of color and transparency, so that a wrong pixel, turn or edge shows: made by the browser. */
const sample = (page: Page, type: "image/png" | "image/jpeg") => page.evaluate(async (type) => {
  const canvas = Object.assign(document.createElement("canvas"), { width: 320, height: 200 }), context = canvas.getContext("2d")!;
  const slope = context.createLinearGradient(0, 0, 320, 200);
  slope.addColorStop(0, "#1a73e8");
  slope.addColorStop(0.5, "#fbbc04");
  slope.addColorStop(1, "rgba(217,48,37,0.4)");
  context.fillStyle = slope;
  context.fillRect(0, 0, 320, 200);
  context.fillStyle = "#202124";
  for (let at = 0; at < 10; at++) context.fillRect(20 + at * 30, 10 + at * 18, 12, 9);
  context.clearRect(250, 20, 40, 30);
  return canvas.toDataURL(type).split(",")[1];
}, type);

/** How far two pictures of one size differ: the largest difference of one channel of one pixel, and the mean, of 255. */
const difference = (page: Page, one: Buffer, other: Buffer) => page.evaluate(async (given) => {
  const pixels = await Promise.all(given.map(async (text) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0))]));
    const context = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height }).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, bitmap.width, bitmap.height);
  }));
  const [left, right] = pixels;
  let most = 0, sum = 0;
  if (left.data.length === right.data.length) left.data.forEach((value, at) => { const off = Math.abs(value - right.data[at]); most = Math.max(most, off); sum += off; });
  return { sizes: pixels.map(({ width, height }) => [width, height]), most, mean: sum / left.data.length };
}, [one.toString("base64"), other.toString("base64")]);

test("what a program exports is what the page downloads for the same content", async ({ page, request }) => {
  test.setTimeout(180_000);
  await page.goto("/#/files");
  for (const type of ["image/png", "image/jpeg"] as const) {
    const made = await run<Image>(request, "media.image.create", { data: await sample(page, type), name: `Poster ${type.slice(6)}` });
    if (!await drawing(request)) {
      const refused = await request.post(`${SERVER}/workspace-api/capabilities/media.image.export`, { data: { id: made.id } });
      expect((await refused.json()).code).toBe("not_configured");
      continue;
    }
    // The whole picture, then turned and cut, then rotated by an angle as well.
    for (const [change, most, mean] of [[{ turns: 0 }, 1, 0.01], [{ turns: 3, ratio: 1 }, 1, 0.01], [{ turns: 1, angle: 12.5, ratio: 1.5 }, 24, 1]] as const) {
      const state = await run<Image>(request, "media.image.transform", { id: made.id, ...change });
      await page.goto("/#/files");
      await page.goto(`/#/file/${made.id}`);
      await expect(page.getByTestId("image-canvas")).toHaveAttribute("data-width", String(state.output.width), { timeout: 30_000 });
      await expect(page.getByTestId("image-canvas")).toHaveAttribute("data-height", String(state.output.height));
      for (const [format, label] of [["png", "PNG image (.png)"], ["jpg", "JPEG image (.jpg)"]] as const) {
        const waiting = page.waitForEvent("download");
        await menu(page, "File", "Download", label);
        const chunks: Buffer[] = [];
        for await (const chunk of await (await waiting).createReadStream()) chunks.push(chunk as Buffer);
        const file = await run<{ id: string; name: string }>(request, "media.image.export", { id: made.id, format });
        const bytes = await (await request.get(`${SERVER}/workspace-api/files/${file.id}/content`)).body();
        const off = await difference(page, Buffer.concat(chunks), bytes);
        expect(off.sizes, JSON.stringify(change)).toEqual([[state.output.width, state.output.height], [state.output.width, state.output.height]]);
        // The two write a JPEG each with their own encoder, which may put a step of their own between the same pixels.
        expect(off.most, `${type} ${format} ${JSON.stringify(change)} ${JSON.stringify(off)}`).toBeLessThanOrEqual(format === "jpg" ? Math.max(most, 8) : most);
        expect(off.mean, `${type} ${format} ${JSON.stringify(change)}`).toBeLessThanOrEqual(format === "jpg" ? Math.max(mean, 0.5) : mean);
      }
    }
  }
});

test("a program's change shows in the file list without the file being opened", async ({ page, request }) => {
  test.skip(!await drawing(request), "The optional covers service is not running.");
  await page.goto("/#/files");
  const made = await run<Image>(request, "media.image.create", { data: await sample(page, "image/png"), name: "Banner" });
  const shown = cell(page, "Banner").locator("img").first();
  await expect(shown).toBeVisible();
  const proportion = () => shown.evaluate((image: HTMLImageElement) => Math.round(image.naturalWidth / image.naturalHeight * 10) / 10);
  await expect.poll(proportion).toBe(1.6);
  await run<Image>(request, "media.image.transform", { id: made.id, ratio: 1 });
  await expect.poll(proportion, { timeout: 30_000 }).toBe(1);
});

/** An uncompressed TIFF of 8-bit RGB, 60 by 30: its left half red, its right half blue. */
function tiff() {
  const width = 60, height = 30, le16 = (value: number) => [value & 255, value >> 8], le32 = (value: number) => [...le16(value & 0xffff), ...le16(value >>> 16)];
  const entry = (tag: number, type: number, count: number, value: number) => [...le16(tag), ...le16(type), ...le32(count), ...le32(value)];
  const bits = 8 + 2 + 9 * 12 + 4, strip = bits + 6;
  const rows = Array.from({ length: width * height }, (_, at) => at % width < width / 2 ? [255, 0, 0] : [0, 0, 255]).flat();
  return Buffer.from([...Buffer.from("II*\0"), ...le32(8), ...le16(9), ...entry(256, 4, 1, width), ...entry(257, 4, 1, height), ...entry(258, 3, 3, bits), ...entry(259, 3, 1, 1),
    ...entry(262, 3, 1, 2), ...entry(273, 4, 1, strip), ...entry(277, 3, 1, 3), ...entry(278, 4, 1, height), ...entry(279, 4, 1, rows.length), ...le32(0), ...le16(8), ...le16(8), ...le16(8), ...rows]);
}

test("a TIFF has no preview in Drive, and Edit makes an image file of it or says what is missing", async ({ page, request }) => {
  test.setTimeout(90_000);
  const ready = await drawing(request);
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "Scan.tiff", mimeType: "image/tiff", buffer: tiff() });
  await cell(page, "Scan.tiff").dblclick();
  await expect(page.getByText("No preview available", { exact: true })).toBeVisible();
  await expect(page.locator(".dv-stage img")).toHaveCount(0);
  await page.getByTestId("drive-preview-edit-btn").click();
  await page.getByTestId("drive-edit-copy-confirm").click();
  const images = async () => (await (await request.get(`${SERVER}/workspace-api/files`)).json() as { id: string; kind: string; name: string }[]).filter((file) => file.kind === "image");
  if (!ready) {
    await expect(page.getByRole("alert")).toHaveText("Editing a TIFF needs the picture service, which this workspace does not run. An administrator can set it up.");
    expect(await images()).toEqual([]);
    return;
  }
  const canvas = page.getByTestId("image-canvas");
  await expect(canvas).toHaveAttribute("data-width", "60", { timeout: 60_000 });
  await expect(canvas).toHaveAttribute("data-height", "30");
  const [image] = await images();
  expect(image.name).toBe("Scan");
  expect((await run<Image>(request, "media.image.get", { id: image.id })).source.type).toBe("image/png");
});

/** The container of a HEIC picture 60 by 30, with nothing in it that a decoder could read. */
function heic() {
  const be32 = (value: number) => [0, 0, value >> 8, value & 255];
  const box = (name: string, ...body: number[]) => [...be32(body.length + 8), ...Buffer.from(name), ...body];
  return Buffer.from([...box("ftyp", ...Buffer.from("heic"), 0, 0, 0, 0, ...Buffer.from("mif1heic")), ...box("meta", 0, 0, 0, 0, ...box("pitm", 0, 0, 0, 0, 0, 1),
    ...box("iprp", ...box("ipco", ...box("ispe", 0, 0, 0, 0, ...be32(60), ...be32(30))), ...box("ipma", 0, 0, 0, 0, ...be32(1), 0, 1, 1, 1)))]);
}

test("Edit makes an image file of a HEIC where the service has a reader for it, and says what is missing where not", async ({ page, request }) => {
  test.setTimeout(90_000);
  const read = await drawing(request) && Boolean(process.env.WORKSPACE_PICTURES_HEIC_DECODER);
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "Beach.heic", mimeType: "image/heic", buffer: heic() });
  await cell(page, "Beach.heic").dblclick();
  await expect(page.getByText("No preview available", { exact: true })).toBeVisible();
  await page.getByTestId("drive-preview-edit-btn").click();
  await page.getByTestId("drive-edit-copy-confirm").click();
  if (!read) {
    await expect(page.getByRole("alert")).toHaveText("This workspace has no reader for HEIC pictures. An administrator can add one, or you can save the picture as JPEG or PNG and upload that.");
    return;
  }
  await expect(page.getByTestId("image-canvas")).toHaveAttribute("data-width", "60", { timeout: 60_000 });
  await page.goto("/#/files");
  await expect(cell(page, "Beach").locator('img[src^="data:image/webp"]')).toBeVisible();
});
