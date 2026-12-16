import { expect, test, type APIRequestContext } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";
import { SERVER, startEmpty } from "./support/workspace";

async function call<T = { id: string }>(request: APIRequestContext, id: string, data: object) {
  const result = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data });
  expect(result.ok(), id).toBe(true);
  return result.json() as Promise<T>;
}

async function draft(request: APIRequestContext) {
  const created = await call(request, "automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "files", version: "1.0.0", title: "File choices" },
    schedule: { on: { one: { with: { type: "files.file.saved" } } } },
    do: [
      { create: { call: "office.document.create:1@default", with: { kind: "doc", name: "Draft" }, export: { as: "${ $context + { create: . } }" } } },
      { read: { call: "office.doc.read:1@default", with: {} } },
      { cells: { call: "office.sheet.read:1@default", with: {} } },
      { records: { call: "office.range.read:1@default", with: {} } },
      { files: { call: "drive.file.list:1@default", with: {} } },
      { sources: { call: "office.doc.draft:1@default", with: { instructions: "Summarize the sources." } } },
      { submit: { call: "office.tool.submit:1@default", with: {} } },
      { approve: { call: "approvals.request.create:1@default", with: {} } },
    ],
  } });
  return {
    id: created.id,
    async input(index: number) {
      type Task = Record<string, { with: Record<string, unknown> }>;
      const view = await call<{ definition: { do: Task[] } }>(request, "automation.flow.get", { id: created.id });
      return Object.values(view.definition.do[index])[0].with;
    },
  };
}

test.beforeEach(startEmpty);
test.afterEach(async ({ request }) => {
  await resetPreferences({ request });
  for (const flow of await call<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) {
    await call(request, "automation.flow.delete", { id: flow.id });
  }
});

test("FLW-012: a saved workbook and a step output resolve to different files at run time", async ({ page, request }) => {
  const source = await call(request, "office.document.create", { kind: "sheet", name: "Source", rows: [[1]] });
  const flow = await call(request, "automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "references", version: "1.0.0", title: "Read two workbooks" },
    schedule: { on: { one: { with: { type: "files.file.saved", data: { id: source.id } } } } },
    do: [
      { first: { call: "office.sheet.read:1@default", with: { range: "A1" } } },
      { create: { call: "office.document.create:1@default", with: { kind: "sheet", name: "Created", rows: [[42]] }, export: { as: "${ $context + { create: . } }" } } },
      { last: { call: "office.sheet.read:1@default", with: { range: "A1" } } },
    ],
  } });
  await page.goto(`/#/flows/f/${flow.id}`);
  const view = () => call<{ draftRevision: number; definition: { do: Record<string, { with: { id?: string } }>[] } }>(request, "automation.flow.get", { id: flow.id });
  for (const [index, step, ref] of [[0, "first", "Starter › id"], [2, "last", "create › id"]] as const) {
    await page.locator(`[data-pointer="/do/${index}/${step}"]`).click();
    await page.locator('.fl-panel-form [data-target="workbook"]').getByRole("button", { name: "Insert a variable" }).click();
    const menu = page.getByRole("dialog", { name: "Insert a variable" });
    await menu.getByRole("searchbox").fill(ref);
    await menu.getByRole("button", { name: ref, exact: true }).click();
    await expect.poll(async () => (await view()).definition.do[index][step].with.id).toBeTruthy();
  }
  await call(request, "automation.flow.turnon", { id: flow.id, revision: (await view()).draftRevision });
  await call(request, "office.sheet.write", { id: source.id, cell: "A1", rows: [[7]] });
  const runs = () => call<{ id: string; state: string }[]>(request, "automation.run.list", { format: "document", flow: flow.id });
  await expect.poll(async () => (await runs()).map(run => run.state), { timeout: 30_000 }).toEqual(["done"]);
  const run = await call<{ steps: { name: string; outputValue: { values?: number[][] } }[] }>(request, "automation.run.get", { id: (await runs())[0].id });
  expect(run.steps.find(step => step.name === "first")?.outputValue.values).toEqual([[7]]);
  expect(run.steps.find(step => step.name === "last")?.outputValue.values).toEqual([[42]]);
});

for (const pack of ["google", "slack"]) {
  test(`FLW-012: Drive, links and runtime file references survive reopening in ${pack}`, async ({ page, request }) => {
    const doc = await call(request, "office.document.create", { kind: "doc", name: "Conference brief" });
    const other = await call(request, "office.document.create", { kind: "doc", name: "Release plan" });
    const book = await call(request, "office.document.create", { kind: "sheet", name: "Budget spreadsheet" });
    const flow = await draft(request);
    const step = page.locator('[data-pointer="/do/1/read"]');
    const panel = page.locator(".fl-panel-form");
    const field = panel.locator('[data-target="document"]');
    await setLanguage(request, "en-US");
    await page.goto(`/?pack=${pack}#/flows/f/${flow.id}`);
    await step.click();
    await field.getByRole("button", { name: "Choose from Drive" }).click();
    const picker = page.getByRole("dialog", { name: "Choose from Drive" });
    await expect(picker.getByRole("option", { name: /Budget spreadsheet/ })).toHaveCount(0);
    await picker.getByRole("option", { name: /Conference brief/ }).dblclick();
    await expect(field.getByText("Conference brief")).toBeVisible();
    await expect.poll(() => flow.input(1)).toEqual({ id: doc.id });
    await field.getByRole("button", { name: "Paste link" }).click();
    const link = field.getByRole("textbox");
    await link.fill(`https://outside.invalid/#/file/${doc.id}`);
    await link.press("Enter");
    await expect(field.getByRole("alert")).toContainText("from this workspace");
    await link.fill(`#/file/${book.id}`);
    await link.press("Enter");
    await expect(field.getByRole("alert")).toContainText("file type");
    expect(await flow.input(1)).toEqual({ id: doc.id });
    await link.fill(`${page.url().split("#")[0]}#/file/${other.id}?from=%2Fchat&back=page`);
    await link.press("Enter");
    await expect.poll(() => flow.input(1)).toEqual({ id: other.id });
    for (const [ref, expected] of [["Starter › id", "${ $workflow.input[0].data.id }"], ["create › id", "${ $context.create.id }"]]) {
      await field.getByRole("button", { name: "Insert a variable" }).click();
      const menu = page.getByRole("dialog", { name: "Insert a variable" });
      await menu.getByRole("searchbox").fill(ref);
      await menu.getByRole("button", { name: ref, exact: true }).click();
      await expect.poll(() => flow.input(1)).toEqual({ id: expected });
    }
    await setLanguage(request, "zh-CN");
    await page.reload();
    await step.click();
    await expect(field.locator(".fl-chip")).toContainText("create");
    await field.getByRole("button", { name: "粘贴链接" }).click();
    await link.fill("/d/no-such-file");
    await link.press("Enter");
    await expect(field.getByRole("alert")).toContainText("此项目不可用");
    await link.fill("/d/" + doc.id);
    await field.getByRole("button", { name: "打开" }).click();
    await expect(field.getByText("Conference brief")).toBeVisible();
    await expect.poll(() => flow.input(1)).toEqual({ id: doc.id });
    await page.locator('[data-pointer="/do/5/sources"]').click();
    const sources = panel.locator('[data-target="source"]');
    for (const file of [other, doc]) {
      await sources.getByRole("textbox").fill("#/file/" + file.id);
      await sources.getByRole("textbox").press("Enter");
      await expect(sources.getByRole("textbox")).toHaveValue("");
    }
    await expect.poll(() => flow.input(5)).toMatchObject({ sources: [other.id, doc.id] });
    await sources.getByRole("button", { name: /移除.*Release plan/ }).click();
    await expect.poll(() => flow.input(5)).toMatchObject({ sources: [doc.id] });
  });
}

test("FLW-012: workbook changes clear old addresses, and range actions keep stable ids", async ({ page, request }) => {
  const book = await call(request, "office.document.create", { kind: "sheet", name: "Orders", rows: [["Item", "Count"], ["Map", 3]] });
  const other = await call(request, "office.document.create", { kind: "sheet", name: "Shipping" });
  const named = await call<{ name: { id: string }; sheet: { id: string } }>(request, "office.range.name", { id: book.id, name: "Items", range: "A1:B2" });
  const flow = await draft(request);
  await page.goto(`/#/flows/f/${flow.id}`);
  const panel = page.locator(".fl-panel-form");
  const open = async (id: string) => {
    const box = panel.getByRole("textbox", { name: "Spreadsheet", exact: true });
    await box.fill("/d/" + id);
    await box.press("Enter");
    await expect(panel.getByRole("combobox", { name: "Worksheet" })).toBeVisible({ timeout: 15_000 });
  };
  await page.locator('[data-pointer="/do/2/cells"]').click();
  await open(book.id);
  await panel.getByRole("combobox", { name: "Worksheet" }).selectOption(named.sheet.id);
  await panel.getByRole("combobox", { name: "Use a table or named range" }).selectOption("A1:B2");
  await expect.poll(() => flow.input(2)).toEqual({ id: book.id, sheetId: named.sheet.id, range: "A1:B2" });
  const card = page.locator('[data-pointer="/do/2/cells"]');
  await expect(card).toContainText("Orders");
  await expect(card).toContainText("A1:B2");
  await expect(card).not.toContainText(named.sheet.id);
  await panel.getByRole("button", { name: "Paste link" }).click();
  await open(other.id);
  await expect.poll(() => flow.input(2)).toEqual({ id: other.id });
  await expect(panel.getByText(/Items · /)).toHaveCount(0);
  await page.locator('[data-pointer="/do/3/records"]').click();
  await open(book.id);
  await panel.getByRole("combobox", { name: "Table or named range" }).selectOption("name:" + named.name.id);
  await expect.poll(() => flow.input(3)).toEqual({ id: book.id, sheet: named.sheet.id, name: named.name.id });
  await page.reload();
  await page.locator('[data-pointer="/do/3/records"]').click();
  await expect(panel.getByRole("combobox", { name: "Table or named range" }).locator("option:checked")).toHaveText(/^Items · /);
});

test("FLW-012: Office tasks, approval attachments and folder links retain their own input shapes", async ({ page, request }) => {
  const file = await call(request, "office.document.create", { kind: "doc", name: "Review materials" });
  const folder = await call(request, "drive.folder.create", { name: "Inbox" });
  const flow = await draft(request);
  await page.goto(`/?pack=slack#/flows/f/${flow.id}`);
  const panel = page.locator(".fl-panel-form");
  await page.locator('[data-pointer="/do/6/submit"]').click();
  await panel.getByRole("combobox", { name: "Office action" }).selectOption("office.doc.read");
  const link = panel.locator(".fl-drive-link input");
  await link.fill("#/file/" + file.id);
  await link.press("Enter");
  await expect.poll(() => flow.input(6)).toEqual({ capability: "office.doc.read", input: { id: file.id } });
  await page.locator('[data-pointer="/do/7/approve"]').click();
  await link.fill("/d/" + file.id);
  await link.press("Enter");
  await expect.poll(() => flow.input(7)).toMatchObject({ attachments: [{ fileId: file.id }] });
  await page.locator('[data-pointer="/do/4/files"]').click();
  await link.fill("#/folder/" + folder.id);
  await link.press("Enter");
  await expect.poll(() => flow.input(4)).toEqual({ folder: folder.id });
});
