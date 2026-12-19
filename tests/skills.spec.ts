import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { turnOff, turnOnWithDefaults } from "./support/features";
import { resetPreferences, setLanguage } from "./support/localization";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";
import { SERVER, startEmpty } from "./support/workspace";

/*
 * Skills a person writes, in the page (WA6; WSA-006, FLW-016): a skill described to the agent, read as a draft, named
 * and turned on in Studio, then offered by @ in the composer and named under the answer, and no longer
 * offered once off (WAT-29); a template customized, a skill published for the organization and unpublished in Admin
 * (WAT-30); a skill chosen in a flow's Ask step, named by the checks once it is off (FAT-14). The server side of the
 * same scenarios is apps/api/src/skills.test.ts. The model is the stand-in of support/model-stub.mjs.
 */

let stub: Awaited<ReturnType<typeof startModelStub>>;
let connection: string;
const script = (responses: object[]) =>
  fetch(`http://127.0.0.1:${stub.port}/stub/script`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model: "gpt-4.1", responses }) });
async function capability<T = unknown>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}
interface Skill { id: string; name: string; scope: string; state: string }
/** Every skill this test run left, taken away: the organization's unpublished, the person's turned off and renamed apart. */
async function clearSkills(request: APIRequestContext) {
  for (const skill of await capability<Skill[]>(request, "copilot.skill.list")) {
    if (skill.scope === "organization") await capability(request, "copilot.skill.unpublish", { id: skill.id });
    else if (skill.state === "on") await capability(request, "copilot.skill.turnoff", { id: skill.id });
  }
}
const FEATURES = ["copilot.assistant", "automation.aiSteps"];
const WEEKLY = "---\nname: Weekly status in three bullets\ndescription: When asked to summarize a weekly status update.\n---\n\nSummarize the update in exactly three bullets: done, next, blocked.";

test.beforeAll(async ({ request }) => {
  stub = await startModelStub();
  const made = await capability<{ id: string }>(request, "models.connection.create", { preset: "openai-compatible", name: "Skills stand-in", address: stub.url, key: STUB_KEY });
  connection = made.id;
  await capability(request, "models.connection.test", { id: connection });
  await capability(request, "models.default.set", { kind: "chat", model: { connection, model: "gpt-4.1" } });
  // A default is only proposed (decision 0054): Copilot and the flows' AI steps are turned on with it.
  await turnOnWithDefaults((id, input) => capability(request, id, input), FEATURES);
});
test.afterAll(async ({ request }) => {
  await clearSkills(request);
  await turnOff((id, input) => capability(request, id, input), FEATURES);
  await capability(request, "models.connection.remove", { id: connection });
  await stub.close();
});
test.beforeEach(async ({ request }) => {
  await startEmpty({ request });
  await clearSkills(request);
  await fetch(`http://127.0.0.1:${stub.port}/stub/reset`, { method: "POST" });
});

async function openSkills(page: Page) {
  await page.goto("/#/copilot");
  await page.getByRole("button", { name: "Personal settings", exact: true }).click();
  await page.getByRole("link", { name: "Manage skills in Studio" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Skills" })).toBeVisible();
}

test("WAT-29: Ada describes a skill, reads the draft, names it and turns it on; @ offers it and the answer names it; off, @ no longer offers it", async ({ page }) => {
  const name = `Weekly status ${Date.now()}`;
  await openSkills(page);
  await page.getByRole("button", { name: "Describe it to your agent" }).click();
  await page.getByRole("textbox", { name: "What should the skill do?" }).fill("Summarize a weekly status update in three bullets.");
  await script([{ text: WEEKLY }]);
  await page.getByRole("button", { name: "Draft" }).click();

  // The draft is there to read and change: a name, a line and instructions; nothing is kept until Create.
  const draft = page.getByRole("form", { name: "New skill" });
  await expect(draft.getByRole("textbox", { name: "Name" })).toHaveValue("Weekly status in three bullets");
  await expect(draft.getByRole("textbox", { name: "When it applies" })).toHaveValue("When asked to summarize a weekly status update.");
  await expect(draft.getByRole("textbox", { name: "Instructions" })).toHaveValue(/exactly three bullets/);
  await expect(draft.getByText("A new skill is off until you turn it on.")).toBeVisible();
  await draft.getByRole("textbox", { name: "Name" }).fill(name);
  await draft.getByRole("button", { name: "Create" }).click();

  // Made, it is off; she turns it on.
  const skill = page.getByRole("region", { name });
  const toggle = skill.getByRole("switch", { name: `Turn on ${name}` });
  await expect(toggle).not.toBeChecked();
  // The switch shows the state the server answers, so it is clicked rather than checked.
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(skill.getByRole("status")).toHaveText("Turned on.");
  await expect(skill.getByText(`In Copilot, type @${name} or ask for this kind of work.`)).toBeVisible();

  // In Copilot, @ offers it; chosen, its name goes into the prompt, and the answer names the skill.
  await page.goto("/#/copilot");
  const composer = page.getByRole("textbox", { name: /^Ask / });
  await composer.fill("@Weekly");
  const offered = page.getByRole("listbox", { name: "Skills" });
  await expect(offered.getByRole("option", { name: new RegExp(name) })).toBeVisible();
  await composer.press("Enter");
  const chip = composer.locator('[contenteditable="false"]');
  await expect(chip.locator("svg")).toBeVisible();
  await expect(chip).toHaveText(name);
  await composer.press("ControlOrMeta+z");
  await expect(composer).toHaveValue("@Weekly");
  await composer.press("ControlOrMeta+Shift+z");
  await expect(chip).toHaveText(name);
  await composer.press("Backspace");
  await expect(composer).toHaveValue("");
  await composer.press("ControlOrMeta+z");
  await expect(chip).toHaveText(name);
  // A prefix typed against the chip must still leave a named skill in the submitted prompt.
  await composer.press("ArrowLeft");
  await page.keyboard.insertText("Use");
  await composer.press("ArrowRight");
  await composer.pressSequentially("we shipped the importer and wait on legal.");
  await expect(composer).toHaveText(`Use${name} we shipped the importer and wait on legal.`);
  await script([{ text: "- Done: the importer\n- Next: launch\n- Blocked: legal" }]);
  await composer.press("Enter");
  await expect(page.getByRole("note").filter({ hasText: `Skill used: ${name}` })).toBeVisible();
  const sent = page.locator(".cp-prompt .cp-skill-token");
  await expect(sent).toHaveText(name);
  await expect(sent.locator("svg")).toBeVisible();
  await expect(page.locator(".cp-prompt")).toHaveText(`Use ${name} we shipped the importer and wait on legal.`);

  // Turned off, @ no longer offers it.
  await openSkills(page);
  await page.getByRole("switch", { name: `Turn on ${name}` }).click();
  await expect(page.getByRole("switch", { name: `Turn on ${name}` })).not.toBeChecked();
  await page.goto("/#/copilot");
  await composer.fill("@Weekly");
  await expect(page.getByRole("listbox", { name: "Skills" })).toHaveCount(0);
});

test("the @ list floats above the composer and distinguishes skills from app sources", async ({ page, request, browserName }) => {
  const name = `巡店汇总 ${Date.now()}`;
  const skill = await capability<Skill>(request, "copilot.skill.create", { markdown: `---\nname: ${name}\ndescription: 汇总门店巡检记录。\n---\n\n按区域整理巡检记录。` });
  await capability(request, "copilot.skill.turnon", { id: skill.id });
  await setLanguage(request, "zh-CN");
  try {
    await page.goto("/#/copilot");
    const card = page.locator(".cp-composer");
    const field = card.getByRole("textbox");
    const list = page.getByRole("listbox");
    const starter = page.locator(".cp-chip-skill").filter({ hasText: name });
    await expect(starter).toBeVisible();
    await field.focus();
    const before = await card.boundingBox();
    const greeting = await starter.boundingBox();
    await field.fill("@");
    const apps = list.getByRole("group", { name: "应用" });
    const drive = apps.getByRole("option", { name: /云端硬盘文件/ });
    await expect(drive.locator("svg")).toBeVisible();
    await expect(apps.getByRole("option", { name: /日历活动/ }).locator("svg")).toBeVisible();
    await expect(list.getByRole("group", { name: "技能" }).getByRole("option", { name: /巡店汇总/ }).locator("svg")).toBeVisible();
    expect(await card.boundingBox()).toEqual(before);
    expect(await starter.boundingBox()).toEqual(greeting);
    const box = (await list.boundingBox())!;
    expect(box.y + box.height).toBeLessThan(before!.y);
    await field.press("Escape");
    await expect(list).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    await field.fill("请 @巡店");
    await list.getByRole("option", { name: /巡店汇总/ }).click();
    const chip = field.locator(".cp-skill-token");
    await expect(chip).toHaveText(name);
    await field.press("ArrowLeft");
    await field.press("Delete");
    await expect(field).toHaveValue("请 ");
    await field.press("ControlOrMeta+z");
    await expect(chip).toHaveText(name);
    if (browserName === "chromium") {
      const input = await page.context().newCDPSession(page);
      await input.send("Input.imeSetComposition", { text: "zhongwen", selectionStart: 8, selectionEnd: 8 });
      await input.send("Input.insertText", { text: "中文" });
      await input.detach();
      await expect(field).toHaveText(`请 ${name} 中文`);
    }
    await field.press("ControlOrMeta+a");
    await field.press("Backspace");
    await field.fill("请整理");
    await starter.click();
    await expect(chip).toHaveText(name);
    await field.press("Backspace");
    await expect(field).toHaveValue("请整理");
    await field.press("ControlOrMeta+z");
    await page.keyboard.insertText("@云盘");
    await expect(drive).toBeVisible();
    expect((await list.boundingBox())!.width).toBeLessThanOrEqual((await card.boundingBox())!.width);
    await drive.click();
    await expect(card.getByRole("button", { name: /移除云端硬盘文件/ }).locator(".product-icon")).toBeVisible();
    const notice = page.locator(".cp-composer + .cp-notice");
    await expect(notice.getByRole("status")).toContainText("要使用技能，请先移除来源");
    await expect(chip).toHaveText(name);
    await expect(field).toBeFocused();
    await card.getByRole("button", { name: /移除云端硬盘文件/ }).click();
    await expect(card.locator(".cp-selected-source")).toHaveCount(0);
    await expect(notice).not.toContainText("移除来源");
    await field.press("ControlOrMeta+a");
    await field.press("Backspace");
    await field.fill("下周有哪些重要会议？ @日历");
    await list.getByRole("option", { name: /日历活动/ }).click();
    await expect(notice).toHaveText("仅在你的权限内搜索所选来源。请核实重要信息。");
    await expect(page.locator(".cp-dock > .cp-context")).toHaveCount(0);
    expect(await notice.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);

    // The same + opens the full picker, including sources chosen with @.
    const add = card.getByRole("button", { name: "添加到提问" });
    const menu = card.getByRole("menu", { name: "添加到提问" });
    await expect(card.getByRole("button", { name: "来源", exact: true })).toHaveCount(0);
    await add.click();
    await expect(menu.getByRole("menuitem", { name: "技能" })).toBeDisabled();
    await expect(menu.getByRole("menuitem", { name: "从设备上传" })).toBeDisabled();
    await menu.getByRole("menuitem", { name: "应用与账号" }).click();
    await expect(menu.getByRole("menuitemcheckbox", { name: "日历活动" })).toBeChecked();
    await menu.getByRole("menuitem", { name: "选择搜索来源" }).click();
    const picker = page.getByRole("dialog", { name: "来源", exact: true });
    await expect(picker.getByRole("checkbox", { name: "日历活动" })).toBeChecked();
    await picker.getByRole("button", { name: "清空选择" }).click();
    await picker.getByRole("button", { name: "完成" }).click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue("下周有哪些重要会议？ ");
    await add.click();
    await expect(menu.getByRole("menuitem", { name: "技能" })).toBeEnabled();
    await expect(menu.getByRole("menuitem", { name: "从设备上传" })).toBeEnabled();
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
  } finally {
    await resetPreferences({ request });
  }
});

test("Studio localizes all six sections and the skill flow picker in both packs on a phone", async ({ page, request }) => {
  const flow = await capability<{ id: string; draftRevision: number }>(request, "automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "daily", version: "1.0.0", title: "每日摘要" },
    input: { schema: { format: "json", document: { type: "object", properties: { topic: { type: "string" } } } } },
    do: [{ summarize: { call: "automation.ai.ask:1@default", with: { prompt: "Summarize." }, export: { as: "${ $context + { summarize: . } }" } } }],
  } });
  await capability(request, "automation.flow.turnon", { id: flow.id, revision: flow.draftRevision });
  await setLanguage(request, "zh-CN");
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const pack of ["google", "slack"]) {
      await page.goto(`/?pack=${pack}#/flows`);
      const nav = page.getByRole("navigation", { name: "自动化", exact: true });
      await expect(nav.getByRole("link")).toHaveText(["发现", "流程", "能力库", "技能", "待我审批", "连接"]);
      await expect(nav.getByRole("link", { name: "发现" })).toHaveAttribute("aria-current", "page");
      await nav.getByRole("link", { name: "待我审批", exact: true }).click();
      await expect(page.getByRole("heading", { name: "待我审批" })).toBeVisible();
      await expect(page.getByRole("link", { name: "打开审批中心" })).toHaveAttribute("href", "#/approvals");
      await nav.getByRole("link", { name: "连接", exact: true }).click();
      await expect(nav.getByRole("link", { name: "连接", exact: true })).toHaveAttribute("aria-current", "page");
      await nav.getByRole("link", { name: "技能" }).click();
      await page.getByRole("main").getByRole("button", { name: "创建", exact: true }).click();
      const form = page.getByRole("form", { name: "新建技能" });
      await form.getByRole("button", { name: "添加流程" }).click();
      await form.getByRole("button", { name: /每日摘要.*输入字段：topic/ }).click();
      await expect(form.getByRole("textbox", { name: "说明" })).toHaveValue("");
      const picker = form.getByRole("group", { name: "关联流程" });
      expect(await picker.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      await picker.getByRole("button", { name: "移除“每日摘要”" }).click();
      await expect(picker.getByText("每日摘要")).toHaveCount(0);
    }
  } finally {
    await resetPreferences({ request });
    await capability(request, "automation.flow.delete", { id: flow.id });
  }
});

test("Studio saves a customized skill and reopens it under the same rail", async ({ page }) => {
  await page.goto("/#/flows/skills");
  const name = `Studio summary ${Date.now()}`;
  await page.getByRole("button", { name: "Customize Project summary" }).click();
  const draft = page.getByRole("form", { name: "New skill" });
  await draft.getByRole("textbox", { name: "Name" }).fill(name);
  await draft.getByRole("button", { name: "Create" }).click();
  const editor = page.getByRole("region", { name });
  await expect(editor).toBeVisible();
  await expect(page).toHaveURL(/#\/flows\/skills\/[^/]+$/);
  await page.reload();
  await expect(editor.getByRole("textbox", { name: "Name" })).toHaveValue(name);
  await editor.getByRole("button", { name: "Back" }).click();
  await expect(page).toHaveURL(/#\/flows\/skills$/);
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Studio" }).getByRole("link", { name: "Skills" })).toHaveAttribute("aria-current", "page");
});

test("WAT-30: a template is customized into Ada's own skill; she publishes it for the organization and Admin › Apps › Skills unpublishes it", async ({ page, request }) => {
  await openSkills(page);
  const templates = page.getByRole("region", { name: "Templates" });
  for (const template of ["Project summary", "Meeting notes & actions", "Draft external reply", "Shorten & polish"]) await expect(templates.getByText(template, { exact: true })).toBeVisible();
  await templates.getByRole("button", { name: "Customize Shorten & polish" }).click();
  const draft = page.getByRole("form", { name: "New skill" });
  const name = `Brand voice ${Date.now()}`;
  await draft.getByRole("textbox", { name: "Name" }).fill(name);
  await draft.getByRole("textbox", { name: "Instructions" }).fill("Write plainly and warmly. Never use exclamation marks.");
  await draft.getByRole("button", { name: "Create" }).click();

  // The local person administers the workspace: she publishes it for everyone.
  const skill = page.getByRole("region", { name });
  await skill.getByRole("button", { name: "Publish to the organization" }).click();
  await expect(skill.getByRole("status")).toHaveText("Published for everyone in the organization.");
  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("region", { name: "Your organization's skills" }).getByText(name, { exact: true })).toBeVisible();

  await page.goto("/#/admin/p/copilot.skills");
  await expect(page.getByRole("heading", { name: "Skills", level: 1 })).toBeVisible();
  const table = page.getByRole("table", { name: "Skills" });
  await expect(table.getByRole("cell", { name, exact: true })).toBeVisible();
  await table.getByRole("button", { name: `Unpublish ${name}` }).click();
  await expect(table).toHaveCount(0);
  expect((await capability<Skill[]>(request, "copilot.skill.list")).some((entry) => entry.scope === "organization")).toBe(false);
});

test("FAT-14: Ada chooses her skill in a flow's Ask step; turned off, the checks name the step", async ({ page, request }) => {
  const skill = await capability<Skill>(request, "copilot.skill.create", { markdown: WEEKLY.replace("Weekly status in three bullets", `Weekly status ${Date.now()}`) });
  await capability(request, "copilot.skill.turnon", { id: skill.id });
  const flow = await capability<{ id: string }>(request, "automation.flow.create", { definition: {
    document: { dsl: "1.0.0", namespace: "default", name: "weekly", version: "1.0.0", title: "Weekly status" },
    do: [{ summarize: { call: "automation.ai.ask:1@default", with: { prompt: "Summarize the update." }, export: { as: "${ $context + { summarize: . } }" } } }],
  } });
  await page.goto(`/#/flows/f/${flow.id}`);
  await page.getByRole("list", { name: "Steps" }).locator('[data-pointer="/do/0/summarize"]').click();
  const panel = page.getByRole("complementary", { name: "Step" });
  const skills = panel.getByRole("group", { name: "Skills" });
  await skills.getByRole("checkbox", { name: skill.name }).check();
  await expect(page.getByRole("status").filter({ hasText: "Checks pass" })).toBeVisible();

  const saved = await capability<{ draftRevision: number }>(request, "automation.flow.get", { id: flow.id });
  await capability(request, "automation.flow.turnon", { id: flow.id, revision: saved.draftRevision });
  await capability(request, "copilot.skill.turnoff", { id: skill.id });
  await page.reload();
  await page.getByRole("list", { name: "Steps" }).locator('[data-pointer="/do/0/summarize"]').click();
  await expect(panel.getByText(`The step summarize applies the skill ${skill.name}, which cannot be used`)).toBeVisible();
  await expect(panel.getByRole("checkbox", { name: `${skill.name} (off or unavailable)` })).toBeChecked();
  await setLanguage(request, "zh-CN");
  try {
    await page.reload();
    await expect(page.locator(".fl-card-finding").filter({ hasText: `技能“${skill.name}”已关闭或不可用` })).toContainText("请在自动化的“技能”中开启");

    // A skill can be turned off after activation. Both the run and the step must explain how to fix it.
    const started = await capability<{ run: string }>(request, "automation.flow.run", { id: flow.id, mode: "live" });
    await page.goto(`/#/flows/r/${started.run}`);
    await expect(page.locator(".fl-run-error")).toContainText("此步骤选择的某个技能不可用");
    await expect(page.locator(".fl-failure")).toContainText("请在自动化的“技能”中开启");
  } finally {
    await resetPreferences({ request });
    await capability(request, "automation.flow.delete", { id: flow.id });
  }
});
