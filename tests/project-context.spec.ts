import { expect, test, type Page } from "@playwright/test";
import { menu, saved } from "./support/workspace";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { turnOnWithDefaults } from "./support/features";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

test("project references, traceable relationships, scoped follow-ups and revocation", async ({ page, browser }, info) => {
  test.setTimeout(210_000);
  const modules = CORE + ",files,drive,office,exchange,features,models,copilot,chat,knowledge,automation,rtc,meet,recording,transcription,minutes,projects,todos,calendar";
  const server = await freshServer(modules, "embedded", { WORKSPACE_DATABASE: "sqlite", WORKSPACE_TESTING: "1" });
  const model = await startModelStub();
  const reader = await browser.newPage({ viewport: { width: 1440, height: 930 } });
  const call = (who: Page) => async (id: string, data: object = {}) => {
    const response = await who.request.post(server.origin + "/workspace-api/capabilities/" + id, { data, headers: { origin: server.origin } });
    expect(response.ok(), id + ": " + await response.text()).toBe(true);
    return response.json();
  };
  const admin = call(page), mine = call(reader);
  const capture = async (name: string, view = reader) => {
    const path = info.outputPath(name + ".png");
    if (view === reader && reader.viewportSize()?.width === 1440) await reader.mouse.move(1020, 80);
    await view.screenshot({ path, animations: "disabled" });
    if (view === reader && /^(04|12|13|15|16|17|18|19|21)-/.test(name)) {
      const input = await reader.locator(".cp-panel .cp-composer").boundingBox();
      const menu = name === "04-prompt" ? null : await reader.locator(".cp-panel .cp-composer-menu").boundingBox();
      const top = (menu ?? input)!.y - 14;
      await reader.screenshot({ path: info.outputPath(name + "-detail.png"), animations: "disabled",
        clip: { x: input!.x - 14, y: top, width: input!.width + 28, height: input!.y + input!.height + 14 - top } });
    }
    await info.attach(name, { path, contentType: "image/png" });
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: /A model that works|Your workspace is ready/ })).toBeVisible({ timeout: 30_000 });
    const { link } = await admin("organization.invitation.create", { email: "lan@example.test", role: "member", link: true });
    await reader.goto(link);
    await reader.getByLabel("Your name").fill("\u6797\u5c9a");
    const instead = reader.getByRole("button", { name: "Use a password instead" });
    if (await instead.isVisible()) await instead.click();
    await reader.getByLabel("Create a password").fill("river birch bronze clover");
    await reader.getByLabel("Confirm", { exact: true }).fill("river birch bronze clover");
    await reader.getByRole("button", { name: "Create account" }).click();
    const session = async () => (await (await reader.request.get(server.origin + "/workspace-api/session")).json()).principal;
    await expect.poll(async () => (await session())?.workspace?.id).toBe("default");
    const subject = { kind: "user", id: (await session()).user.id };
    const connection = await admin("models.connection.create", { preset: "openai-compatible", name: "Local model", address: model.url, key: STUB_KEY });
    await admin("models.connection.test", { id: connection.id });
    for (const [kind, name] of [["chat", "gpt-4.1"], ["fast", "gpt-4.1-mini"]])
      await admin("models.default.set", { kind, model: { connection: connection.id, model: name } });
    await turnOnWithDefaults(admin, ["copilot.assistant", "copilot.agentWork", "projects.assistant"]);
    const { preferences } = await mine("localization.preferences.get");
    await mine("localization.preferences.update", { changes: {
      uiLocale: { value: "zh-CN", expectedVersion: preferences.uiLocale.version },
      formatLocale: { value: "zh-CN", expectedVersion: preferences.formatLocale.version },
    } });
    const skill = await mine("copilot.skill.create", { markdown: "---\nname: \u9879\u76ee\u5c0f\u7ed3\ndescription: \u6574\u7406\u9879\u76ee\u8fdb\u5c55\u4e0e\u5f85\u529e\u4e8b\u9879\u3002\n---\n\nWrite a concise recap." });
    await mine("copilot.skill.turnon", { id: skill.id });

    const create = (title: string, summary?: string) => admin("projects.project.create", { title, summary, createPrimaryDecision: false });
    const release = await create("\u4f01\u4e1a\u7248\u53d1\u5e03", "\u5b8c\u6210\u4f01\u4e1a\u7248\u8fc1\u79fb\u9a8c\u8bc1\uff0c\u53d1\u5e03\u524d\u8865\u9f50\u8fc1\u79fb\u6307\u5357\u548c\u56de\u6eda\u65b9\u6848\u3002");
    const delivery = await create("\u5ba2\u6237 A \u4ea4\u4ed8", "\u4ea4\u4ed8\u524d\u9700\u6838\u5bf9\u4f01\u4e1a\u7248\u8fc1\u79fb\u6e05\u5355\u3002");
    await admin("projects.project.update", { projectId: delivery.id, expectedVersion: delivery.version,
      plan: { objective: "Pilot handover", criteria: "Migration checklist signed", dependencies: [],
        milestones: [{ id: "review", title: "Customer signoff", date: "2027-03-04", done: false, taskIds: [] }] } });
    const archived = await create(delivery.title);
    const hidden = await create(delivery.title, "unrelated confidential instructions");
    await admin("projects.project.archive", { projectId: archived.id, note: "Completed" });
    const bind = (projectId: string, type: string, id: string, title: string) => admin("projects.project.bind", {
      projectId, resource: { workspace: "default", type, id }, bindingRole: type === "drive.file" ? "primary_artifact" : "supporting", title,
    });
    const sheet = await admin("office.document.create", { kind: "sheet", name: "\u4f01\u4e1a\u7248\u8fc1\u79fb\u6e05\u5355", rows: [["Step", "State"], ["Migration", "Pending"]] });
    await admin("office.sheet.write", { id: sheet.id, cell: "A2", rows: [["Migration", "Ready"]] });
    await admin("drive.access.grant", { id: sheet.id, subject, role: "viewer" });
    await bind(release.id, "drive.file", sheet.id, sheet.name);
    await admin("office.sheet.write", { id: sheet.id, cell: "A3", rows: [["Delivery", "Pending"]] });
    await bind(delivery.id, "drive.file", sheet.id, sheet.name);
    const space = await admin("chat.conversation.create", { kind: "space", name: "\u4f01\u4e1a\u7248\u53d1\u5e03\u5de5\u4f5c\u7fa4", people: [subject.id] });
    await admin("chat.message.send", { conversation: space.id, text: "\u534e\u4e1c\u533a\u7684\u517c\u5bb9\u6027\u6d4b\u8bd5\u5df2\u901a\u8fc7\uff0c\u7b2c\u4e8c\u6279\u5ba2\u6237\u540d\u5355\u5df2\u66f4\u65b0\u3002" });
    await admin("chat.message.send", { conversation: space.id, text: "\u9884\u53d1\u5e03\u73af\u5883\u7684\u8bbf\u95ee\u6743\u9650\u4ecd\u672a\u5f00\u901a\uff0c\u8054\u8c03\u6709\u5ef6\u671f\u98ce\u9669\u3002" });
    await admin("chat.message.send", { conversation: space.id, text: "\u8fc1\u79fb\u6307\u5357\u8865\u9f50\u540e\u518d\u5b89\u6392\u7070\u5ea6\u53d1\u5e03\uff0c\u56de\u6eda\u6f14\u7ec3\u5728\u5468\u56db\u8fdb\u884c\u3002" });
    await admin("projects.project.bind", { projectId: release.id, resource: { workspace: "default", type: "chat.conversation", id: space.id }, bindingRole: "chat_space", title: space.name });
    for (const project of [release, delivery, archived]) await admin("projects.project.share.grant", { projectId: project.id, subject, role: "viewer" });
    const candidates = await mine("projects.project.list", { suggest: true, query: "\u5ba2\u6237" });
    expect(candidates.suggestions.map((p: { id: string }) => p.id).sort()).toEqual([delivery.id, archived.id].sort());
    expect(JSON.stringify(candidates)).not.toContain(hidden.id);
    expect(candidates.goals).toEqual([]);
    const digest = await mine("projects.project.digest", { projectId: release.id });
    expect(digest.signals.map((s: { kind: string }) => s.kind)).toEqual(["progress", "difference", "risk"]);
    const summary = JSON.stringify({ signals: [
      { kind: "difference", index: 0, text: "\u7070\u5ea6\u53d1\u5e03\u7684\u524d\u63d0\u662f\u8865\u9f50\u8fc1\u79fb\u6307\u5357\u3002\u56de\u6eda\u6f14\u7ec3\u5b89\u6392\u5728\u5468\u56db\u3002" },
      { kind: "risk", index: 1, text: "\u9884\u53d1\u5e03\u73af\u5883\u5c1a\u672a\u5f00\u901a\u8bbf\u95ee\u6743\u9650\uff0c\u8054\u8c03\u5b58\u5728\u5ef6\u671f\u98ce\u9669\u3002" },
      { kind: "progress", index: 2, text: "\u534e\u4e1c\u533a\u517c\u5bb9\u6027\u6d4b\u8bd5\u5df2\u901a\u8fc7\uff0c\u7b2c\u4e8c\u6279\u5ba2\u6237\u540d\u5355\u5df2\u66f4\u65b0\u3002" },
    ] });
    await reader.request.post("http://127.0.0.1:" + model.port + "/stub/script", { data: { model: "gpt-4.1", responses: [{ text: summary }] } });
    await reader.goto(server.origin + "/#/projects/p/" + release.id);
    await reader.reload();
    reader.setDefaultTimeout(10_000);
    await expect(reader.locator(".pg-questions")).toBeVisible();
    await expect(reader.locator(".po-summary")).toContainText(sheet.name);
    await expect(reader.locator(".po-chat")).toContainText("\u56de\u6eda\u6f14\u7ec3");
    const briefing = reader.locator(".pb");
    await expect(briefing.locator("[data-kind=difference] a")).toContainText("\u7070\u5ea6\u53d1\u5e03\u7684\u524d\u63d0\u662f");
    await expect(briefing.locator("[data-kind=risk] a")).toContainText("\u5ef6\u671f\u98ce\u9669");
    await expect(briefing.locator("[data-kind=progress] a").first()).toContainText("\u517c\u5bb9\u6027\u6d4b\u8bd5");
    await expect(briefing.locator("[data-kind=difference] a")).toHaveAttribute("href", new RegExp(space.id));
    await expect(reader.getByText("\u68b3\u7406\u8ba8\u8bba")).toHaveCount(0);
    await capture("01-overview");
    await reader.getByRole("button", { name: /\u5173\u7cfb\u56fe\u8c31|Relationship graph/ }).click();
    await expect(reader.locator(".pg-node").filter({ hasText: sheet.name })).toBeVisible();
    await capture("01-graph");
    await reader.locator(".pg-discover").click();
    await reader.locator(".pg-candidates > div").filter({ hasText: "\u5171\u540c\u6765\u6e90" }).getByRole("button").click();
    await reader.getByRole("button", { name: "\u4ec5\u5171\u540c\u5173\u7cfb" }).click();
    await reader.locator(".pg-node").filter({ hasText: sheet.name }).click();
    await expect(reader.locator(".pg-proof")).toHaveCount(2);
    await expect(reader.locator(".pg-proof a").first()).toHaveAttribute("href", /nativeRevision=2$/);
    await expect(reader.locator(".pg-proof a").last()).toHaveAttribute("href", /nativeRevision=3$/);
    await capture("02-comparison");
    await reader.locator(".pg-ask").click();
    const panel = reader.locator(".cp-panel");
    const field = panel.locator(".cp-composer textarea");
    const editor = panel.locator(".cp-prompt-field");
    await expect(field).toHaveValue(/^@\u4f01\u4e1a\u7248\u53d1\u5e03 @\u5ba2\u6237 A \u4ea4\u4ed8 /);
    await expect(panel.locator(".cp-prompt-field .cp-inline-project")).toHaveCount(2);
    await editor.press("ControlOrMeta+a");
    await editor.press("ArrowLeft");
    await editor.press("Delete");
    await expect(panel.locator(".cp-prompt-field .cp-inline-project")).toHaveCount(1);
    await editor.press("ControlOrMeta+z");
    await expect(panel.locator(".cp-prompt-field .cp-inline-project")).toHaveCount(2);
    await expect(field).toHaveValue(/^@\u4f01\u4e1a\u7248\u53d1\u5e03 @\u5ba2\u6237 A \u4ea4\u4ed8 /);
    // Seed through the real service. The first result page must stay bounded
    // even when the target and the other shared projects are on the last page.
    const locations = ["\u5317\u4eac", "\u4e0a\u6d77", "\u5e7f\u5dde", "\u6df1\u5733", "\u676d\u5dde", "\u6210\u90fd", "\u5357\u4eac", "\u957f\u6c99", "\u53a6\u95e8", "\u82cf\u5dde"];
    const plans = ["\u8fc1\u79fb\u9a8c\u6536", "\u4e0a\u7ebf\u6392\u671f", "\u6570\u636e\u770b\u677f", "\u6e20\u9053\u5efa\u8bbe", "\u670d\u52a1\u5347\u7ea7", "\u7528\u6237\u8c03\u7814", "\u4f19\u4f34\u57f9\u8bad", "\u8bd5\u70b9\u590d\u76d8", "\u7248\u672c\u56de\u5f52", "\u751f\u6001\u5408\u4f5c", "\u8bbe\u5907\u66f4\u65b0", "\u9500\u552e\u590d\u76d8"];
    for (let i = 0; i < 118; i++) {
      await mine("projects.project.create", { title: locations[i % locations.length] + plans[Math.floor(i / locations.length)] });
    }
    for (const area of ["\u57f9\u8bad", "\u57fa\u7840\u8bbe\u65bd", "\u6570\u636e\u6cbb\u7406", "\u4ea7\u54c1\u8fd0\u8425", "\u7814\u53d1", "\u6e20\u9053\u5408\u4f5c", "\u5e02\u573a\u63a8\u5e7f", "\u534e\u4e1c\u533a", "\u4f01\u4e1a\u4e1a\u52a1"])
      await mine("projects.project.create", { title: area + "\u5b63\u5ea6\u9884\u7b97" });
    await editor.press("ControlOrMeta+a");
    await editor.press("Backspace");
    const mentionList = panel.getByRole("listbox");
    const projects = mentionList.getByRole("group", { name: "\u9879\u76ee", exact: true });
    const add = panel.getByRole("button", { name: "\u6dfb\u52a0\u5230\u63d0\u95ee", exact: true });
    await field.fill("ada@example.test");
    await expect(mentionList).toHaveCount(0);
    // A user may navigate the already loaded app rows before project results arrive.
    const lookup = "**/capabilities/projects.project.list";
    let resume!: () => void;
    const held = new Promise<void>(resolve => { resume = resolve; });
    await reader.route(lookup, async route => {
      if (route.request().postDataJSON().suggest) await held;
      await route.continue();
    });
    await field.fill("@");
    const apps = mentionList.getByRole("group", { name: "\u5e94\u7528" });
    try {
      await expect(apps).toBeVisible();
      await expect(mentionList.getByRole("group", { name: "\u6280\u80fd" })).toBeVisible();
      await field.press("ArrowUp");
      await expect(apps.locator('[aria-selected="true"]')).toBeVisible();
    } finally { resume(); }
    await expect(projects.locator(".cp-mention-project")).toHaveCount(2);
    await expect(apps.locator('[aria-selected="true"]')).toBeVisible();
    await reader.unroute(lookup);
    await field.press("ArrowDown");
    await expect(mentionList.getByRole("group", { name: "\u6280\u80fd" })).toBeVisible();
    await expect(mentionList.getByRole("group", { name: "\u5e94\u7528" })).toBeVisible();
    await expect(mentionList.getByRole("option", { name: "\u9879\u76ee\u6982\u89c8" })).toHaveCount(0);
    const bounds = await field.boundingBox();
    const popup = await mentionList.boundingBox();
    expect(popup!.y + popup!.height).toBeLessThanOrEqual(bounds!.y);
    await capture("11-all-mentions");
    await projects.getByRole("option", { name: "\u67e5\u770b\u5168\u90e8\u9879\u76ee" }).click();
    await expect(projects.locator(".cp-mention-project")).toHaveCount(20);
    await expect(field).toHaveValue("@");
    await field.press("Escape");
    await expect(projects.locator(".cp-mention-project")).toHaveCount(2);
    await field.press("Escape");
    await expect(mentionList).toHaveCount(0);
    await field.fill("");
    const picker = panel.getByRole("menu", { name: "\u6dfb\u52a0\u5230\u63d0\u95ee" });
    const choose = async (name: string) => {
      await add.click();
      await picker.getByRole("menuitem", { name, exact: true }).click();
    };
    const entries = picker.getByRole("menuitemcheckbox");
    const pages: Promise<number>[] = [];
    reader.on("response", response => {
      if (response.url().endsWith("/capabilities/projects.project.list") && response.request().postDataJSON().suggest && pages.length < 7)
        pages.push(response.json().then(body => body.suggestions.length));
    });
    const requestsForProjects: { suggestionCursor?: object; query?: string; limit: number }[] = [];
    reader.on("request", event => {
      if (!event.url().endsWith("/capabilities/projects.project.list")) return;
      const args = event.postDataJSON();
      if (args.suggest) requestsForProjects.push(args);
    });
    await add.click();
    await expect(picker.getByRole("menuitem")).toHaveCount(5);
    await capture("13-add");
    expect(requestsForProjects).toHaveLength(0);
    await picker.getByRole("menuitem", { name: "\u9879\u76ee", exact: true }).click();
    await expect(entries).toHaveCount(20);
    expect(requestsForProjects).toHaveLength(1);
    expect(requestsForProjects[0]).toMatchObject({ limit: 20 });
    expect(requestsForProjects[0].suggestionCursor).toBeUndefined();
    await capture("12-projects");
    const scroll = picker.locator(".cp-menu-choices");
    const rowBox = await entries.first().boundingBox();
    const listBox = await scroll.boundingBox();
    expect(listBox!.height).toBeLessThanOrEqual(rowBox!.height * 6 + 1);
    for (const count of [40, 60, 80, 100, 120, 130]) {
      await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect(entries).toHaveCount(count);
    }
    expect(requestsForProjects).toHaveLength(7);
    const lengths = await Promise.all(pages);
    expect(lengths).toEqual([20, 20, 20, 20, 20, 20, 10]);
    await info.attach("Authorized rows per page", { body: JSON.stringify(lengths), contentType: "application/json" });
    expect(new Set(requestsForProjects.slice(1).map(r => JSON.stringify(r.suggestionCursor))).size).toBe(6);
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(entries.last()).toBeInViewport();
    await expect(entries.filter({ hasText: "\u5ba2\u6237 A \u4ea4\u4ed8" })).toHaveCount(2);
    await capture("15-last-page");
    await picker.getByRole("button", { name: "\u641c\u7d22\u9879\u76ee\u6216\u8d1f\u8d23\u4eba" }).click();
    const search = picker.getByRole("searchbox");
    await search.fill("\u6ca1\u6709\u8fd9\u4e2a\u9879\u76ee");
    await expect(picker).toContainText("\u6ca1\u6709\u5339\u914d\u7684\u9879\u76ee");
    await search.fill("Ada");
    await expect(entries).toHaveCount(3);
    await search.fill("\u5ba2\u6237");
    await expect(entries).toHaveCount(2);
    await capture("16-search");
    await entries.filter({ hasText: "\u5df2\u5f52\u6863" }).click();
    await expect(editor.locator("[data-mention=project]")).toHaveText("\u5ba2\u6237 A \u4ea4\u4ed8");
    await choose("\u9879\u76ee");
    await expect(entries.first()).toHaveAttribute("aria-checked", "true");
    await capture("17-checked");
    await entries.first().click();
    await expect(editor.locator("[data-mention=project]")).toHaveCount(1);
    await choose("\u9879\u76ee");
    await picker.getByRole("button", { name: "\u9879\u76ee", exact: true }).click();
    await expect(picker.getByRole("menuitem")).toHaveCount(5);
    await add.click();
    await editor.press("Backspace");
    await expect(field).toHaveValue("");
    await field.press("ControlOrMeta+z");
    await expect(editor.locator("[data-mention=project]")).toHaveCount(1);
    await editor.press("ControlOrMeta+Shift+z");
    await expect(field).toHaveValue("");
    await choose("\u5e94\u7528\u4e0e\u8d26\u53f7");
    await expect(entries.filter({ hasText: "\u65e5\u5386\u6d3b\u52a8" })).toBeVisible();
    await capture("18-apps");
    await picker.getByRole("button", { name: "\u67e5\u627e\u6765\u6e90\u6216\u8d26\u6237" }).click();
    await search.fill("\u65e5\u5386");
    await entries.filter({ hasText: "\u65e5\u5386\u6d3b\u52a8" }).click();
    await panel.locator(".cp-selected-source").click();
    await choose("\u6280\u80fd");
    await expect(entries.filter({ hasText: "\u9879\u76ee\u5c0f\u7ed3" })).toBeVisible();
    await capture("19-skills");
    await picker.getByRole("button", { name: "\u641c\u7d22\u6280\u80fd" }).click();
    await search.fill("\u5c0f\u7ed3");
    await search.press("Enter");
    await expect(editor.locator("[data-mention=skill]")).toHaveText("\u9879\u76ee\u5c0f\u7ed3");
    await choose("\u9879\u76ee");
    await picker.getByRole("button", { name: "\u641c\u7d22\u9879\u76ee\u6216\u8d1f\u8d23\u4eba" }).click();
    await search.fill("\u4f01\u4e1a\u7248\u53d1\u5e03");
    await expect(entries).toHaveCount(1);
    await search.press("Enter");
    await expect(editor.locator("[data-mention=project]")).toHaveText("\u4f01\u4e1a\u7248\u53d1\u5e03");
    await choose("\u9879\u76ee");
    await expect(entries.first()).toBeChecked();
    await capture("21-combined");
    await reader.keyboard.press("Escape");
    await reader.keyboard.press("Escape");
    await editor.press("Backspace");
    await editor.press("Backspace");
    await field.fill("\u6bd4\u8f83 @\u5b63\u5ea6\u9884\u7b97");
    await expect(panel.locator(".cp-mention-project")).toHaveCount(9);
    await expect(field).toHaveValue("\u6bd4\u8f83 @\u5b63\u5ea6\u9884\u7b97");
    await mine("projects.project.create", { title: "\u9879\u76ee\u5c0f\u7ed3" });
    await field.fill("\u8bf7\u7528 @\u9879\u76ee\u5c0f");
    await expect(projects.getByRole("option", { name: /\u9879\u76ee\u5c0f\u7ed3/ })).toBeVisible();
    await mentionList.getByRole("group", { name: "\u6280\u80fd" }).getByRole("option", { name: /\u9879\u76ee\u5c0f\u7ed3/ }).click();
    await expect(field).toHaveValue("\u8bf7\u7528 @\u9879\u76ee\u5c0f\u7ed3 ");
    await reader.keyboard.insertText("\u6bd4\u8f83@\u4f01\u4e1a\u7248");
    await expect(panel.locator(".cp-mention-project")).toHaveCount(1);
    await editor.press("Enter");
    await reader.keyboard.insertText("\u548c @\u5ba2\u6237");
    await expect(panel.locator(".cp-mention-project")).toHaveCount(2);
    await capture("03-picker");
    await panel.locator(".cp-mention-project").filter({ hasText: "\u8fdb\u884c\u4e2d" }).click();
    await reader.keyboard.insertText("\u7684\u8fc1\u79fb\u51c6\u5907\u60c5\u51b5\u3002");
    await expect(panel.locator(".cp-prompt-field .cp-inline-project")).toHaveCount(2);
    await expect(field).toHaveValue("\u8bf7\u7528 @\u9879\u76ee\u5c0f\u7ed3 \u6bd4\u8f83@\u4f01\u4e1a\u7248\u53d1\u5e03 \u548c @\u5ba2\u6237 A \u4ea4\u4ed8 \u7684\u8fc1\u79fb\u51c6\u5907\u60c5\u51b5\u3002");
    await capture("04-prompt");
    const answer = "\u4e24\u4e2a\u9879\u76ee\u90fd\u5173\u8054\u4e86\u300a\u4f01\u4e1a\u7248\u8fc1\u79fb\u6e05\u5355\u300b[S1]\u3002\u4f01\u4e1a\u7248\u53d1\u5e03\u524d\u8fd8\u9700\u8981\u8865\u9f50\u8fc1\u79fb\u6307\u5357\u548c\u56de\u6eda\u65b9\u6848\u3002";
    await reader.request.post("http://127.0.0.1:" + model.port + "/stub/script", { data: { model: "gpt-4.1", responses: [{ text: answer }, { text: "\u8bf7\u6838\u5bf9\u8fc1\u79fb\u6e05\u5355\u3002[S1]" }] } });
    const ids: string[] = [];
    const submit = async () => {
      const started = reader.waitForResponse(r => r.url().endsWith("/capabilities/copilot.run.start"));
      await panel.locator(".cp-composer [aria-autocomplete=list]:visible").first().press("Enter");
      const response = await started;
      expect(response.ok(), await response.text()).toBe(true);
      ids.push((await response.json()).id);
      return response.request().postDataJSON();
    };
    const request = await submit();
    expect(request.sourceSelection.map((item: { projectId: string }) => item.projectId)).toEqual([release.id, delivery.id]);
    expect(request.context).toBeUndefined();
    expect(request.prompt).toBe("\u8bf7\u7528 @\u9879\u76ee\u5c0f\u7ed3 \u6bd4\u8f83 @\u4f01\u4e1a\u7248\u53d1\u5e03 \u548c @\u5ba2\u6237 A \u4ea4\u4ed8 \u7684\u8fc1\u79fb\u51c6\u5907\u60c5\u51b5\u3002");
    expect(request.sourceSelection.map((p: { mentions: { start: number; end: number }[] }) =>
      request.prompt.slice(p.mentions[0].start, p.mentions[0].end))).toEqual(["@\u4f01\u4e1a\u7248\u53d1\u5e03", "@\u5ba2\u6237 A \u4ea4\u4ed8"]);
    await expect(panel.getByText(/\u4e24\u4e2a\u9879\u76ee\u90fd\u5173\u8054/)).toBeVisible({ timeout: 20000 });
    await expect(panel.locator(".cp-prompt a.cp-inline-project")).toHaveCount(2);
    await expect(panel.locator(".cp-prompt .cp-skill-token")).toHaveText("\u9879\u76ee\u5c0f\u7ed3");
    await expect(panel.locator(".cp-prompt a.cp-inline-project svg")).toHaveCount(2);
    await capture("05-answer");
    await field.fill("\u4e0b\u4e00\u6b65\u5462\uff1f");
    const follow = await submit();
    expect(follow.sourceSelection).toEqual([release, delivery].map(project => ({ kind: "project", projectId: project.id })));
    await expect(panel.getByText(/\u8bf7\u6838\u5bf9\u8fc1\u79fb\u6e05\u5355/)).toBeVisible();
    await panel.getByRole("button", { name: "\u9000\u51fa\u8303\u56f4" }).click();
    await expect(panel.locator(".cp-project-scope")).toContainText("\u5de5\u4f5c\u533a\u5168\u5c40");
    await panel.getByRole("button", { name: "\u5c55\u5f00\u5230\u5b8c\u6574\u9875" }).click();
    const full = reader.locator(".cp-page");
    await expect(full.locator(".cp-prompt a.cp-inline-project")).toHaveCount(2);
    await expect(full.locator(".cp-project-scope")).toContainText("\u5de5\u4f5c\u533a\u5168\u5c40");
    await full.locator(".cp-prompt").first().scrollIntoViewIfNeeded();
    await capture("05-history");
    await reader.setViewportSize({ width: 390, height: 844 });
    const phone = full.locator(".cp-composer textarea");
    await phone.fill("\u8bf7\u770b@\u5ba2\u6237");
    await expect(full.locator(".cp-mention-project")).toHaveCount(2);
    const box = await full.getByRole("listbox").boundingBox();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(390);
    await capture("14-mobile");
    await phone.press("Escape");
    await phone.fill("");
    await full.getByRole("button", { name: "\u6dfb\u52a0\u5230\u63d0\u95ee", exact: true }).click();
    await full.getByRole("menuitem", { name: "\u9879\u76ee", exact: true }).click();
    await expect(full.getByRole("menuitemcheckbox")).toHaveCount(20);
    const mobile = await full.getByRole("menu").boundingBox();
    expect(mobile!.x).toBeGreaterThanOrEqual(0);
    expect(mobile!.x + mobile!.width).toBeLessThanOrEqual(390);
    await capture("20-mobile");
    await reader.keyboard.press("Escape");
    await reader.keyboard.press("Escape");
    await reader.setViewportSize({ width: 1440, height: 930 });
    const requests = await (await reader.request.get("http://127.0.0.1:" + model.port + "/stub/requests")).text();
    expect(requests).not.toContain("unrelated confidential instructions");
    expect(requests).toContain("Pilot handover");
    expect(requests).toContain("Migration checklist signed");
    expect(requests).toContain("Customer signoff");
    expect(requests).toContain("\u4f01\u4e1a\u7248\u8fc1\u79fb\u6e05\u5355");
    const read = async (id: string) => (await mine("copilot.run.read", { id })).run;
    const before = await read(ids[0]);
    expect(before.answer).toContain("\u4e24\u4e2a\u9879\u76ee\u90fd\u5173\u8054");
    expect(before.sourceCitations).toHaveLength(2);
    expect(before.skills[0].name).toBe("\u9879\u76ee\u5c0f\u7ed3");
    expect(requests).toContain("\u56de\u6eda\u6f14\u7ec3");
    await admin("projects.project.share.revoke", { projectId: delivery.id, subject });
    for (const id of ids) {
      const after = await read(id);
      expect(after.answer).toBe("");
      expect(after.sourceCitations).toEqual([]);
      expect(after.prompt).not.toContain(delivery.title);
    }
    const reject = await reader.request.post(server.origin + "/workspace-api/capabilities/copilot.run.start", {
      data: { prompt: "Check delivery", sourceSelection: [{ kind: "project", projectId: delivery.id }] },
      headers: { origin: server.origin },
    });
    expect([403, 404]).toContain(reject.status());
    await admin("projects.project.share.revoke", { projectId: archived.id, subject });
    expect((await mine("projects.project.list", { suggest: true, query: "\u5ba2\u6237" })).suggestions).toEqual([]);
    await reader.reload();
    await full.locator(".cp-history-open").filter({ hasText: "\u9879\u76ee\u5c0f\u7ed3" }).click();
    await expect(full.locator(".cp-prompt").first()).toContainText("\u9879\u76ee\u4e0d\u53ef\u7528");
    await expect(full.getByText(/\u4e24\u4e2a\u9879\u76ee\u90fd\u5173\u8054/)).toHaveCount(0);
    await capture("05-revoked");
    await reader.goto(server.origin + "/#/projects/p/" + release.id + "?section=graph");
    await expect(reader.locator(".pg-node").filter({ hasText: sheet.name })).toBeVisible();
    await reader.locator(".pg-discover").click();
    await expect(reader.locator(".pg-candidates")).toContainText("\u6ca1\u6709\u627e\u5230\u5173\u8054");
    await expect(reader.locator(".pg-candidates")).not.toContainText(delivery.title);
    await reader.setViewportSize({ width: 390, height: 844 });
    await reader.reload();
    await expect(reader.locator(".pg-list .pg-node").first()).toBeVisible();
    await expect(reader.locator(".pg-list .pg-node")).toHaveCount(3);
    await capture("06-mobile");

    await reader.setViewportSize({ width: 1440, height: 930 });
    await reader.goto(server.origin + "/#/projects/p/" + release.id + "?section=communication");
    await reader.reload();
    await expect(briefing).toContainText("\u8fc1\u79fb\u6307\u5357");
    await expect(reader.getByRole("button", { name: "\u68b3\u7406\u8ba8\u8bba" })).toHaveCount(0);
    await capture("08-discussion");
    await admin("chat.message.send", { conversation: space.id, text: "\u56de\u6eda\u6f14\u7ec3\u811a\u672c\u5df2\u7ecf\u66f4\u65b0\u3002" });
    await expect(briefing).toContainText("\u56de\u6eda\u6f14\u7ec3\u811a\u672c");
    expect((await mine("projects.project.get", { projectId: release.id })).decisionIds).toEqual([]);
    await capture("08-summary");

    // Even a project owner with governance enabled never sees a decision prompt in a conversation.
    await admin("admin.featureSuites.set", { suiteId: "projects.governance", enabled: true });
    const polling: string[] = [];
    page.on("request", request => {
      if (/stance-proposals|projects\\.stance\\.list/.test(request.url())) polling.push(request.url());
    });
    await page.goto(server.origin + "/#/chat/c/" + space.id);
    await page.reload();
    const message = page.locator('[id^="message-"]').filter({ hasText: "\u56de\u6eda\u6f14\u7ec3" }).first();
    await message.locator("[data-message-content]").hover({ timeout: 20000 });
    await message.getByRole("button", { name: "More options" }).click();
    await expect(message.getByTestId("chat-use-as-evidence")).toContainText("Add to project");
    await expect(message.getByTestId("chat-make-decision")).toHaveCount(0);
    await expect(message.getByTestId("decision-stance-bar")).toHaveCount(0);
    await capture("09-chat", page);
    await page.keyboard.press("Escape");

    const comment = "Please include the rollback checklist.";
    await page.goto(server.origin + "/#/file/" + sheet.id);
    await saved(page, 30_000);
    await page.locator('.univer-host canvas[id^="univer-sheet-main-canvas_"]').click({ position: { x: 76, y: 35 }, timeout: 15_000 });
    await menu(page, "Insert", "Comment");
    await page.keyboard.type(comment);
    await page.getByRole("button", { name: "Comment", exact: true }).click({ timeout: 15_000 });
    await saved(page, 20_000);
    const card = page.locator('[id^="PANEL-"], [id^="CELL-"]').filter({ hasText: comment, visible: true }).first();
    if (!await card.isVisible()) await menu(page, "View", "Comments");
    await card.getByText(comment, { exact: true }).click({ timeout: 15_000 });
    await card.getByRole("button", { name: "More options" }).first().click();
    await expect(page.getByTestId("office-comment-use-as-evidence").filter({ visible: true })).toHaveCount(1);
    await expect(page.getByTestId("office-comment-propose-btn")).toHaveCount(0);
    await expect(page.getByTestId("decision-stance-bar")).toHaveCount(0);
    expect(polling).toEqual([]);
    await capture("10-comment", page);
    await page.keyboard.press("Escape");

    await admin("projects.project.share.revoke", { projectId: release.id, subject });
    const denied = await reader.request.post(server.origin + "/workspace-api/capabilities/projects.project.digest", {
      data: { projectId: release.id, summarize: true },
    });
    expect([403, 404]).toContain(denied.status());

    // An owner can grant a reader just the review document after project access has ended.
    const owner = (await admin("localization.preferences.get")).preferences;
    await admin("localization.preferences.update", { changes: {
      uiLocale: { value: "zh-CN", expectedVersion: owner.uiLocale.version },
      formatLocale: { value: "zh-CN", expectedVersion: owner.formatLocale.version },
    } });
    const review = await admin("projects.project.report.generate", { projectId: delivery.id, format: "doc", title: "\u5ba2\u6237 A \u4ea4\u4ed8\u590d\u76d8" });
    await page.goto(server.origin + "/#/projects/p/" + delivery.id + "?section=review");
    await page.reload();
    await page.getByRole("button", { name: "\u5ba1\u9605\u5e76\u5206\u4eab" }).click({ timeout: 15_000 });
    await expect(page.locator(".psect-draft-link")).toHaveAttribute("href", review.href);
    await capture("07-review", page);
    await page.getByRole("button", { name: "\u9009\u62e9\u8bfb\u8005" }).click();
    await expect(page.locator(".sh-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await admin("drive.access.grant", { id: review.resource.id, subject, role: "viewer" });
    expect((await mine("projects.project.list", { suggest: true, query: "\u5ba2\u6237" })).suggestions).toEqual([]);

    // Inspecting a search result must neither select the reader nor restore access.
    await page.getByTestId("goal-share-btn").click();
    const sharing = page.getByTestId("goal-share-modal");
    const shareSearch = sharing.locator("input[role=combobox]");
    await shareSearch.fill("lan@example.test");
    const candidate = sharing.getByRole("option").filter({ hasText: "lan@example.test" });
    await candidate.locator(".pp-avatar").hover();
    await expect(candidate.locator(".pc-popup")).toBeInViewport({ ratio: 1 });
    await expect(sharing.getByTestId("goal-share-add-btn")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(shareSearch).toHaveValue("lan@example.test");
    await candidate.locator(".pp-name").click();
    await expect(sharing.locator("form .pc-chip")).toContainText("\u6797\u5c9a");
    await expect(sharing.getByTestId("goal-share-add-btn")).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(sharing).toBeHidden();
    expect((await mine("projects.project.list", { suggest: true, query: "\u5ba2\u6237" })).suggestions).toEqual([]);
  } catch (reason) {
    await capture("owner-failure", page).catch(() => undefined);
    await capture("failure").catch(() => undefined);
    throw reason;
  } finally {
    await reader.close();
    await server.stop();
    await model.close();
  }
});
