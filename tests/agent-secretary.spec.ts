import { readFile } from "node:fs/promises";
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

test("the secretary illustrates a report, stages a reply and saves a private preview (COP-08, COP-11, SITE-01)", async ({ page }, info) => {
  test.setTimeout(140_000);
  const server = await freshServer(WITH_AI + ",chat,sites", "embedded");
  const model = await startModelStub();
  try {
    const call = await prepareSecretary(page, server, model);
    const prompt = "Compare the two batches and prepare a review for tomorrow at 9 am, 11 am and 3 pm.";
    const view = (data: object) => ["```workspace-view", JSON.stringify(data), "```"].join("\n");
    const text = [
      "## Batch review", "![Batch sample](#attachment-1)", "![Unknown image](#attachment-3)", "Costs are $5 to $9 each. The ratio is $x^2$.",
      view({ kind: "metrics", title: "Delivery", items: [{ label: "Ready", text: "8 of 10", progress: 80 }] }),
      view({ kind: "line", title: "Units", labels: ["Mon", "Tue"], series: [{ name: "Plan", values: [3, 5] }, { name: "Actual", values: [2, 8] }] }),
      view({ kind: "pie", title: "Stock", items: [{ label: "Local", value: 8 }, { label: "Remote", value: 2 }] }),
      view({ kind: "tabs", title: "Batches", items: [{ label: "First", text: "In review" }, { label: "Second", text: "Awaiting delivery" }] }),
      "```mermaid\nflowchart TD\nA[Collect] -- ready --> B[Review]\nstyle B fill:#00776a\n```",
      view({ kind: "bar", title: "Hours", items: [{ label: "Day", text: "5 to 7" }, { label: "Night", text: "Unconfirmed" }] }),
      view({ kind: "timeline", title: "Dates", items: [{ date: "March 7", text: "Check **quantities**" }] }),
      view({ kind: "form", title: "Review", fields: [{ label: "Topic", type: "text" }, { label: "Day", type: "select", options: ["Mon", "Tue"] }] }),
      "```workspace-html\n<style>main{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));padding:32px}</style><main><h1>Batch plan</h1></main><details><summary>Owners</summary>Marketing</details><script>bad()</script><img src='https://example.invalid/pixel'>\n```",
      "```html\n<h2>Source only</h2>\n```",
      "```workspace-html\n<h2>Unfinished preview",
    ].join("\n\n");
    await page.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1", responses: [{ promptIncludes: prompt, text }] } });
    await page.goto(server.origin + "/#/chat/agent");
    const composer = page.getByRole("textbox", { name: /^Ask / });
    await expect(composer).toBeEnabled();
    const sample = await page.locator(".cp-composer").screenshot();
    await page.locator('.cp-dock input[type="file"]').setInputFiles({ name: "sample.png", mimeType: "image/png", buffer: sample });
    await expect(page.locator(".cp-att-thumb")).toHaveAttribute("data-state", "ready");
    await composer.fill(prompt);
    await composer.press("Enter");
    const turn = page.locator(".cp-turn[data-state]");
    await expect(turn).toHaveAttribute("data-state", "done", { timeout: 30_000 });
    const times = turn.locator(".cp-time");
    await expect(times.locator("li").first()).toBeHidden();
    await times.locator("summary").click();
    await expect(times.locator("li").first()).toBeVisible();
    await expect(turn.locator(".cp-illustration img")).toHaveCount(1);
    await expect(turn).toContainText("Unknown image");
    await expect(turn).toContainText("$5 to $9");
    await expect(turn.locator("math")).toHaveCount(1);
    await expect(turn.locator("progress")).toHaveAttribute("value", "80");
    await expect(turn.locator(".cp-node")).toHaveText(["Collect", "Review"]);
    await expect(turn.locator(".cp-items-timeline")).toContainText("March 7");
    await expect(turn.locator(".cp-items-columns")).toContainText("Unconfirmed");
    await expect(turn.locator(".cp-items-timeline span strong")).toHaveText("quantities");
    await expect(turn.locator(".cp-plot polyline")).toHaveCount(2);
    await expect(turn.locator(".cp-readout bdi")).toHaveText(["5", "8"]);
    const scale = turn.locator(".cp-scale");
    await expect(scale).toContainText("8");
    await turn.getByRole("combobox", { name: "Data series" }).selectOption({ label: "Actual" });
    await expect(turn.locator(".cp-readout")).toContainText("8");
    await turn.getByRole("slider").press("Home");
    await expect(turn.locator(".cp-readout bdi")).toHaveText(["3", "2"]);
    await expect(turn.getByRole("slider")).toHaveAttribute("aria-valuetext", /Mon.*Plan 3.*Actual 2/);
    await turn.locator('[data-kind="line"]').getByText("View data table").click();
    await expect(turn.getByRole("table")).toContainText("Actual");
    const pie = turn.locator('[data-kind="pie"]');
    await expect(pie.locator(".cp-view-head")).toHaveText("Stock");
    await expect(pie.locator(".cp-wheel")).toHaveText("80%");
    await pie.getByRole("button", { name: /Remote/ }).click();
    await expect(pie.locator(".cp-wheel")).toHaveText("20%");
    await turn.getByRole("button", { name: "Second" }).click();
    await expect(turn.getByText("Awaiting delivery")).toBeVisible();
    await composer.fill("Notes");
    const add = turn.getByRole("button", { name: "Add to message" });
    await expect(add).toBeDisabled();
    await turn.getByLabel("Topic").fill("Quality");
    await turn.locator(".cp-fields select").selectOption("Tue");
    await add.click();
    await expect(composer).toHaveValue("Notes\nTopic: Quality\nDay: Tue");
    await expect(turn).toHaveCount(1);
    await expect(turn.locator("iframe")).toHaveCount(1);
    await expect(turn.locator("iframe")).toHaveAttribute("sandbox", "");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await turn.frameLocator("iframe").locator("body").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect(turn.frameLocator("iframe").locator("script, img")).toHaveCount(0);
    await expect(turn.locator(".cp-code").filter({ hasText: "Source only" })).toBeVisible();
    const unfinished = turn.locator(".cp-code").filter({ hasText: "Unfinished preview" });
    await expect(unfinished).toBeHidden();
    await turn.getByText("Preview unavailable · View source").click();
    await expect(unfinished).toBeVisible();
    await turn.getByRole("button", { name: "Expand", exact: true }).click();
    const dialog = page.locator(".cp-preview-dialog");
    await dialog.frameLocator("iframe").getByText("Owners").click();
    await expect(dialog.frameLocator("iframe").getByText("Marketing")).toBeVisible();
    await dialog.getByRole("button", { name: "Collapse" }).click();
    await turn.getByRole("button", { name: "Edit HTML" }).click();
    await turn.getByLabel("Source code").fill("<h1>Revised plan</h1><p>Friday</p><script>bad()</script>");
    await turn.getByRole("button", { name: "Update preview" }).click();
    await expect(turn.frameLocator("iframe").getByText("Revised plan")).toBeVisible();
    await turn.getByRole("button", { name: "Save draft to Sites" }).click();
    const href = await turn.getByRole("link", { name: "Open Site draft" }).getAttribute("href");
    const site = href!.split("/").at(-1);
    expect((await call("sites.project.get", { site })).publishedUrl).toBeNull();
    const saved = await call("sites.file.read", { site, path: "index.html" });
    expect(saved.content).toContain("Revised plan");
    expect(saved.content).not.toContain("<script");
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await turn.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await info.attach("rich-answer-phone", { body: await turn.locator('[data-kind="line"]').screenshot(), contentType: "image/png" });
    await info.attach("single-series-phone", { body: await pie.screenshot(), contentType: "image/png" });
  } finally {
    await server.stop();
    await model.close();
  }
});

test("a private reply keeps the edited answer after reload and folds tool diagnostics (COP-08, WSA-025)", async ({ page }, info) => {
  test.setTimeout(120_000);
  const server = await freshServer(WITH_AI + ",chat", "embedded");
  const model = await startModelStub();
  try {
    await prepareSecretary(page, server, model);
    const prompt = "The lab can inspect the samples on Monday. Reply without promising a result date.";
    const draft = "The lab can inspect the samples on Monday. We have no result date yet.";
    const responses = [
      { promptIncludes: prompt, text: "```workspace-draft\nWe guarantee same-day results.\n```" },
      { promptIncludes: prompt, text: JSON.stringify({ texts: { p0: [{ quote: "The lab can inspect the samples on Monday", text: draft }] } }) },
    ];
    await page.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1", responses } });
    await page.goto(server.origin + "/#/chat/agent");
    const composer = page.locator(".cp-composer textarea");
    await composer.fill(prompt);
    await composer.press("Enter");
    const reply = page.locator(".cp-turn .cp-answer-draft textarea");
    await expect(reply).toHaveValue(draft, { timeout: 30_000 });
    await page.reload();
    await expect(reply).toHaveValue(draft);
    await expect(composer).toHaveValue("");
    await info.attach("checked-reply", { body: await page.locator(".cp-turn").screenshot(), contentType: "image/png" });

    const followUp = "Prepare a handout for the lab.";
    const text = "I could not create the handout.";
    await page.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1", responses: [
      { promptIncludes: followUp, toolCalls: [{ name: "office_document_create", arguments: { kind: "unknown", name: "x".repeat(140) } }] },
      { promptIncludes: followUp, text },
    ] } });
    await composer.fill(followUp);
    await composer.press("Enter");
    const turn = page.locator(".cp-turn").last();
    await expect(turn.getByText(text, { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(turn.locator(".cp-output")).toHaveCount(0);
    const step = turn.locator(".cp-step-failed");
    await expect(step.locator(".cp-step-outcome")).toHaveText("Failed");
    const diagnostic = step.locator(".cp-step-diagnostic");
    await expect(diagnostic).toHaveCount(1);
    await expect(diagnostic).toBeHidden();
    await info.attach("failed-step", { body: await turn.screenshot(), contentType: "image/png" });
    await page.setViewportSize({ width: 390, height: 844 });
    await info.attach("failed-step-mobile", { body: await turn.screenshot(), contentType: "image/png" });
    await step.locator("summary").click();
    await expect(diagnostic).toBeVisible();
    expect(await turn.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await info.attach("failed-step-details", { body: await turn.screenshot(), contentType: "image/png" });
  } finally {
    await server.stop();
    await model.close();
  }
});

test("a saved workbook opens in an unsent space or mail draft (COP-09, CHAT-041, MAIL-050)", async ({ page }, info) => {
  test.setTimeout(150_000);
  const server = await freshServer(WITH_AI + ",chat", "embedded");
  const model = await startModelStub();
  const mail = await firstDayInbox();
  try {
    const call = await prepareSecretary(page, server, model);
    for (const [key, value] of [["mode", "test"], ["url", mail.url], ["secret", mail.secret]]) {
      await call("admin.setting.change", { key: "mail.native." + key, value, expectedVersion: 0 });
    }
    const room = await call("chat.conversation.create", { kind: "space", name: "Product review", people: [] });
    const prompt = "Make an editable workbook with the pilot stock counts.";
    const name = "Pilot stock";
    const rows = [["Item", "North", "South", "Total"], ["Sensor", 6, 15, "=B2+C2"], ["Cable", 23, 18, "=B3+C3"]];
    await page.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1", responses: [
      { promptIncludes: prompt, toolCalls: [{ name: "office_document_create", arguments: { kind: "sheet", name, rows } }] },
      { promptIncludes: prompt, text: "The workbook is in Drive.\n\n\u{1F4C4} **[Pilot stock](#/file/pending)**" },
    ] } });
    await page.goto(server.origin + "/#/chat/agent");
    const composer = page.getByRole("textbox", { name: /^Ask / });
    await composer.fill(prompt);
    await composer.press("Enter");
    const card = page.locator(".cp-output");
    await expect(card).toBeVisible({ timeout: 30_000 });
    const [book] = (await call("drive.file.search", { query: name })).files;
    await expect(page.locator(".cp-turn .cp-text a")).toHaveCount(1);
    await expect(card.getByRole("link")).toHaveAttribute("href", "#/file/" + book.id);
    const ready = (await (await page.request.get(server.origin + "/workspace-api/server")).json()).modules.covers?.ready;
    if (ready) await expect(card.locator("img")).toBeVisible({ timeout: 60_000 });
    else await expect(card.locator(".ph-thumb-sheet")).toContainText("Sensor");
    await info.attach("workbook", { body: await card.screenshot(), contentType: "image/png" });
    const actions = card.locator(".cp-output-actions");
    await expect(actions).toHaveText("");
    for (const name of ["Download", "Email", "Forward to chat"]) {
      await actions.getByRole("button", { name, exact: true }).hover();
      await expect(page.getByRole("tooltip")).toHaveText(name);
    }
    const download = card.getByRole("button", { name: "Download", exact: true });
    await page.route("**/files/" + book.id + "/content", route => route.fulfill({ status: 503 }), { times: 1 });
    await download.click();
    await expect(card.getByRole("alert")).toContainText("Could not download the file");
    const [snapshot] = await Promise.all([page.waitForEvent("download"), download.click()]);
    await expect(card.getByRole("alert")).toHaveCount(0);
    expect(snapshot.suggestedFilename()).toBe(name + ".univer.json");
    const saved = JSON.parse(await readFile(await snapshot.path(), "utf8"));
    expect(saved).toMatchObject({ kind: "sheet", name });
    expect(JSON.stringify(saved.data)).toContain("Sensor");
    const release = Promise.withResolvers<void>();
    const self = "**/capabilities/chat.conversation.self";
    await page.route(self, async route => {
      const response = await route.fetch();
      await release.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await card.getByRole("button", { name: "Forward to chat" }).click();
    const picker = page.getByRole("dialog", { name: "Find a chat" });
    await Promise.all([page.waitForRequest(self), picker.getByRole("option").getByText("Me", { exact: true }).click()]);
    const returned = page.waitForResponse(self);
    await picker.getByRole("button", { name: "Cancel" }).click();
    release.resolve();
    await returned;
    await card.getByRole("button", { name: "Forward to chat" }).click();
    await picker.getByRole("combobox").fill("Product review");
    await expect(picker.getByRole("option").filter({ hasText: "Product review" })).toBeVisible();
    await info.attach("space-picker", { body: await picker.screenshot(), contentType: "image/png" });
    await picker.getByText("Product review", { exact: true }).first().click();
    await expect(page).toHaveURL(server.origin + "/#/chat/c/" + room.id);
    await expect(page.locator(".ch-queue-item")).toHaveAttribute("data-file-name", name);
    await info.attach("space-draft", { body: await page.screenshot(), contentType: "image/png" });
    await page.goto(server.origin + "/#/chat/c/" + room.id + "?fileDraft=untrusted");
    await page.reload();
    await expect(page.locator(".ch-field").first()).toBeVisible();
    await expect(page.locator(".ch-queue-item")).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(server.origin + "/#/chat/agent");
    await expect(card).toBeVisible();
    expect(await card.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await info.attach("workbook-mobile", { body: await page.screenshot(), contentType: "image/png" });
    await card.getByRole("button", { name: "Email" }).click();
    const draft = page.locator(".ml-composer");
    await expect(draft.getByPlaceholder("Subject")).toHaveValue(name);
    await expect(draft.locator(".ml-compose-card .ml-file-name")).toHaveText(name);
    await expect(draft.getByRole("textbox", { name: "To", exact: true })).toHaveValue("");
    await info.attach("mail-draft", { body: await page.screenshot(), contentType: "image/png" });
    const label = await call("drive.label.definition.create", { name: "Restricted preview", fields: [], rules: { noDownload: true } });
    await call("drive.file.label.set", { id: book.id, labelId: label.id });
    await page.goto(server.origin + "/#/chat/agent");
    await expect(card).toBeVisible();
    await expect(card.locator(".cp-output-preview")).toHaveCount(0);
    await expect(download).toHaveCount(0);
    await info.attach("restricted-preview", { body: await card.screenshot(), contentType: "image/png" });

    const followUp = "Create a document for the site visit and check the details.";
    await page.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1", responses: [
      { promptIncludes: followUp, toolCalls: [{ name: "office_document_create", arguments: { kind: "doc", name: "Site visit", text: "Check the loading dock." } }] },
      { promptIncludes: followUp, status: 400 },
    ] } });
    await composer.fill(followUp);
    await composer.press("Enter");
    const interrupted = page.locator(".cp-turn").last();
    await expect(interrupted).toHaveAttribute("data-state", "failed", { timeout: 30_000 });
    await expect(interrupted.getByRole("alert")).toContainText("may be incomplete");
    await expect(interrupted.locator(".cp-output")).toContainText("Site visit");
    await expect(interrupted.getByRole("alert").locator("code")).toBeHidden();
    await page.setViewportSize({ width: 390, height: 1280 });
    await page.mouse.move(0, 0);
    await interrupted.evaluate(el => el.scrollIntoView({ block: "center" }));
    await info.attach("saved-before-failure", { body: await interrupted.screenshot(), contentType: "image/png" });
    const prefs = await call("localization.preferences.get");
    await call("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: prefs.preferences.uiLocale.version } } });
    await page.reload();
    await expect(interrupted.locator(".cp-output")).toContainText("Site visit");
    await expect(interrupted.getByRole("alert")).toContainText("文件可能不完整");
    await expect(interrupted.getByRole("button", { name: "转发到会话" })).toBeVisible();
    await interrupted.evaluate(el => el.scrollIntoView({ block: "center" }));
    await info.attach("saved-before-failure-zh", { body: await interrupted.screenshot(), contentType: "image/png" });
  } finally {
    await server.stop();
    await mail.stop();
    await model.close();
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
      "| West | Atlas | Lee | Pilot | 100 |", "",
      "| Region | Product | Owner | Phase | Budget | Review |", "| --- | --- | --- | --- | --- | --- |",
      "| West | Atlas | Lee | Pilot | 100 | Friday |", "", "```ts", "const id = '" + "a".repeat(150) + "';", "```",
      "", "Preview only.", payload, "", "```workspace-approve", payload, "```", "", "```workspace-draft", payload, "```",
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
    await expect(code).toHaveCount(4);
    const keyword = code.first().locator('[data-token~="keyword"]');
    await expect(keyword).toHaveText("const");
    expect(await keyword.evaluate(el => getComputedStyle(el).color !== getComputedStyle(el.closest("code")!).color)).toBe(true);
    for (const block of [code.nth(1), code.nth(2), code.nth(3)]) {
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
    await expect(turn.getByRole("table")).toHaveCount(2);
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
    // Five compact columns fit. Wider tables keep scrolling local to the table.
    expect(await turn.locator(".cp-answer-table").evaluateAll(tables => tables.map(el => el.scrollWidth > el.clientWidth))).toEqual([false, true]);
    expect(await turn.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    await info.attach("private-answer-mobile", { body: await page.screenshot(), contentType: "image/png" });
  } finally {
    await server.stop();
    await model.close();
  }
});
