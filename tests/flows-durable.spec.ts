import { chooseEvent } from "./support/flow-starter";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Durable runs as a person sees them (F3; EVT-04, FLW-013, FLW-030 to FLW-032): a run that waits for their approval
 * is answered from Activity, and goes on along the path the answer leads to; the editor adds a wait, a wait for an
 * event and a failure path at a + point, each drawn as its card with its form. The scenarios through HTTP and MCP
 * on both databases are in apps/api/src/flows-durable.test.ts. The page here runs as the one local person, so a
 * decision that names nobody is theirs to answer.
 */

async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

const head = (name: string, title: string) => ({ dsl: "1.0.0", namespace: "default", name, version: "1.0.0", title });

test.describe("Durable runs in Flows", () => {
  test.beforeEach(startEmpty);

  test("a review card shows the referenced output without exposing expression syntax", async ({ page, request }) => {
    const { id } = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: head("report", "Review report"),
      do: [
        { prepare: { set: { text: "Weekly report" }, export: { as: "${ $context + { prepare: . } }" } } },
        { review: { call: "automation.decision.ask:1@default", with: { message: "${ $context.prepare.text }" } } },
      ],
    } });
    await page.goto(`/#/flows/f/${id}`);
    const card = page.locator('[data-pointer="/do/1/review"]');
    await expect(card).toContainText("Text from prepare");
    await expect(card).not.toContainText("$context");
  });

  test("a meeting offset keeps the selected calendar, end time and minutes after reloading", async ({ page, request }) => {
    const calendar = (await capability<{ id: string }[]>(request, "calendar.calendar.list"))[0].id;
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: { document: head("after-meeting", "After a meeting"), do: [{ recorded: { set: { seen: true } } }] } });
    await page.goto(`/#/flows/f/${flow.id}`);
    await page.locator('[data-pointer="starter"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await chooseEvent(page, "calendar.occurrence.due");
    await panel.getByRole("combobox", { name: "Calendar", exact: true }).selectOption(calendar);
    await panel.getByLabel("Meeting time").selectOption("end");
    await panel.getByLabel("When to run").selectOption("after");
    await panel.getByLabel("Minutes", { exact: true }).fill("10");
    await expect.poll(async () => (await capability<{ definition: { document: { metadata?: { calendarOffset?: unknown } } } }>(request, "automation.flow.get", { id: flow.id })).definition.document.metadata?.calendarOffset)
      .toEqual({ calendar, anchor: "end", minutes: 10 });
    await page.reload();
    await page.locator('[data-pointer="starter"]').click();
    await expect(panel.getByLabel("Meeting time")).toHaveValue("end");
    await expect(panel.getByLabel("Minutes", { exact: true })).toHaveValue("10");
    const scope = panel.getByLabel("Which meetings");
    await scope.selectOption("one");
    const event = panel.getByRole("textbox", { name: "Event ID" });
    await expect(event).toBeVisible();
    await event.fill("pending-selection");
    const selected = async () => (await capability<{ definition: { schedule: { on: { one: { with: { subject?: string } } } } } }>(request, "automation.flow.get", { id: flow.id })).definition.schedule.on.one.with.subject;
    await expect.poll(selected).toBe("pending-selection");
    await event.fill("");
    await expect.poll(selected).toBe("");
    await scope.selectOption("all");
    await expect.poll(selected).toBeUndefined();
  });
  test.afterEach(async ({ request }) => {
    for (const flow of await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } });
  });

  test("EVT-04: a run waits for the person's approval, which they give from Activity, and the run goes on along the path it leads to", async ({ page, request }) => {
    const table = await capability<{ id: string }>(request, "flowsfixture.table.create", { name: "Payments", columns: ["Amount"] });
    const flow = await capability<{ id: string; draftRevision: number }>(request, "automation.flow.create", { definition: {
      document: head("payments", "Pay after approval"),
      do: [
        { approve: { call: "automation.decision.ask:1@default", with: { message: "Pay the invoice from ERP?" }, export: { as: "${ $context + { approve: . } }" } } },
        { pay: { call: "flowsfixture.table.row.add:1@default", if: "${ $context.approve.approved }", with: { table: table.id, row: { Amount: 1200 } } } },
      ],
    } });
    await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    const started = await capability<{ run: string }>(request, "automation.flow.run", { id: flow.id, mode: "live" });

    // The run's page says what it waits for, on the card and beside it.
    await page.goto(`/#/flows/r/${started.run}`);
    const card = page.locator('[data-pointer="/do/0/approve"]');
    await expect(card).toContainText("Ask for approval");
    await expect(card).toContainText("Pay the invoice from ERP?");
    await expect(card).toContainText("Waiting");
    const detail = page.getByRole("complementary", { name: "Step of the run" });
    await expect(detail.getByText("Waiting for approval")).toBeVisible();
    await expect(detail.getByText(/^Waits for .+ to approve or decline, until /)).toBeVisible();

    // Activity lists what waits for the person's answer, above the runs.
    await page.goto("/#/flows/activity");
    const decisions = page.getByRole("region", { name: "Waiting for your approval" });
    await expect(decisions).toContainText("Pay the invoice from ERP?");
    await expect(decisions.getByRole("link", { name: "Pay after approval" })).toBeVisible();
    await decisions.getByRole("button", { name: "Approve" }).click();
    await expect(decisions).toHaveCount(0);
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect(page.getByRole("row").filter({ hasText: "Pay after approval" })).toContainText("Done");

    // The run took the path the answer led to.
    await page.goto(`/#/flows/r/${started.run}`);
    await expect(page.locator('[data-pointer="/do/1/pay"]')).toContainText("Done");
    expect((await capability<{ rows: unknown[] }>(request, "flowsfixture.table.read", { table: table.id })).rows).toEqual([{ Amount: 1200 }]);
  });

  test("Studio can decide a waiting flow from the embedded approvals inbox", async ({ page, request }) => {
    const flow = await capability<{ id: string; draftRevision: number }>(request, "automation.flow.create", { definition: {
      document: head("review", "Review a draft"),
      do: [{ review: { call: "automation.decision.ask:1@default", with: { message: "Publish this draft?" } } }],
    } });
    await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
    const started = await capability<{ run: string }>(request, "automation.flow.run", { id: flow.id, mode: "live" });
    await page.goto("/#/flows/activity");
    await expect(page.getByRole("region", { name: "Waiting for your approval" })).toContainText("Publish this draft?");
    const rail = page.getByRole("navigation", { name: "Studio" });
    await rail.getByRole("link", { name: "Awaiting me" }).click();
    const item = page.getByRole("article").filter({ hasText: "Publish this draft?" });
    await item.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(item).toHaveCount(0);
    await expect(rail.getByRole("link", { name: "Awaiting me" })).toHaveAttribute("aria-current", "page");
    await rail.getByRole("link", { name: "Flows" }).click();
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await expect(page.getByRole("row").filter({ has: page.locator(`a[href="#/flows/r/${started.run}"]`) })).toContainText("Done");
  });

  test("EVT-04: a person adds a wait, a wait for an event and a failure path at the + points, each with its form", async ({ page, request }) => {
    const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: { document: head("steps", "Wait and watch"), do: [] } });
    await page.goto(`/#/flows/f/${flow.id}`);
    const chart = page.getByRole("list", { name: "Steps" });

    // A wait of an hour, made two days in its form.
    await page.getByRole("button", { name: "Choose a step" }).click();
    let add = page.getByRole("dialog", { name: "Add a step" });
    await add.getByRole("button", { name: /Wait for minutes, hours or days/ }).click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await expect(panel.getByRole("heading", { name: "Wait" })).toBeVisible();
    await panel.getByLabel("Wait for", { exact: true }).fill("2");
    await panel.getByLabel("Unit").selectOption("days");
    await expect(chart.locator(".fl-card").filter({ hasText: "For 2 days" })).toBeVisible();

    await chart.getByRole("button", { name: "Add a step here" }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: /^Wait until a date and time/ }).click();
    await panel.getByLabel("Date and time (UTC)").fill("2027-01-04T09:30");
    await expect(chart.locator(".fl-card").filter({ hasText: "2027-01-04T09:30:00Z" })).toBeVisible();

    await chart.getByRole("button", { name: "Add a step here" }).last().click();
    await page.getByRole("dialog").getByRole("button", { name: /^Filter a list/ }).click();
    await panel.getByLabel("Item field").fill("owner");
    await panel.getByLabel("Value", { exact: true }).fill("Bob");

    // A wait for an event, chosen among the events modules publish.
    await chart.getByRole("button", { name: "Add a step here" }).last().click();
    add = page.getByRole("dialog", { name: "Add a step" });
    await add.getByRole("button", { name: /^Wait for an event/ }).click();
    await expect(panel.getByRole("heading", { name: "Wait for an event" })).toBeVisible();
    await panel.getByLabel("Event", { exact: true }).selectOption("flowsfixture.mail.received");
    await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();

    // A failure path: its steps, and below them those taken when one fails.
    await chart.getByRole("button", { name: "Add a step here" }).last().click();
    add = page.getByRole("dialog", { name: "Add a step" });
    await add.getByRole("button", { name: /^If a step fails/ }).click();
    await expect(chart.getByRole("region", { name: "Try" })).toBeVisible();
    await expect(chart.getByRole("region", { name: "If a step fails" })).toBeVisible();
    await expect(panel.getByText(/When one of them fails for good/)).toBeVisible();

    // Ask for approval sits with the logic, by its own name.
    await chart.getByRole("region", { name: "If a step fails" }).getByRole("button", { name: "Add a step here" }).first().click();
    add = page.getByRole("dialog", { name: "Add a step" });
    await expect(add.getByRole("region", { name: "Logic" }).getByRole("button", { name: /^Ask for approval/ })).toBeVisible();
    await add.getByRole("button", { name: "Close", exact: true }).click();

    // What was made is kept: reading the flow again shows the same cards.
    await page.reload();
    await expect(chart.locator(".fl-card").filter({ hasText: "For 2 days" })).toBeVisible();
    await expect(chart.locator(".fl-card").filter({ hasText: "Wait for an event" })).toBeVisible();
    await chart.locator(".fl-card").filter({ hasText: "Filter a list" }).click();
    await expect(panel.getByLabel("Item field")).toHaveValue("owner");
    await expect(panel.getByLabel("Value", { exact: true })).toHaveValue("Bob");
    await expect(chart.getByRole("region", { name: "Try" })).toBeVisible();
  });
});
