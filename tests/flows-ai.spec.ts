import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { resetPreferences, setLanguage } from "./support/localization";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Flows from words, and AI steps (F2; docs/requirements-flows.md): describing a flow on Discover, the templates, the
 * AI steps in the picker and a Decide step's answer in a run, and running a flow from Copilot by its name. The model
 * is the stand-in of support/model-stub.mjs, told what to answer: no real provider is called. The mail, the sheet and
 * the chat are the stand-ins of the automation module's test fixture.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
let connection: string;
/** What the stand-in answers next, in order: a JSON value as a model would write it, or `{ toolCalls }`, or `{ say }`. */
const script = (responses: object[]) => fetch(`http://127.0.0.1:${stub.port}/stub/script`, {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ model: "gpt-4.1", responses: responses.map((response) => "toolCalls" in response ? response : "say" in response ? { text: (response as { say: string }).say } : { text: JSON.stringify(response) }) }),
});
async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}
async function chatTexts(request: APIRequestContext, space: string) {
  const messages = await capability<{ text: string }[]>(request, "flowsfixture.chat.message.list", { space });
  return messages.map(message => message.text);
}
interface Flow { id: string; draftRevision: number; enabled: boolean; name: string }
const exported = (name: string) => ({ as: `\${ $context + { ${name}: . } }` });
const head = (name: string, title: string) => ({ dsl: "1.0.0", namespace: "default", name, version: "1.0.0", title });
async function deleteFlows(request: APIRequestContext) {
  for (const flow of await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })) {
    await request.post(`${SERVER}/workspace-api/capabilities/automation.flow.delete`, { data: { id: flow.id } });
  }
}
/** Turns one of the module's uses of a model on or off, as an administrator does in Admin › Apps › AI models. */
async function use(request: APIRequestContext, id: string, enabled: boolean) {
  const { uses } = await capability<{ uses: { id: string; version: number }[] }>(request, "models.use.list");
  await capability(request, "models.use.update", { use: id, expectedVersion: uses.find((entry) => entry.id === id)!.version, enabled });
}
// Copilot is turned on too: FAT-09 runs a flow from its composer.
const FLOW_FEATURES = ["automation.aiSteps", "automation.flowResearch", "automation.flowDrafts", "copilot.assistant"];
const chart = (page: Page) => page.getByRole("list", { name: "Steps" });
const card = (page: Page, pointer: string) => chart(page).locator(".fl-card", { has: page.locator(`[data-pointer="${pointer}"]`) });

test.beforeAll(async ({ request }) => {
  stub = await startModelStub();
  const made = await capability<{ id: string }>(request, "models.connection.create", { preset: "openai-compatible", name: "Flows stand-in", address: stub.url, key: STUB_KEY });
  connection = made.id;
  await capability(request, "models.connection.test", { id: connection });
  await capability(request, "models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } });
  // A default is only proposed (decision 0054): the flows' AI features are turned on with it.
  await turnOnWithDefaults((id, input) => capability(request, id, input), FLOW_FEATURES);
});
test.afterAll(async ({ request }) => {
  await turnOff((id, input) => capability(request, id, input), FLOW_FEATURES);
  await capability(request, "models.connection.remove", { id: connection });
  await stub.close();
});
test.beforeEach(async ({ request }) => {
  await startEmpty({ request });
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});
test.afterEach(async ({ request }) => deleteFlows(request));

test("FAT-02: Ada describes a flow and its flowchart appears: the mail starter, Extract, Add row, a Check if with two paths and a Chat message on one; nothing has run", async ({ page, request }) => {
  const previousMessages = await chatTexts(request, "finance");
  await capability(request, "flowsfixture.table.create", { name: "Invoices", columns: ["From", "Amount", "Due"] });
  await script([{
    name: "Invoices over 1,000",
    starter: { kind: "event", event: "flowsfixture.mail.received" },
    steps: [
      { kind: "step", name: "extract", function: "automation.ai.extract", input: { text: "${ $workflow.input[0].data.text }", fields: { amount: { type: "number" }, due: { type: "date" } } } },
      { kind: "step", name: "addRow", function: "flowsfixture.table.row.add", input: { row: { Amount: "${ $context.extract.values.amount }", Due: "${ $context.extract.values.due }" } } },
      { kind: "checkIf", when: "${ $context.extract.values.amount > 1000 }", yes: { label: "Over 1,000", steps: [{ kind: "step", name: "tell", function: "flowsfixture.chat.message.send", input: { space: "finance", text: "An invoice over 1,000 arrived." } }] }, otherwise: { label: "Otherwise", steps: [] } },
    ],
  }]);
  await page.goto("/#/flows");
  const describe = page.getByRole("form", { name: "Describe a flow" });
  await expect(describe.getByRole("button", { name: "Create" })).toBeDisabled();
  await describe.getByRole("textbox", { name: "Describe a flow" }).fill("when a mail with an invoice arrives, extract the amount and due date, add a row to the Invoices sheet, and tell me in Chat if it is over 1,000");
  await describe.getByRole("button", { name: "Create" }).click();

  // The editor opens on the proposal as a flowchart, named, and off.
  await expect(page).toHaveURL(/#\/flows\/f\/[0-9a-f-]+$/, { timeout: 30_000 });
  await expect(page.getByRole("textbox", { name: "Flow name" })).toHaveValue("Invoices over 1,000");
  await expect(chart(page).locator(".fl-starter")).toContainText("A mail arrived in the test mailbox");
  await expect(card(page, "/do/0/extract")).toContainText("Extract");
  await expect(card(page, "/do/0/extract")).toContainText("AI");
  await expect(card(page, "/do/1/addRow")).toContainText("Add table row");
  const over = chart(page).getByRole("region", { name: "Over 1,000" });
  await expect(over.locator(".fl-card")).toHaveCount(1);
  await expect(over.locator(".fl-card")).toContainText("Send chat message");
  await expect(chart(page).getByRole("region", { name: "Otherwise" })).toBeVisible();
  // What the model could not know is flagged on its card, as on a flow made by hand, and the flow cannot be turned on yet.
  await expect(card(page, "/do/1/addRow")).toContainText("Add table row needs table. Fill in table.");
  const power = page.getByRole("switch", { name: "Turn on" });
  await expect(power).toHaveAttribute("aria-checked", "false");
  await expect(power).toBeDisabled();
  const [flow] = await capability<Flow[]>(request, "automation.flow.list", { format: "document" });
  expect(page.url()).toContain(`#/flows/f/${flow.id}`);
  expect([flow.name, flow.enabled]).toEqual(["Invoices over 1,000", false]);
  // Drafting this flow started no run and sent no message.
  expect(await capability(request, "automation.run.list", { format: "document", flow: flow.id })).toEqual([]);
  expect(await chatTexts(request, "finance")).toEqual(previousMessages);
});

test("an unavailable start prompts for clarification in the current language without saving a flow", async ({ page, request }) => {
  for (const [locale, description, help] of [
    ["en-US", "Daily at 27:80 list notes", "When should this flow run?"],
    ["zh-CN", "每天 27:80 列出笔记", "什么时候运行？"],
    ["en-US", "List knowledge facts valid on 2025-02-29", "For a historical lookup"],
    ["zh-CN", "查询知识库中 2025-02-29 有效的事实", "历史查询只读取工作区内保留的记录"],
  ]) {
    await setLanguage(request, locale);
    try {
      await page.goto("/#/flows");
      await page.reload();
      const form = page.locator("form.fl-describe");
      const prompt = form.getByRole("textbox");
      await prompt.fill(description);
      await form.locator('button[type="submit"]').click();
      await expect(form.getByRole("alert")).toContainText(help);
      await expect(prompt).toHaveValue(description);
      await expect(prompt).toBeFocused();
      await prompt.fill("Daily at 09:30 list notes");
      await expect(form.getByRole("alert")).toHaveCount(0);
      expect(await capability(request, "automation.flow.list", { format: "document" })).toEqual([]);
    } finally {
      await resetPreferences({ request });
    }
  }
});

test("where no model serves it, describing a flow is shown disabled with the reason", async ({ page, request }) => {
  await use(request, "automation.draft", false);
  try {
    await page.goto("/#/flows");
    const describe = page.getByRole("form", { name: "Describe a flow" });
    await expect(describe.getByRole("textbox", { name: "Describe a flow" })).toBeDisabled();
    await expect(describe).toContainText("Flows from words is turned off for your organization.");
    await expect(page.getByRole("button", { name: "Start from scratch" })).toBeEnabled();
  } finally {
    await use(request, "automation.draft", true);
  }
});

test("Studio keeps the same rail across Flows, Skills, Approvals, Connections and browser history", async ({ page }) => {
  await page.goto("/#/flows/mine");
  const rail = page.getByRole("navigation", { name: "Studio", exact: true });
  const link = (name: string) => rail.getByRole("link", { name, exact: true });
  await expect(rail.getByRole("link")).toHaveText(["Discover", "Flows", "Capability library", "Skills", "Awaiting me", "Connections"]);
  await page.getByRole("navigation", { name: "Flows" }).getByRole("link", { name: "Activity" }).click();
  await expect(link("Flows")).toHaveAttribute("aria-current", "page");
  await link("Skills").click();
  await expect(page).toHaveURL(/#\/flows\/skills$/);
  await expect(page.getByRole("heading", { name: "Skills", level: 1 })).toBeVisible();
  const templates = page.getByRole("region", { name: "Templates", exact: true });
  await expect(templates.getByRole("listitem")).toHaveCount(6);
  await templates.getByRole("button", { name: "View more" }).click();
  await expect(templates.getByRole("listitem").nth(6)).toBeVisible();
  await templates.getByRole("button", { name: "View less" }).click();
  await expect(templates.getByRole("listitem")).toHaveCount(6);
  await page.getByRole("main").getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("form", { name: "New skill" }).getByRole("button", { name: "Cancel" }).click();
  await expect(page).toHaveURL(/#\/flows\/skills$/);
  await link("Awaiting me").click();
  await expect(page).toHaveURL(/#\/flows\/approvals$/);
  await expect(link("Awaiting me")).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Awaiting me", level: 1 })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Status" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open Approval Center" })).toHaveAttribute("href", "#/approvals");
  await expect(page.getByRole("button", { name: "New request" })).toHaveCount(0);
  await expect(page.getByRole("navigation", { name: "Approvals navigation" })).toHaveCount(0);
  await page.getByRole("button", { name: "Close navigation rail" }).click();
  await expect(link("Awaiting me")).toHaveCSS("width", "44px");
  await link("Connections").click();
  await expect(page).toHaveURL(/#\/flows\/connections$/);
  await expect(link("Connections")).toHaveAttribute("aria-current", "page");
  await expect(link("Connections")).toHaveCSS("width", "44px");
  await page.goBack();
  await expect(link("Awaiting me")).toHaveAttribute("aria-current", "page");
  await page.goBack();
  await expect(link("Skills")).toHaveAttribute("aria-current", "page");
  await expect(link("Skills")).toHaveCSS("width", "44px");
  await page.goForward();
  await expect(link("Awaiting me")).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "Open navigation rail" }).click();
  await expect(link("Awaiting me")).toHaveCSS("width", "218px");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Awaiting me", level: 1 })).toBeVisible();
  await link("Discover").click();
  await expect(page.getByRole("heading", { name: "Automate your work", level: 1 })).toBeVisible();
});

test("Slack keeps the Studio rail inside its sidebar and the editor keeps its labels", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.goto("/?pack=slack#/flows/skills");
  const rail = page.getByRole("navigation", { name: "Studio", exact: true });
  await expect(rail.getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");
  expect(await rail.evaluate(nav => nav.scrollWidth <= nav.clientWidth && nav.clientWidth <= nav.parentElement!.clientWidth)).toBe(true);
  await page.locator(".fl-shell").getByRole("button", { name: "Create", exact: true }).first().click();
  await page.getByRole("button", { name: "New flow", exact: true }).click();
  await expect(page.getByRole("button", { name: "Choose a step" })).toBeVisible();
  await expect(rail.getByText("Flows", { exact: true })).toBeVisible();
  await rail.getByRole("link", { name: "Awaiting me" }).click();
  await expect(page.getByRole("heading", { name: "Awaiting me", level: 1 })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(rail.getByRole("link", { name: "Skills" })).toBeVisible();
  // Compact navigation moves Create out of the sidebar header and into the row of tabs.
  await expect(rail.getByRole("button", { name: "Create", exact: true })).toBeVisible();
  await expect.poll(async () => {
    const banner = await page.getByTestId("slack-topbar").boundingBox();
    const tabs = await rail.boundingBox();
    return banner && tabs ? Math.abs(tabs.y - banner.y - banner.height) : Infinity;
  }).toBeLessThan(12);
});

test("Create opens the new skill form or a blank flow from Discover", async ({ page }) => {
  const rail = page.getByRole("navigation", { name: "Studio", exact: true });
  await page.goto("/#/flows");
  await rail.getByRole("button", { name: "Create", exact: true }).click();
  await rail.getByRole("link", { name: "New skill" }).click();
  await expect(page).toHaveURL(/#\/flows\/skills\/new$/);
  await expect(rail.getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("form", { name: "New skill" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("form", { name: "New skill" })).toBeVisible();
  await page.goto("/#/flows");
  await rail.getByRole("button", { name: "Create", exact: true }).click();
  await rail.getByRole("button", { name: "New flow" }).click();
  await expect(page.getByRole("button", { name: "Choose a step" })).toBeVisible();
});

test("a template becomes a flow that is off, opened as its flowchart", async ({ page, request }) => {
  await page.goto("/#/flows");
  const featured = page.getByRole("region", { name: "Featured templates" });
  const title = await featured.getByRole("heading").innerText();
  await featured.getByRole("button", { name: "Next template" }).click();
  await expect(featured.getByRole("heading")).not.toHaveText(title);
  await featured.getByRole("button", { name: "Previous template" }).click();
  await expect(featured.getByRole("heading")).toHaveText(title);
  await page.getByRole("group", { name: "Template categories" }).getByRole("button", { name: "With AI" }).click();
  await expect(page.getByRole("region", { name: "Files", exact: true })).toHaveCount(0);
  const withAi = page.getByRole("region", { name: "With AI" });
  await expect(withAi.getByRole("heading", { name: "Summarize a text into a document" })).toBeVisible();
  await expect(withAi.getByRole("listitem").filter({ hasText: "Write a one-page brief" }).first()).toContainText("Write the brief as a document");
  const cardMarks = withAi.getByRole("listitem").filter({ has: page.getByRole("heading", { name: "Summarize a text into a document" }) }).getByRole("img");
  await expect(cardMarks).toHaveAccessibleName("Started by a person · Summarize · Docs");
  await withAi.getByRole("button", { name: "Use template Summarize a text into a document" }).click();
  await expect(page).toHaveURL(/#\/flows\/f\/[0-9a-f-]+$/);
  await expect(page.getByRole("textbox", { name: "Flow name" })).toHaveValue("Summarize a text into a document");
  await expect(card(page, "/do/0/summarize")).toContainText("Summarize");
  await expect(card(page, "/do/1/createDocument")).toContainText("Create an Office file");
  await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();
  const [flow] = await capability<Flow[]>(request, "automation.flow.list", { format: "document" });
  expect(flow.enabled).toBe(false);
});

test("Studio suggests a step only on request, keeps private inputs local and falls back on an unknown answer", async ({ page, request }) => {
  const flow = await capability<Flow>(request, "automation.flow.create", { definition: {
    document: head("local", "Private title"), schedule: { on: { one: { with: { type: "mail.message.arrived" } } } }, do: [],
  } });
  const goal = "Split into two paths";
  await script([{ suggestions: [{ id: "unknown", reason: "Missing" }] }, { suggestions: [{ id: "checkIf", reason: "Choose a path." }] }]);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/#/flows/f/${flow.id}`);
  await page.getByRole("button", { name: "Choose a step" }).click();
  const picker = page.getByRole("dialog", { name: "Add a step" });
  await picker.getByRole("button", { name: "Suggest with AI" }).click();
  await picker.getByRole("textbox", { name: "What should the next step do?" }).fill(goal);
  expect(await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()).toEqual([]);
  const submitted = page.waitForRequest(item => item.url().endsWith("/automation.step.suggest"));
  const submit = picker.getByRole("button", { name: "Suggest", exact: true });
  await submit.click();
  expect((await submitted).postDataJSON()).toEqual({ goal, starter: "mail.message.arrived", previous: [] });
  await expect(picker.getByRole("status").filter({ hasText: "No AI match" })).toBeVisible();
  await expect(picker.getByRole("region", { name: "Suggested next steps" })).toBeVisible();
  await submit.click();
  const result = picker.getByRole("region", { name: "AI suggestions" });
  await expect(result).toContainText("Choose a path.");
  await expect(result.locator(".fl-option-title")).toHaveText(["Check if"]);
  await result.getByRole("button", { name: /^Check if/ }).click();
  await expect(picker).toHaveCount(0);
});

test("Studio suggests available AI steps without calling a model and respects the administrator's switch", async ({ page, request }) => {
  const flow = await capability<Flow>(request, "automation.flow.create", { definition: {
    document: head("mail", "Incoming mail"), schedule: { on: { one: { with: { type: "mail.message.arrived" } } } }, do: [],
  } });
  await page.goto(`/#/flows/f/${flow.id}`);
  const choose = page.getByRole("button", { name: "Choose a step" });
  const suggested = page.getByRole("region", { name: "Suggested next steps" });
  await choose.click();
  await expect(suggested.locator(".fl-option-title")).toHaveText(["Summarize", "Extract", "Check if"]);
  await expect(page.getByRole("dialog").getByRole("button", { name: /^Summarize/ })).toHaveCount(1);
  await use(request, "automation.step", false);
  try {
    await page.reload();
    await choose.click();
    await expect(suggested.locator(".fl-option-title")).toHaveText(["Check if", "Add a record"]);
    expect(await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json()).toEqual([]);
  } finally {
    await use(request, "automation.step", true);
  }
});

test("FAT-15: the picker offers the AI steps by name, and not the one whose feature an administrator turned off", async ({ page, request }) => {
  const flow = await capability<Flow>(request, "automation.flow.create", { definition: { document: head("picker", "Picker"), do: [] } });
  await page.goto(`/#/flows/f/${flow.id}`);
  await page.getByRole("button", { name: "Choose a step" }).click();
  const add = page.getByRole("dialog");
  const ai = add.getByRole("region", { name: "AI" });
  for (const name of ["Ask", "Extract", "Summarize", "Classify", "Write", "Decide", "Write a document", "Research"]) await expect(ai.getByRole("button", { name: new RegExp(`^${name}\\b`) }).first()).toBeVisible();
  await ai.getByRole("button", { name: /^Decide/ }).click();
  // The step's form is made from what it takes: the author's question, and the material the model reads as data.
  const panel = page.getByRole("complementary", { name: "Step" });
  await expect(panel.getByRole("heading", { name: "Decide" })).toBeVisible();
  await panel.getByRole("textbox", { name: "question", exact: true }).fill("Is this mail a complaint?");
  await expect(card(page, "/do/0/aiDecide")).toContainText("Decide");
  await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();

  await use(request, "automation.research", false);
  try {
    await page.reload();
    await chart(page).getByRole("button", { name: "Add a step here" }).last().click();
    const again = page.getByRole("dialog").getByRole("region", { name: "AI" });
    await expect(again.getByRole("button", { name: /^Decide/ })).toBeVisible();
    await expect(again.getByRole("button", { name: /^Research/ })).toHaveCount(0);
  } finally {
    await use(request, "automation.research", true);
  }
});

test("FAT-07: a Decide step's answer and its reason show in the run, and the path taken follows it", async ({ page, request }) => {
  const previousMessages = await chatTexts(request, "support");
  const flow = await capability<Flow>(request, "automation.flow.create", { definition: {
    document: head("complaints", "Complaints"),
    schedule: { on: { one: { with: { type: "flowsfixture.mail.received" } } } },
    do: [
      { read: { call: "flowsfixture.mail.read:1@default", with: { id: "${ $workflow.input[0].data.id }" }, export: exported("read") } },
      { decide: { call: "automation.ai.decide:1@default", with: { question: "Is this mail a complaint?", material: "${ $context.read.text }" }, export: exported("decide") } },
      { checkIf: { do: [
        { checkIfCondition: { switch: [{ checkIfYes: { when: "${ $context.decide.decision == true }", then: "checkIfYes" } }, { checkIfNo: { then: "checkIfNo" } }] } },
        { checkIfYes: { do: [{ tell: { call: "flowsfixture.chat.message.send:1@default", with: { space: "support", text: "A complaint arrived." }, export: exported("tell") } }], then: "exit", metadata: { label: "A complaint" } } },
        { checkIfNo: { do: [], metadata: { label: "Otherwise" } } },
      ] } },
    ],
  } });
  await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
  await script([{ decision: true, reason: "The sender is angry and asks for a refund." }]);
  await capability(request, "flowsfixture.mail.deliver", { from: "eve@example.com", subject: "Order 7", text: "It arrived broken again. I want my money back." });
  const runs = () => capability<{ id: string; state: string }[]>(request, "automation.run.list", { format: "document", flow: flow.id });
  await expect.poll(async () => (await runs())[0]?.state, { timeout: 20_000 }).toBe("done");

  await page.goto(`/#/flows/r/${(await runs())[0].id}`);
  await chart(page).locator('[data-pointer="/do/1/decide"]').click();
  const details = page.getByRole("complementary", { name: "Step of the run" });
  await expect(details.getByText("Decided: yes")).toBeVisible();
  await expect(details.getByText("The sender is angry and asks for a refund.", { exact: true })).toBeVisible();
  // The path the decision chose ran; the other did not.
  await expect(card(page, "/do/2/checkIf/do/1/checkIfYes/do/0/tell")).toContainText("Done");
  expect(await chatTexts(request, "support")).toEqual([...previousMessages, "A complaint arrived."]);
});

test("Studio links an enabled manual flow to a skill and Copilot runs it with named data (FAT-09, WAT-29)", async ({ page, request }) => {
  const name = `Send digest ${Date.now()}`;
  const title = "Digest [team]";
  const previous = await chatTexts(request, "team");
  const definition = {
    document: head("digest", title),
    input: { schema: { format: "json", document: { type: "object", required: ["topic"], properties: { topic: { type: "string" } } } } },
    do: [{ post: { call: "flowsfixture.chat.message.send:1@default", with: { space: "team", text: "${ $workflow.input.topic }" }, export: exported("post") } }],
  };
  const flow = await capability<Flow>(request, "automation.flow.create", { definition });
  await capability(request, "automation.flow.create", { definition: { ...definition, document: head("draft", "Draft only") } });
  await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
  await page.goto("/#/flows/skills/new");
  const draft = page.getByRole("form", { name: "New skill" });
  await draft.getByRole("textbox", { name: "Name" }).fill(name);
  await draft.getByRole("textbox", { name: "When it applies" }).fill("When asked to deliver a digest.");
  const instructions = "Use the supplied topic to run the team digest.";
  await draft.getByRole("textbox", { name: "Instructions" }).fill(instructions);
  await draft.getByRole("button", { name: "Add a flow" }).click();
  const option = draft.getByRole("button", { name: /Digest \[team\]/ });
  await expect(option).toContainText("Inputs: topic");
  await expect(draft.getByText("Draft only")).toHaveCount(0);
  await option.click();
  await draft.getByRole("button", { name: "Create" }).click();
  const editor = page.getByRole("region", { name });
  const toggle = editor.getByRole("switch");
  await toggle.click();
  await expect(toggle).toBeChecked();
  await page.reload();
  await expect(editor.getByRole("textbox", { name: "Instructions" })).toHaveValue(instructions);
  await expect(editor.getByText("Inputs: topic")).toBeVisible();
  const skillUrl = page.url();
  const skills = await capability<{ id: string; name: string }[]>(request, "copilot.skill.list");
  const skill = skills.find(entry => entry.name === name)!;
  expect(await capability(request, "automation.run.list", { format: "document", flow: flow.id })).toEqual([]);

  await page.goto("/#/copilot");
  const composer = page.getByRole("textbox", { name: /^Ask / });
  await script([
    { toolCalls: [{ name: "read_workspace_context", arguments: { source: "skills" } }] },
    { toolCalls: [{ name: "read_workspace_context", arguments: { source: "skill/" + skill.id } }] },
    { toolCalls: [{ name: "automation_flow_get", arguments: { id: flow.id, revision: flow.draftRevision } }] },
    { toolCalls: [{ name: "automation_flow_run", arguments: { id: flow.id, mode: "live", manualRevision: flow.draftRevision, input: { topic: "Budget" } } }] },
    { say: "Queued the team digest." },
  ]);
  await composer.fill(`@${name} Budget`);
  await composer.press("Enter");
  await expect(page.getByRole("note").filter({ hasText: `Skill used: ${name}` })).toBeVisible();
  await expect.poll(() => chatTexts(request, "team"), { timeout: 20_000 }).toEqual([...previous, "Budget"]);
  const requests = await (await fetch(`http://127.0.0.1:${stub.port}/stub/requests`)).json() as { tools: string[]; messages?: { role: string; content: unknown }[] }[];
  const turns = requests.filter(r => r.messages?.some(m => m.role === "user" && JSON.stringify(m.content).includes(name)));
  for (const turn of turns) {
    expect([...turn.tools].sort()).toEqual(["automation_flow_get", "automation_flow_run", "find_workspace_tools", "read_workspace_context"]);
  }
  expect(JSON.stringify(turns[0].messages)).not.toContain(instructions);
  const directory = JSON.stringify(turns[1].messages?.at(-1)?.content);
  expect(directory).toContain("skill/" + skill.id);
  expect(directory).toContain("linkedFlow");
  expect(directory).not.toContain(instructions);
  expect(directory).not.toContain(flow.id);
  const body = JSON.stringify(turns[2].messages?.at(-1)?.content);
  expect(body).toContain(instructions);
  expect(body).toContain(flow.id);

  await capability(request, "automation.flow.turnoff", { id: flow.id });
  await page.goto(skillUrl);
  await expect(editor.getByText(/Unavailable. Check/)).toBeVisible();
  await editor.getByRole("button", { name: `Remove ${title}` }).click();
  await editor.getByRole("button", { name: "Save", exact: true }).click();
  await expect(editor.getByRole("status")).toHaveText("Saved.");
  await page.reload();
  await expect(editor.getByRole("button", { name: `Remove ${title}` })).toHaveCount(0);
  await toggle.click();
  await expect(toggle).not.toBeChecked();
});

test("FAT-09: in Copilot, Ada types @ and a flow's name; Copilot asks for the value the flow needs and runs it", async ({ page, request }) => {
  const previousMessages = await chatTexts(request, "team");
  const flow = await capability<Flow>(request, "automation.flow.create", { definition: {
    document: head("digest", "Weekly digest"),
    input: { schema: { format: "json", document: { type: "object", required: ["topic"], properties: { topic: { type: "string", description: "What the digest is about." } } } } },
    do: [{ post: { call: "flowsfixture.chat.message.send:1@default", with: { space: "team", text: "${ \"Digest: \\($workflow.input.topic)\" }" }, export: exported("post") } }],
  } });
  await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
  await page.goto("/#/flows/mine");
  await page.locator('button[data-panel="copilot"]').click();
  const panel = page.getByRole("complementary", { name: /^Ask / });
  const composer = panel.getByRole("textbox", { name: /^Ask / });

  await script([{ toolCalls: [{ name: "automation_flow_list", arguments: { format: "document", starter: "manual" } }] }, { say: "Weekly digest needs a topic. What should it be about?" }]);
  await composer.fill("@Weekly dig");
  await panel.getByRole("option", { name: "Weekly digest Manual flow" }).click();
  await expect(composer).toHaveValue("@Weekly digest ");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel.getByText("Weekly digest needs a topic. What should it be about?")).toBeVisible({ timeout: 30_000 });
  expect(await capability(request, "automation.run.list", { format: "document", flow: flow.id })).toEqual([]);

  await script([{ toolCalls: [{ name: "automation_flow_run", arguments: { id: flow.id, mode: "live", input: { topic: "Budget" } } }] }, { say: "Weekly digest is running." }]);
  await composer.fill("Budget");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await expect(panel.locator('.cp-step[data-capability="automation.flow.run"]')).toBeVisible({ timeout: 30_000 });
  await expect(panel.getByText(/The flow was queued/)).toBeVisible({ timeout: 30_000 });
  await expect.poll(() => chatTexts(request, "team"), { timeout: 20_000 }).toEqual([...previousMessages, "Digest: Budget"]);
});

test("the assistant panel opens the saved draft for review", async ({ page, request }) => {
  const definition = { document: head("review", "Review draft"), do: [{ wait: { wait: { seconds: 1 } } }] };
  await script([{ toolCalls: [{ name: "automation_flow_create", arguments: { definition } }] }, { say: "Your draft is ready." }]);
  await page.goto("/#/flows/mine");
  await page.locator('button[data-panel="copilot"]').click();
  const panel = page.getByRole("complementary", { name: /^Ask / });
  await panel.getByRole("textbox", { name: /^Ask / }).fill("Save a manual flow that waits one second for me to review.");
  await panel.getByRole("button", { name: "Send", exact: true }).click();
  await panel.getByRole("link", { name: "Preview Flow draft" }).click({ timeout: 30_000 });
  await expect(page.getByRole("textbox", { name: "Flow name" })).toHaveValue("Review draft");
  const [flow] = await capability<Flow[]>(request, "automation.flow.list", { format: "document" });
  expect(flow.enabled).toBe(false);
});
