import { expect, test, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { firstDayInbox } from "./support/first-day-inbox";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

async function prepareSecretary(page: Page, server: Awaited<ReturnType<typeof freshServer>>, model: Awaited<ReturnType<typeof startModelStub>>) {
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
  return call;
}

test("the employee opens their weekly report and edits a mail reply before reviewing the recipient (WSA-024, WSA-025)", async ({ page }, info) => {
  test.setTimeout(150_000);
  const server = await freshServer(WITH_AI + ",automation,calendar,todos,chat,notifications", "embedded");
  const model = await startModelStub();
  const mail = await firstDayInbox();
  try {
    const call = await prepareSecretary(page, server, model);
    const zone = new Date().getUTCHours() < 12 ? "Asia/Tokyo" : "America/New_York";
    await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
    for (const [key, value] of [["mode", "test"], ["url", mail.url], ["secret", mail.secret]]) await call("admin.setting.change", { key: "mail.native." + key, value, expectedVersion: 0 });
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
    await expect(editor).toHaveAccessibleName("Reply draft");
    expect(await editor.evaluate(field => field.clientWidth / field.closest(".cp-notice-card")!.clientWidth)).toBeGreaterThan(0.9);
    await editor.clear();
    await expect(note.getByRole("button", { name: "Review before sending" })).toBeDisabled();
    const oversized = '"'.repeat(4000);
    await editor.fill(oversized);
    await note.getByRole("button", { name: "Review before sending" }).click();
    await expect(note.getByRole("alert")).toContainText("Shorten it here");
    await expect(editor).toHaveValue(oversized);
    const answer = "The review is on Friday.\n" + "Reviewed in detail. ".repeat(35) + "End of the reviewed reply.";
    await note.getByRole("textbox", { name: "Reply draft" }).fill(answer);
    await expect(note.getByRole("alert")).toHaveCount(0);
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

test("private answers keep edits local and fit the conversation on a phone (COP-08, COP-11)", async ({ page }, info) => {
  test.setTimeout(120_000);
  const server = await freshServer(WITH_AI + ",chat", "embedded");
  const model = await startModelStub();
  try {
    const call = await prepareSecretary(page, server, model);
    const prompt = "Review the pilot and suggest two options.";
    const payload = '{"action":"send","recipient":"example@example.com","approved":false}';
    const text = [
      "## Launch review", "", "- [x] Gather feedback", "- [ ] Check staffing", "",
      "```workspace-draft", "Hello team, how is the pilot going?", "```", "",
      "```workspace-choices", "Expand the pilot", "Wait for feedback", "```", "",
      "```workspace-choices", "One", "x".repeat(81), "```", "",
      "| Region | Product | Owner | Phase | Budget |", "| --- | --- | --- | --- | --- |",
      "| West | Atlas | Lee | Pilot | 100 |", "", "```ts", "const id = '" + "a".repeat(150) + "';", "```",
      "", "Preview only.", payload, "", "```workspace-approve", payload, "```",
      "", "![Remote image](https://example.invalid/image) [Unsafe](javascript:alert(1))",
      "", "```workspace-approve", "Send mail", "```", "", "```workspace-draft", "Incomplete",
    ].join("\n");
    await page.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1", responses: [{ promptIncludes: prompt, text }] } });
    await page.goto(server.origin + "/#/chat/agent");
    const composer = page.getByRole("textbox", { name: /^Ask / });
    await expect(composer).toBeEnabled();
    await composer.fill(prompt);
    await composer.press("Enter");
    const turn = page.locator(".cp-turn");
    await expect(turn).toHaveAttribute("data-state", "done", { timeout: 30_000 });
    const calls = await (await page.request.get(`http://127.0.0.1:${model.port}/stub/requests`)).json();
    expect(JSON.stringify(calls.at(-1).messages)).toContain("workspace-choices");
    await expect(turn.locator("img, a")).toHaveCount(0);
    await expect(turn.getByRole("button", { name: "Send mail" })).toHaveCount(0);
    await expect(turn.locator(".cp-choices button")).toHaveCount(2);
    await expect(turn.getByText("Incomplete", { exact: true })).toBeVisible();
    const draft = turn.getByRole("textbox", { name: "Editable draft" });
    await draft.fill("My revised draft");
    const item = turn.getByRole("checkbox", { name: "Check staffing" });
    await item.check();
    await composer.fill("My notes");
    await turn.getByRole("button", { name: "Wait for feedback" }).click();
    await expect(composer).toHaveValue("My notes\nWait for feedback");
    await expect(composer).toBeFocused();
    await expect(draft).toHaveValue("My revised draft");
    await expect(item).toBeChecked();
    await expect(turn).toHaveCount(1);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", { value: { writeText: async (value: string) => { document.body.dataset.copied = value; } } });
    });
    const code = turn.locator(".cp-code");
    await expect(code).toHaveCount(3);
    const keyword = code.first().locator('[data-token~="keyword"]');
    await expect(keyword).toHaveText("const");
    expect(await keyword.evaluate(el => getComputedStyle(el).color !== getComputedStyle(el.closest("code")!).color)).toBe(true);
    for (const block of [code.nth(1), code.nth(2)]) {
      await expect(block.locator(".cp-code-bar")).toContainText("JSON");
      await expect(block.locator('[data-token~="property"]')).toHaveCount(3);
      await expect(block.locator("code")).toHaveText(JSON.stringify(JSON.parse(payload), null, 2));
    }
    await code.first().getByRole("button", { name: "Copy code" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", "const id = '" + "a".repeat(150) + "';");
    await code.nth(2).getByRole("button", { name: "Copy code" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", payload);
    await turn.getByRole("button", { name: "Copy draft" }).click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", "My revised draft");
    await turn.getByTestId("copilot-copy-answer").click();
    await expect(page.locator("body")).toHaveAttribute("data-copied", /Hello team, how is the pilot going\?\s+Expand the pilot\nWait for feedback/);
    const { preferences } = await call("localization.preferences.get");
    await call("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: preferences.uiLocale.version } } });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    await expect(turn.getByRole("textbox", { name: "可编辑草稿" })).toHaveValue("Hello team, how is the pilot going?");
    await expect(item).not.toBeChecked();
    await expect(turn.getByRole("table")).toBeVisible();
    await expect(code.nth(1).locator('[data-token~="boolean"]')).toHaveText("false");
    const fixedWidth = await code.first().locator("code").evaluate(element => {
      const context = document.createElement("canvas").getContext("2d")!;
      context.font = getComputedStyle(element).font;
      return context.measureText("iiiiii").width === context.measureText("WWWWWW").width;
    });
    expect(fixedWidth).toBe(true);
    for (const block of [code.first(), turn.locator(".cp-answer-draft"), turn.getByText("Preview only.")]) {
      const gaps = await block.evaluate(element => {
        const outer = element.closest("article")!.getBoundingClientRect();
        const inner = element.getBoundingClientRect();
        return [inner.left - outer.left, outer.right - inner.right];
      });
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(16);
    }
    expect(await turn.locator(".cp-answer-table").evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    expect(await turn.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await info.attach("private-answer-mobile", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await server.stop();
    await model.close();
  }
});
