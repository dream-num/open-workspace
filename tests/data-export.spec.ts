import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, make, prepareAccounts, visit, workIn } from "./support/accounts";
import { readZipArchive } from "../platform/server-core/src/data-export.ts";

/*
 * Organization data export (Takeout; BP18, ADP-050, ADT-09), as an administrator uses Admin › Security › Data export
 * to start an export of Drive and Chat, wait for the worker archive to become ready, inspect its SHA-256 manifest,
 * download the ZIP archive, verify the request and download appear in Audit and investigation, and delete the export.
 * Uses an isolated organization so other tests on the shared accounts server are unaffected.
 */

test("an administrator exports Drive and Chat in Admin, downloads the archive, and sees the request and download in the audit", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  try {
    const stamp = Date.now();
    const organization = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `Export Org ${stamp}`,
    });
    await workIn(hedy, organization.id);

    // Seed Drive data inside this isolated organization.
    const folderId = await make(hedy, "folder", "Board Deck");
    const uploadId = await make(hedy, "upload", "summary.txt", folderId);
    const uploadRes = await hedy.request.put(api(`files/${uploadId}/bytes`), {
      headers: { "content-type": "application/octet-stream" },
      data: "Annual summary for organization export.",
    });
    expect(uploadRes.ok(), await uploadRes.text()).toBe(true);

    // Open Admin › Security › Data export.
    await visit(hedy, "#/admin");
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Data export", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Data export", level: 1 })).toBeVisible();
    await expect(hedy.getByText("No data exports have been requested yet.")).toBeVisible();

    // Start an export selecting Drive and Chat.
    await hedy.getByRole("button", { name: "Start export" }).click();
    const startDialog = hedy.getByRole("dialog", { name: "Start organization data export" });
    await expect(startDialog).toBeVisible();

    // Uncheck every app except Drive and Chat so the scenario matches ADT-09 explicitly.
    const checkboxes = startDialog.getByRole("checkbox");
    const count = await checkboxes.count();
    for (let index = 0; index < count; index++) {
      const box = checkboxes.nth(index);
      const label = await box.locator("xpath=..").innerText();
      const want = /\bDrive\b/.test(label) || /\bChat\b/.test(label);
      if (want) await box.check();
      else await box.uncheck();
    }
    await startDialog.getByRole("button", { name: "Start export" }).click();
    await expect(startDialog).toBeHidden();

    // Wait for the background worker to complete the export and show Ready + Download.
    const table = hedy.getByRole("table", { name: "Export history" });
    const row = table.locator("tbody tr").first();
    await expect(row).toContainText("Ready", { timeout: 20_000 });
    await expect(row).toContainText("Chat");
    await expect(row).toContainText("Drive");

    // Inspect the SHA-256 manifest dialog.
    await row.getByRole("button", { name: "Manifest" }).click();
    const manifestDialog = hedy.getByRole("dialog", { name: "Archive manifest" });
    await expect(manifestDialog).toContainText("drive/catalog.json");
    await expect(manifestDialog).toContainText("chat/conversations.json");
    await manifestDialog.getByRole("button", { name: "Close" }).click();
    await expect(manifestDialog).toBeHidden();

    // Download the archive via the Download link and verify the ZIP contents & SHA-256 checksums.
    const downloadHref = await row.getByRole("link", { name: "Download" }).getAttribute("href");
    expect(downloadHref).toBeTruthy();
    const downloadResponse = await hedy.request.get(`${new URL(api("session")).origin}${downloadHref}`);
    expect(downloadResponse.status()).toBe(200);
    expect(downloadResponse.headers()["content-type"]).toBe("application/zip");
    const zipBytes = await downloadResponse.body();
    const entries = readZipArchive(zipBytes);
    const manifest = JSON.parse(entries.get("manifest.json")!.toString("utf8")) as {
      entries: { path: string; size: number; sha256: string }[];
    };
    for (const entry of manifest.entries) {
      const raw = entries.get(entry.path);
      expect(raw, `missing entry ${entry.path}`).toBeTruthy();
      expect(raw!.length).toBe(entry.size);
      expect(createHash("sha256").update(raw!).digest("hex")).toBe(entry.sha256);
    }
    expect(entries.get("drive/catalog.json")!.toString("utf8")).toContain("Board Deck");
    expect(entries.has("chat/conversations.json")).toBe(true);

    // Check Reporting › Audit and investigation shows both the export request and the download.
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Audit and investigation", exact: true }).click();
    await expect(hedy.getByRole("heading", { name: "Audit and investigation", level: 1 })).toBeVisible();
    await expect(hedy.locator("table")).toContainText("admin.export.create");
    await expect(hedy.locator("table")).toContainText("admin.export.download");

    // Return to Data export, verify mobile layout does not overflow, and delete the export.
    await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Data export", exact: true }).click();
    await expect(row).toContainText("Ready");

    await hedy.setViewportSize({ width: 390, height: 844 });
    const overflow = await hedy.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    expect(overflow).toBe(false);
    await hedy.setViewportSize({ width: 1280, height: 800 });

    await row.getByRole("button", { name: "Delete" }).click();
    const deleteDialog = hedy.getByRole("dialog", { name: "Delete data export?" });
    await deleteDialog.getByRole("button", { name: "Delete" }).click();
    await expect(deleteDialog).toBeHidden();
    await expect(hedy.getByText("No data exports have been requested yet.")).toBeVisible();
  } finally {
    await closeAccounts(pages);
  }
});
