import { crc32, deflateSync } from "node:zlib";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { saved, startEmpty, SERVER } from "./support/workspace";

/*
 * What a model does to a picture in the image editor (modules/media, P1.4), in the browser, with the picture renderer
 * that draws what is sent and puts the answer in its place:
 *  1. "Remove background" sends the picture as it is shown, shows the new one with its mark, and Undo, Redo and "Reset
 *     to the original picture" go between the two.
 *  2. An area is drawn with the mouse, or put in the middle and moved by the keyboard, and changed as described; every
 *     pixel outside it stays. Without one the whole picture is changed. On a phone too.
 *  3. Text is replaced, removed and added by the two fields of "Text".
 * The model is the stand-in of tests/support, which answers a small picture of one colour. The drawing needs the
 * optional covers service, as tests/image-server.spec.ts does. Without a model nothing of this is in the editor.
 */

/** A PNG `width` by `height`: its left half red, its right half blue. */
function picture(width: number, height: number) {
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) rows.set(x < width / 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], y * (width * 4 + 1) + 1 + x * 4);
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

interface Asked { path: string; prompt: string; size: string; background: string; image: string; mask?: string }
async function studio(page: Page, features: string[]) {
  const site = await freshServer(`${WITH_AI},media`, "embedded");
  const model = await startModelStub();
  await page.goto(site.link);
  await makeAdministrator(page);
  await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
  const call = async <T = any>(id: string, input: object = {}): Promise<T> => {
    const response = await page.request.post(`${site.origin}/workspace-api/capabilities/${id}`, { data: input });
    expect(response.status(), `${id}: ${response.ok() ? "" : await response.text()}`).toBe(200);
    return response.json();
  };
  const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: model.url, key: STUB_KEY });
  await call("models.connection.test", { id: connection.id });
  await call("models.default.set", { kind: "image", model: { connection: connection.id, model: "gpt-image-1" } });
  await turnOnWithDefaults(call, features);
  const control = `http://127.0.0.1:${model.port}/stub/`;
  const asked = async () => (await (await page.request.get(`${control}requests`)).json() as Asked[]).filter((request) => request.path === "/v1/images/edits");
  const script = (...responses: object[]) => page.request.post(`${control}script`, { data: { model: "gpt-image-1", responses } });
  /** An image file of this picture, opened in the editor. */
  const open = async (bytes: Buffer) => {
    let task = await call("media.image.create", { data: bytes.toString("base64"), name: "Mug" });
    await expect.poll(async () => (task = await call("workspace.task.get", { id: task.id })).state, { timeout: 30_000 }).toBe("done");
    await page.goto(`${site.origin}/#/file/${task.output.id}`);
    await expect(page.getByTestId("image-canvas")).toBeVisible({ timeout: 30_000 });
    return task.output.id as string;
  };
  return { site, call, asked, script, open, async stop() { await site.stop(); await model.close(); } };
}

/** Colours of the picture on the stage, at shares of its width and height. */
const colours = (canvas: Locator, ...points: [number, number][]) => canvas.evaluate((element: HTMLCanvasElement, points) => {
  const context = element.getContext("2d")!;
  return points.map(([x, y]) => [...context.getImageData(Math.floor(element.width * x), Math.floor(element.height * y), 1, 1).data]);
}, points);
const RED = [255, 0, 0, 255], BLUE = [0, 0, 255, 255];
const size = (canvas: Locator) => canvas.evaluate((element) => `${element.dataset.width} ${element.dataset.height}`);
const menuItem = async (page: Page, name: string) => {
  await page.getByRole("menuitem", { name: "Image", exact: true }).click();
  await page.getByRole("menuitem", { name }).click();
};

test.describe("with a model and the picture service", () => {
  test.skip(process.env.WORKSPACE_TEST_EXPECT_COVERS !== "ready", "The optional covers service is not running.");

  test("an image stored inline displays the model result and restores the original pixels on undo", async ({ page }) => {
    test.setTimeout(180_000);
    const { site, script, stop } = await studio(page, ["media.backgroundRemoval"]);
    try {
      const files = `${site.origin}/workspace-api/files`;
      const made = await page.request.post(files, { data: { kind: "image", name: "Earlier picture", parentId: null } });
      expect(made.status()).toBe(201);
      const { id } = await made.json();
      const width = 600, height = 400;
      const source = { type: "image/png", data: picture(width, height).toString("base64"), width, height };
      const transform = { turns: 0, angle: 0, frame: { cx: width / 2, cy: height / 2, width, height } };
      expect((await page.request.put(`${files}/${id}/content`, { data: { content: { version: 1, source, transform }, preview: "" } })).status()).toBe(200);
      // The page keeps the inline picture when it cannot put the original into a file part.
      await page.route(`**/workspace-api/files/${id}/parts`, (route) => route.request().method() === "POST" ? route.abort() : route.continue());
      await page.goto(`${site.origin}/#/file/${id}`);
      const canvas = page.getByTestId("image-canvas");
      await expect.poll(() => colours(canvas, [0.1, 0.5])).toEqual([RED]);
      await script({ size: [768, 512] });
      await page.getByRole("button", { name: "Remove background" }).click();
      await expect.poll(async () => (await colours(canvas, [0.02, 0.05]))[0][3], { timeout: 30_000 }).toBe(0);
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      await page.getByRole("menuitem", { name: "Undo" }).click();
      await expect.poll(() => colours(canvas, [0.1, 0.5], [0.9, 0.5])).toEqual([RED, BLUE]);
    } finally {
      await stop();
    }
  });

  test("a background is removed, taken back, and returned to", async ({ page }) => {
    test.setTimeout(180_000);
    const { call, asked, script, open, stop } = await studio(page, ["media.backgroundRemoval"]);
    try {
      const id = await open(picture(600, 400)), canvas = page.getByTestId("image-canvas"), bar = page.getByTestId("image-change");
      await expect(bar.getByText("without what was cropped away")).toBeVisible();

      // While the model works the picture is shown and not edited, and the work can be stopped.
      await script({ delayMs: 4000 });
      await bar.getByRole("button", { name: "Remove background" }).click();
      await expect(bar.getByRole("status")).toHaveText("Removing the background…");
      await page.getByTestId("image-canvas").click();
      await bar.getByRole("button", { name: "Cancel" }).click();
      await expect(bar.getByRole("button", { name: "Remove background" })).toBeEnabled({ timeout: 20_000 });
      expect(await size(canvas)).toBe("600 400");

      await script({ size: [768, 512] });
      await bar.getByRole("button", { name: "Remove background" }).click();
      await expect.poll(() => size(canvas), { timeout: 30_000 }).toBe("768 512");
      const [corner, middle] = await colours(canvas, [0.02, 0.05], [0.5, 0.5]);
      expect(corner[3]).toBe(0);
      expect(middle[3]).toBeGreaterThan(200);
      expect((await asked()).at(-1)).toMatchObject({ size: "1536x1024", background: "transparent" });
      expect((await call("media.image.get", { id })).original).toMatchObject({ width: 600, height: 400 });

      // One step back is the picture as it was, and the file is saved as that; one on is the new one again.
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      await page.getByRole("menuitem", { name: "Undo" }).click();
      await expect.poll(() => size(canvas)).toBe("600 400");
      expect(await colours(canvas, [0.25, 0.5], [0.75, 0.5])).toEqual([RED, BLUE]);
      await expect.poll(async () => (await call("media.image.get", { id })).output.width).toBe(600);
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      await page.getByRole("menuitem", { name: "Redo" }).click();
      await expect.poll(() => size(canvas)).toBe("768 512");
      await saved(page);
      await menuItem(page, "Reset to the original picture");
      await expect.poll(() => size(canvas)).toBe("600 400");
      await expect.poll(async () => (await call("media.image.get", { id })).original).toBe(undefined);
    } finally {
      await stop();
    }
  });
});

test.describe("a change that is described", () => {
  test.skip(process.env.WORKSPACE_TEST_EXPECT_COVERS !== "ready", "The optional covers service is not running.");
  const MADE = [11, 87, 208, 255];

  test("an area is selected and changed, and the rest of the picture stays", async ({ page }) => {
    test.setTimeout(180_000);
    const { asked, script, open, stop } = await studio(page, ["media.imageEditing"]);
    try {
      await open(picture(600, 400));
      const canvas = page.getByTestId("image-canvas"), bar = page.getByTestId("image-change"), area = page.getByTestId("image-area");
      await expect(bar.getByRole("button", { name: "Select an area" })).toBeEnabled();
      await expect(bar.getByRole("button", { name: "Remove background" })).toHaveCount(0);

      // Drawn with the mouse, let go of by a click, and put in the middle by the button.
      const box = (await canvas.boundingBox())!;
      await page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.1);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.6, { steps: 4 });
      await page.mouse.up();
      const drawn = (await area.boundingBox())!;
      expect(Math.abs(drawn.width - box.width * 0.3)).toBeLessThan(2);
      expect(Math.abs(drawn.y - (box.y + box.height * 0.1))).toBeLessThan(2);
      await canvas.click({ position: { x: box.width * 0.9, y: box.height * 0.9 } });
      await expect(area).toHaveCount(0);
      await bar.getByRole("button", { name: "Select an area" }).click();
      await expect(area).toBeVisible();
      const start = (await area.boundingBox())!;
      await area.focus();
      await page.keyboard.press("ArrowRight");
      expect((await area.boundingBox())!.x).toBeGreaterThan(start.x);
      await page.keyboard.press("ArrowLeft");

      const prompt = bar.getByRole("textbox", { name: "Describe a change to the selected area" });
      await prompt.fill("a dark band");
      await prompt.press("Enter");
      await expect(bar.getByRole("status")).toHaveText("Changing the picture…");
      await expect(bar.getByRole("textbox", { name: "Describe a change to this picture" })).toHaveValue("", { timeout: 30_000 });
      expect(await size(canvas)).toBe("600 400");
      const [middle, ...rest] = await colours(canvas, [0.4, 0.5], [0.1, 0.5], [0.4, 0.1], [0.4, 0.9], [0.9, 0.4]);
      expect(middle).toEqual(MADE);
      expect(rest).toEqual([RED, RED, RED, BLUE]);
      expect((await asked()).at(-1)!.mask).toBeTruthy();

      // Undo in the field is the field's; in the editor it takes the change back.
      const whole = bar.getByRole("textbox", { name: "Describe a change to this picture" });
      await whole.pressSequentially("night");
      await whole.press("ControlOrMeta+z");
      expect((await colours(canvas, [0.4, 0.5]))[0]).toEqual(MADE);
      await page.getByRole("menuitem", { name: "Edit", exact: true }).click();
      await page.getByRole("menuitem", { name: "Undo" }).click();
      await expect.poll(() => colours(canvas, [0.4, 0.5])).toEqual([RED]);

      // The whole, at the size the model draws; what cannot be used is said and changes nothing.
      await script({ size: [512, 512] }, { size: [768, 512] });
      await whole.fill("night");
      await bar.getByRole("button", { name: "Change the picture" }).click();
      await expect(bar.getByRole("alert")).toContainText("could not be used, so nothing was changed", { timeout: 30_000 });
      await expect(whole).toHaveValue("night");
      await bar.getByRole("button", { name: "Change the picture" }).click();
      await expect.poll(() => size(canvas), { timeout: 30_000 }).toBe("768 512");
      await expect(bar.getByRole("alert")).toHaveCount(0);
      expect((await asked()).at(-1)!.mask).toBeFalsy();
      await saved(page);
    } finally {
      await stop();
    }
  });

  test("text in the picture is replaced, and removed from an area", async ({ page }) => {
    test.setTimeout(180_000);
    const { asked, open, stop } = await studio(page, ["media.imageEditing"]);
    try {
      await open(picture(600, 400));
      const bar = page.getByTestId("image-change"), form = page.getByTestId("image-text"), canvas = page.getByTestId("image-canvas");
      const text = bar.getByRole("button", { name: "Text" });
      await text.click();
      await expect(form.getByRole("button", { name: "Apply" })).toBeDisabled();
      await form.getByLabel("Text in the picture").fill("SALE");
      await form.getByLabel("New text").fill("OPEN");
      await form.getByRole("button", { name: "Apply" }).click();
      await expect(form).toHaveCount(0, { timeout: 30_000 });
      await expect(text).toBeEnabled({ timeout: 30_000 });
      expect((await asked()).at(-1)!.prompt).toContain('Replace the text "SALE" with "OPEN"');
      await menuItem(page, "Reset to the original picture");
      await expect.poll(() => size(canvas)).toBe("600 400");

      await bar.getByRole("button", { name: "Select an area" }).click();
      await text.click();
      await form.getByRole("button", { name: "Apply" }).click();
      await expect.poll(() => colours(canvas, [0.4, 0.5]), { timeout: 30_000 }).toEqual([MADE]);
      expect((await asked()).at(-1)!.prompt).toMatch(/^Remove the text in the part the mask leaves open/);
    } finally {
      await stop();
    }
  });

  test("on a phone the area is sized by its corner and the bar fits", async ({ page }) => {
    test.setTimeout(180_000);
    const { open, stop } = await studio(page, ["media.imageEditing", "media.backgroundRemoval"]);
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await open(picture(600, 400));
      const bar = page.getByTestId("image-change"), area = page.getByTestId("image-area"), canvas = page.getByTestId("image-canvas");
      await bar.getByRole("button", { name: "Select an area" }).click();
      const before = (await area.boundingBox())!, corner = (await page.getByTestId("image-area-se").boundingBox())!;
      await page.mouse.move(corner.x + corner.width / 2, corner.y + corner.height / 2);
      await page.mouse.down();
      await page.mouse.move(corner.x + corner.width / 2 + 40, corner.y + corner.height / 2 + 20, { steps: 4 });
      await page.mouse.up();
      expect(Math.abs((await area.boundingBox())!.width - before.width - 40)).toBeLessThan(2);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      const prompt = bar.getByRole("textbox");
      await prompt.fill("a dark band");
      await bar.getByRole("button", { name: "Change the picture" }).click();
      await expect.poll(() => colours(canvas, [0.4, 0.5]), { timeout: 30_000 }).toEqual([MADE]);
      expect(await size(canvas)).toBe("600 400");
    } finally {
      await stop();
    }
  });
});

test("without a model the editor offers nothing that needs one", async ({ page, request }) => {
  await startEmpty({ request });
  const made = await (await request.post(`${SERVER}/workspace-api/capabilities/media.image.create`, { data: { data: picture(60, 40).toString("base64"), name: "Mug" } })).json() as { id: string };
  let id = "";
  await expect.poll(async () => {
    const task = await (await request.post(`${SERVER}/workspace-api/capabilities/workspace.task.get`, { data: { id: made.id } })).json() as { output?: { id: string } };
    return id = task.output?.id ?? "";
  }).not.toBe("");
  const catalog = page.waitForResponse((response) => response.url().endsWith("/workspace-api/capabilities"));
  await page.goto(`/#/file/${id}`);
  await expect(page.getByTestId("image-canvas")).toBeVisible({ timeout: 30_000 });
  await catalog;
  await expect(page.getByTestId("image-change")).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Image", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Reset to the original picture" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Remove background" })).toHaveCount(0);
});
