import { writeFile } from "node:fs/promises";
import { expect, test, type Locator, type Page } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { turnOnWithDefaults } from "./support/features";
import { deviceVoices, voiceFixture } from "./support/device-voices";
import { CLIENT_ID, CLIENT_SECRET, startMcpService } from "./support/mcp-service.mjs";
import { synthesizedMicrophone } from "./support/microphone";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

async function openSources(container: Locator) {
  await expect(container.getByRole("button", { name: "Sources", exact: true })).toHaveCount(0);
  await container.getByRole("button", { name: "Add to prompt", exact: true }).click();
  await container.getByRole("menuitem", { name: "Apps and accounts", exact: true }).click();
  await container.getByRole("menuitem", { name: "Choose search sources", exact: true }).click();
}

for (const database of ["sqlite", "postgres"]) test(database + ": a member selects sources, authorizes one account and returns to the private secretary (AGT-27, AGT-28)", async ({ page, browser }, info) => {
  test.setTimeout(180_000);
  const modules = CORE + ",files,drive,office,features,models,copilot,chat,knowledge,automation,rtc,meet,recording,transcription,minutes,projects";
  const server = await freshServer(modules, "embedded", { WORKSPACE_DATABASE: database, WORKSPACE_TESTING: "1" });
  const model = await startModelStub();
  const sales = await startMcpService();
  const memberContext = await browser.newContext({ viewport: { width: 1440, height: 747 } });
  const member = await memberContext.newPage();
  member.setDefaultTimeout(15_000);
  const voice = [{ name: "Local fixture voice", lang: "en-US", localService: true }];
  const api = (who: Page) => async (id: string, data: object = {}) => {
    const response = await who.request.post(server.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: server.origin } });
    expect(response.ok(), id + ": " + await response.text()).toBe(true);
    return response.json();
  };
  const admin = api(page), mine = api(member);
  async function capture(name: string) {
    const path = info.outputPath(database + "-" + name + ".png");
    await member.screenshot({ path });
    await info.attach(name, { path, contentType: "image/png" });
  }
  async function script(responses: object[]) {
    const sent = await member.request.post(`http://127.0.0.1:${model.port}/stub/script`, { data: { model: "gpt-4.1", responses } });
    expect(sent.ok()).toBe(true);
  }
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    const { link } = await admin("organization.invitation.create", { email: "grace@example.test", role: "member", link: true });
    await member.goto(link);
    await member.getByLabel("Your name").fill("Grace Hopper");
    const instead = member.getByRole("button", { name: "Use a password instead" });
    if (await instead.isVisible()) await instead.click();
    await member.getByLabel("Create a password").fill("river birch bronze clover");
    await member.getByLabel("Confirm", { exact: true }).fill("river birch bronze clover");
    await member.getByRole("button", { name: "Create account" }).click();
    await expect.poll(async () => (await (await member.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id).toBe("default");

    const connection = await admin("models.connection.create", { preset: "openai-compatible", name: "Local model", address: model.url, key: STUB_KEY });
    await admin("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"], ["transcription", "whisper-1"]])
      await admin("models.default.set", { kind, model: { connection: connection.id, model: name } });
    await turnOnWithDefaults(admin, ["copilot.assistant", "copilot.agentWork", "copilot.dictation"]);
    await admin("admin.setting.change", { key: "automation.peopleAddServers", value: true, expectedVersion: 0 });
    const cloud = await admin("automation.admin.connector.create", { name: "Sales Cloud", address: sales.mcp,
      signIn: { kind: "oauth", clientId: CLIENT_ID }, clientSecret: CLIENT_SECRET, audience: { everyone: true }, allow: ["get_opportunity", "create_task"] });
    for (const [name, secretaryRead] of [["Sales records API", true], ["Unlisted API", false]] as const)
      await admin("automation.admin.connection.create", { name, address: sales.url + "/api", proof: { kind: "key" }, secret: "key-ada", users: { everyone: true },
        data: { private: true, kinds: ["workspace"] }, approval: { firstUse: false }, operations: [{ name: "opportunities", method: "GET", path: "/opportunities", secretaryRead }] });
    const team = await admin("automation.admin.connector.connection.create", { connector: cloud.id, name: "Sales team", users: { everyone: true } });
    const auth = await admin("automation.connector.connect", { connector: cloud.id, connection: team.id });
    const url = new URL(auth.authorizationUrl);
    url.searchParams.set("user", "bob");
    const authorized = await page.request.get(url.href, { maxRedirects: 0 });
    const callback = await page.request.get(authorized.headers().location, { maxRedirects: 0 });
    expect(callback.status()).toBe(303);

    const secretary = await mine("copilot.agent.get");
    await mine("copilot.agent.update", { name: "Juniper", expectedVersion: secretary.version });
    const skill = await mine("copilot.skill.create", { markdown: "---\nname: Weekly recap\ndescription: Summarize the week.\n---\n\nWrite a concise recap." });
    await mine("copilot.skill.turnon", { id: skill.id });
    await deviceVoices(member, voice);
    await synthesizedMicrophone(member, server.origin);
    await test.step("Use the same sources in the side panel and full page without sending the open app", async () => {
      await member.goto(server.origin + "/#/drive");
      await member.locator('button[data-panel="copilot"]').click();
      const panel = member.locator(".cp-panel");
      const picker = member.getByRole("dialog", { name: "Sources", exact: true });
      const field = panel.getByRole("textbox", { name: "Ask Juniper" });
      const question = "Find the sales record for op-1.";
      await field.fill(question);
      await openSources(panel);
      await expect(picker.getByRole("searchbox")).toBeFocused();
      for (const name of ["External records", "Project records", "Project overviews", "Policies"])
        await expect(picker.getByRole("checkbox", { name, exact: true })).toBeVisible();
      await picker.getByRole("checkbox", { name: "Meeting minutes" }).check();
      await picker.getByRole("searchbox").fill("Sales records");
      await picker.getByRole("checkbox", { name: /Sales records API/ }).check();
      await expect(picker.getByRole("status")).toHaveText("Selected for this question (2)");
      await picker.getByRole("button", { name: "Clear all" }).click();
      await expect(picker.getByRole("searchbox")).toBeFocused();
      await picker.getByRole("searchbox").clear();
      await expect(picker.getByRole("checkbox", { name: "Meeting minutes" })).not.toBeChecked();
      await picker.getByRole("checkbox", { name: /Sales records API/ }).check();
      await capture("panel-source-picker");
      await picker.getByRole("button", { name: "Done" }).click();
      await expect(field).toBeFocused();
      const notice = panel.locator(".cp-composer + .cp-notice");
      await expect(notice.getByRole("status")).toContainText("only the selected sources");
      await expect(notice).toContainText("Verify important details.");
      await expect(panel.locator(".cp-dock > .cp-context, .cp-source-bar")).toHaveCount(0);
      await capture("panel-limited-question");
      await script([{ toolCalls: [{ name: "sales_records_api__opportunities", arguments: { id: "op-1" } }] }, { text: "A sales record is available." }]);
      const started = member.waitForResponse(r => r.url().endsWith("/capabilities/copilot.run.start"));
      await field.press("Enter");
      const response = await started;
      expect(response.ok(), await response.text()).toBe(true);
      expect(response.request().postDataJSON()).toMatchObject({ prompt: question, sourceSelection: [{ kind: "connection" }] });
      expect(response.request().postDataJSON()).not.toHaveProperty("context");
      await expect(panel.getByRole("region", { name: "Sources used" })).toBeVisible();
      await expect(panel.getByRole("group", { name: "Sources for this question" })).toHaveCount(0);
      await expect(notice).not.toContainText("only the selected sources");

      await field.fill("Compare @Meeting minutes");
      await panel.getByRole("option", { name: /Meeting minutes/ }).click();
      await panel.getByRole("button", { name: "Open full page" }).click();
      const full = member.locator(".cp-page");
      await expect(full.getByRole("textbox", { name: "Ask Juniper" })).toHaveValue("Compare ");
      await expect(full.getByRole("button", { name: "Remove Meeting minutes" })).toBeVisible();
      await expect(full.locator(".cp-composer + .cp-notice")).toContainText("only the selected sources");
      await expect(panel).toHaveCount(0);
      await expect(member.locator('button[data-panel="copilot"]')).toHaveCount(0);
      await full.getByRole("button", { name: "New conversation" }).click();
      await openSources(full);
      await picker.getByRole("checkbox", { name: "Meeting minutes" }).check();
      await picker.getByRole("button", { name: "Done" }).click();
      await expect(full.getByRole("button", { name: "Remove Meeting minutes" })).toBeVisible();
      await full.getByRole("button", { name: "New conversation" }).click();
      await expect(full.getByRole("button", { name: "Remove Meeting minutes" })).toHaveCount(0);
      await full.locator(".cp-history-open").filter({ hasText: question }).click();
      await expect(full.getByRole("region", { name: "Sources used" })).toBeVisible();
      await member.goto(server.origin + "/#/chat");
      await member.locator('button[data-panel="copilot"]').click();
      await expect(panel).toBeVisible();
    });

    const threadURL = server.origin + "/#/chat/agent";
    const opening = member.waitForRequest(r => r.url().endsWith("/capabilities/copilot.session.read"));
    await member.goto(threadURL);
    expect((await opening).postDataJSON().deferSourceAnswers).toBe(true);
    const thread = member.getByRole("region", { name: "Juniper", exact: true });
    const field = thread.getByRole("textbox", { name: "Ask Juniper" });
    const picker = member.getByRole("dialog", { name: "Sources", exact: true });
    await expect(field).toBeVisible();
    await expect(member.locator('button[data-panel="copilot"], .cp-panel')).toHaveCount(0);
    await expect(member.locator("body")).not.toHaveClass(/panel-open/);
    await expect(thread.getByRole("button", { name: "Record a voice message" })).toBeEnabled();
    await capture("private-composer");
    await field.fill("@Weekly");
    await expect(thread.getByRole("option", { name: /Weekly recap/ })).toBeVisible();
    await field.press("Enter");
    await expect(field.locator('[contenteditable="false"]')).toHaveText("Weekly recap");
    await field.press("Backspace");
    await expect(field).toHaveValue("");

    const prompt = "Summarize the Acme renewal for my sales review.";
    await field.fill(prompt + " @Meeting minutes");
    await expect(thread.getByRole("option", { name: /Meeting minutes/ })).toBeVisible();
    await field.press("Tab");
    await expect(field).toHaveValue(prompt + " ");
    const selected = thread.getByRole("group", { name: "Sources for this question" });
    await expect(selected.getByRole("button", { name: "Remove Meeting minutes" })).toBeVisible();
    await expect(thread.locator(".cp-composer + .cp-notice")).toContainText("only the selected sources");
    await openSources(thread);
    await expect(picker.getByRole("searchbox")).toBeFocused();
    await picker.getByRole("button", { name: "Manage connections" }).click();
    await member.getByRole("button", { name: "Add an MCP server" }).click();
    const adding = member.getByRole("dialog", { name: "Add an MCP server" });
    await adding.getByRole("textbox", { name: "Name" }).fill("Pipeline archive");
    await adding.getByLabel("MCP server address").fill(sales.mcp + "?archive=1");
    await adding.getByLabel("Sign-in").selectOption("key");
    await adding.getByLabel("Key", { exact: true }).fill("key-cleo");
    await adding.getByRole("button", { name: "Add", exact: true }).click();
    await expect(member.getByRole("region", { name: "Pipeline archive" })).toBeVisible();
    const threadId = (await mine("copilot.agent.conversation.get")).session;
    expect((await mine("copilot.session.read", { id: threadId })).turns).toHaveLength(0);
    await member.getByRole("button", { name: "Connect Sales Cloud" }).click();
    await member.getByRole("link", { name: "Sign in as ada" }).click();
    await expect(member).toHaveURL(threadURL);
    await expect(picker.getByRole("checkbox", { name: "Meeting minutes" })).toBeChecked();
    await expect(picker.getByRole("checkbox", { name: /Sales records API.*Organization connection/ })).toBeVisible();
    await expect(picker.getByRole("checkbox", { name: /Unlisted API/ })).toHaveCount(0);
    const personal = picker.getByRole("checkbox", { name: /Sales Cloud.*ada@sales\.example/ });
    const organization = picker.getByRole("checkbox", { name: /Sales Cloud.*Sales team/ });
    await expect(personal).not.toBeChecked();
    await organization.check();
    await personal.check();
    const row = personal.locator("..");
    const checkBox = (await personal.boundingBox())!;
    const rowText = await row.locator("span").evaluate(label => {
      const text = document.createRange();
      text.selectNodeContents(label.firstChild!);
      return text.getBoundingClientRect().toJSON() as { x: number; y: number; height: number };
    });
    expect(checkBox.x + checkBox.width).toBeLessThan(rowText.x);
    expect(Math.abs(checkBox.y + checkBox.height / 2 - rowText.y - rowText.height / 2)).toBeLessThan(4);
    const input = (await picker.getByRole("searchbox").boundingBox())!, icon = (await picker.locator(".cp-source-query svg").boundingBox())!;
    expect(icon.x + icon.width).toBeLessThan(input.x);
    expect(Math.abs(icon.y + icon.height / 2 - input.y - input.height / 2)).toBeLessThan(3);
    await capture("source-picker-accounts");
    const measures = await member.evaluate(() => Object.fromEntries([".cp-composer", ".cp-source-dialog", ".cp-plus-trigger", ".cp-source-query", ".cp-source-option"].map(selector => {
      const { width, height } = document.querySelector(selector)!.getBoundingClientRect();
      return [selector, { width, height }];
    })));
    const layout = info.outputPath(database + "-source-layout.json");
    await writeFile(layout, JSON.stringify(measures));
    await info.attach("source-layout.json", { path: layout, contentType: "application/json" });
    await member.setViewportSize({ width: 800, height: 480 });
    const choices = picker.locator(".cp-source-options");
    await expect.poll(() => choices.evaluate(element => element.scrollHeight > element.clientHeight)).toBe(true);
    const footer = picker.locator("footer");
    const actionTop = (await footer.boundingBox())!.y;
    await choices.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => choices.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
    expect((await footer.boundingBox())!.y).toBe(actionTop);
    await expect(picker.getByRole("checkbox", { name: /Sales records API/ })).toBeInViewport();
    await member.setViewportSize({ width: 1440, height: 747 });
    await picker.getByRole("button", { name: "Done" }).click();
    await expect(field).toHaveValue(prompt + " ");
    await expect(selected.getByRole("button")).toHaveCount(3);
    await selected.getByRole("button", { name: /Remove Sales Cloud.*Sales team/ }).click();
    await capture("source-chips-after-authorization");

    const listed = await mine("automation.connector.list");
    const own = listed.connectors.find((c: { id: string }) => c.id === cloud.id).connection.id;
    const workspace = { kind: "workspace", type: "minutes.summary" };
    const expected = [workspace, { kind: "connection", connector: cloud.id, connection: own }];
    await script([{ toolCalls: [{ name: "sales_cloud__get_opportunity", arguments: { id: "op-1" } }] }, {
      text: "Acme renewal is valued at 12,000.\n\n[Review the renewal details](https://madeup.invalid/record) ![Remote image](https://madeup.invalid/image)",
    }]);
    const start = member.waitForResponse(r => r.url().endsWith("/capabilities/copilot.run.start"));
    await field.press("Enter");
    const accepted = await start;
    expect(accepted.status(), await accepted.text()).toBe(200);
    expect(accepted.request().postDataJSON()).toMatchObject({ prompt, sourceSelection: expected });
    const { id } = await accepted.json();
    await expect(selected).toHaveCount(0);
    const answer = thread.locator(`[data-run="${id}"]`);
    await expect(answer.getByText("Acme renewal is valued at 12,000.", { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(answer.getByRole("region", { name: "Sources used" })).toContainText(/Acme|op-1|get.opportunity/i);
    await expect(answer.getByRole("region", { name: "Sources used" })).toContainText("Sales Cloud · ada@sales.example · op-1");
    const calls = await (await member.request.get(sales.url + "/stub/calls")).json() as { tool: string; user: string }[];
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every(c => c.user === "ada" && c.tool === "get_opportunity")).toBe(true);
    await expect(answer.locator(".cp-text a, .cp-text img")).toHaveCount(0);
    await expect(answer.getByRole("region", { name: "Sources used" }).getByRole("link")).toHaveCount(0);
    await expect(answer.getByText("Read the selected connection", { exact: true })).toBeVisible();
    await expect(answer.locator("details code")).not.toBeVisible();
    await capture("answer-with-verified-source");

    let protectedReads = 0;
    member.on("request", request => {
      if (request.url().endsWith("/capabilities/copilot.run.read") && request.postDataJSON()?.id === id) protectedReads++;
    });
    const longAnswer = Array.from({ length: 40 }, (_, i) => "Planning item " + (i + 1) + ".").join("\n\n");
    await script([{ text: longAnswer }]);
    await field.fill("Make a planning outline.");
    await field.press("Enter");
    await expect(thread.getByText("Planning item 40.", { exact: true })).toBeVisible({ timeout: 30_000 });
    const scroll = thread.locator(".cp-scroll");
    await scroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
    await expect.poll(() => answer.evaluate(element => element.getBoundingClientRect().bottom < element.closest(".cp-scroll")!.getBoundingClientRect().top)).toBe(true);
    await expect(answer.locator(".cp-text")).toHaveCount(0);
    const beforeFocus = protectedReads;
    const focusHandled = member.waitForResponse(response => response.url().endsWith("/capabilities/knowledge.source.list"));
    await member.evaluate(() => { window.dispatchEvent(new Event("focus")); window.dispatchEvent(new Event("focus")); });
    await focusHandled;
    expect(protectedReads).toBe(beforeFocus);
    await answer.scrollIntoViewIfNeeded();
    await expect(answer.getByText("Acme renewal is valued at 12,000.", { exact: true })).toBeVisible();
    expect(protectedReads).toBe(beforeFocus + 1);

    const lastGrant = accepted.request().postDataJSON().sourceSelection[1].authorization;
    expect(typeof lastGrant).toBe("string");
    const reading = await member.context().newPage();
    try {
      await deviceVoices(reading, voice);
      await reading.goto(threadURL);
      const original = reading.locator(`[data-run="${id}"]`);
      await original.scrollIntoViewIfNeeded();
      const spoken = original.getByRole("button", { name: "Read aloud" });
      await expect(spoken).toBeVisible();
      const rechecked = reading.waitForResponse(r => r.url().endsWith("/capabilities/copilot.run.read"));
      await spoken.click();
      expect((await rechecked).ok()).toBe(true);
      await expect.poll(() => voiceFixture(reading).then(f => f.speaking)).toBe(true);

      const followup = "Review the next Acme milestone.";
      await field.fill(followup + " @ada@sales.example");
      await expect(thread.getByRole("option", { name: /Sales Cloud.*ada@sales\.example/ })).toBeVisible();
      await field.press("Enter");
      await expect(selected.getByRole("button", { name: /Remove Sales Cloud.*ada@sales\.example/ })).toBeVisible();

      // The provider withdraws the account without a workspace event. Previously visible text must not reach a device voice.
      await member.request.post(sales.url + "/stub/end", { data: { user: "ada" } });
      const deniedRead = member.waitForResponse(r => r.url().endsWith("/capabilities/copilot.run.read"));
      await answer.getByRole("button", { name: "Read aloud" }).click();
      await deniedRead;
      expect((await voiceFixture(member)).said).toEqual([]);
      await reading.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect.poll(() => voiceFixture(reading).then(f => f.speaking)).toBe(false);

      await openSources(thread);
      await picker.getByRole("button", { name: "Manage connections" }).click();
      await member.getByRole("button", { name: /^(Sign in to Sales Cloud again|Connect Sales Cloud)$/ }).click();
      await member.getByRole("link", { name: "Sign in as bob" }).click();
      await expect(member).toHaveURL(threadURL);
      const otherAccount = picker.getByRole("checkbox", { name: /Sales Cloud.*bob@sales\.example/ });
      await expect(otherAccount).not.toBeChecked();
      await picker.getByRole("button", { name: "Done" }).click();
      await expect(field).toHaveValue(followup + " ");
      await expect(thread.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
      await expect(selected.getByRole("button", { name: "Remove Unavailable source" })).toBeVisible();
      await openSources(thread);
      await otherAccount.check();
      await picker.getByRole("button", { name: "Done" }).click();
      await expect(thread.getByRole("button", { name: "Send", exact: true })).toBeEnabled();
      await expect(selected.getByRole("button")).toHaveCount(1);
      await selected.getByRole("button", { name: /Remove Sales Cloud.*bob@sales\.example/ }).click();
    } finally { await reading.close(); }
    await mine("automation.connector.disconnect", { connector: cloud.id });
    await member.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(answer.getByText("Acme renewal is valued at 12,000.", { exact: true })).toHaveCount(0);
    await expect(answer.getByRole("region", { name: "Sources used" })).toHaveCount(0);
    await member.reload();
    await expect(field).toBeVisible();
    await expect(answer).toBeVisible();
    await expect(answer.getByText("Acme renewal is valued at 12,000.", { exact: true })).toHaveCount(0);

    await openSources(thread);
    await picker.getByRole("checkbox", { name: /Sales records API.*Organization connection/ }).check();
    await picker.getByRole("button", { name: "Done" }).click();
    await script([{ toolCalls: [{ name: "sales_records_api__opportunities", arguments: { id: "op-1" } }] }, { text: "This renewal has a sales record." }]);
    await field.fill("Find opportunity op-1 in our sales records.");
    const restRun = member.waitForResponse(response => response.url().endsWith("/capabilities/copilot.run.start"));
    await field.press("Enter");
    const rest = thread.locator('[data-run="' + (await (await restRun).json()).id + '"]');
    const verified = rest.getByRole("region", { name: "Sources used" }).getByRole("link");
    await expect(verified).toHaveAttribute("href", "https://sales.example/opportunities/op-1");
    await expect(verified).toHaveAttribute("target", "_blank");
    await expect(verified).toHaveAttribute("rel", /noopener/);
    await capture("approved-api-source-link");

    await field.fill("@Meeting minutes");
    await expect(thread.getByRole("option", { name: /Meeting minutes/ })).toBeVisible();
    await field.press("Enter");
    const recorder = thread.locator(".ch-rec");
    await recorder.getByRole("button", { name: "Record a voice message" }).click();
    await expect(recorder.locator(".ch-rec-time")).toHaveText(/^0:0[1-9]$/, { timeout: 15_000 });
    await recorder.getByRole("button", { name: "Stop and listen" }).click();
    const voiceSent = member.waitForResponse(r => r.url().endsWith("/capabilities/copilot.agent.voice.send"));
    await recorder.getByRole("button", { name: "Send voice message" }).click();
    const sent = await voiceSent;
    expect(sent.status(), await sent.text()).toBe(200);
    expect(sent.request().postDataJSON().sourceSelection).toEqual([workspace]);
    await expect(selected).toHaveCount(0);
  } finally {
    await memberContext.close();
    await server.stop();
    await sales.close();
    await model.close();
  }
});
