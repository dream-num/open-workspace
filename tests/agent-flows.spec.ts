import { expect, test, type APIRequestContext } from "@playwright/test";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { resetPreferences, setLanguage } from "./support/localization";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * The Workspace Agent and flows as a person sees them (WA4): in the editor a flow starts "When my agent decides", with
 * a condition, what the agent watches and the hours it may run within; once something it watches changes and both
 * hold, the run waits under For me as a proposal on the Agent page, and the flow's page says what the agent decided
 * and why (WAT-14); the step "Ask my agent" is named as one and takes the shape of its answer (WAT-15); a person
 * chooses which flows' approvals their agent gives for them. The scenarios through HTTP and MCP on both databases
 * are apps/api/src/agent-flows.test.ts; WAT-16 is held there, since the proposal it makes is shown as any other.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
let connection: string;
const FEATURES = ["copilot.assistant", "copilot.agentWork"];
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
async function capability<T = any>(request: APIRequestContext, id: string, input: object = {}): Promise<{ status: number; body: T }> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  return { status: response.status(), body: await response.json() as T };
}
const ok = (request: APIRequestContext) => async (id: string, input: object) => {
  const answer = await capability(request, id, input);
  expect(answer.status, `${id}: ${JSON.stringify(answer.body)}`).toBe(200);
  return answer.body;
};
const head = (name: string, title: string, metadata?: Record<string, unknown>) => ({ dsl: "1.0.0", namespace: "default", name, version: "1.0.0", title, ...(metadata ? { metadata } : {}) });

test.describe("The Workspace Agent and flows", () => {
  test.beforeAll(async ({ request }) => {
    stub = await startModelStub();
    const made = await capability(request, "models.connection.create", { preset: "openai-compatible", name: "Agent flows stand-in", address: stub.url, key: STUB_KEY });
    expect(made.status).toBe(200);
    connection = made.body.id;
    await capability(request, "models.connection.test", { id: connection });
    expect((await capability(request, "models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } })).status).toBe(200);
    expect((await capability(request, "models.default.set", { kind: "fast", model: { connection, model: "gpt-4.1-mini" } })).status).toBe(200);
    await turnOnWithDefaults(ok(request), FEATURES);
  });
  test.afterAll(async ({ request }) => {
    await turnOff(ok(request), ["copilot.agentWork"]);
    await capability(request, "models.connection.remove", { id: connection });
    await stub.close();
  });
  test.beforeEach(async ({ request }) => {
    await startEmpty({ request });
    await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
    await capability(request, "copilot.agent.get");
    // What an earlier run left waiting for the person's decision is declined, so that each test sees its own (AP3).
    const left = (await capability<{ id: string }[]>(request, "workspace.request.list", { role: "decider" })).body;
    for (const asked of Array.isArray(left) ? left : []) await capability(request, "workspace.request.decide", { id: asked.id, decision: "decline" });
  });
  test.afterEach(async ({ request }) => {
    for (const flow of (await capability<{ id: string }[]>(request, "automation.flow.list", { format: "document" })).body) await capability(request, "automation.flow.delete", { id: flow.id });
  });

  test("WAT-14: a flow starts when the agent decides; once both hold, under For me the run waits as a proposal, and the flow's page and the Agent page give the reasons and sources", async ({ page, request }) => {
    const contract = (await capability<{ id: string }>(request, "office.document.create", { kind: "doc", name: "Acme contract" })).body.id;
    const space = `finance-${contract}`;
    const made = await capability<{ id: string; draftRevision: number }>(request, "automation.flow.create", { definition: {
      document: head("send-signed-contract", "Send the signed contract to finance", { agentStarter: { condition: "When the customer has signed and legal has approved.", window: { hours: 24 } } }),
      schedule: { on: { any: [{ with: { type: "files.file.changed", subject: contract } }] } },
      do: [{ tell: { call: "flowsfixture.chat.message.send:1@default", with: { space, text: "The signed Acme contract is ready." } } }],
    } });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect((await capability(request, "automation.flow.turnon", { id: made.body.id, revision: made.body.draftRevision })).status).toBe(200);

    // Something it watches changes, and both hold: sending to the space reaches others, so Ada is asked.
    await script([
      { toolCalls: [{ name: "give_answer", arguments: { holds: true, reasons: "The customer signed and legal approved.", sources: [{ type: "drive.file", id: contract }] } }] },
      { text: "Proposed." },
    ]);
    expect((await request.patch(`${SERVER}/workspace-api/files/${contract}`, { data: { name: "Acme contract (signed)" } })).ok()).toBe(true);
    await expect.poll(async () => (await capability<{ decision: string }[]>(request, "automation.judgment.list", { flow: made.body.id })).body.map((entry) => entry.decision), { timeout: 30_000 })
      .toEqual(["proposed"]);

    // The flow's page: the starter says the condition, and what the agent decided with its reasons.
    await page.goto(`/#/flows/f/${made.body.id}`);
    await expect(page.locator(".fl-starter")).toContainText("When my agent decides");
    await expect(page.locator(".fl-starter")).toContainText("When the customer has signed and legal has approved.");
    await page.locator('[data-pointer="starter"]').click();
    const decisions = page.getByRole("region", { name: "What your agent decided" });
    await expect(decisions.getByText("Proposed it to you")).toBeVisible();
    await expect(decisions.getByText("The customer signed and legal approved.")).toBeVisible();
    await expect(decisions.getByText("Read 1 sources")).toBeVisible();

    // Her activity in My agents says what the agent decided and how much it read to decide; nothing ran.
    await page.goto("/#/agents/activity");
    const noted = page.getByRole("list", { name: "Activity", exact: true }).locator(".ma-task").filter({ hasText: "Run Send the signed contract to finance" }).first();
    await expect(noted.locator("summary")).toContainText("One step waits for an answer.");
    await noted.locator("summary").click();
    await expect(noted.getByText("It read 1 source to decide.", { exact: true }).first()).toBeVisible();
    // The Agent page: the run waits for Ada.
    await page.goto("/#/agent");
    const main = page.getByRole("main", { name: "Autonomous tasks" });
    const waiting = main.locator("li").filter({ hasText: "Run Send the signed contract to finance" }).first();
    await expect(waiting).toBeVisible();
    try {
      await setLanguage(request, "zh-CN");
      await page.reload();
      await expect(page.locator(".ag-proposal strong")).toHaveText("运行流程“Send the signed contract to finance”");
    } finally {
      await resetPreferences({ request });
      await page.reload();
    }
    expect((await capability<unknown[]>(request, "automation.run.list", { format: "document", flow: made.body.id })).body).toEqual([]);
    // Her yes starts the run as hers.
    await waiting.getByRole("button", { name: "Approve" }).click();
    await expect.poll(async () => (await capability<{ state: string }[]>(request, "automation.run.list", { format: "document", flow: made.body.id })).body.map((run) => run.state), { timeout: 30_000 })
      .toEqual(["done"]);
    const messages = await capability<{ text: string }[]>(request, "flowsfixture.chat.message.list", { space });
    expect(messages.body.map(message => message.text)).toEqual(["The signed Acme contract is ready."]);
  });

  test("a person makes a flow start when their agent decides, from the editor", async ({ page, request }) => {
    const made = (await capability<{ id: string }>(request, "automation.flow.create", { definition: { document: head("ask", "Tell finance"), do: [{ note: { set: { ok: true } } }] } })).body;
    await page.goto(`/#/flows/f/${made.id}`);
    await page.locator('[data-pointer="starter"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await panel.getByRole("combobox", { name: "Starts" }).selectOption({ label: "When my agent decides" });
    await panel.getByLabel("Condition").fill("When the customer has signed and legal has approved");
    await panel.getByRole("button", { name: "Watch something" }).click();
    await panel.getByRole("combobox", { name: "Event" }).selectOption("files.file.changed");
    await panel.getByLabel("Run within (hours)").fill("24");
    await expect(page.locator(".fl-starter")).toContainText("When the customer has signed and legal has approved");
    await expect.poll(async () => JSON.stringify((await capability<{ definition: unknown }>(request, "automation.flow.get", { id: made.id })).body.definition))
      .toContain("\"agentStarter\":{\"condition\":\"When the customer has signed and legal has approved\",\"window\":{\"hours\":24}}");
  });

  test("WAT-15: the step \"Ask my agent\" is named as one and takes the shape of its answer", async ({ page, request }) => {
    const output = { type: "object", required: ["title", "points"], properties: { title: { type: "string" }, points: { type: "array", items: { type: "string" } } } };
    const made = (await capability<{ id: string }>(request, "automation.flow.create", { definition: {
      document: head("weekly", "Weekly summary"),
      do: [{ summarize: { call: "copilot.agent.step:1@default", with: { task: "Draft the weekly summary as a title and three points.", tools: ["drive.file.list"], output } } }],
    } })).body;
    await page.goto(`/#/flows/f/${made.id}`);
    await expect(page.locator('[data-pointer="/do/0/summarize"]')).toContainText("Ask my agent");
    await page.locator('[data-pointer="/do/0/summarize"]').click();
    const panel = page.getByRole("complementary", { name: "Step" });
    await expect(panel.getByRole("heading", { name: "Ask my agent" })).toBeVisible();
    await expect(panel.getByLabel("Shape of the answer")).toHaveValue(/"title"/);
  });

  test("a person chooses which flows' approvals their agent gives for them, on the Agent page", async ({ page, request }) => {
    await page.goto("/#/agent");
    const main = page.getByRole("main", { name: "Autonomous tasks" });
    const every = main.getByRole("checkbox", { name: "Every flow" });
    await expect(every).not.toBeChecked();
    // The box shows the state the server answers, so it is clicked rather than checked.
    await every.click();
    await expect(every).toBeChecked();
    await expect.poll(async () => (await capability<{ flows: string[] }>(request, "copilot.approvals.get")).body.flows).toEqual(["*"]);
    await every.click();
    await expect(every).not.toBeChecked();
    await expect.poll(async () => (await capability<{ flows: string[] }>(request, "copilot.approvals.get")).body.flows).toEqual([]);
  });

  test("Agent shows the proposed draft inline, discloses live evidence and saves only an inactive flow", async ({ page, request }) => {
    const call = ok(request);
    const title = "Review the shipment manifest";
    const task = await call("todos.item.create", { title, due: "2020-03-01" });
    try {
      await expect.poll(async () => (await call("knowledge.graph.context", {})).risks.length).toBeGreaterThan(0);
      await call("copilot.agent.wake", {});
      await expect.poll(async () => (await call("workspace.request.list", { role: "decider" }))
        .some((item: { capability: string }) => item.capability === "automation.flow.create"), { timeout: 15_000 }).toBe(true);
      await page.goto("/#/agent");
      const proposal = page.locator('li[data-capability="automation.flow.create"]').first();
      const save = proposal.getByRole("button", { name: "Save as draft" });
      await expect(save).toBeVisible();
      expect((await proposal.boundingBox())!.width).toBeLessThanOrEqual(440);
      await expect(proposal.getByText(title)).toHaveCount(0);
      await proposal.getByText("View current evidence").click();
      await expect(proposal.getByText(title)).toBeVisible();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect.poll(() => proposal.evaluate(card => card.scrollWidth <= card.clientWidth && card.getBoundingClientRect().right <= innerWidth)).toBe(true);
      await save.click();
      await expect.poll(async () => (await call("automation.flow.list", { format: "document" }))[0]?.enabled).toBe(false);
    } finally {
      await call("todos.item.complete", { item: task.id });
    }
  });
});
