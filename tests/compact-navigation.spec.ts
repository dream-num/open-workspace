import { expect, test, type APIRequestContext } from "@playwright/test";
import { turnOff } from "./support/features";
import { resetPreferences, setLanguage } from "./support/localization";
import { SERVER, startEmpty } from "./support/workspace";

test.beforeEach(startEmpty);
test.beforeEach(async ({ page, request }) => {
  await setLanguage(request, "zh-CN");
  await page.setViewportSize({ width: 390, height: 844 });
});
test.afterEach(resetPreferences);

async function disableFeatures(request: APIRequestContext, ids: string[]) {
  await turnOff(async (id, input) => {
    const response = await request.post(`${SERVER}/workspace-api/capabilities/${id}`, { data: input });
    expect(response.ok()).toBeTruthy();
    return response.json();
  }, ids);
}

test("phone notification filters and the last launcher row have separate hit areas", async ({ page }) => {
  await page.goto("/#/notifications");
  for (const name of ["未读", "待办", "已完成", "全部"]) {
    const filter = page.getByRole("button", { name, exact: true });
    await filter.click();
    await expect(filter).toHaveAttribute("aria-pressed", "true");
  }

  await page.goto("/#/");
  // The previous page keeps its own Apps button until Drive has loaded.
  await expect(page.getByRole("heading", { name: "欢迎使用云端硬盘" })).toBeVisible();
  await page.getByRole("button", { name: "应用", exact: true }).click();
  await expect(page.getByRole("link", { name: "群组", exact: true })).toBeVisible();
  // The floating New button used to cover the last launcher row at the bottom-right of Drive on phones.
  const source = page.url();
  const consoleLink = page.getByRole("link", { name: "管理控制台", exact: true });
  const width = await consoleLink.evaluate(link => link.clientWidth);
  const [admin] = await Promise.all([
    page.waitForEvent("popup"),
    consoleLink.click({ position: { x: width - 28, y: 24 } }),
  ]);
  await expect(admin).toHaveURL(/#\/admin/);
  await expect(page).toHaveURL(source);
  await admin.close();
});

test("a narrow product search can be used without covering the account", async ({ page }) => {
  for (const [route, name] of [["forms", "搜索表单"], ["groups", "搜索群组"], ["contacts", "搜索我的联系人"]]) {
    await page.goto("/#/" + route);
    const field = page.getByRole("searchbox", { name });
    await expect(field).toBeVisible();
    expect(await field.evaluate(el => el.clientWidth)).toBeGreaterThan(250);
    await field.fill("sample");
    await expect(field).toHaveValue("sample");
    await expect(page.locator(".account button").first()).toBeInViewport({ ratio: 1 });
    await field.clear();
  }
});

test("empty directories and mailbox setup keep the next action reachable on a phone", async ({ page }) => {
  await page.goto("/#/groups");
  const create = page.getByRole("button", { name: "创建群组", exact: true });
  const filters = page.getByRole("combobox", { name: "筛选群组" });
  await expect(create).toBeInViewport({ ratio: 1 });
  await expect(filters).toBeInViewport({ ratio: 1 });
  const filterBox = (await filters.boundingBox())!;
  expect(filterBox.x + filterBox.width).toBeLessThan((await create.boundingBox())!.x);
  await filters.selectOption("all");
  await expect(page.getByRole("heading", { name: "所有群组" })).toBeVisible();
  await filters.selectOption("my_groups");
  await expect(page.getByRole("heading", { name: "我的群组" })).toBeVisible();
  const empty = page.getByRole("status").filter({ hasText: "你还没有加入任何群组" });
  await expect(empty).toBeVisible();
  const search = page.getByRole("searchbox", { name: "搜索群组" });
  await search.fill("sample");
  await expect(page.getByRole("status").filter({ hasText: "没有匹配的群组" })).toBeVisible();
  await page.getByRole("button", { name: "清除搜索和筛选条件" }).click();
  await expect(search).toHaveValue("");
  await expect(empty).toBeVisible();
  await create.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/#/contacts");
  await expect(page.getByRole("heading", { name: "还没有联系人" })).toBeVisible();
  await page.getByRole("button", { name: "导入联系人", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");

  await page.goto("/#/mail");
  const home = page.getByRole("link", { name: "邮件", exact: true });
  await expect(home).toBeInViewport({ ratio: 1 });
  await expect(home.getByText("邮件", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "添加其他邮箱" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("phone navigation keeps flow links and one request action on each approval page", async ({ page, request }) => {
  await disableFeatures(request, ["automation.flowDrafts"]);
  await page.goto("/#/flows");
  await expect(page.getByText("组织尚未启用文字生成流程。管理员可在“AI 模型与策略”的“功能”中启用。", { exact: true })).toBeVisible();
  const create = page.getByRole("button", { name: "新建流程", exact: true });
  await expect(create).toBeVisible();
  expect(await create.evaluate(el => el.scrollHeight <= el.clientHeight)).toBe(true);
  await page.getByRole("navigation", { name: "自动化" }).getByRole("link", { name: "流程", exact: true }).click();
  await page.getByRole("navigation", { name: "流程", exact: true }).getByRole("link", { name: "链路追踪" }).click();
  await expect(page).toHaveURL(/#\/flows\/traces/);

  await page.goto("/#/approvals");
  const start = page.getByRole("button", { name: "发起审批", exact: true });
  await start.click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "审批模板", exact: true }).click();
  await expect(page).toHaveURL(/templates/);
  await start.click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("small screens show the whole calendar period and member actions", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 760 });
  for (const route of ["week/2026-12-31", "day/2026-12-07"]) {
    await page.goto("/#/calendar/" + route);
    const period = page.getByRole("heading", { level: 1, name: /2026/ });
    await expect(period).toBeInViewport();
    expect(await period.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientHeight <= 48)).toBe(true);
  }
  await page.goto("/#/admin/p/organization.users");
  const users = page.getByRole("table", { name: "用户", exact: true });
  await expect(users.getByRole("combobox").first()).toBeVisible();
  expect(await users.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await users.getByRole("button", { name: "通讯录资料" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("phone Admin keeps linked filters visible and expands its header search in place", async ({ page }) => {
  await page.goto("/#/admin/p/console.audit/q?resource=sample&query=download");
  const file = page.getByLabel("文件", { exact: true });
  await expect(file).toHaveValue("sample");
  await expect(page.getByLabel("操作 ID", { exact: true })).toBeVisible();
  await expect(page.getByLabel("操作", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "清除高级筛选" }).click();
  await expect(file).toHaveValue("");
  await expect(page.getByRole("textbox", { name: "搜索", exact: true })).toHaveValue("download");

  const search = page.getByRole("searchbox", { name: "搜索管理页面和设置" });
  await expect(search).toBeVisible();
  expect(await search.evaluate(el => el.getBoundingClientRect().bottom)).toBeLessThanOrEqual(56);
  await search.fill("用户");
  await expect(page.getByRole("heading", { name: "搜索结果" })).toBeVisible();
  expect(await search.evaluate(el => el.clientWidth)).toBeGreaterThan(250);
});

test("the tablet presentation menu keeps every label on one line and supports keyboard navigation", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 768, height: 920 });
  await page.goto("/#/slide");
  await page.getByRole("button", { name: "空白演示文稿", exact: true }).click();
  const menu = page.getByRole("menubar");
  const file = menu.getByRole("menuitem", { name: "文件", exact: true });
  await expect(file).toBeVisible({ timeout: 60_000 });
  for (const width of [720, 768, 820, 900, 1024]) {
    await page.setViewportSize({ width, height: 920 });
    await expect(menu.getByRole("menuitem", { name: "幻灯片", exact: true })).toBeInViewport({ ratio: 1 });
    expect(await menu.evaluate(el => el.scrollHeight <= el.clientHeight && el.clientHeight === 24)).toBe(true);
  }
  await page.setViewportSize({ width: 768, height: 920 });
  await file.focus();
  await page.keyboard.press("ArrowRight");
  await expect(menu.getByRole("menuitem", { name: "编辑", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(page.getByRole("menu").first()).toBeVisible();
  await page.keyboard.press("Escape");
});

test("tablet department actions leave room for the heading and the member table fits its panel", async ({ page }) => {
  await page.setViewportSize({ width: 768, height: 920 });
  await page.goto("/#/admin/p/organization.units");
  const heading = page.getByRole("heading", { name: "部门", level: 1 });
  await expect(heading).toBeVisible();
  await expect(page.getByRole("button", { name: "添加部门", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await heading.evaluate(el => el.clientHeight)).toBeLessThanOrEqual(32);
  await page.goto("/#/admin/p/organization.users");
  const table = page.getByRole("table", { name: "用户", exact: true });
  await expect(table.getByRole("button", { name: "通讯录资料" }).first()).toBeInViewport({ ratio: 1 });
  expect(await table.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth)).toBe(true);
});

test("narrow Admin shows the current navigation path, queue limits and localized report privacy notice", async ({ page }) => {
  await page.goto("/#/admin/p/console.roles");
  await expect(page.getByText(/组织与成员 › 用户/)).toBeVisible();
  await expect(page.getByRole("table", { name: "管理员角色列表" })).toBeVisible();
  await page.goto("/#/admin/p/console.tasks");
  const queues = page.getByRole("table", { name: "队列", exact: true });
  await expect(queues.getByText("events.outside", { exact: true })).toBeVisible();
  expect(await queues.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.goto("/#/admin/p/console.reports");
  const notice = page.getByRole("status").filter({ hasText: "为保护隐私" });
  await expect(notice).toContainText("不足 10 人");
  await page.getByRole("tab", { name: "应用采用情况" }).click();
  await expect(notice).toContainText("不足 10 人");
});

test("app access distinguishes a failed lookup from unsupported services and retries", async ({ page }) => {
  const availability = "**/workspace-api/capabilities?availability=*identity.client.list*";
  await page.route(availability, route => route.fulfill({ status: 503 }));
  await page.goto("/#/admin/p/security.apps");
  await expect(page.getByRole("alert")).toContainText("无法获取当前工作区");
  await page.unroute(availability);
  await page.getByRole("button", { name: "重试", exact: true }).click();
  await expect(page.getByRole("heading", { name: "当前工作区未启用应用访问管理" })).toBeVisible();
  await expect(page.getByRole("region", { name: "服务账号" })).toContainText("启用后管理员可在这里创建");
  await expect(page.getByRole("button", { name: "创建服务账号" })).toHaveCount(0);
});

test("Copilot opens personal work, schedules and history on a phone", async ({ page, request }) => {
  // The shared test server may already have a chat model from an earlier scenario.
  await disableFeatures(request, ["copilot.assistant", "copilot.agentWork"]);
  await page.goto("/#/copilot");
  await expect(page.getByRole("alert")).toContainText("组织尚未启用智能助手");
  await expect(page.getByRole("alert")).toContainText("AI 模型与策略");
  const menu = page.getByRole("button", { name: "智能助手菜单" });
  const dialog = page.getByRole("dialog", { name: "智能助手菜单" });
  await menu.click();
  await dialog.getByRole("button", { name: "秘书任务" }).click();
  const tasks = page.getByRole("main", { name: "秘书任务" });
  const picker = tasks.getByRole("combobox", { name: "秘书任务" });
  await expect(picker).toHaveValue("tasks");
  await picker.selectOption("scheduled");
  await expect(tasks.getByRole("region", { name: "定时安排" })).toContainText("组织尚未启用自主任务");
  await page.reload();
  await expect(tasks.getByRole("region", { name: "定时安排" })).toBeVisible();
  await menu.click();
  await expect(dialog.getByRole("heading", { name: "历史对话" })).toBeVisible();
  await dialog.getByRole("button", { name: "新对话" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page).toHaveURL(/#\/copilot$/);
  await page.getByRole("button", { name: "仅限当前组织" }).click();
  await expect(page.getByText(/助手只能访问当前组织/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("an administrator can go straight to templates when none is published", async ({ page }) => {
  await page.goto("/#/approvals");
  await page.getByRole("button", { name: "发起审批", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "前往审批模板" }).click();
  await expect(page).toHaveURL(/#\/approvals\/templates/);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "审批模板", exact: true })).toBeVisible();
});

test("a short window keeps advanced search actions and the last picker tab in view", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 540 });
  await page.goto("/#/");
  await page.getByRole("button", { name: "高级搜索", exact: true }).click();
  const dialog = page.getByRole("dialog");
  const submit = dialog.getByRole("button", { name: "搜索", exact: true });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await dialog.getByLabel("修改日期", { exact: true }).scrollIntoViewIfNeeded();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("button", { name: "重置" }).click();
  await page.keyboard.press("Escape");
  await page.goto("/#/sheet");
  await page.getByRole("button", { name: "打开文件选择器" }).click();
  const last = dialog.getByRole("tab", { name: "共享云端硬盘" });
  await expect(last).toBeInViewport({ ratio: 1 });
  await dialog.getByRole("tab").first().focus();
  await page.keyboard.press("End");
  await expect(last).toHaveAttribute("aria-selected", "true");
  await expect(last).toBeFocused();
});
