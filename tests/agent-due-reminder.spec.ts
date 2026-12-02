import { expect, test } from "@playwright/test";
import { addDays, createTimeService } from "../platform/intl/src/time.ts";
import { turnOnWithDefaults } from "./support/features";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("the personal agent's private reminder opens the original task due tomorrow (WAT-03)", async ({ page }) => {
  test.setTimeout(120_000);
  const server = await freshServer(`${CORE},files,drive,calendar,todos,models,copilot,chat,notifications`, "embedded");
  const model = await startModelStub();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByLabel("Provider")).toBeVisible();
    const call = async (id: string, input: object = {}) => {
      const answer = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data: input });
      expect(answer.status(), `${id}: ${await answer.text()}`).toBe(200);
      return answer.json();
    };
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Test model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]]) await call("models.default.set", { kind, model: { connection: connection.id, model: name } });
    await turnOnWithDefaults(call, ["copilot.assistant", "copilot.agentWork"]);
    await call("copilot.agent.get");
    const workZone = new Date().getUTCHours() === 23 ? "Asia/Tokyo" : "UTC";
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: workZone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
    const { timeZone } = await call("todos.item.list");
    const title = "Prepare the weekly report";
    const task = await call("todos.item.create", { title, due: addDays(createTimeService().today(timeZone), 1) });
    await page.goto(server.origin + "/#/chat/agent");
    const settings = page.locator("details").filter({ has: page.getByText("Chat highlights", { exact: true }) });
    await settings.locator("summary").click();
    await expect(settings.getByLabel("Direct messages")).not.toBeChecked();
    await settings.getByLabel("Messages that mention me").check();
    await settings.getByLabel("Group messages every").selectOption("15");
    await settings.getByRole("button", { name: "Save highlights" }).click();
    await expect.poll(async () => (await call("copilot.agent.conversation.get", { includeNotices: false })).highlightPreferences).toEqual({ sources: ["mention"], minutes: 15, version: 1 });
    await Promise.all([call("copilot.agent.wake"), call("copilot.agent.wake")]);
    const reminder = page.getByRole("link", { name: title, exact: true });
    await expect(reminder).toHaveCount(1, { timeout: 30_000 });
    await expect(reminder).toHaveAttribute("href", "#/calendar/tasks/item/" + task.id);
    await reminder.click();
    await expect(page.getByRole("dialog", { name: "Task", exact: true }).getByPlaceholder("Title")).toHaveValue(title);
  } finally {
    await server.stop();
    await model.close();
  }
});
