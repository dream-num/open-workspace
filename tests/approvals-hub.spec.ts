import { expect, test, type Page } from "@playwright/test";
import type { ApprovalStarterTemplate } from "../platform/core/src/approvals.ts";
import { accountRoutes } from "../platform/core/src/accounts.ts";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";

async function postCap<T = unknown>(page: Page, origin: string, id: string, input: object = {}): Promise<T> {
  const res = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, {
    headers: { origin },
    data: input,
  });
  expect(res.ok(), `${id} failed (${res.status()}): ${await res.text()}`).toBe(true);
  return res.json() as Promise<T>;
}

async function joinMember(browser: Parameters<Parameters<typeof test>[1]>[0]["browser"], origin: string, inviteLink: string, name: string) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const token = /#\/join\/([\w-]+)/.exec(inviteLink)![1];
  const created = await page.request.post(`${origin}${accountRoutes.create}`, {
    headers: { origin },
    data: { token, name, password: "copper lantern orchard river" },
  });
  expect(created.ok(), `account create failed: ${await created.text()}`).toBe(true);
  const session = await page.request.get(`${origin}/workspace-api/session`).then((r) => r.json());
  return { ctx, page, id: session.principal.user.id as string };
}

test("Approvals Hub E2E: publish Discover starter template, live pre-submit route preview, return & resubmit, approve, and zh-CN parity", async ({ browser, page }) => {
  test.setTimeout(180_000);
  const server = await freshServer(`${CORE},files,drive,office,automation,notifications,approvals`);
  const extraContexts: Awaited<ReturnType<typeof browser.newContext>>[] = [];
  try {
    // 1. Admin Ada sets up workspace and invites Grace (requester) and Linus (manager)
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await expect(page.getByRole("heading", { name: "Your workspace is ready" })).toBeVisible();
    await page.getByRole("button", { name: "Open the workspace" }).click();

    const graceInvite = await postCap<{ link: string }>(page, server.origin, "organization.invitation.create", {
      email: "grace@example.com",
      role: "member",
      link: true,
    });
    const linusInvite = await postCap<{ link: string }>(page, server.origin, "organization.invitation.create", {
      email: "linus@example.com",
      role: "member",
      link: true,
    });
    const grace = await joinMember(browser, server.origin, graceInvite.link, "Grace Hopper");
    const linus = await joinMember(browser, server.origin, linusInvite.link, "Linus Torvalds");
    extraContexts.push(grace.ctx, linus.ctx);

    await postCap(page, server.origin, "organization.member.profile.update", {
      userId: grace.id,
      managerId: linus.id,
      title: "Staff Engineer",
    });

    // 2. Admin opens Templates, sees the 5 Discover starter templates, and publishes "Expense claim"
    await page.goto(`${server.origin}/#/approvals/templates`);
    await expect(page.getByRole("heading", { name: "Approval templates" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Discover starter templates" })).toBeVisible();
    await expect(page.locator(".ap-starter")).toHaveCount(5);

    const expenseStarterCard = page.locator(".ap-starter", { hasText: "Expense claim" });
    await expenseStarterCard.getByRole("button", { name: "Use & publish" }).click();
    await expect(page.getByText("Template version published.")).toBeVisible();
    await expect(page.locator(".ap-card", { hasText: "Expense claim" })).toContainText("v1");

    // 3. Grace opens Approvals Hub, clicks "New request", fills Expense claim, sees LIVE pre-submit route preview with Linus's name!
    await grace.page.goto(`${server.origin}/#/approvals`);
    await expect(grace.page.getByRole("heading", { name: "Awaiting me" })).toBeVisible();
    await grace.page.getByRole("button", { name: "New request" }).first().click();

    const modal = grace.page.getByRole("dialog");
    await expect(modal.getByRole("heading", { name: "New approval request" })).toBeVisible();
    await modal.getByLabel(/Expense title/).fill("Q4 Customer Visit");
    const lineRow = modal.locator(".ap-line-row").first();
    await lineRow.getByLabel("Description").fill("Flight ticket");
    await lineRow.getByLabel("Category").fill("Travel");
    await lineRow.getByLabel("Amount").fill("4200");

    // Pre-submit route preview MUST resolve server-computed total & approver name BEFORE submit!
    await expect(modal).toContainText("Server-computed total: $4,200.00");
    await expect(modal).toContainText("Linus Torvalds");
    await modal.getByRole("button", { name: "Submit request" }).click();

    // Lands on request detail page showing chain & pending status
    await expect(grace.page.getByRole("heading", { name: "Q4 Customer Visit" })).toBeVisible();
    await expect(grace.page.locator(".ap-step-active")).toContainText("Linus Torvalds");
    const requestUrl = grace.page.url();

    // 4. Linus sees the pending approval in "Awaiting me", opens it, runs Secretary Summary, and Returns for changes
    await linus.page.goto(`${server.origin}/#/approvals`);
    await expect(linus.page.getByRole("link", { name: "Q4 Customer Visit" })).toBeVisible();
    await linus.page.getByRole("link", { name: "Q4 Customer Visit" }).click();
    await expect(linus.page.getByRole("heading", { name: "Q4 Customer Visit" })).toBeVisible();

    await linus.page.getByRole("button", { name: "Secretary summary" }).click();
    await expect(linus.page.locator(".ap-secretary")).toContainText("4,200");
    await expect(linus.page.locator(".ap-secretary")).toContainText("person's decision");

    await linus.page.getByRole("button", { name: "Return for changes" }).click();
    await linus.page.getByLabel("Required changes").fill("Please lower airfare to 3,800");
    await linus.page.getByRole("button", { name: "Send back to submitter" }).click();
    await expect(linus.page.getByText("Request returned to submitter for revision.")).toBeVisible();

    // 5. Grace reloads, edits & resubmits, preserving returned history!
    await grace.page.reload();
    await expect(grace.page.getByRole("button", { name: "Edit and resubmit" })).toBeVisible();
    await grace.page.getByRole("button", { name: "Edit and resubmit" }).click();
    await grace.page.locator(".ap-line-row").first().getByLabel("Amount").fill("3800");
    await grace.page.getByLabel("Summary of changes").fill("Adjusted airfare to 3,800");
    await grace.page.getByRole("button", { name: "Resubmit request" }).click();
    await expect(grace.page.getByText("Request revised and resubmitted.")).toBeVisible();
    await expect(grace.page.getByText("Revision #1")).toBeVisible();

    // 6. Linus reloads and approves the resubmitted request -> status becomes Approved!
    await linus.page.reload();
    await linus.page.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(linus.page.getByText("Approval recorded.")).toBeVisible();
    await expect(linus.page.locator(".ap-pill-status-approved").first()).toBeVisible();

    // Recreate the mixed-language snapshot written by older Chinese starter packs.
    const { starters } = await postCap<{ starters: ApprovalStarterTemplate[] }>(page, server.origin, "approvals.template.starters");
    const leave = starters.find(item => item.slug === "leave-request")!;
    const template = await postCap<{ id: string }>(page, server.origin, "approvals.template.create", {
      slug: leave.slug, name: leave.nameZh, description: leave.descriptionZh, category: leave.category,
      formSchema: leave.formSchema, chainSpec: leave.chainSpec, specialCases: leave.specialCases, publish: true,
    });
    const original = await postCap<{ id: string }>(grace.page, server.origin, "approvals.request.create", {
      templateId: template.id, title: "Time away", formValues: {
        leaveType: "Annual", days: 2, startDate: "2026-12-17", endDate: "2026-12-18", reason: "Handoff to Pat",
      },
    });

    // 7. Simplified Chinese (zh-CN) UI parity with zero missing translation keys
    const prefs = await postCap<{ preferences: { uiLocale: { version: number } } }>(
      page,
      server.origin,
      "localization.preferences.get",
      {},
    );
    await postCap(page, server.origin, "localization.preferences.update", {
      changes: { uiLocale: { value: "zh-CN", expectedVersion: prefs.preferences.uiLocale.version } },
    });
    await page.goto(`${server.origin}/#/approvals`);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByRole("heading", { name: "待我审批" })).toBeVisible();
    await expect(page.getByRole("button", { name: "发起审批" }).first()).toBeVisible();
    await page.goto(`${server.origin}/#/flows/approvals`);
    await expect(page.getByRole("heading", { name: "待我审批" })).toBeVisible();
    await expect(page.getByRole("button", { name: "发起审批" })).toHaveCount(0);
    await page.getByRole("link", { name: "打开审批中心" }).click();
    await page.getByRole("button", { name: "发起审批" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("combobox", { name: "审批模板" }).selectOption(template.id);
    await expect(dialog.getByLabel(/请假类型/)).toHaveValue("Annual");
    await expect(dialog.getByLabel(/请假类型/).locator("option:checked")).toHaveText("年假");
    await expect(dialog).toContainText("直属主管审批");
    await expect(dialog).not.toContainText(/is required|Leave type|Direct manager|non-submitter/);
    await expect(dialog).not.toContainText("请填写“开始日期”");
    await dialog.getByLabel(/开始日期/).focus();
    await dialog.getByLabel(/总天数/).focus();
    await expect(dialog).toContainText("请填写“开始日期”");
    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(dialog).toHaveCount(0);
    await page.goto(`${server.origin}/#/approvals/${original.id}`);
    await expect(page.getByRole("heading", { name: "Time away" })).toBeVisible();
    await expect(page.getByText("年假", { exact: true })).toBeVisible();
    await expect(page.locator(".ap-step-active")).toContainText("直属主管审批");
    await expect(page.getByText("Handoff to Pat", { exact: true })).toBeVisible();
    await page.goto(`${server.origin}/#/approvals/templates`);
    await expect(page.getByRole("heading", { name: "审批模板", exact: true })).toBeVisible();
    const savedLeave = page.locator(".ap-card").filter({ has: page.getByText("请假申请", { exact: true }) });
    await savedLeave.getByRole("button", { name: "编辑", exact: true }).click();
    await expect(page.getByText("长期请假升级审批", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "取消", exact: true }).click();
    await page.goto(`${server.origin}/#/flows/approvals/templates?starter=expense-claim`);
    await expect(page).toHaveURL(/#\/approvals\/templates\?starter=expense-claim$/);
    await expect(page.locator('input[value="报销标题"]')).toBeVisible();
    await expect(page.locator('input[value="直属主管审核"]')).toBeVisible();
    const missingZh = await page.evaluate(() =>
      (globalThis as unknown as { openWorkspaceMessages?: { missing: (locale: string) => { id: string }[] } })
        .openWorkspaceMessages?.missing("zh-CN") ?? [],
    );
    expect(missingZh.filter((m) => m.id.startsWith("approvals."))).toEqual([]);
  } finally {
    await Promise.all(extraContexts.map((c) => c.close().catch(() => undefined)));
    await server.stop();
  }
});
