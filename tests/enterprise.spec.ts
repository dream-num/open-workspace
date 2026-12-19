import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api as accountsApi, call, closeAccounts, prepareAccounts, remove, visit } from "./support/accounts";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * What is built, accepted and finished (EN1), as a person sees it in Admin. Reporting › Audit and investigation answers
 * for a period, a person, a file and a kind of action, and exports what it shows (ENT-015); every download is there
 * (ENT-013). Directory › Users removes a member with Google's "Transfer data" step, which hands everything they own
 * to a successor first (ENT-014, EAT-11).
 */

test("the audit shows who downloaded a file, filtered by kind and file, and exports it as CSV", async ({ page, request }) => {
  await startEmpty({ request });
  const made = await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "upload", name: "Payroll.txt", parentId: null, mediaType: "text/plain", size: 6 } });
  expect(made.status()).toBe(201);
  const file = (await made.json()) as { id: string };
  expect((await request.put(`${SERVER}/workspace-api/files/${file.id}/bytes`, { data: Buffer.from("Salary"), headers: { "content-type": "application/octet-stream" } })).ok()).toBe(true);
  const downloaded = await request.get(`${SERVER}/workspace-api/files/${file.id}/content`);
  expect(downloaded.headers()["cache-control"]).toBe("private, no-store");

  await page.goto("/#/admin");
  await openAdminPage(page, "Reporting", "Audit and investigation");
  await expect(page.getByText("A copy someone downloaded or printed cannot be taken back.", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "More filters", exact: true }).click();
  await page.getByLabel("Kind", { exact: true }).selectOption({ label: "Downloads" });
  const log = page.getByRole("table", { name: "Audit and investigation" });
  const record = log.getByRole("row").filter({ hasText: "drive.file.download" }).filter({ hasText: file.id });
  await expect(record.first()).toBeVisible();
  await page.getByRole("button", { name: "More filters (1)", exact: true }).click();
  await expect(page.getByLabel("Kind", { exact: true })).toBeHidden();
  // The file a record is about filters the log to it.
  await record.first().getByRole("button", { name: file.id }).click();
  await expect(page.getByLabel("File", { exact: true })).toHaveValue(file.id);
  await page.getByRole("button", { name: "More filters (2)", exact: true }).click();
  await expect(log.getByRole("row").filter({ hasText: "drive.file.download" })).not.toHaveCount(0);
  await expect(log.getByRole("row").filter({ hasText: "drive.folder.create" })).toHaveCount(0);
  // A period that ended yesterday holds none of it.
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  await page.getByLabel("To", { exact: true }).fill(yesterday);
  await expect(page.getByText("Nothing is recorded yet.")).toBeVisible();
  await page.getByLabel("To", { exact: true }).fill("");

  const [csv] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export CSV", exact: true }).click()]);
  expect(csv.suggestedFilename()).toMatch(/^audit-\d{4}-\d{2}-\d{2}-\d{4}-\d{2}-\d{2}\.csv$/);
  const content = await readFile(await csv.path(), "utf8");
  expect(content.split("\r\n")[0]).toBe("time,actor_id,actor_name,actor_kind,app,channel,capability,outcome,resource_type,resource_id,request_id,correlation_id,task_id,task,operation_id,grant_id,details");
  expect(content).toContain(`,drive.file.download,done,drive.file,${file.id},`);
  const [json] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export JSON", exact: true }).click()]);
  expect(json.suggestedFilename()).toMatch(/\.json$/);
  await record.first().getByRole("button", { name: "Inspect" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Filter by actor" }).click();
  await expect(page.getByLabel("Person", { exact: true })).toHaveValue(/.+/);
  await page.getByRole("button", { name: "Clear advanced filters" }).click();
  await expect(page.getByLabel("Person", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("File", { exact: true })).toHaveValue("");
  await expect(page.getByLabel("Kind", { exact: true })).toHaveValue("");
});

test("removing a member transfers their files to a successor first, with links kept and each file audited", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Katherine Johnson");
  const [hedy, ada, katherine] = pages;
  let folder: string | undefined;
  try {
    // Katherine keeps a folder of her own, shared with nobody.
    const made = await katherine.request.post(accountsApi("files"), { data: { kind: "folder", name: `Orbits ${Date.now()}`, parentId: null } });
    expect(made.status()).toBe(201);
    folder = ((await made.json()) as { id: string }).id;
    const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
    const adaId = members.find((member) => member.name === "Ada Lovelace")!.userId;

    // Hedy removes her in Directory › Users, transferring her Drive to Ada.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Directory", "Users");
    await hedy.getByRole("button", { name: "More actions for Katherine Johnson" }).click();
    await hedy.getByRole("menuitem", { name: "Remove Katherine Johnson from the organization", exact: true }).click();
    const dialog = hedy.getByRole("dialog", { name: "Remove Katherine Johnson?" });
    await expect(dialog.getByRole("group", { name: "Transfer data" })).toBeVisible();
    await expect(dialog.getByRole("checkbox", { name: /Drive and Docs/ })).toBeChecked();
    // A successor is needed before anything is removed.
    await expect(dialog.getByRole("button", { name: "Remove from organization", exact: true })).toBeDisabled();
    await dialog.getByLabel("Transfer to", { exact: true }).selectOption(adaId);
    await dialog.getByRole("button", { name: "Remove from organization", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.getByRole("table", { name: "Users" }).getByText("Katherine Johnson")).toHaveCount(0);

    // Ada opens the folder by its old link, as its owner; the audit names the transfer.
    const opened = await ada.request.get(accountsApi(`files/${folder}`));
    expect(opened.status()).toBe(200);
    expect(((await opened.json()) as { owner: { id: string } }).owner.id).toBe(adaId);
    const records = await call<{ operation: { handover: { to: string } } }[]>(hedy, "admin.audit.list", { resource: folder, kind: "drive.admin." });
    expect(records.map((record) => record.operation.handover.to)).toEqual([adaId]);
  } finally {
    if (folder) await remove(ada, folder).catch(() => undefined);
    await closeAccounts(pages);
  }
});
