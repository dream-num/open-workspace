import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { api as accountsApi, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";
import { startModelStub } from "./support/model-stub.mjs";
import { openProduct, SERVER, startEmpty, tool } from "./support/workspace";

/*
 * Flows (F1, F2; docs/requirements-flows.md): the app and the panel in every app, the flowchart editor, its checks,
 * test runs, runs that fail and resume, sharing, Admin, describing a flow in words and Decide. The mail, the sheet with
 * named columns and the chat of the acceptance scenarios are the stand-ins of the automation module's test fixture
 * (modules/automation/server/fixture.ts); the model is tests/support/model-stub.mjs.
 */

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}
interface Flow { id: string; draftRevision: number; enabled: boolean; definition: Definition; paused?: { reason: string } }
type Definition = { document: object; schedule?: object; input?: object; do: object[] };

const exported = (name: string) => ({ as: `\${ $context + { ${name}: . } }` });
const head = (name: string, title: string) => ({ dsl: "1.0.0", namespace: "default", name, version: "1.0.0", title });
const checkIf = (name: string, when: string, yes: object[], labels = ["Over 1,000", "Otherwise"]) => ({
  [name]: { do: [
    { [`${name}Condition`]: { switch: [{ [`${name}Yes`]: { when, then: `${name}Yes` } }, { [`${name}No`]: { then: `${name}No` } }] } },
    { [`${name}Yes`]: { do: yes, then: "exit", metadata: { label: labels[0] } } },
    { [`${name}No`]: { do: [], metadata: { label: labels[1] } } },
  ] },
});
/** When a mail arrives: read it, add a row to the table, and tell in Chat when it is over 1,000. */
const invoices = (table: string, title = "Invoices"): Definition => ({
  document: head("invoices", title),
  schedule: { on: { one: { with: { type: "flowsfixture.mail.received" } } } },
  do: [
    { read: { call: "flowsfixture.mail.read:1@default", with: { id: "${ $workflow.input[0].data.id }" }, export: exported("read") } },
    { addRow: { call: "flowsfixture.table.row.add:1@default", with: { table, row: { From: "${ $context.read.from }", Amount: "${ $context.read.text | tonumber }" } }, export: exported("addRow") } },
    checkIf("checkIf", "${ $context.addRow.values.Amount > 1000 }", [
      { tell: { call: "flowsfixture.chat.message.send:1@default", with: { space: "finance", text: "${ \"Invoice over 1,000 from \\($context.read.from)\" }" }, export: exported("tell") } },
    ]),
  ],
});

/** Flows left on would start runs in the cases after this one: each case deletes its own. */
async function deleteFlows(request: APIRequestContext) {
  for (const flow of await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) {
    await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } });
  }
}
const until = async (what: string, done: () => Promise<boolean>) => { await expect.poll(done, { message: what, timeout: 20_000 }).toBe(true); };
/** Sets the organization's own value of a setting, or removes it when `value` is left out. */
async function setting(request: APIRequestContext, key: string, value?: unknown) {
  const listed = await capability<{ key: string; own?: { version: number } }[]>(request, "admin.setting.list", { scope: "organization" });
  const version = listed.find((entry) => entry.key === key)?.own?.version ?? 0;
  await capability(request, "admin.setting.change", { key, expectedVersion: version, ...(value === undefined ? {} : { value }) });
}

test.describe("Flows in a workspace of one's own", () => {
  test.beforeEach(startEmpty);
  test.afterEach(async ({ request }) => deleteFlows(request));

  test("FAT-01: Flows opens from the launcher and from the Flows button in Docs, on Discover, My flows and Activity", async ({ page, request }) => {
    await openProduct(page, "Flows");
    const nav = page.getByRole("navigation", { name: "Flows" });
    await expect(nav.getByRole("link", { name: "Discover" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("heading", { name: "Discover", level: 1 })).toBeVisible();
    await nav.getByRole("link", { name: "My flows" }).click();
    await expect(page.getByRole("heading", { name: "My flows", level: 1 })).toBeVisible();
    await nav.getByRole("link", { name: "Activity" }).click();
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();

    // In Docs, the button beside the launcher opens the same app as a panel.
    const doc = await tool(request, "office_document_create", { kind: "doc", name: "Minutes", text: "Agenda" });
    await page.goto(`/#/file/${doc.id}`);
    await page.getByRole("button", { name: "Flows", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "Flows" });
    await expect(panel.getByRole("tab", { name: "Discover" })).toHaveAttribute("aria-selected", "true");
    await expect(panel.getByRole("button", { name: "Use the template Notes for every new spreadsheet" })).toBeVisible();
    await panel.getByRole("tab", { name: "My flows" }).click();
    await expect(panel.getByText("No flows yet.")).toBeVisible();
    await panel.getByRole("tab", { name: "Activity" }).click();
    await expect(panel.getByRole("combobox", { name: "Flow" })).toHaveValue("");
    await panel.getByRole("link", { name: "Open Flows" }).click();
    await expect(page.getByRole("heading", { name: "Activity", level: 1 })).toBeVisible();
  });

  test("FAT-03, FAT-04: steps are added at a + and dragged to another; what no longer fits is flagged on its card, and the flow stays off", async ({ page, request }) => {
    const table = await capability<{ id: string }>(request, "flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount"] });
    const flow = await capability<Flow>(request, "automation.flow.create", { definition: invoices(table.id) });
    await page.goto(`/#/flows/f/${flow.id}`);
    const chart = page.getByRole("list", { name: "Steps" });
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();

    // FAT-04: a step at the + inside the "Over 1,000" path.
    const over = chart.getByRole("region", { name: "Over 1,000" });
    await over.getByRole("button", { name: "Add a step here" }).last().click();
    const add = page.getByRole("dialog");
    await add.getByRole("searchbox", { name: "Search steps" }).fill("list chat message");
    await add.getByRole("button", { name: /^List chat message/ }).click();
    await expect(over.locator(".fl-card")).toHaveCount(2);
    // Its form is open, and the input it needs is flagged until it is filled.
    await expect(page.getByRole("status").filter({ hasText: "1 problem to fix" })).toBeVisible();
    await expect(over.locator(".fl-card").last()).toContainText("List chat message needs space. Fill in space.");
    await page.getByRole("complementary", { name: "Step" }).getByRole("textbox", { name: "space" }).fill("finance");
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();
    // The step that reads the mail is dragged to the end: the chart redraws, and what read its output is flagged.
    // Dragged by its handle onto the + at the end.
    await chart.locator(".fl-card", { has: page.locator('[data-pointer="/do/0/read"]') }).locator(".fl-grip").dragTo(chart.locator(":scope > .fl-plus.last button"));
    await expect(chart.locator(":scope > .fl-node").last()).toContainText("Read mail");
    await expect(page.getByRole("status").filter({ hasText: /problems? to fix/ })).toBeVisible();
    const addRow = chart.locator(".fl-card").filter({ hasText: "Add table row" });
    await expect(addRow).toContainText("read is not available here: the step that gives it is not on every path to this one.");
    // Moved back from the keyboard: nothing is left unconnected, and the checks pass again.
    await chart.locator('[data-pointer="/do/2/read"]').click();
    await page.getByRole("button", { name: "Move up" }).click();
    await expect(chart.locator('[data-pointer="/do/1/read"]')).toBeVisible();
    await page.getByRole("button", { name: "Move up" }).click();
    await expect(chart.locator('[data-pointer="/do/0/read"]')).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();

    // FAT-03: the sheet's column the step writes to is removed; turning the flow on fails on that card.
    await capability(request, "flowsfixture.table.column.remove", { table: table.id, column: "Amount" });
    await page.getByRole("switch").click();
    await expect(page.getByRole("alert").filter({ hasText: "Invoices stays off: a check failed. Invoices has no column Amount any more" })).toBeVisible();
    await expect(page.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    await expect(addRow).toContainText("Invoices has no column Amount any more, which this step writes to. Choose a column Invoices has, or add Amount back to it.");
    await page.getByRole("button", { name: "Checks" }).click();
    await page.getByRole("button", { name: "Go to addRow" }).click();
    await expect(page.getByRole("complementary").getByText("Invoices has no column Amount any more", { exact: false })).toBeVisible();
    expect((await capability<Flow>(request, "automation.flow.get", { id: flow.id })).enabled).toBe(false);
  });

  test("FAT-05: a test run on a real mail shows each card's input and output, and the Chat step asks before sending", async ({ page, request }) => {
    const table = await capability<{ id: string }>(request, "flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount"] });
    const flow = await capability<Flow>(request, "automation.flow.create", { definition: invoices(table.id) });
    await capability(request, "flowsfixture.mail.deliver", { from: "billing@example.com", subject: "Invoice 42", text: "1200" });
    await page.goto(`/#/flows/f/${flow.id}`);
    await page.getByRole("button", { name: "Test run" }).click();
    const side = page.getByRole("complementary", { name: "Test run" });
    await side.getByRole("radio", { name: /Invoice 42/ }).check();
    await side.getByRole("button", { name: "Start test run" }).click();
    const chart = page.getByRole("list", { name: "Steps" });
    await expect(chart.locator(".fl-card").filter({ hasText: "Send chat message" })).toContainText("Waits for you");
    await expect(chart.locator(".fl-card").filter({ hasText: "Read mail" })).toContainText("Done");
    await expect(chart.locator(".fl-card").filter({ hasText: "Add table row" })).toContainText("Previewed");
    await expect(chart.getByRole("region", { name: "Over 1,000" })).toHaveClass(/taken/);
    // The Chat step waits to be confirmed; the preview added no row.
    await expect(side.getByText("This step acts for real. The test run waits for you to say it may.")).toBeVisible();
    expect((await capability<{ rows: unknown[] }>(request, "flowsfixture.table.read", { table: table.id })).rows).toEqual([]);
    await chart.locator('[data-pointer="/do/1/addRow"]').click();
    await expect(side.getByLabel("Input")).toContainText('"Amount": 1200');
    await expect(side.getByLabel("Output")).toContainText('"preview": true');
    await chart.locator(".fl-card").filter({ hasText: "Send chat message" }).getByRole("button").first().click();
    await side.getByRole("button", { name: "Run it for real" }).click();
    await expect(chart.locator(".fl-card").filter({ hasText: "Send chat message" })).toContainText("Done");
    expect((await capability<{ text: string }[]>(request, "flowsfixture.chat.message.list", { space: "finance" })).map((message) => message.text)).toEqual(["Invoice over 1,000 from billing@example.com"]);
  });

  test("FAT-06, FAT-11: a run fails at the step that lost access with what fixes it, resumes from there, and a flow that keeps failing tells once and is paused", async ({ page, request }) => {
    const table = await capability<{ id: string }>(request, "flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount"] });
    const flow = await capability<Flow>(request, "automation.flow.create", { definition: invoices(table.id) });
    await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    await capability(request, "flowsfixture.table.access.set", { table: table.id, person: "local-user", edit: false });
    await capability(request, "flowsfixture.mail.deliver", { from: "a@example.com", subject: "Invoice", text: "500" });
    let failed = "";
    await until("the run to fail", async () => {
      failed = (await capability<{ id: string; state: string }[]>(request, "automation.run.list", { format: "document", flow: flow.id })).find((run) => run.state === "failed")?.id ?? "";
      return Boolean(failed);
    });

    // Activity lists it; its page says what failed, why, and what fixes it, with the button that does it.
    await page.goto("/#/flows/activity");
    await page.getByRole("table").getByRole("link", { name: "Invoices" }).click();
    const step = page.getByRole("complementary", { name: "Step of the run" });
    await expect(step.getByRole("alert")).toContainText("Local user can no longer edit Invoices.");
    await expect(step.getByRole("alert")).toContainText("Ask for access for Local user, then resume the run from this step.");
    await expect(page.getByRole("list", { name: "Steps" }).locator(".fl-card").filter({ hasText: "Read mail" })).toContainText("Done");
    await capability(request, "flowsfixture.table.access.set", { table: table.id, person: "local-user", edit: true });
    await step.getByRole("button", { name: "Resume from this step" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Done" }).first()).toBeVisible();
    const resumed = await capability<{ steps: { name: string; attempt: number }[] }>(request, "automation.run.get", { id: failed });
    expect(resumed.steps.filter((entry) => entry.name !== "checkIfCondition").map((entry) => [entry.name, entry.attempt])).toEqual([["read", 1], ["addRow", 2]]);

    // FAT-11: the organization pauses a flow after twenty failed runs in a row; its owner is told once.
    await setting(request, "automation.pauseAfterFailedRuns", 20);
    await capability(request, "flowsfixture.table.access.set", { table: table.id, person: "local-user", edit: false });
    for (let mail = 0; mail < 20; mail++) await capability(request, "flowsfixture.mail.deliver", { from: `c${mail}@example.com`, subject: "Invoice", text: "1" });
    await until("the flow to be paused", async () => Boolean((await capability<Flow>(request, "automation.flow.get", { id: flow.id })).paused));
    await page.goto("/#/flows/mine");
    const notices = page.getByRole("alert").filter({ hasText: "Invoices was paused" });
    await expect(notices).toHaveCount(1);
    await expect(notices).toContainText("Paused after 20 failed runs in a row. The last failed because: Local user can no longer edit Invoices.");
    await expect(page.getByRole("switch", { name: "Turn Invoices on or off" })).toHaveAttribute("aria-checked", "false");
    const told = await capability<{ events: { data: { id: string } }[] }>(request, "workspace.event.list", { types: ["automation.flow.failing"], limit: 200 });
    expect(told.events.filter((event) => event.data.id === flow.id).length, "told once when it began to fail, and once again when it failed anew").toBe(2);
    await setting(request, "automation.pauseAfterFailedRuns");
  });

  test("FAT-10: an agent drafts and checks a flow over MCP; it is saved off, and the person turns it on in My flows", async ({ page, request }) => {
    const table = await capability<{ id: string }>(request, "flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount"] });
    const made = await tool(request, "automation_flow_create", { definition: invoices(table.id, "Invoices from the agent") }) as Flow;
    expect(made.enabled).toBe(false);
    const checked = await tool(request, "automation_flow_verify", { id: made.id, revision: made.draftRevision }) as { findings: { severity: string }[] };
    expect(checked.findings.filter((finding) => finding.severity === "error")).toEqual([]);
    await page.goto("/#/flows/mine");
    const toggle = page.getByRole("switch", { name: "Turn Invoices from the agent on or off" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
  });

  test("FAT-12: a 50-step flow with three branches is drawn and checked within a second, and read in order as a list", async ({ page, request }) => {
    const list = (index: number) => ({ [`list${index}`]: { call: "flowsfixture.chat.message.list:1@default", with: { space: `space-${index}` }, export: exported(`list${index}`) } });
    const steps: object[] = Array.from({ length: 41 }, (_each, index) => list(index));
    for (let branch = 0; branch < 3; branch++) steps.push(checkIf(`branch${branch}`, `\${ ($context.list${branch} | length) > ${branch} }`, [list(41 + branch * 2), list(42 + branch * 2)], ["Yes", "No"]));
    const flow = await capability<Flow>(request, "automation.flow.create", { definition: { document: head("long", "Fifty steps"), do: steps } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();
    const chart = page.getByRole("list", { name: "Steps" });
    await expect(chart.locator(".fl-card")).toHaveCount(51);
    const timings = await page.evaluate(() => ["ow-flows-chart", "ow-flows-verify"].map((name) => performance.getEntriesByName(name)[0]?.duration ?? -1));
    expect(timings[0]).toBeGreaterThanOrEqual(0);
    expect(timings[0]).toBeLessThan(1000);
    expect(timings[1]).toBeGreaterThanOrEqual(0);
    expect(timings[1]).toBeLessThan(1000);
    // Read by assistive technology as an ordered list: the starter, then each step, with each path a list of its own.
    const items = chart.locator(":scope > li:not([role=none])");
    await expect(items).toHaveCount(45);
    await expect(items.first()).toContainText("Starter");
    await expect(items.nth(1)).toContainText("List chat message");
    await expect(chart.getByRole("region", { name: "Yes" })).toHaveCount(3);
    await expect(chart.getByRole("region", { name: "Yes" }).first().getByRole("listitem")).toHaveCount(2);
  });

  test("a manual flow runs from the panel with the values it asks for (FLW-002), and Admin lists and pauses every flow (FLW-041)", async ({ page, request }) => {
    const table = await capability<{ id: string }>(request, "flowsfixture.table.create", { name: "Ledger", columns: ["Item"] });
    const flow = await capability<Flow>(request, "automation.flow.create", { definition: {
      document: head("ledger", "Add to the ledger"),
      input: { schema: { format: "json", document: { type: "object", required: ["item"], properties: { item: { type: "string" } } } } },
      do: [{ add: { call: "flowsfixture.table.row.add:1@default", with: { table: table.id, row: { Item: "${ $workflow.input.item }" } }, export: exported("add") } }],
    } });
    await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    const doc = await tool(request, "office_document_create", { kind: "doc", name: "Notes", text: "Notes" });
    await page.goto(`/#/file/${doc.id}`);
    await page.getByRole("button", { name: "Flows", exact: true }).click();
    const panel = page.getByRole("complementary", { name: "Flows" });
    await panel.getByRole("tab", { name: "My flows" }).click();
    await panel.getByRole("button", { name: "Run Add to the ledger" }).click();
    await panel.getByLabel("item *").fill("Pens");
    await panel.getByRole("button", { name: "Run", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Add to the ledger", level: 1 })).toBeVisible();
    await expect(page.getByRole("status").filter({ hasText: "Done" }).first()).toBeVisible();
    expect((await capability<{ rows: unknown[] }>(request, "flowsfixture.table.read", { table: table.id })).rows).toEqual([{ Item: "Pens" }]);

    // Admin › Apps › Flows: the flow, whom it runs as and its last run; paused with a reason its owner reads.
    await page.goto("/#/admin/p/automation.flows");
    const row = page.getByRole("row").filter({ hasText: "Add to the ledger" });
    await expect(row).toContainText("Local user");
    await expect(row).toContainText("flowsfixture.table.row.add");
    await row.getByRole("button", { name: "Pause Add to the ledger" }).click();
    await row.getByRole("textbox", { name: "Reason" }).fill("Under review");
    await row.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(row).toContainText("Under review");
    await page.goto("/#/flows/mine");
    await expect(page.getByRole("alert").filter({ hasText: "Add to the ledger was paused: Under review" })).toBeVisible();
  });
});

test.describe("Flows and models", () => {
  let stub: Awaited<ReturnType<typeof startModelStub>>;
  test.beforeAll(async () => { stub = await startModelStub(); });
  test.afterAll(async () => { await stub.close(); });
  test.beforeEach(startEmpty);
  test.afterEach(async ({ request }) => {
    await deleteFlows(request);
    for (const connection of await capability<{ id: string }[]>(request, "models.connection.list")) await capability(request, "models.connection.remove", { id: connection.id });
  });
  const answer = (content: object) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses: [{ content: JSON.stringify(content) }] }),
  });
  async function connect(request: APIRequestContext) {
    const connection = await capability<{ id: string }>(request, "models.connection.create", { preset: "openai-compatible", name: "Stand-in", address: stub.url, key: stub.key });
    await capability(request, "models.connection.test", { id: connection.id });
    await capability(request, "models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
  }

  test("FAT-02: a flow described in words appears as a flowchart, and nothing has run", async ({ page, request }) => {
    await connect(request);
    await answer({ title: "Invoices from mail", definition: {
      document: head("invoices", "Invoices from mail"),
      schedule: { on: { one: { with: { type: "flowsfixture.mail.received" } } } },
      do: [
        { extract: { call: "automation.ai.extract:1@default", with: { text: "${ $workflow.input[0].data.text }", fields: { amount: { type: "number" }, due: { type: "string" } } } } },
        { addRow: { call: "flowsfixture.table.row.add:1@default", with: { table: "invoices", row: { Amount: "${ $context.extract.values.amount }", Due: "${ $context.extract.values.due }" } } } },
        checkIf("checkIf", "${ $context.extract.values.amount > 1000 }", [{ tell: { call: "flowsfixture.chat.message.send:1@default", with: { space: "me", text: "Over 1,000" } } }]),
      ],
    } });
    await page.goto("/#/flows");
    await page.getByRole("textbox", { name: "Describe a flow" }).fill("When a mail with an invoice arrives, extract the amount and due date, add a row to the Invoices sheet, and tell me in Chat if it is over 1,000");
    await page.getByRole("button", { name: "Create", exact: true }).click();
    await expect(page).toHaveURL(/#\/flows\/f\//);
    const id = new URL(page.url()).hash.split("/")[3];
    const chart = page.getByRole("list", { name: "Steps" });
    await expect(chart.locator(":scope > li:not([role=none])")).toHaveCount(4);
    await expect(chart.locator(".fl-card.starter")).toContainText("flowsfixture.mail.received");
    await expect(chart.locator(".fl-card").nth(1)).toContainText("Extract");
    await expect(chart.locator(".fl-card").nth(2)).toContainText("Add table row");
    await expect(chart.locator(".fl-card").nth(3)).toContainText("Check if");
    await expect(chart.getByRole("region", { name: "Over 1,000" }).locator(".fl-card")).toContainText("Send chat message");
    await expect(chart.getByRole("region", { name: "Otherwise" }).locator(".fl-card")).toHaveCount(0);
    await expect(page.getByRole("switch")).toHaveAttribute("aria-checked", "false");
    expect(await capability<unknown[]>(request, "automation.run.list", { format: "document", flow: id })).toEqual([]);
  });

  test("FAT-07, FAT-09: a Decide step's answer and reason show in the run and the path follows it; Copilot's @ runs the flow over MCP", async ({ page, request }) => {
    await connect(request);
    const flow = await capability<Flow>(request, "automation.flow.create", { definition: {
      document: head("complaints", "Is it a complaint?"),
      input: { schema: { format: "json", document: { type: "object", required: ["mail"], properties: { mail: { type: "string" } } } } },
      do: [
        { decide: { call: "automation.ai.decide:1@default", with: { question: "Is this mail a complaint?", context: "${ $workflow.input.mail }" }, export: exported("decide") } },
        checkIf("checkIf", "${ $context.decide.answer == \"yes\" }", [{ note: { set: { complaint: true }, export: exported("note") } }], ["A complaint", "Otherwise"]),
      ],
    } });
    await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    // Copilot lists the flows a person runs, with the values each asks for, and runs one with them (FAT-09).
    const manual = await tool(request, "automation_flow_list", { format: "document", starter: "manual" }) as Flow[];
    expect(manual.map((entry) => entry.id)).toEqual([flow.id]);
    await answer({ answer: "no", reason: "The sender thanks the team." });
    const started = await tool(request, "automation_flow_run", { id: flow.id, mode: "live", input: { mail: "Thank you for the quick help!" } }) as { run: string };
    await page.goto(`/#/flows/r/${started.run}`);
    await expect(page.getByRole("status").filter({ hasText: "Done" }).first()).toBeVisible();
    const chart = page.getByRole("list", { name: "Steps" });
    await expect(chart.getByRole("region", { name: "Otherwise" })).toHaveClass(/taken/);
    await expect(chart.getByRole("region", { name: "A complaint" })).toHaveClass(/not-taken/);
    await chart.locator(".fl-card").filter({ hasText: "Decide" }).getByRole("button").first().click();
    const output = page.getByRole("complementary", { name: "Step of the run" }).getByLabel("Output");
    await expect(output).toContainText('"answer": "no"');
    await expect(output).toContainText('"reason": "The sender thanks the team."');
  });
});

test.describe("Flows shared between people", () => {
  let accounts: Page[];
  test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper"); });
  test.afterAll(async () => { await closeAccounts(accounts ?? []); });

  test("FAT-08: Ada shares a flow with Grace, who copies it; her copy is hers and runs as her", async () => {
    test.setTimeout(120_000);
    const [, ada, grace] = accounts;
    const graceId: string = (await (await grace.request.get(accountsApi("session"))).json()).principal.user.id;
    const stamp = Date.now();
    const notes = await call<{ id: string }>(ada, "office.document.create", { kind: "doc", name: `Ada's notes ${stamp}`, text: "Private" });
    const flow = await call<Flow>(ada, "automation.flow.create", { definition: { document: head("notes", `Read my notes ${stamp}`), do: [
      { readNotes: { call: "office.doc.read:1@default", with: { id: notes.id }, export: exported("readNotes") } },
    ] } });
    await call(ada, "drive.access.grant", { id: flow.id, subject: { kind: "user", id: graceId }, role: "viewer" });

    await visit(grace, "#/flows/mine");
    const row = grace.getByRole("row").filter({ hasText: `Read my notes ${stamp}` });
    await expect(row).toContainText("Shared");
    await expect(row.getByRole("switch")).toBeDisabled();
    await row.getByRole("link", { name: `Read my notes ${stamp}` }).click();
    await expect(grace.getByRole("note").filter({ hasText: "Ada Lovelace shared this flow with you to read." })).toBeVisible();
    await grace.getByRole("button", { name: "Make a copy" }).click();
    await expect(grace.getByRole("textbox", { name: "Flow name" })).toHaveValue(`Copy of Read my notes ${stamp}`);
    await grace.getByRole("switch").click();
    await expect(grace.getByRole("switch")).toHaveAttribute("aria-checked", "true");
    const copy = (await call<{ id: string; name: string; owner: { id: string } }[]>(grace, "automation.flow.list", { format: "document" })).find((entry) => entry.name === `Copy of Read my notes ${stamp}`)!;
    expect(copy.owner.id).toBe(graceId);
    // Her copy runs as her, and Ada's notes are not hers to read.
    const started = await call<{ run: string }>(grace, "automation.flow.run", { id: copy.id, mode: "live" });
    await visit(grace, `#/flows/r/${started.run}`);
    await expect(grace.getByRole("status").filter({ hasText: "As Grace Hopper" })).toContainText("Failed");
    await expect(grace.getByRole("complementary", { name: "Step of the run" }).getByRole("alert")).toContainText("Check that it is still there and that Grace Hopper can open it");
    for (const id of [copy.id]) await call(grace, "automation.flow.delete", { id });
    await call(ada, "automation.flow.delete", { id: flow.id });
  });
});
