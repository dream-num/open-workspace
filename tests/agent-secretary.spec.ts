import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { firstDayInbox } from "./support/first-day-inbox";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("the employee opens their weekly report and edits a mail reply before reviewing the recipient (WSA-024, WSA-025)", async ({ page }, info) => {
  test.setTimeout(150_000);
  const server = await freshServer(WITH_AI + ",automation,calendar,todos,chat,notifications", "embedded");
  const model = await startModelStub();
  const mail = await firstDayInbox();
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByLabel("Provider")).toBeVisible();
    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      expect(response.status(), id + " " + await response.text()).toBe(200);
      return response.json();
    };
    const con = await call("models.connection.create", { preset: "openai-compatible", name: "Browser model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: con.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]]) await call("models.default.set", { kind, model: { connection: con.id, model: name } });
    await turnOnWithDefaults(call, ["copilot.assistant", "copilot.agentWork"]);
    await call("copilot.agent.get");
    const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
    for (const [key, value] of [["mode", "test"], ["url", mail.url], ["secret", mail.secret]]) await call("admin.setting.change", { key: "mail.stalwart." + key, value, expectedVersion: 0 });
    const sender = "bob@openworkspace.test", mine = "alice@openworkspace.test";
    const text = "Can you confirm the review date?";
    await call("mail.message.send", { mailbox: sender, to: [mine], subject: "Schedule decision", text });
    await call("todos.item.create", { title: "Check the staffing forecast" });
    await page.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1-mini", responses: [{ prompt: text, text: JSON.stringify({ excerpt: text, reply: "I will check." }) }] } });
    const { templates } = await call("automation.template.list");
    for (const id of ["personal-weekly-report", "personal-mail-followups"]) {
      const template = templates.find((row: { id: string }) => row.id === id);
      const flow = await call("automation.flow.create", { definition: template.definition });
      await call("automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
      await call("automation.flow.run", { id: flow.id, mode: "live" });
    }
    await page.goto(server.origin + "/#/chat/agent");
    const report = page.getByRole("link", { name: /^Weekly report/ });
    await expect(report).toHaveCount(1, { timeout: 30000 });
    const href = await report.getAttribute("href");
    expect(href).toMatch(/^#\/file\//);
    expect(await call("office.doc.read", { id: href!.split("/").at(-1) })).toContain("Check the staffing forecast");
    const note = page.getByRole("article").filter({ has: page.getByRole("link", { name: "Schedule decision" }) });
    await expect(note.getByText(text)).toBeVisible({ timeout: 30000 });
    await expect(note.getByText("Reply to " + sender)).toBeVisible();
    await expect(note.getByRole("link", { name: "Review follow-up task" })).toHaveAttribute("href", /#\/calendar\/tasks\/item\//);
    await expect(note.getByRole("textbox", { name: "Reply draft" })).toHaveValue("I will check.");
    const editor = note.getByRole("textbox", { name: "Reply draft" });
    const oversized = '"'.repeat(4000);
    await editor.fill(oversized);
    await note.getByRole("button", { name: "Review before sending" }).click();
    await expect(note.getByRole("alert")).toContainText("Shorten it here");
    await expect(editor).toHaveValue(oversized);
    const answer = "The review is on Friday.\n" + "Reviewed in detail. ".repeat(35) + "End of the reviewed reply.";
    await note.getByRole("textbox", { name: "Reply draft" }).fill(answer);
    await info.attach("private-weekly-report-and-followup", { body: await page.screenshot(), contentType: "image/png" });
    await note.getByRole("button", { name: "Review before sending" }).click();
    const review = note.getByRole("link", { name: /request/i });
    await expect(review).toBeVisible();
    const asked = await call("workspace.request.get", { id: (await review.getAttribute("href"))!.split("/").at(-1) });
    expect(asked.shown.recipients).toEqual([sender]);
    expect(asked.input.text).toBe(answer);
    expect(asked.state).toBe("waiting");
    expect((await call("mail.message.search", { mailbox: mine, folder: "sent", subject: "Schedule decision" })).total).toBe(0);
    // An older request can omit input that exceeded the request store's display limit.
    const readRequest = "**/capabilities/workspace.request.get";
    await page.route(readRequest, async route => {
      const response = await route.fetch();
      const old = await response.json();
      delete old.input;
      await route.fulfill({ response, json: old });
    });
    await review.click();
    await expect(page).toHaveURL(/#\/requests\//);
    const approval = page.getByRole("main");
    await expect(approval.getByRole("link", { name: /shorten this reply/ })).toHaveAttribute("href", "#/chat/agent");
    await expect(approval.getByRole("button", { name: new RegExp(sender) })).toBeDisabled();
    await expect(approval.getByRole("button", { name: "Decline", exact: true })).toBeEnabled();
    await page.unroute(readRequest);
    await page.reload();
    await expect(approval.getByRole("heading", { name: "Reply to be sent" })).toBeVisible();
    await expect(approval.getByText(answer, { exact: true })).toBeVisible();
    await info.attach("complete-personal-reply-approval", { body: await approval.screenshot(), contentType: "image/png" });
    await approval.getByRole("button", { name: new RegExp(sender) }).click();
    await expect(approval.getByRole("status")).toHaveText("Approved");
    await expect.poll(async () => (await call("mail.message.search", { mailbox: mine, folder: "sent", subject: "Schedule decision" })).total).toBe(1);
  } finally {
    await server.stop();
    await model.close();
    await mail.stop();
  }
});
