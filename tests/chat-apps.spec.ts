import { fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { FlowDiscover } from "../modules/automation/contracts/ai.ts";
import { chatRoute, type ChatMessage, type ConversationView } from "../modules/chat/contracts/index.ts";
import { mentionTaskCapabilities } from "../platform/core/src/mention.ts";

let origin: string, directory: string, child: ChildProcess, exited: Promise<unknown>, tool: string;
let sessions: Record<string, string>;
const api = (name: string) => origin + "/workspace-api/capabilities/" + name;

test.setTimeout(300_000);

test.beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "workspace-chat-apps-"));
  child = fork(resolve("tests/support/chat-apps-server.ts"), [directory], { execArgv: ["--experimental-strip-types"] });
  exited = once(child, "exit");
  const [ready] = await Promise.race([once(child, "message"), exited.then(() => { throw new Error("Chat fixture exited before listening"); })]);
  ({ origin, sessions, tool } = ready);
});
test.afterEach(async () => {
  if (child?.connected) child.send("stop");
  await exited;
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

async function command(input: object | string) {
  const answer = once(child, "message");
  child.send(input);
  const [body] = await answer;
  expect(body.error).toBeUndefined();
  return body;
}
async function call<T>(page: Page, name: string, data: object): Promise<T> {
  const response = await page.request.post(api(name), { data, headers: { origin } });
  if (!response.ok()) throw new Error(name + " " + response.status() + " " + (await response.json()).message);
  return response.json();
}

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`AGP-AT-07/08, CHAT-102/103: real connector tasks at ${viewport.width}x${viewport.height}`, async ({ browser, page }) => {
    const grace = await browser.newPage({ viewport });
    try {
      await page.setViewportSize(viewport);
      for (const [reader, id] of [[page, "ada"], [grace, "grace"]] as const) {
        await reader.context().addCookies([{ name: "ow_session", value: sessions[id], url: origin, httpOnly: true }]);
      }
      const room = await call<ConversationView>(page, "chat.conversation.create", { kind: "space", name: "Team planning", people: ["grace"] });
      const href = origin + "/#/chat/c/" + room.id;
      const details = (id: string) => origin + "/#/chat/" + room.id + "/task/" + id;
      async function approve(task: string, files = 0) {
        await page.goto(details(task));
        await page.getByRole("link", { name: "Review access" }).click();
        // Reading the thread and replying in it to the organization's people are two items, each ticked (AGP-083).
        const asked = page.locator(".consent-items").getByRole("checkbox");
        await expect(asked).toHaveCount(2 + files);
        for (const item of await asked.all()) await expect(item).toBeChecked();
        // The button names what it allows (AGP-030): every item the task asked for, ticked.
        await page.getByRole("button", { name: `Allow ${2 + files} items`, exact: true }).click();
        await expect(page).toHaveURL(details(task));
      }
      const list = async (thread: string, reader = page) =>
        (await call<{ messages: ChatMessage[] }>(reader, "chat.message.list", { conversation: room.id, thread })).messages;
      async function taskOf(thread: string, state: string) {
        let id = "";
        await expect.poll(async () => {
          const row = (await list(thread)).find(entry => entry.task)?.task;
          id = row?.task ?? "";
          if (row?.state === "failed" && state !== "failed") {
            const detail = await call<{ reason?: string }>(page, mentionTaskCapabilities.get, { id });
            return detail.reason ?? "failed";
          }
          return row?.state;
        }, { timeout: 25_000 }).toBe(state);
        return id;
      }
      const send = (text: string, files: string[] = []) => call<ChatMessage>(page, "chat.message.send", { conversation: room.id, text, files, mentions: [{
        ref: { kind: "connector", id: "poll", resource: { workspace: "default", type: "chat.conversation", id: room.id } }, start: 0, length: 5,
      }] });
      const field = page.getByRole("textbox", { name: "Message", exact: true });
      const picker = page.getByRole("listbox", { name: "Mention someone" });
      const status = page.getByRole("group", { name: "Task status" });
      const answer = "<b>Poll results</b> https://poll.example/results";
      const outsidePictures: string[] = [];
      page.on("request", request => { if (request.url() === "https://poll.example/icon.png") outsidePictures.push(request.url()); });
      await grace.goto(href);
      await grace.getByRole("textbox", { name: "Message", exact: true }).fill("@");
      const memberPicker = grace.getByRole("listbox", { name: "Mention someone" });
      await expect(memberPicker.getByRole("option", { name: /Ada Lovelace/ })).toBeVisible();
      await expect(memberPicker.getByText("Apps", { exact: true })).toHaveCount(0);

      await page.goto(href);
      await page.getByRole("button", { name: "More options", exact: true }).first().click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Apps & integrations", exact: true }).click();
      const integrations = page.getByRole("dialog", { name: "Apps & integrations" });
      await expect(integrations.getByText("Poll", { exact: true })).toBeVisible();
      await integrations.getByRole("button", { name: "Mention an app" }).click();
      await expect(picker.locator(".ch-mention-heading")).toHaveText(["People", "Apps"]);
      const disabled = picker.getByRole("option", { name: /Sales/ });
      await expect(disabled).toBeDisabled();
      await expect(disabled).toContainText(/No model is (configured|enabled)/);
      const poll = picker.getByRole("option", { name: /Poll Create a poll in Chat/ });
      await expect(poll).toHaveCSS("height", "44px");
      await expect(poll.locator(".ch-avatar")).toHaveCSS("width", "32px");
      expect((await picker.boundingBox())?.width).toBe((await field.boundingBox())?.width);
      await field.fill("@po");
      if (viewport.width === 390) await poll.click();
      else await field.press("Enter");
      await expect(field).toHaveValue("@Poll ");
      await field.press("End");
      await field.pressSequentially("Ask a question.");
      await command("holdQueue");
      const sent = page.waitForResponse(api("chat.message.send"));
      await field.press("Enter");
      const response = await sent;
      expect(response.ok()).toBe(true);
      const root: ChatMessage = await response.json();
      expect(root.mentions[0].ref.id).toBe("poll");
      const task = await taskOf(root.id, "queued");
      const thread = href + "/t/" + root.id;
      await page.goto(thread);
      await expect(status.getByRole("status")).toHaveText("Queued");
      await command("releaseQueue");
      await taskOf(root.id, "waiting_for_input");
      await page.reload();
      await expect(status.getByRole("link", { name: "Review access" })).toBeVisible();
      await status.getByRole("link", { name: "Open task" }).click();
      await expect(page).toHaveURL(details(task));
      // The link names what it asks by a digest; the consent page shows the items themselves.
      await expect(page.getByRole("link", { name: "Review access" })).toHaveAttribute("href", /response_type=task_consent.*nonce=/);
      await grace.goto(details(task));
      await expect(grace.getByRole("group", { name: "Task status" }).getByRole("status")).toHaveText("Waiting for input");
      await expect(grace.getByRole("link", { name: "Review access" })).toHaveCount(0);
      await expect(grace.getByRole("button", { name: "Cancel task" })).toHaveCount(0);

      await approve(task);
      await expect.poll(async () => (await call<{ question?: string }>(page, mentionTaskCapabilities.get, { id: task })).question, { timeout: 20_000 }).toBe("Which day should the poll suggest?");
      await page.reload();
      await page.getByRole("textbox", { name: "Your answer" }).fill("Thursday");
      await page.getByRole("button", { name: "Send answer" }).click();
      await taskOf(root.id, "completed");
      await page.reload();
      await expect(page.getByText(answer, { exact: true })).toBeVisible();
      await expect(page.locator(".ch-task-view b")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
      await page.goto(thread);
      const post = page.getByRole("article", { name: /^Message from Poll/ }).filter({ hasText: answer });
      const badge = post.getByText("App", { exact: true });
      for (const [property, value] of Object.entries({ width: "31px", height: "12px", "font-size": "12px", "font-weight": "500",
        "line-height": "12px", color: "rgb(68, 71, 70)", "background-color": "rgb(225, 227, 225)", "border-radius": "4px", padding: "0px 4px" })) {
        await expect(badge).toHaveCSS(property, value);
      }
      await expect(post.locator("img, .ch-text b, .ch-text a")).toHaveCount(0);
      expect(outsidePictures).toEqual([]);

      const silent = await send("@Poll ask a silent question");
      const silentTask = await taskOf(silent.id, "waiting_for_input");
      await approve(silentTask);
      const silentView = () => call<{ waitReason?: string; question?: string }>(page, mentionTaskCapabilities.get, { id: silentTask });
      await expect.poll(async () => (await silentView()).waitReason, { timeout: 20_000 }).toBe("input");
      expect((await silentView()).question).toBeUndefined();
      await page.goto(details(silentTask));
      await page.getByRole("textbox", { name: "Your answer" }).fill("Friday");
      await page.getByRole("button", { name: "Send answer" }).click();
      await taskOf(silent.id, "completed");

      const file = await call<{ id: string }>(page, "office.document.create", { kind: "sheet", name: "Private planning sheet" });
      const privateRoot = await send("@Poll use my private sheet", [file.id]);
      const held = await taskOf(privateRoot.id, "waiting_for_input");
      await approve(held, 1);
      await taskOf(privateRoot.id, "completed");
      await page.goto(details(held));
      await expect(page.getByText(answer, { exact: true })).toBeVisible();
      await grace.goto(details(held));
      await expect(grace.getByRole("group", { name: "Task status" }).getByRole("status")).toHaveText("Completed");
      await expect(grace.getByText(answer, { exact: true })).toHaveCount(0);
      expect((await list(privateRoot.id, grace)).some(row => row.text === answer)).toBe(false);

      const active = await send("@Poll keep running");
      const current = await taskOf(active.id, "waiting_for_input");
      await approve(current);
      await taskOf(active.id, "running");
      await expect.poll(async () => (await command({ started: current })).started).toBe(true);
      await page.goto(href + "/t/" + active.id);
      if (viewport.width === 390) await status.getByRole("link", { name: "Open task" }).click();
      await status.getByRole("button", { name: "Cancel task" }).click();
      await taskOf(active.id, "cancelled");
      await expect.poll(async () => (await command({ checkCancel: current })).cancelled).toBe(true);

      const failure = await send("@Poll fail");
      await approve(await taskOf(failure.id, "waiting_for_input"));
      await taskOf(failure.id, "failed");
      await page.goto(href + "/t/" + failure.id);
      await expect(status.getByRole("status")).toHaveText("Failed");

      const denied = await send("@Poll check the policy");
      const deniedTask = await taskOf(denied.id, "waiting_for_input");
      await command({ externalActions: "forbidden" });
      try {
        await approve(deniedTask);
        await taskOf(denied.id, "failed");
        await page.goto(details(deniedTask));
        await expect(page.getByText(/copilot\.agentExternalActions/)).toBeVisible();
        await grace.goto(details(deniedTask));
        await expect(grace.getByRole("group", { name: "Task status" }).getByRole("status")).toHaveText("Failed");
        await expect(grace.getByText(/copilot\.agentExternalActions/)).toHaveCount(0);
      } finally { await command({ externalActions: "allowed" }); }

      await command("enableTool");
      await page.goto(href);
      await field.fill("@Sales");
      const option = picker.getByRole("option", { name: /Sales/ });
      await expect(option).toBeEnabled();
      await option.click();
      await field.press("End");
      await field.pressSequentially("Review my opportunities and create a follow-up.");
      const toolSent = page.waitForResponse(api("chat.message.send"));
      await field.press("Enter");
      const message: ChatMessage = await (await toolSent).json();
      expect(message.mentions[0].ref.id).toBe(tool);
      const toolTask = await taskOf(message.id, "waiting_for_input");
      expect((await command("calls")).calls).toEqual([["ada", "list_opportunities"]]);
      await page.goto(details(toolTask));
      const allow = page.getByRole("button", { name: "Allow", exact: true });
      await expect(allow).toBeVisible();
      await expect(page.getByRole("button", { name: "Decline" })).toBeVisible();
      await grace.goto(details(toolTask));
      await expect(grace.getByRole("group", { name: "Task status" }).getByRole("status")).toHaveText("Waiting for input");
      await expect(grace.getByRole("button", { name: "Allow", exact: true })).toHaveCount(0);
      await allow.click();
      await taskOf(message.id, "completed");
      const salesAnswer = "The Acme renewal was reviewed.";
      await page.goto(details(toolTask));
      await expect(page.getByText(salesAnswer, { exact: true })).toBeVisible();
      await grace.goto(href + "/t/" + message.id);
      const notice = grace.getByRole("link", { name: "View answer in task" });
      await expect(notice).toHaveAttribute("href", new URL(details(toolTask)).hash);
      expect((await list(message.id, grace)).some(row => row.text.includes(salesAnswer))).toBe(false);
      await notice.click();
      await expect(grace.getByRole("group", { name: "Task status" }).getByRole("status")).toHaveText("Completed");
      await expect(grace.getByText(salesAnswer)).toHaveCount(0);
      if (viewport.width === 1440) {
        await grace.goto(href + "/t/" + message.id + "?pane=home");
        await notice.click();
        const home = grace.getByRole("region", { name: "Home", exact: true });
        const detailsPane = grace.getByRole("region", { name: "Task details" });
        await expect(detailsPane).toContainText("Completed");
        await expect(home).toBeVisible();
        await detailsPane.getByRole("link", { name: "Back to conversation" }).click();
        await expect(notice).toBeVisible();
        await expect(home).toBeVisible();
      }
      expect((await command("calls")).calls).toEqual([["ada", "list_opportunities"], ["ada", "create_task"]]);

      // My agents lists the granted outside agent and shows both Chat mention tasks with their source (AGP-087).
      await page.goto(origin + "/#/agents");
      await expect(page.getByRole("heading", { name: "My agents", level: 1 })).toBeVisible();
      await expect(page.getByRole("region", { name: "Poll", exact: true })).toBeVisible();
      await page.getByRole("tab", { name: "Activity", exact: true }).click();
      const activity = page.getByRole("list", { name: "Activity", exact: true });
      const pollEntry = activity.locator(".ma-task").filter({ has: page.locator(".ma-facts code", { hasText: task }) });
      await expect(pollEntry).toHaveCount(1);
      await pollEntry.locator("summary").click();
      await expect(pollEntry.locator(".ma-facts")).toContainText("Poll");
      await expect(pollEntry.locator(".ma-facts")).toContainText("A mention in a chat");
      const toolEntry = activity.locator(".ma-task").filter({ has: page.locator(".ma-facts code", { hasText: `copilot.run:${toolTask}` }) });
      await expect(toolEntry).toHaveCount(1);
      await toolEntry.locator("summary").click();
      await expect(toolEntry.locator(".ma-facts")).toContainText("A mention in a chat");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width + 1);
    } finally { await grace.close(); }
  });
}

test("WAT-28: a member addresses the organization's agent in its approved space and a person reviews the result", async ({ browser, page }) => {
  const admin = await browser.newPage({ viewport: { width: 1440, height: 900 } }), reviewer = await browser.newPage();
  try {
    for (const [tab, person] of [[admin, "owner"], [reviewer, "ada"], [page, "grace"]] as const) {
      await tab.context().addCookies([{ name: "ow_session", value: sessions[person], url: origin, httpOnly: true }]);
    }
    const announcement = "The product briefing starts at nine in Room B.";
    await command({ draftAnnouncement: announcement });
    const room = await call<ConversationView>(admin, "chat.conversation.create", { kind: "space", name: "Product briefing", people: ["ada", "grace"] });
    const other = await call<ConversationView>(admin, "chat.conversation.create", { kind: "space", name: "Other room", people: ["grace"] });
    const { account } = await call<{ account: { id: string; version: number } }>(admin, "identity.serviceaccount.create", { name: "Briefing publisher", purpose: "Review briefing goals", responsible: "owner" });
    await admin.goto(origin + "/#/admin/p/copilot.agents");
    const chooseAccount = admin.getByRole("combobox", { name: "Service account" });
    await chooseAccount.selectOption(account.id);
    const profile = admin.getByRole("form", { name: "Organization agents" });
    const agentName = profile.getByRole("textbox", { name: "Name", exact: true });
    await agentName.fill("Unsaved draft");
    await call(admin, "identity.serviceaccount.update", { id: account.id, name: "Updated publisher", expectedVersion: account.version });
    await profile.getByRole("button", { name: "Save", exact: true }).click();
    await expect(profile.getByRole("alert")).toContainText("Someone changed this service account");
    await expect(agentName).toHaveValue("Unsaved draft");
    await profile.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(chooseAccount.getByRole("option", { name: "Updated publisher" })).toBeAttached();
    await chooseAccount.selectOption(account.id);
    await expect(agentName).toHaveValue("Updated publisher");
    await agentName.fill("Atlas");
    await profile.getByRole("combobox", { name: "Shape" }).selectOption("rocket");
    await profile.getByRole("combobox", { name: "Persona" }).selectOption("warm");
    await profile.getByRole("combobox", { name: "Chat space on the company home" }).selectOption(room.id);
    await profile.getByRole("button", { name: "Save", exact: true }).click();
    await expect(admin.getByText("Saved.", { exact: true })).toBeVisible();
    await call(admin, "chat.announcement.publisher", { account: account.id, conversation: room.id, enabled: true });
    const catalog = await call<FlowDiscover>(admin, "automation.template.list", {});
    const definition = catalog.templates.find(t => t.id === "addressed-announcement")?.definition;
    const publication = definition?.do[1]?.announcement;
    if (!definition || !publication || !("call" in publication)) throw Error("The addressed announcement template must include the publication step.");
    publication.with = { ...publication.with, conversation: room.id };
    const flow = await call<{ id: string; draftRevision: number }>(admin, "automation.flow.create", { definition });
    await command("reviewGuests");
    await call(admin, "drive.access.grant", { id: flow.id, subject: { kind: "user", id: "grace" }, role: "editor" });
    const editor = origin + "/#/flows/f/" + flow.id;
    await page.goto(editor);
    await expect(page.getByRole("switch")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Organization approvals" })).toHaveCount(0);

    await admin.goto(editor);
    await admin.getByRole("switch").click();
    const settings = admin.getByRole("dialog", { name: "Organization approvals" });
    await settings.getByRole("combobox", { name: "Run as service account" }).selectOption(account.id);
    await expect(settings.getByText("Organization administrators", { exact: true })).toBeVisible();
    const employee = settings.getByRole("combobox", { name: "Choose an employee" });
    await employee.fill("Grace");
    await settings.getByRole("option", { name: /Grace Hopper/ }).click();
    const activated = admin.waitForResponse(api("automation.flow.turnon"));
    await settings.getByRole("button", { name: "Turn on flow" }).click();
    const activation = await activated;
    expect(activation.ok(), await activation.text()).toBe(true);
    await expect(settings).toHaveCount(0);
    const approvals = admin.getByRole("button", { name: "Organization approvals" });
    await approvals.click();
    await expect(settings.getByText("Grace Hopper", { exact: true })).toBeVisible();
    await settings.getByRole("button", { name: "Use organization administrators" }).click();
    await settings.getByRole("button", { name: "Save assignment" }).click();
    await expect(settings).toHaveCount(0);
    await approvals.click();
    await expect(settings.getByText("Organization administrators", { exact: true })).toBeVisible();
    const guestSearch = admin.waitForResponse(response => response.url() === api("organization.people.search") && response.request().postDataJSON()?.query === "Guest");
    await employee.fill("Guest");
    expect((await guestSearch).ok()).toBe(true);
    await expect(settings.getByText("No one found", { exact: true })).toBeVisible();
    await employee.fill("Ada");
    await settings.getByRole("option", { name: /Ada Lovelace/ }).click();
    const dimensions = await settings.evaluate(dialog => {
      const box = dialog.getBoundingClientRect(), select = dialog.querySelector("select")!.getBoundingClientRect();
      return { viewport: [window.innerWidth, window.innerHeight], width: box.width, height: box.height, accountFieldHeight: select.height };
    });
    await test.info().attach("organization-approval-dimensions", { body: JSON.stringify(dimensions), contentType: "application/json" });
    await test.info().attach("organization-task-owner", { body: await settings.screenshot(), contentType: "image/png" });
    await settings.getByRole("button", { name: "Save assignment" }).click();
    await expect(settings).toHaveCount(0);
    await admin.reload();
    await admin.getByRole("button", { name: "Organization approvals" }).click();
    await expect(settings.getByText("Ada Lovelace", { exact: true })).toBeVisible();
    const assignment = async () => (await call<{ service: { taskOwnerVersion: number } }>(admin, "automation.flow.get", { id: flow.id })).service.taskOwnerVersion;
    await call(admin, "automation.flow.taskowner.set", { id: flow.id, serviceAccount: account.id, taskOwner: "grace", expectedVersion: await assignment() });
    await settings.getByRole("button", { name: "Use organization administrators" }).click();
    await settings.getByRole("button", { name: "Save assignment" }).click();
    await expect(settings.getByRole("alert")).toBeVisible();
    await settings.getByRole("button", { name: "Reload current assignment" }).click();
    await expect(settings).toHaveCount(0);
    await approvals.click();
    await expect(settings.getByText("Grace Hopper", { exact: true })).toBeVisible();
    await employee.fill("Ada");
    await settings.getByRole("option", { name: /Ada Lovelace/ }).click();
    await settings.getByRole("button", { name: "Save assignment" }).click();
    await expect(settings).toHaveCount(0);
    const denied = await page.request.post(api("automation.flow.taskowner.set"), { data: { id: flow.id, serviceAccount: account.id, taskOwner: "grace", expectedVersion: await assignment() }, headers: { origin } });
    expect(denied.status()).toBe(403);

    const view = await call<ConversationView>(page, "chat.conversation.get", { conversation: room.id });
    const address = view.mentionableOrganizationAgents?.find(agent => agent.name === "Atlas")?.id;
    expect(address).toBeTruthy();
    const { meeting } = await call<{ meeting: { code: string } }>(page, "meet.meeting.create", {});
    await page.goto(origin + "/#/meet/" + meeting.code);
    await page.getByRole("button", { name: "Join now" }).click();
    await page.getByRole("button", { name: "In-call messages" }).click();
    const panel = page.getByRole("complementary", { name: "In-call messages" });
    const inCall = panel.getByRole("textbox", { name: "Send a message" });
    const aside = "The blue binder belongs with the meeting notes.";
    await inCall.fill(aside);
    await inCall.press("Enter");
    await expect(panel.getByText(aside, { exact: true })).toBeVisible();
    const privateDraft = "Check the meeting note before sharing.";
    await inCall.fill(privateDraft);
    const openChat = panel.getByRole("link", { name: "Open workspace Chat" });
    await expect(openChat).toHaveAttribute("href", "#/chat");
    await expect(openChat).toHaveCSS("height", "40px");
    await test.info().attach("meet-open-workspace-chat", { body: await panel.screenshot(), contentType: "image/png" });
    const popup = page.waitForEvent("popup");
    await openChat.click();
    const shared = await popup;
    const field = shared.getByRole("textbox", { name: "Message", exact: true });
    const picker = shared.getByRole("listbox", { name: "Mention someone" });
    const option = picker.getByRole("option", { name: "Atlas Organization’s agent" });
    const spaces = shared.getByRole("navigation", { name: "Chat", exact: true });
    await spaces.getByRole("link", { name: other.name, exact: true }).click();
    await field.fill("@Atl");
    await expect(field).toHaveValue("@Atl");
    await expect(option).toHaveCount(0);
    await test.info().attach("space-without-organization-agent", { body: await shared.locator(".ch-composer").screenshot(), contentType: "image/png" });
    await spaces.getByRole("link", { name: room.name, exact: true }).click();
    await expect(shared.getByRole("heading", { name: room.name, exact: true })).toBeVisible();
    await expect(field).toHaveValue("");

    const literal = "@Atlas this is an ordinary message";
    await field.fill(literal);
    const stored = shared.waitForResponse(api("chat.message.send"));
    await field.press("Enter");
    expect((await (await stored).json() as ChatMessage).mentions).toEqual([]);
    await field.fill("@Atl");
    await expect(option).toBeVisible();
    await expect(option).toHaveAttribute("aria-selected", "true");
    await expect(option).toHaveCSS("height", "44px");
    await expect(option.locator(".ow-agent-avatar")).toHaveCSS("width", "32px");
    await expect(option.locator(".cp-face")).toHaveAttribute("data-shape", "rocket");
    await test.info().attach("organization-agent-picker", { body: await picker.screenshot(), contentType: "image/png" });
    await field.press("Enter");
    await expect(field).toHaveValue("@Atlas ");
    await field.press("End");
    const goal = "Tell the team about the nine o'clock briefing in Room B.";
    await field.pressSequentially(goal);
    await shared.reload();
    await expect(field).toHaveValue("@Atlas " + goal);
    await expect(shared.getByRole("log", { name: "Messages" })).not.toContainText(goal);
    const beforeSend = await command("modelPrompts") as { prompts: string[] };
    expect(beforeSend.prompts.some(text => text.includes(goal))).toBe(false);
    const submitted = shared.waitForResponse(api("chat.message.send"));
    await field.press("Enter");
    const reply = await submitted;
    expect(reply.ok()).toBe(true);
    const sent: ChatMessage = await reply.json();
    expect(sent.conversation).toBe(room.id);
    expect(sent.text).toBe("@Atlas " + goal);
    expect(sent.mentions).toMatchObject([{ start: 0, length: 6, ref: {
      kind: "organizationAgent", id: address, resource: { workspace: "default", type: "chat.conversation", id: room.id },
      anchor: { kind: "message", id: sent.id },
    } }]);
    const entries = shared.getByRole("log", { name: "Messages" });
    await expect(entries.getByText("@Atlas", { exact: true })).toBeVisible();
    await expect(entries.getByText(announcement, { exact: true })).toHaveCount(0);

    await reviewer.goto(origin + "/#/flows/activity");
    const decision = reviewer.getByRole("region", { name: "Waiting for your approval" }).getByRole("listitem").filter({ hasText: announcement });
    await expect(decision).toContainText(room.name);
    const { prompts } = await command("modelPrompts") as { prompts: string[] };
    expect(prompts.filter(text => text.includes(goal))).toHaveLength(1);
    for (const text of [literal, aside, privateDraft]) expect(prompts.join("\n")).not.toContain(text);
    await expect(inCall).toHaveValue(privateDraft);
    await decision.getByRole("button", { name: "Approve" }).click();
    const result = entries.getByRole("article").filter({ hasText: announcement });
    await expect(result).toContainText("Organization’s agent");
    await expect(result).toHaveCount(1);
    await expect(result.getByRole("img", { name: "Atlas" })).toHaveAttribute("data-shape", "rocket");

    const citation = "Sundial reports are due on Friday.";
    const document = await call<{ id: string }>(admin, "office.document.create", { kind: "doc", name: "Reporting agreement", text: citation });
    await call(admin, "drive.access.grant", { id: document.id, subject: { kind: "user", id: account.id }, role: "viewer" });
    await call(admin, "chat.file.grant", { conversation: room.id, files: [document.id], to: "conversation", role: "viewer" });
    await call(admin, "chat.message.send", { conversation: room.id, files: [document.id], text: "Our reporting agreement" });
    await expect.poll(async () => (await call<{ passages: unknown[] }>(admin, "knowledge.search", { query: "Sundial", module: "drive" })).passages.length).toBeGreaterThan(0);
    await command({ sharedAnswer: "Friday." });
    await shared.getByRole("button", { name: "More options", exact: true }).first().click();
    await shared.getByRole("button", { name: "Ask Atlas about shared files" }).click();
    const question = shared.getByRole("dialog", { name: "Ask Atlas about shared files" });
    await expect(question.locator(".cp-face")).toHaveAttribute("data-shape", "rocket");
    await question.getByRole("button", { name: "Close", exact: true }).click();
    const site = await call<{ id: string }>(admin, "sites.project.create", { name: "Briefing portal", files: [{ path: "index.html", content: "<h1>Company home</h1>" }] });
    await call(admin, "sites.home.designate", { site: site.id });
    await call(admin, "sites.home.audience.set", { subjects: [{ kind: "user", id: "grace" }] });
    await call(admin, "sites.release.publish", { site: site.id });
    await shared.goto(origin + "/#/company");
    const home = shared.getByRole("navigation", { name: "Ask an organization agent" });
    const entry = home.getByRole("link", { name: "Atlas · Product briefing" });
    await expect(entry.locator(".cp-face")).toHaveAttribute("data-shape", "rocket");
    await test.info().attach("organization-agent-company-home", { body: await home.screenshot(), contentType: "image/png" });
    await entry.click();
    await expect(question).toBeVisible();
    await shared.emulateMedia({ reducedMotion: "reduce" });
    await expect(question.locator(".cp-face-still svg")).toBeVisible();
    await question.getByRole("textbox", { name: "Your question" }).fill("When are Sundial reports due?");
    await question.getByRole("button", { name: "Find shared sources" }).click();
    await expect(question.getByText(citation, { exact: true })).toBeVisible();
    await expect(question.getByText("Friday.", { exact: true })).toHaveCount(0);
    const sourceLink = await question.getByRole("link").getAttribute("href");
    expect(sourceLink?.split("?")[0]).toBe("#/file/" + document.id);
    const location = new URLSearchParams(sourceLink?.split("?")[1]);
    expect(location.get("passage")).toBeTruthy();
    expect(location.get("revision")).toBeTruthy();
    await question.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(question.getByText("Friday.", { exact: true })).toBeVisible();
    await expect(question.locator(".cp-face")).toHaveAttribute("data-state", "done");
    await expect(question.getByText(citation, { exact: true })).toBeVisible();
    await expect(question.getByRole("link")).toHaveAttribute("href", sourceLink!);
    await test.info().attach("shared-space-answer", { body: await question.screenshot(), contentType: "image/png" });
    await call(admin, "drive.access.revoke", { id: document.id, subject: { kind: "user", id: account.id } });
    await question.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(question.getByText("I couldn’t find an answer in the shared files I can read.")).toBeVisible();
    await expect(question.getByRole("link")).toHaveCount(0);

    await admin.goto(origin + "/#" + chatRoute({ conversation: room.id }));
    await admin.getByRole("button", { name: "More options", exact: true }).first().click();
    await admin.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await admin.getByRole("button", { name: "Space settings", exact: true }).click();
    const spaceSettings = admin.getByRole("dialog", { name: "Space settings" });
    await spaceSettings.getByRole("checkbox", { name: "Allow the organization agent to cite messages that all current space members can read" }).check();
    await spaceSettings.getByRole("button", { name: "Save", exact: true }).click();
    await expect(spaceSettings).toHaveCount(0);
    const discussion = await call<ChatMessage>(admin, "chat.message.send", { conversation: room.id, text: "Shipment plan" });
    const receipt = await call<ChatMessage>(admin, "chat.message.send", { conversation: room.id, thread: discussion.id, text: "Jasperite leaves from Pier Nine." });
    await expect.poll(async () => (await call<{ passages: unknown[] }>(admin, "knowledge.search", { query: "Jasperite", type: "chat.message" })).passages.length).toBe(1);
    await shared.reload();
    const sharedQuestion = shared.getByRole("dialog", { name: "Ask Atlas about this space" });
    await command({ sharedAnswer: "Pier Nine." });
    await sharedQuestion.getByRole("textbox", { name: "Your question" }).fill("Jasperite");
    await sharedQuestion.getByRole("button", { name: "Ask", exact: true }).click();
    const original = sharedQuestion.getByRole("link", { name: "Open original message" });
    await expect(sharedQuestion).toContainText(receipt.text);
    await expect(original).toHaveAttribute("href", "#" + chatRoute({ conversation: room.id, thread: discussion.id, message: receipt.id }));
    await test.info().attach("shared-space-message-citation", { body: await sharedQuestion.screenshot(), contentType: "image/png" });
    await original.click();
    await expect(shared.locator(`[data-message="${receipt.id}"]`)).toBeVisible();
    await expect(shared.getByRole("dialog")).toHaveCount(0);
    await admin.goto(origin + "/#/admin/p/copilot.agents");
    await chooseAccount.selectOption(account.id);
    await expect(profile.getByRole("combobox", { name: "Persona" })).toHaveValue("warm");
    await profile.getByRole("combobox", { name: "Chat space on the company home" }).selectOption("");
    await profile.getByRole("button", { name: "Save", exact: true }).click();
    await expect(admin.getByText("Saved.", { exact: true })).toBeVisible();
    await shared.goto(origin + "/#/company");
    await expect(shared.getByRole("banner").or(shared.locator(".ss-company-page")).first()).toBeVisible();
    expect((await call<{ spaces: unknown[] }>(shared, "chat.agent.home", {})).spaces).toEqual([]);
    await expect(entry).toHaveCount(0);
  } finally {
    await Promise.all([admin.close(), reviewer.close()]);
  }
});
