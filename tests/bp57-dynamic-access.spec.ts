import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";

/*
 * BP57 Steps C & D + Part S.1 Minimum Group Size E2E:
 * - Admin › Directory › Groups: Create dynamic group with visual rule builder + live Preview,
 *   inspect read-only rule-managed members banner (no manual add/remove).
 * - Admin › Security › Access review: inspect by person (including organization role + dynamic group
 *   explanations), inspect by subject (organization role), and export CSV.
 * - Admin › Directory › Directory settings: People analytics privacy minimum group size
 *   (refuses < 5 with visible error, persists valid threshold).
 * - Desktop (1440x900) & mobile (390x844) no horizontal overflow check, plus zh-CN labels.
 */

const madePassword = () => `${randomBytes(24).toString("base64url")}A1!`;

async function inviteAndSignIn(browser: Browser, admin: Page, email: string, name: string) {
  const invited = await call<{ link: string }>(admin, "organization.invitation.create", { email, role: "member", link: true });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext();
  const page = await context.newPage();
  const created = await page.request.post(api("account/create"), {
    data: { token, name, password: madePassword() },
    headers: { origin: PAGE },
  });
  expect(created.ok(), await created.text()).toBe(true);
  const session = await (await page.request.get(api("session"))).json() as { principal: { user: { id: string } } };
  return { id: session.principal.user.id, name, email, page, context };
}

async function assertNoHorizontalOverflow(page: Page, width: number, height: number) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(150);
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(metrics.scrollWidth, `Horizontal overflow at ${width}x${height}`).toBeLessThanOrEqual(metrics.innerWidth + 1);
}

test("BP57 Steps C & D + Part S.1: dynamic group rule builder & preview, cross-app Access Review, and minimum group size privacy control", async ({ browser }) => {
  test.setTimeout(180_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const extraContexts: Array<Awaited<ReturnType<Browser["newContext"]>>> = [];

  try {
    const stamp = Date.now();
    const org = await call<{ id: string }>(hedy, "organization.organization.create", {
      name: `BP57 Dynamic Access Org ${stamp}`,
    });
    await workIn(hedy, org.id);

    const alice = await inviteAndSignIn(browser, hedy, `alice.dyn.${stamp}@example.com`, "Alice SalesMgr");
    const bob = await inviteAndSignIn(browser, hedy, `bob.dyn.${stamp}@example.com`, "Bob Engineer");
    extraContexts.push(alice.context, bob.context);

    // Seed departments, titles, functional role, and shared folder for Access Review!
    const sales = await call<{ id: string }>(hedy, "organization.department.create", { name: "Sales", code: "SLS" });
    const east = await call<{ id: string }>(hedy, "organization.department.create", { name: "East", parentId: sales.id });
    await call(hedy, "organization.member.departments.set", { userId: alice.id, primaryDepartmentId: east.id });
    await call(hedy, "organization.member.profile.update", { userId: alice.id, title: "Sales manager" });
    await call(hedy, "organization.member.profile.update", { userId: bob.id, title: "Engineer" });

    const finRole = await call<{ id: string }>(hedy, "organization.role.create", { name: "Finance partner" });
    await call(hedy, "organization.role.holder.assign", {
      roleId: finRole.id,
      departmentId: east.id,
      userId: alice.id,
      scope: "department_and_below",
    });
    const finFolder = await call<{ id: string }>(hedy, "drive.folder.create", { name: "East Finance Docs" });
    await call(hedy, "drive.access.grant", {
      id: finFolder.id,
      subject: { kind: "organization.role", id: finRole.id },
      role: "editor",
    });

    // =========================================================================
    // 1. Admin › Directory › Groups — Dynamic Group rule builder + live Preview
    // =========================================================================
    await visit(hedy, "#/admin/p/organization.groups");
    await hedy.getByRole("button", { name: "Create dynamic group" }).click();

    const dynDialog = hedy.getByRole("dialog", { name: "Create dynamic group" });
    await expect(dynDialog).toBeVisible();
    await dynDialog.getByRole("textbox", { name: "Name", exact: true }).fill("Sales managers");
    await dynDialog.getByRole("combobox", { name: "Attribute" }).selectOption("title");
    await dynDialog.getByRole("combobox", { name: "Operator" }).selectOption("eq");
    await dynDialog.getByRole("textbox", { name: "Value" }).fill("Sales manager");

    // Live Preview before saving!
    await dynDialog.getByRole("button", { name: "Preview matches" }).click();
    const previewRegion = dynDialog.getByRole("region", { name: "Rule preview" });
    await expect(previewRegion).toContainText("1 matching member");
    await expect(previewRegion).not.toContainText("Bob Engineer");
    await previewRegion.getByRole("button", { name: "Alice SalesMgr" }).locator(".pp-avatar").hover();
    const match = dynDialog.getByRole("dialog", { name: "Alice SalesMgr" });
    await expect(match).toContainText("Sales manager");
    await expect(match).toBeInViewport({ ratio: 1 });
    await hedy.mouse.move(1, 1);
    await expect(match).toBeHidden();
    await dynDialog.getByRole("button", { name: "Add condition" }).click();
    await expect(previewRegion).toBeHidden();
    await expect(dynDialog.getByRole("button", { name: "Preview matches" })).toBeDisabled();
    await expect(dynDialog.getByRole("button", { name: "Create" })).toBeDisabled();
    await dynDialog.getByRole("button", { name: "Remove condition" }).last().click();

    await dynDialog.getByRole("button", { name: "Create" }).click();
    await expect(dynDialog).toBeHidden();

    // Lands on the dynamic group's page: read-only rule banner, Alice listed, NO manual Add picker!
    await expect(hedy.getByRole("heading", { name: "Sales managers" })).toBeVisible();
    await expect(hedy.getByRole("status").filter({ hasText: 'title == "Sales manager"' })).toBeVisible();
    await expect(hedy.getByRole("table", { name: "Members" })).toContainText("Alice SalesMgr");
    await expect(hedy.getByRole("button", { name: "Edit rule" })).toBeVisible();
    await expect(hedy.getByLabel("Add people or groups")).toHaveCount(0);

    // Share a folder with this dynamic group too so Access Review shows both!
    const groupsList = await call<{ id: string; name: string; kind?: string }[]>(hedy, "organization.group.list", {});
    const salesMgrsGroup = groupsList.find((g) => g.name === "Sales managers" && g.kind === "dynamic")!;
    expect(salesMgrsGroup).toBeTruthy();
    const dynFolder = await call<{ id: string }>(hedy, "drive.folder.create", { name: "Sales Playbook" });
    await call(hedy, "drive.access.grant", {
      id: dynFolder.id,
      subject: { kind: "group", id: salesMgrsGroup.id },
      role: "viewer",
    });

    // =========================================================================
    // 2. Admin › Security › Access review — By person, By subject, & CSV export
    // =========================================================================
    await visit(hedy, "#/admin/p/organization.accessReview");
    await expect(hedy.getByRole("heading", { name: "Access review" })).toBeVisible();

    await hedy.getByRole("combobox", { name: "Person" }).selectOption(alice.id);
    await hedy.getByRole("button", { name: "Review access" }).click();
    const resourcesTable = hedy.getByRole("table", { name: "Reachable resources across apps" });
    await expect(resourcesTable).toContainText(finFolder.id);
    await expect(resourcesTable).toContainText("Finance partner");
    await expect(resourcesTable).toContainText(dynFolder.id);
    await expect(resourcesTable).toContainText("Sales managers");

    // Verify CSV download works cleanly
    const downloadPromise = hedy.waitForEvent("download");
    await hedy.getByRole("button", { name: "Export CSV" }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toContain("access-review");
    expect(download.suggestedFilename()).toMatch(/\.csv$/);

    // Switch to "By group, role, or department" tab -> inspect Finance partner role
    await hedy.getByRole("tab", { name: "By group, role, or department" }).click();
    await hedy.getByRole("combobox", { name: "Subject type" }).selectOption("organization.role");
    await hedy.getByRole("combobox", { name: "Subject", exact: true }).selectOption(finRole.id);
    await hedy.getByRole("button", { name: "Review access" }).click();
    await expect(hedy.getByRole("table", { name: "Resources granted to this subject" })).toContainText(finFolder.id);
    await expect(hedy.getByRole("table", { name: "People who gain access" })).toContainText("Alice SalesMgr");

    // Layout check on Access Review (desktop + mobile)
    await assertNoHorizontalOverflow(hedy, 1440, 900);
    await assertNoHorizontalOverflow(hedy, 390, 844);
    await hedy.setViewportSize({ width: 1440, height: 900 });

    // =========================================================================
    // 3. Admin › Directory › Directory settings — Part S.1 Minimum Group Size
    // =========================================================================
    await visit(hedy, "#/admin/p/organization.directorySettings");
    const privacySection = hedy.getByRole("region", { name: "People analytics privacy" });
    await expect(privacySection).toBeVisible();
    const minSizeInput = privacySection.getByRole("spinbutton", { name: "Minimum people per cohort" });
    await expect(minSizeInput).toHaveValue("10");

    // Attempting to save below hard floor (3 < 5) shows clear error alert!
    await minSizeInput.fill("3");
    await privacySection.getByRole("button", { name: "Save" }).click();
    await expect(privacySection.getByRole("alert")).toContainText("5");

    // Saving a valid value (6) persists across reload!
    await minSizeInput.fill("6");
    await privacySection.getByRole("button", { name: "Save" }).click();
    await expect(privacySection.getByRole("status")).toContainText("Saved");

    await hedy.reload();
    await expect(hedy.getByRole("region", { name: "People analytics privacy" }).getByRole("spinbutton", { name: "Minimum people per cohort" })).toHaveValue("6");

    // Verify zh-CN translations render cleanly on Directory settings & Access review!
    // The Slack shell does not provide the Google header language button.
    const setLocale = async (value: string) => {
      if (process.env.WORKSPACE_E2E_PACK !== "slack") {
        await hedy.locator("button.ph-language").click();
        return;
      }
      const { preferences } = await call<{ preferences: { uiLocale: { version: number } } }>(hedy, "localization.preferences.get");
      await call(hedy, "localization.preferences.update", {
        changes: { uiLocale: { value, expectedVersion: preferences.uiLocale.version } },
      });
      await hedy.reload();
    };
    await setLocale("zh-CN");
    try {
      await expect(hedy.locator("html")).toHaveAttribute("lang", "zh-CN");
      await expect(hedy.getByRole("heading", { name: "人员分析隐私保护" })).toBeVisible();
      await visit(hedy, "#/admin/p/organization.accessReview");
      await expect(hedy.getByRole("heading", { name: "访问审查", level: 1 })).toBeVisible();
    } finally {
      await setLocale("en-US");
    }
  } finally {
    for (const ctx of extraContexts) await ctx.close().catch(() => {});
    await closeAccounts(pages);
  }
});
