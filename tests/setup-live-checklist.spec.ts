import { expect, test } from "@playwright/test";
import { routes } from "../platform/core/src/api.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

test("SUT-10: an open native checklist follows Admin, or identifies its snapshot before opening", async ({ page, context }, testInfo) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,exchange,models`, "embedded");
  const snapshot = process.env.WORKSPACE_DATABASE === "postgres";
  try {
    await page.goto(server.link, { waitUntil: "domcontentloaded" });
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    await page.getByRole("button", { name: "Later" }).click();
    const ready = page.getByRole("heading", { name: "Your workspace is ready" });
    await expect(ready).toBeVisible();
    const samples = page.getByRole("region", { name: "Samples in My Drive" });
    await samples.getByRole("button", { name: "Create sample files" }).click();
    const checklist = samples.getByRole("link", { name: "Setup checklist sheet" });
    await expect(checklist).toBeVisible();
    const href = (await checklist.getAttribute("href"))!;
    const id = href.split("/").at(-1)!;
    const note = samples.getByText("This checklist is a snapshot.", { exact: false });
    if (snapshot) {
      await expect(note).toBeVisible();
      await testInfo.attach("snapshot-note", { body: await samples.screenshot(), contentType: "image/png" });
      const desktop = await note.boundingBox();
      const viewport = page.viewportSize()!;
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(note).toBeInViewport();
      expect(await samples.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      const phone = await note.boundingBox();
      await testInfo.attach("snapshot-note-phone", { body: await samples.screenshot(), contentType: "image/png" });
      await testInfo.attach("snapshot-note-size", { body: JSON.stringify({ desktop, phone }), contentType: "application/json" });
      await page.setViewportSize(viewport);
      const openAdmin = samples.getByRole("link", { name: "See the current steps in Admin" });
      await openAdmin.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("region", { name: "Set up your workspace" })).toBeVisible();
      await page.goBack();
      await expect(checklist).toHaveAttribute("href", href);
    } else await expect(note).toHaveCount(0);
    const rows = async (): Promise<string[][]> => {
      const result = await page.request.post(server.origin + routes.capability("office.sheet.read"), { headers: { origin: server.origin }, data: { id } });
      expect(result.ok()).toBe(true);
      return (await result.json()).values;
    };
    const before = await rows();
    const initial = before[1][0], next = before[2][0];
    await checklist.click();
    await expect(page).toHaveTitle(/Setup checklist \(sample\)/);
    const grid = page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]');
    await expect(grid).toBeVisible({ timeout: 60_000 });
    // Read the glyphs painted in the first two cells of each row, away from borders and the active cell.
    const painted = (row: number) => grid.evaluate((element, row) => {
      const canvas = element as HTMLCanvasElement;
      const scale = canvas.width / canvas.clientWidth;
      const pixels = canvas.getContext("2d")!.getImageData(48 * scale, (22 + 24 * (row - 1)) * scale, 163 * scale, 21 * scale);
      return Array.from({ length: pixels.width }, (_, x) => {
        let ink = 0;
        for (let y = 0; y < pixels.height; y++) {
          const offset = (x + y * pixels.width) * 4;
          if (pixels.data[offset + 3] > 125 && pixels.data[offset] < 125) ink++;
        }
        return ink;
      });
    }, row);
    await expect.poll(async () => (await painted(2)).some(ink => ink > 0)).toBe(true);
    const firstPaint = await painted(2), nextPaint = await painted(3);
    const distance = (a: number[], b: number[]) => a.reduce((sum, pixels, index) => sum + Math.abs(pixels - b[index]), 0);
    const baseline = distance(firstPaint, nextPaint);
    expect(baseline).toBeGreaterThan(40);
    const admin = await context.newPage();
    await admin.goto(server.origin + "/#/admin");
    const step = admin.getByRole("region", { name: "Set up your workspace" }).getByRole("listitem").filter({ has: admin.getByText(initial, { exact: true }) });
    await step.getByRole("button", { name: "Dismiss" }).click();
    await expect(step).toHaveCount(0);
    if (!snapshot) await expect.poll(async () => (await rows())[1][0]).toBe(next);
    await page.bringToFront();
    // Subpixel font placement may vary by a pixel between adjacent rows.
    await expect.poll(async () => distance(await painted(2), snapshot ? firstPaint : nextPaint)).toBeLessThan(baseline / 4);
    expect(await page.url()).toBe(server.origin + "/" + href);
    await page.goBack();
    await expect(checklist).toHaveAttribute("href", href);
    if (snapshot) await expect(note).toBeVisible();
    expect((await rows())[1][0]).toBe(snapshot ? initial : next);
    const share = await page.request.post(server.origin + routes.capability("drive.access.grant"), {
      headers: { origin: server.origin }, data: { id, subject: { kind: "members" }, role: "viewer" },
    });
    expect(share.ok()).toBe(true);
    await page.reload();
    await expect(samples.getByText("Automatic updates are paused for this checklist.")).toBeVisible();
    await expect(checklist).toHaveAttribute("href", href);
    await expect(samples.getByRole("link", { name: "See the current steps in Admin" })).toHaveAttribute("href", "#/admin");
  } finally {
    await server.stop();
  }
});
