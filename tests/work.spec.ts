import { expect, test } from "@playwright/test";
import { expandAdmin, openAdminPage } from "./support/admin";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Flows, events, tasks and the audit log (W7, W14; decision 0021). A flow made through the API runs another module's
 * capability when its starter's event happens; Admin's Reporting shows what ran and what was done.
 */
test.beforeEach(startEmpty);

const api = (id: string) => `${SERVER}/workspace-api/capabilities/${id}`;

test("a flow runs when its event happens, and Admin's reports show its run, the tasks and what was done", async ({ page, request }) => {
  const folder = `Trip ${Date.now()}`;
  const flow = await request.post(api("automation.flow.create"), { data: {
    name: "Notes for every new folder", starter: { event: "files.file.created", where: { kind: "folder" } },
    step: { capability: "office.document.create", input: { kind: "doc", name: "Notes for {{event.data.name}}" } },
  } }).then((response) => response.json());
  try {
    // A program makes a folder; the flow makes a document for it, once.
    expect((await request.post(api("drive.folder.create"), { data: { name: folder } })).ok()).toBe(true);
    await expect.poll(async () => (await request.post(api("drive.file.list"), { data: {} }).then((response) => response.json()))
      .map((file: { name: string }) => file.name).filter((name: string) => name.includes(folder)).sort(), { timeout: 15_000 })
      .toEqual([`Notes for ${folder}`, folder]);
    const runs = await request.post(api("automation.run.list"), { data: { flow: flow.id } }).then((response) => response.json());
    expect(runs.map((run: { state: string }) => run.state)).toEqual(["done"]);

    // Admin › Reporting › Tasks: the delivery of the event and the flow's run, both done, and the queues.
    await page.goto("/#/admin");
    const navigation = await expandAdmin(page, "Reporting");
    await navigation.getByRole("link", { name: "Tasks", exact: true }).click();
    const tasks = page.getByRole("table", { name: "Tasks" });
    await expect(tasks.getByRole("row").filter({ hasText: "automation.run.execute" }).first()).toContainText("Done");
    await expect(tasks.getByRole("row").filter({ hasText: "workspace.event.deliver" }).first()).toContainText("Done");
    const queues = page.getByRole("table", { name: "Queues" });
    await expect(queues.getByRole("row").filter({ hasText: "automation" })).toContainText("4 at once, 2 per organization");
    await expect(queues.getByRole("row").filter({ has: page.getByRole("cell", { name: "events", exact: true }) })).toBeVisible();
    // Deliveries to outside subscriptions wait in a queue of their own (X1).
    await expect(queues.getByRole("row").filter({ has: page.getByRole("cell", { name: "events.outside", exact: true }) })).toBeVisible();

    // Admin › Reporting › Audit and investigation: the program's command, and the flow's, each with its way in.
    await navigation.getByRole("link", { name: "Audit and investigation", exact: true }).click();
    const log = page.getByRole("table", { name: "Audit and investigation" });
    await expect(log.getByRole("row").filter({ hasText: "drive.folder.create" }).first()).toContainText("The API");
    await expect(log.getByRole("row").filter({ hasText: "office.document.create" }).first()).toContainText("A flow or task");
    await page.getByRole("button", { name: "More filters", exact: true }).click();
    await page.getByLabel("Action", { exact: true }).fill("office.document.create");
    await page.getByLabel("Action", { exact: true }).press("Enter");
    await expect(log.getByRole("row").filter({ hasText: "drive.folder.create" })).toHaveCount(0);
    // A refused call is recorded too.
    expect((await request.post(api("drive.file.trash"), { data: { id: "no-such-file" } })).status()).toBe(404);
    await page.getByLabel("Action", { exact: true }).fill("drive.file.trash");
    await page.getByLabel("Action", { exact: true }).press("Enter");
    await expect(log.getByRole("row").filter({ hasText: "drive.file.trash" }).first()).toContainText("Not found");
  } finally {
    await request.post(api("automation.flow.delete"), { data: { id: flow.id } });
  }
});

test("the same command sent twice with one Idempotency-Key is done once", async ({ request }) => {
  const key = `make-folder-${Date.now()}`;
  const first = await request.post(api("drive.folder.create"), { headers: { "Idempotency-Key": key }, data: { name: "Once" } }).then((response) => response.json());
  const again = await request.post(api("drive.folder.create"), { headers: { "Idempotency-Key": key }, data: { name: "Once" } }).then((response) => response.json());
  expect(again.id).toBe(first.id);
  const listed = await request.post(api("drive.file.list"), { data: {} }).then((response) => response.json());
  expect(listed.filter((file: { name: string }) => file.name === "Once")).toHaveLength(1);
  const other = await request.post(api("drive.folder.create"), { headers: { "Idempotency-Key": key }, data: { name: "Something else" } });
  expect([other.status(), (await other.json()).code]).toEqual([409, "conflict"]);
});

test("Admin reports show the document tool and its bounded worker queue", async ({ page, request }) => {
  const create = await request.post(api("office.document.create"), { data: { kind: "doc", name: "Budget notes", text: "Draft" } });
  expect(create.ok()).toBeTruthy();
  const { id } = await create.json();
  const append = await request.post(api("office.doc.write"), { data: { id, text: "Recorded" } });
  expect(await append.json()).toBe("Draft\nRecorded");
  await page.goto("/#/admin");
  await openAdminPage(page, "Reporting", "Tasks");
  const tasks = page.getByRole("table", { name: "Tasks" });
  await expect(tasks.getByRole("row").filter({ hasText: "office.doc.write" }).first()).toContainText("Done");
  const queues = page.getByRole("table", { name: "Queues" });
  await expect(queues.getByRole("row").filter({ hasText: "office-headless" })).toContainText("1 at once, 1 per organization");
});
