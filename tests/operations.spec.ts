import { expect, test, type APIRequestContext } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Operations the customer's IT runs alone, in Admin (EN3; ENT-042, ENT-043, ENT-045). The person of a workspace of one's
 * own administers both the organization and the deployment. The end-to-end server is never restored and writes no
 * journal, so Backup and restore shows both as they are then, with what to do; a restore held and released is tested
 * through the server on both databases (apps/api/src/operations.test.ts), as the backup and restore commands are
 * (apps/cli/src/operations.test.ts).
 */

test.beforeEach(startEmpty);

async function upload(request: APIRequestContext, name: string, text: string) {
  const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "upload", name, parentId: null, mediaType: "text/plain", size: Buffer.byteLength(text) } });
  expect(made.ok(), await made.text()).toBeTruthy();
  const { id } = await made.json() as { id: string };
  const stored = await request.put(`${SERVER}/workspace-api/files/${id}/bytes`, { data: Buffer.from(text), headers: { "content-type": "application/octet-stream" } });
  expect(stored.ok(), await stored.text()).toBeTruthy();
  return id;
}

test("Backup and restore says the deployment was never restored, how to back it up, and that it writes no journal (ENT-042, ENT-043)", async ({ page }) => {
  await page.goto("/#/admin");
  const nav = page.getByRole("navigation", { name: "Admin" });
  await nav.getByRole("link", { name: "Backup and restore", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Backup and restore", exact: true, level: 1 })).toBeVisible();
  await expect(page.getByText("This deployment was never restored from a backup.")).toBeVisible();
  await expect(page.getByText("open-workspace backup --to /backups/nightly --key-file /etc/workspace/backup.key")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Journal of revocations", level: 2 })).toBeVisible();
  await expect(page.getByText(/This deployment writes no journal \(WORKSPACE_JOURNAL\)/)).toBeVisible();
  // Nothing to release on a server that was never restored.
  await expect(page.getByRole("button", { name: "Release the hold" })).toHaveCount(0);
});

test("Why can or cannot explains, for a person and a file, each of open, change, download and share with its reasons (ENT-045)", async ({ page, request }) => {
  const id = await upload(request, "Budget 2027.txt", "Budget: 42");
  await page.goto("/#/admin");
  await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Why can or cannot", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Why can or cannot", exact: true, level: 1 })).toBeVisible();
  const form = page.getByRole("form", { name: "Ask about a person and a file" });
  await expect(form.getByRole("button", { name: "Explain" })).toBeDisabled();
  await form.getByLabel("Person").selectOption({ index: 1 });
  // A link works as well as an id.
  await form.getByLabel("File").fill(`${SERVER}/d/${id}`);
  await form.getByRole("button", { name: "Explain" }).click();

  const actions = page.getByRole("table", { name: "Each action with its reasons" });
  for (const action of ["Open", "Change", "Download", "Share"]) {
    const line = actions.getByRole("row").filter({ has: page.getByRole("rowheader", { name: action, exact: true }) });
    await expect(line).toContainText("Yes");
    await expect(line).toContainText("Membership");
    await expect(line).toContainText("They own the file.");
  }
  await expect(page.getByText("They own the file.").first()).toBeVisible();
  await expect(page.getByRole("table", { name: "The file's settings" })).toContainText("take_out");
  await expect(page.getByText("Nothing more limits where they may open it.")).toBeVisible();
  await expect(page.getByText("No access to this file was taken away.")).toBeVisible();

  // A file that is not the organization's is not found, and says so.
  await form.getByLabel("File").fill("not-a-file");
  await form.getByRole("button", { name: "Explain" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
});

test("Why can or cannot is in the command line's catalog, for the organization's administrators (ENT-045)", async ({ request }) => {
  const catalog = await (await request.get(`${SERVER}/workspace-api/capabilities`)).json() as { id: string; channels: string[] }[];
  for (const id of ["admin.access.explain", "workspace.restore.get", "workspace.restore.release", "workspace.journal.check"]) {
    expect(catalog.find((entry) => entry.id === id)?.channels, id).toContain("cli");
  }
});
