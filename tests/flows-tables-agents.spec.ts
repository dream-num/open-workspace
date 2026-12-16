import { expect, test, type APIRequestContext } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Starters and steps from tables, and flows for other agents (F4), as a person sees them: the starter "A record was
 * added to a table" chooses a spreadsheet and its table by name, and once on, each record added starts the flow;
 * Find records chooses its table the same way; a manual flow is offered to other agents over A2A from its starter;
 * a step that sends a message to an outside agent is named as one. The scenarios through HTTP and MCP on both
 * databases are in apps/api/src/flows-tables-agents.test.ts.
 */

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

const head = (name: string, title: string) => ({ dsl: "1.0.0", namespace: "default", name, version: "1.0.0", title });

/** A spreadsheet with a named range Orders over its headers and one record. */
async function orders(request: APIRequestContext) {
  const book = await capability<{ id: string }>(request, "office.document.create", { kind: "sheet", name: "Orders book", rows: [["Name", "Amount"], ["Ada", 10]] });
  const kept = await capability<{ sheet: { id: string }; name: { id: string } }>(request, "office.range.name", { id: book.id, range: "A1:B2", name: "Orders" });
  return { file: book.id, sheet: kept.sheet.id, name: kept.name.id };
}

test.describe("Tables and agents in Flows", () => {
  test.beforeEach(startEmpty);
  test.afterEach(async ({ request }) => {
    for (const flow of await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } });
  });

  test("a person watches one emoji addition or removal in a Chat conversation", async ({ page, request }) => {
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: head("reaction", "Review reaction"), do: [{ keep: { set: { changed: true } } }],
    } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await page.locator('[data-pointer="starter"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    for (const type of ["chat.reaction.added", "chat.reaction.removed"]) {
      await panel.getByLabel("Starts").selectOption(type);
      await panel.getByLabel("Reaction emoji (optional)").fill("👍");
      await expect.poll(async () => {
        const current = await capability<{ definition: { schedule?: { on: { one: { with: { type: string; data?: { emoji?: string } } } } } } }>(request, "automation.flow.get", { id: flow.id });
        const filter = current.definition.schedule?.on.one.with;
        return [filter?.type, filter?.data?.emoji];
      }).toEqual([type, "👍"]);
    }
  });

  test("a person chooses a direct Drive folder for a content-change starter", async ({ page, request }) => {
    const folder = await capability<{ id: string }>(request, "drive.folder.create", { name: "Invoices" });
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: head("invoices", "Changed invoices"), do: [{ keep: { set: { changed: true } } }],
    } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await page.locator('[data-pointer="starter"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await panel.getByLabel("Starts").selectOption("files.folder.item.edited");
    await panel.getByRole("button", { name: "Choose folder from Drive" }).click();
    const picker = page.getByRole("dialog", { name: "Choose folder from Drive" });
    await picker.getByRole("option", { name: /Invoices/ }).click();
    await picker.getByRole("button", { name: "Select", exact: true }).click();
    await expect.poll(async () => (await capability<{ definition: { schedule?: { on?: { one?: { with?: { subject?: string } } } } } }>(request, "automation.flow.get", { id: flow.id })).definition.schedule?.on?.one?.with?.subject).toBe(folder.id);
    await page.getByRole("switch").click();
    await expect(page.getByRole("switch")).toHaveAttribute("aria-checked", "true");
  });

  test("a person watches committed changes in one named range", async ({ page, request }) => {
    const target = await orders(request);
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: { document: head("changes", "Changed prices"), do: [{ note: { set: { matched: true } } }] } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await page.locator('[data-pointer="starter"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await panel.getByRole("combobox", { name: "Starts" }).selectOption("office.sheet.range.changed");
    await panel.getByLabel("Spreadsheet").fill(target.file);
    await panel.getByRole("button", { name: "Open" }).click();
    await panel.getByLabel("Worksheet").selectOption(target.sheet);
    await panel.getByRole("combobox", { name: "Watch", exact: true }).selectOption(target.name);
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();
    await page.getByRole("switch").click();
    await expect(page.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    await capability(request, "office.sheet.write", { id: target.file, cell: "B2", rows: [[30]] });
    await expect.poll(async () => (await capability<{ state: string }[]>(request, "automation.run.list", { format: "document", flow: flow.id })).map((run) => run.state), { timeout: 30_000 }).toEqual(["done"]);
  });

  test("F4: a person starts a flow on a spreadsheet's table chosen by name, and a record added to it starts the flow", async ({ page, request }) => {
    const target = await orders(request);
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: head("orders", "New orders"), do: [{ note: { set: { name: "${ $workflow.input[0].data.record.Name }" } } }],
    } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await page.locator('[data-pointer="starter"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await panel.getByRole("combobox", { name: "Starts" }).selectOption("automation.table.record.added");
    await expect(panel.getByText("The flow starts once for each record added to the table after it is turned on, read as you.")).toBeVisible();
    // The spreadsheet by its id, then its table or named range by name: what the flow keeps are ids.
    await panel.getByLabel("Spreadsheet").fill(target.file);
    await panel.getByRole("button", { name: "Open" }).click();
    const table = panel.getByRole("combobox", { name: "Table or named range" });
    await expect(table.locator("option").filter({ hasText: /^Orders · / })).toHaveCount(1);
    await table.selectOption({ label: (await table.locator("option").filter({ hasText: /^Orders · / }).textContent()) ?? "" });
    await expect(page.locator(".fl-starter")).toContainText("A record is added to a table or named range");
    await expect.poll(async () => JSON.stringify((await capability<{ definition: { schedule?: unknown } }>(request, "automation.flow.get", { id: flow.id })).definition.schedule))
      .toContain(target.name);

    // Turned on, it starts for the record added after, and not for the one already there.
    await page.getByRole("switch").click();
    await expect(page.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    await capability(request, "office.range.append", { id: target.file, sheet: target.sheet, name: target.name, record: { Name: "Bob", Amount: 20 } });
    await expect.poll(async () => (await capability<{ state: string }[]>(request, "automation.run.list", { format: "document", flow: flow.id })).map((run) => run.state), { timeout: 30_000 })
      .toEqual(["done"]);
    await page.goto("/#/flows/activity");
    await expect(page.getByRole("row").filter({ hasText: "New orders" })).toContainText("Done");
  });

  test("F4: Find records chooses its table by name, and a step to an outside agent is named as one", async ({ page, request }) => {
    const target = await orders(request);
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: head("find", "Find big orders"),
      do: [
        { find: { call: "automation.table.find:1@default", with: { ...target, where: [{ header: "Amount", operator: "above", value: 5 }] } } },
        { ask: { call: "automation.agent.send:1@default", with: { connection: "none", operation: "message", text: "Quote these" } } },
      ],
    } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await expect(page.locator('[data-pointer="/do/0/find"]')).toContainText("Find records");
    await expect(page.locator('[data-pointer="/do/1/ask"]')).toContainText("Send to an agent");
    await page.locator('[data-pointer="/do/0/find"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await expect(panel.getByRole("heading", { name: "Find records" })).toBeVisible();
    await expect(panel.getByText("Orders book", { exact: true })).toBeVisible();
    await expect(panel.getByRole("combobox", { name: "Table or named range" }).locator("option:checked")).toHaveText(/^Orders · /);
    // The step to an outside agent chooses its connection as any step through a connection does.
    await page.locator('[data-pointer="/do/1/ask"]').click();
    await expect(panel.getByRole("heading", { name: "Send to an agent" })).toBeVisible();
    await expect(panel.getByRole("combobox", { name: "Connection *" })).toBeVisible();
  });

  test("F4: a person offers a manual flow to other agents over A2A, with what it does", async ({ page, request }) => {
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: head("quote", "Quote an order"), do: [{ quote: { set: { quote: "${ \"Quote for \" + $workflow.input.order }" } } }],
    } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await page.locator('[data-pointer="starter"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    const offer = panel.getByRole("checkbox", { name: "Other agents may start this flow over A2A" });
    await expect(offer).not.toBeChecked();
    await expect(panel.getByText("Once this version is on, an agent with your token can start it as you")).toBeVisible();
    await offer.check();
    await panel.getByLabel("What it does, for agents").fill("Quotes an order of furniture.");
    await expect.poll(async () => (await capability<{ definition: { document: { metadata?: { agent?: unknown } } } }>(request, "automation.flow.get", { id: flow.id })).definition.document.metadata?.agent)
      .toEqual({ offered: true, description: "Quotes an order of furniture." });
    // A flow that starts on an event is not offered: the choice is a manual flow's alone.
    await panel.getByRole("combobox", { name: "Starts" }).selectOption("automation.table.record.added");
    await expect(panel.getByRole("checkbox", { name: "Other agents may start this flow over A2A" })).toHaveCount(0);
  });
});
