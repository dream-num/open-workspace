import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { cell, SERVER, startEmpty } from "./support/workspace";

/*
 * Resumable uploads in Drive (K4; ENT-003): a file larger than 5 MB goes to the server in parts of 8 MiB, each
 * acknowledged with the offset kept; when the connection drops, the page says so, asks the offset again and goes on
 * from there instead of sending the file again. A small file still goes in one request.
 */

test.beforeEach(startEmpty);

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const PART = 8 * 1024 * 1024;

test("a large upload broken off at half goes on from there", async ({ page, request }) => {
  test.setTimeout(120_000);
  const bytes = randomBytes(PART + 4 * 1024 * 1024 + 4321);
  const offsets: string[] = [];
  let dropped = false;
  await page.route("**/workspace-api/uploads/*", async (route) => {
    const sent = route.request();
    if (sent.method() === "PATCH") {
      const offset = sent.headers()["upload-offset"];
      offsets.push(offset);
      // The connection drops while the second part is on its way, after the first was acknowledged.
      if (offset !== "0" && !dropped) {
        dropped = true;
        await route.abort("connectionreset");
        return;
      }
    }
    await route.continue();
  });
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "survey.bin", mimeType: "application/octet-stream", buffer: bytes });
  await expect(page.getByRole("status")).toContainText(/Connection lost\. Uploading survey\.bin goes on from/, { timeout: 30_000 });
  await expect(cell(page, "survey.bin")).toBeVisible({ timeout: 60_000 });

  // The first part went once; after the break the page went on from the offset the server kept.
  expect(offsets.filter((offset) => offset === "0")).toHaveLength(1);
  expect(offsets).toEqual(["0", String(PART), String(PART)]);
  const files = await (await request.get(`${SERVER}/workspace-api/files`)).json() as { id: string; name: string; size?: number }[];
  const survey = files.find((file) => file.name === "survey.bin")!;
  expect(survey.size).toBe(bytes.length);
  const content = await request.get(`${SERVER}/workspace-api/files/${survey.id}/content`);
  expect(sha256(await content.body())).toBe(sha256(bytes));
});

test("a small upload still goes in one request", async ({ page }) => {
  const sessions: string[] = [];
  page.on("request", (sent) => { if (sent.url().includes("/workspace-api/uploads")) sessions.push(sent.url()); });
  await page.goto("/#/files");
  await page.getByLabel("File upload").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Measurements of the north field.") });
  await expect(cell(page, "notes.txt")).toBeVisible();
  expect(sessions).toEqual([]);
});
