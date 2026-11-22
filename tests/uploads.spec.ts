import { createHash, randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { cell, SERVER, startEmpty } from "./support/workspace";

/*
 * Resumable uploads (K4): Drive sends a file to the workspace server in parts, each acknowledged with how much is
 * kept, and shows them in the panel of uploads at the bottom right, as Google Drive does. A connection that drops at
 * half of the file goes on from there, not from the start; an upload can be canceled from the panel.
 */

test.beforeEach(startEmpty);

const MiB = 1024 * 1024;
const panel = (page: Page) => page.getByRole("region", { name: "Uploads" });
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("an upload broken off at half goes on from there (K4)", async ({ page, request }) => {
  test.setTimeout(90_000);
  const bytes = randomBytes(16 * MiB);
  const ranges: string[] = [];
  let dropped = false;
  // The connection drops when the second half of the file is on its way.
  await page.route(/\/workspace-api\/files\/[^/]+\/uploads\/[^/]+$/, async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    const range = (await route.request().headerValue("content-range")) ?? "";
    ranges.push(range);
    if (!dropped && range.startsWith(`bytes ${8 * MiB}-`)) {
      dropped = true;
      return route.abort("connectionreset");
    }
    return route.continue();
  });
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "survey.bin", mimeType: "application/octet-stream", buffer: bytes });
  await expect(panel(page)).toBeVisible();
  // While it waits to try again, the panel says so.
  await expect(panel(page)).toContainText("Waiting for the connection");
  await expect(panel(page).getByRole("heading")).toHaveText("1 upload complete", { timeout: 60_000 });
  await expect(cell(page, "survey.bin")).toBeVisible();

  // The first half went once, and the second went on from it after the drop: nothing was sent from the start again.
  expect(ranges).toEqual([`bytes 0-${8 * MiB - 1}/${16 * MiB}`, `bytes ${8 * MiB}-${16 * MiB - 1}/${16 * MiB}`, `bytes ${8 * MiB}-${16 * MiB - 1}/${16 * MiB}`]);
  const files = await (await request.get(`${SERVER}/workspace-api/files`)).json() as { id: string; name: string; size?: number }[];
  const uploaded = files.find((file) => file.name === "survey.bin")!;
  expect(uploaded.size).toBe(bytes.length);
  const content = await request.get(`${SERVER}/workspace-api/files/${uploaded.id}/content`);
  expect(sha256(await content.body())).toBe(sha256(bytes));

  // A finished upload shows where it went; the panel closes.
  await panel(page).getByRole("listitem", { name: "survey.bin" }).hover();
  await panel(page).getByRole("button", { name: "Show file location" }).click();
  await expect(page).toHaveURL(/#\/files$/);
  await panel(page).getByRole("button", { name: "Close" }).click();
  await expect(panel(page)).toHaveCount(0);
});

test("the panel of uploads counts, minimizes and cancels uploads", async ({ page, request }) => {
  test.setTimeout(60_000);
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  // The parts wait, so that the upload is still going when it is canceled.
  await page.route(/\/workspace-api\/files\/[^/]+\/uploads\/[^/]+$/, async (route) => {
    if (route.request().method() === "PUT") await held;
    return route.continue().catch(() => undefined);
  });
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles([
    { name: "first.bin", mimeType: "application/octet-stream", buffer: randomBytes(MiB) },
    { name: "second.bin", mimeType: "application/octet-stream", buffer: randomBytes(MiB) },
  ]);
  await expect(panel(page).getByRole("heading")).toHaveText("Uploading 2 items");
  await expect(panel(page).getByRole("listitem")).toHaveCount(2);

  // Minimized, it keeps its header.
  await panel(page).getByRole("button", { name: "Minimize" }).click();
  await expect(panel(page).getByRole("listitem")).toHaveCount(0);
  await panel(page).getByRole("button", { name: "Expand" }).click();

  // Closing while files are uploading asks first; canceling ends both, and neither is left in Drive.
  await panel(page).getByRole("button", { name: "Close" }).click();
  await expect(panel(page).getByRole("alertdialog")).toContainText("Cancel the uploads that are not finished?");
  await panel(page).getByRole("button", { name: "Keep uploading" }).click();
  await panel(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(panel(page).getByRole("heading")).toHaveText("2 uploads canceled");
  release();
  await expect.poll(async () => (await (await request.get(`${SERVER}/workspace-api/files`)).json() as { name: string }[])
    .filter((file) => file.name.endsWith(".bin")).length).toBe(0);
  await expect(cell(page, "first.bin")).toHaveCount(0);
});
