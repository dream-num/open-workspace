import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { DEFAULT_DIRECTORY_EDITABLE_FIELDS, DEFAULT_DIRECTORY_VISIBLE_FIELDS } from "../platform/core/src/directory-admin";
import { resetPreferences, setLanguage } from "./support/localization";
import { SERVER } from "./support/workspace";

/*
 * BP38 end-to-end verification (ORG-BP-001 to ORG-BP-004; ORG-BP-AT-01 to ORG-BP-AT-04):
 *  1. 1–300 licensed seat capacity overview, enforcement settings, desktop/mobile layout & zh-CN.
 *  2. Employee directory admin settings, custom directory attributes, member directory profile & zh-CN.
 *  3. Organization-wide at-rest data region compliance (all 10 Phase 1 services), department/OU override,
 *     residency policy tester, desktop/mobile layout & zh-CN.
 *  4. Sites Business Plus parity: public publishing policy, Share public toggle, Custom domain, Analytics,
 *     Announcement banner, Search indexing toggle, Unpublish, and anonymous guest rendering without sign-in.
 */

const api = (id: string) => `${SERVER}/workspace-api/capabilities/${id}`;

async function call<T = Record<string, unknown>>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const answer = await request.post(api(id), { data: input });
  expect(answer.ok(), `${id}: ${await answer.text()}`).toBeTruthy();
  return await answer.json() as T;
}

async function setOrgSetting(request: APIRequestContext, key: string, value: unknown) {
  const settings = await call<{ key: string; own?: { version: number } }[]>(request, "admin.setting.list", { scope: "organization" });
  const found = settings.find((item) => item.key === key);
  const expectedVersion = found?.own?.version ?? 0;
  await call(request, "admin.setting.change", { key, value, expectedVersion });
}

async function assertNoHorizontalOverflow(page: Page, label: string) {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `Horizontal overflow on ${label}: ${overflow}px`).toBeLessThanOrEqual(2);
}

test("BP38 ORG-BP-AT-01: 1-300 licensed seat capacity, enforcement controls, desktop/mobile layout & zh-CN", async ({ page, request }) => {
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/admin/p/organization.users");
    await expect(page.getByRole("heading", { name: "Users", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByText(/of 300 licensed seats used/)).toBeVisible();
    await assertNoHorizontalOverflow(page, "Users desktop");

    await page.getByRole("link", { name: "Seat settings", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Licensed seat capacity (1–300 seats)" })).toBeVisible();
    await assertNoHorizontalOverflow(page, "Account settings desktop");

    await page.getByLabel("Licensed seat limit (1–300)").fill("250");
    await page.getByLabel("Warning threshold (%)").fill("75");
    await page.getByRole("radio", { name: /Soft limit/ }).check();
    await page.locator("section").filter({ hasText: "Licensed seat capacity (1–300 seats)" }).getByRole("button", { name: "Update seat settings", exact: true }).click();
    await expect(page.getByText(/of 250 licensed seats used/)).toBeVisible();

    // Reload to verify persisted seat configuration.
    await page.reload();
    await expect(page.getByLabel("Licensed seat limit (1–300)")).toHaveValue("250");
    await expect(page.getByRole("radio", { name: /Soft limit/ })).toBeChecked();

    // Mobile viewport check (390×844) with zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, "Account settings mobile");
    await page.goto("/#/admin/p/organization.users");
    await expect(page.getByText(/of 250 licensed seats used/)).toBeVisible();
    await assertNoHorizontalOverflow(page, "Users mobile");

    // zh-CN localization verification.
    await setLanguage(request, "zh-CN");
    await page.goto("/#/admin/p/organization.account");
    await page.reload();
    await expect(page.getByRole("heading", { name: "授权席位容量（1–300 席）" })).toBeVisible();
  } finally {
    await call(request, "organization.seats.update", { limit: 300, enforcement: "hard", warningPercent: 80 }).catch(() => undefined);
    await resetPreferences({ request });
  }
});

test("BP38 ORG-BP-AT-02: Employee directory settings, custom attributes, member profile editing, mobile layout & zh-CN", async ({ page, request }) => {
  const attrKey = `bp38_badge_${Date.now().toString(36).slice(-4)}`;
  let ownUserId: string | undefined;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    const members = await call<{ userId: string; name: string }[]>(request, "organization.member.list");
    ownUserId = members[0]?.userId;

    await page.goto("/#/admin/p/organization.directorySettings");
    await expect(page.getByRole("heading", { name: "Directory settings", exact: true, level: 1 })).toBeVisible();
    await assertNoHorizontalOverflow(page, "Directory settings desktop");

    // Update external sharing rule and save policy.
    await page.getByRole("radio", { name: /Name only/ }).check();
    await page.locator("form.og-card").first().getByRole("button", { name: "Save", exact: true }).click();
    await page.reload();
    await expect(page.getByRole("radio", { name: /Name only/ })).toBeChecked();

    // Create a custom directory attribute.
    await page.getByLabel("Key", { exact: true }).fill(attrKey);
    await page.getByLabel("Display label", { exact: true }).fill("Badge number");
    await page.getByLabel("Allow members to edit this custom attribute on their own profile").check();
    await page.getByRole("button", { name: "Save attribute", exact: true }).click();
    await expect(page.getByRole("cell", { name: attrKey })).toBeVisible();
    await expect(page.getByRole("cell", { name: "Badge number" })).toBeVisible();

    // Edit member directory profile on Admin › Directory › Users.
    await page.goto("/#/admin/p/organization.users");
    await expect(page.getByRole("button", { name: "Directory profile" }).first()).toBeVisible();
    await page.getByRole("button", { name: "Directory profile" }).first().click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("Work phone").fill("+1-555-0138");
    await dialog.getByLabel("Work location").fill("Osaka");
    await dialog.getByLabel("Badge number").fill("B-4242");
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dialog).toBeHidden();

    // Mobile viewport check.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/admin/p/organization.directorySettings");
    await expect(page.getByRole("heading", { name: "Directory settings", exact: true, level: 1 })).toBeVisible();
    await assertNoHorizontalOverflow(page, "Directory settings mobile");

    // zh-CN localization verification.
    await setLanguage(request, "zh-CN");
    await page.goto("/#/admin/p/organization.directorySettings");
    await page.reload();
    await expect(page.getByRole("heading", { name: "通讯录设置", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "自定义通讯录属性" })).toBeVisible();
  } finally {
    if (ownUserId) {
      await call(request, "organization.directory.profile.update", {
        userId: ownUserId, phone: "", location: "", hiddenFromDirectory: false, customAttributes: { [attrKey]: null },
      }).catch(() => undefined);
    }
    await call(request, "organization.directory.attribute.delete", { key: attrKey }).catch(() => undefined);
    await call(request, "organization.directory.settings.update", {
      sharing: "enabled",
      externalSharing: "organization_users",
      directoryVisibility: "everyone",
      visibleFields: [...DEFAULT_DIRECTORY_VISIBLE_FIELDS],
      editableFields: [...DEFAULT_DIRECTORY_EDITABLE_FIELDS],
    }).catch(() => undefined);
    await resetPreferences({ request });
  }
});

test("BP38 ORG-BP-AT-03: Organization-wide at-rest data region compliance, department/OU override, residency tester & zh-CN", async ({ page, request }) => {
  const deptName = `BP38 EMEA ${Date.now().toString(36).slice(-4)}`;
  const targetRegion = "e2e-tokyo";
  let deptId: string | undefined;
  try {
    const { regions } = await call<{ regions: { id: string }[] }>(request, "region.region.list");
    if (!regions.some((r) => r.id === targetRegion)) {
      await call(request, "region.region.register", { id: targetRegion, name: "Tokyo", place: "Tokyo, Japan", expectedVersion: 0 });
    }
    const createdDept = await call<{ id: string }>(request, "organization.department.create", { name: deptName });
    deptId = createdDept.id;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/#/admin/p/region.settings");
    await expect(page.getByRole("heading", { name: "Data regions", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "At-rest service coverage and compliance" })).toBeVisible();
    await expect(page.getByText(/10 of 10 services compliant/)).toBeVisible();

    // All 10 Phase 1 services appear in the compliance table.
    const complianceTable = page.getByRole("table", { name: "At-rest service coverage and compliance" });
    for (const svc of ["Drive", "Office", "Mail", "Calendar", "Chat", "Meet", "Groups & Directory", "Audit & Exports", "AI / Copilot", "Sites"]) {
      await expect(complianceTable.getByRole("row").filter({ hasText: svc }).first()).toContainText("Compliant");
    }
    await assertNoHorizontalOverflow(page, "Data regions desktop");

    // Assign department/OU data region override and clear it back to inherited.
    const deptForm = page.getByRole("form", { name: "Assign department data region" });
    await deptForm.getByLabel("Department").selectOption(deptId);
    await deptForm.getByLabel("Region").selectOption(targetRegion);
    await deptForm.getByRole("button", { name: "Assign region", exact: true }).click();

    const deptTable = page.getByRole("table", { name: "Department / OU data regions" });
    const deptRow = deptTable.getByRole("row").filter({ hasText: deptName });
    await expect(deptRow).toContainText(targetRegion);
    await expect(deptRow).toContainText("Direct override");

    await deptRow.getByRole("button", { name: "Inherit parent", exact: true }).click();
    await expect(deptRow).toContainText("local-primary");
    await expect(deptRow).toContainText("Inherited");

    // Interactive Residency Policy Tester.
    const testerForm = page.getByRole("form", { name: "Check residency policy" });
    await testerForm.getByRole("button", { name: "Test policy", exact: true }).click();
    await expect(page.getByText(/Allowed.*local-primary/)).toBeVisible();

    // Mobile viewport check.
    await page.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(page, "Data regions mobile");

    // zh-CN localization verification.
    await setLanguage(request, "zh-CN");
    await page.goto("/#/admin/p/region.settings");
    await page.reload();
    await expect(page.getByRole("heading", { name: "静态数据区域覆盖与合规报告" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "部门 / 组织单元数据区域" })).toBeVisible();
  } finally {
    if (deptId) {
      await call(request, "region.department.clear", { departmentId: deptId }).catch(() => undefined);
      await call(request, "organization.department.delete", { id: deptId }).catch(() => undefined);
    }
    await resetPreferences({ request });
  }
});

test("BP38 ORG-BP-AT-04: Sites public publishing, custom domain, indexing, announcement banner, analytics, unpublish & anonymous guest view", async ({ page, request, browser, baseURL }) => {
  const address = `bp38-pub-${Date.now().toString(36).slice(-6)}`;
  let siteId: string | undefined;
  let anonContext: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    // Enable organization-level public publishing policy.
    await setOrgSetting(request, "sites.publicPublishing", true);

    const created = await call<{ id: string }>(request, "sites.project.create", {
      name: "BP38 Public Portal",
      files: [{ path: "index.html", content: '<meta name="ai-generated-content" content="true"><h1>Public portal</h1>' }],
    });
    siteId = created.id;

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/#/file/${siteId}`);
    await expect(page.getByRole("button", { name: "Publish", exact: true })).toBeEnabled();

    // 1. Publish with web address and disable search engine indexing.
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    const publishDialog = page.getByRole("dialog", { name: "Publish to the web" });
    await publishDialog.getByLabel("Web address").fill(address);
    await publishDialog.getByLabel("Request public search engines to not display my site").check();
    await publishDialog.getByRole("button", { name: "Publish", exact: true }).click();
    await expect(publishDialog).toBeHidden();

    // 2. Configure Custom domain, Analytics ID, and Announcement banner in Settings dialog.
    await page.locator('.ss-icon[aria-label="Settings"]').click();
    const settingsDialog = page.getByRole("dialog", { name: "Settings" });
    await settingsDialog.getByRole("button", { name: "Custom domains", exact: true }).click();
    await settingsDialog.getByLabel("Custom domain").fill(`portal-${address}.example.com`);

    await settingsDialog.getByRole("button", { name: "Analytics", exact: true }).click();
    await settingsDialog.getByLabel("Analytics measurement ID").fill("G-BP38E2E001");

    await settingsDialog.getByRole("button", { name: "Announcement banner", exact: true }).click();
    await settingsDialog.getByLabel("Show announcement banner above the published site").check();
    await settingsDialog.getByLabel("Banner message").fill("Welcome to BP38 Public Portal");
    await settingsDialog.getByLabel("Button or link label (optional)").fill("Status");
    await settingsDialog.getByLabel("Link URL (optional)").fill("https://status.example.com");
    await settingsDialog.getByRole("button", { name: "Save", exact: true }).click();
    await expect(settingsDialog).toBeHidden();

    // 3. Enable public anonymous access in Share dialog.
    await page.locator('.ss-icon[aria-label="Share with others"]').click();
    const shareDialog = page.getByRole("dialog", { name: /Share/ });
    await shareDialog.getByLabel("Who can view the published site").selectOption("public");
    await expect(shareDialog.getByRole("link", { name: "Open public link" })).toBeVisible();
    await shareDialog.getByRole("button", { name: "Done", exact: true }).click();
    await expect(shareDialog).toBeHidden();

    // 4. Open public Site in a brand-new unauthenticated browser context (zero cookies!).
    anonContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const anonPage = await anonContext.newPage();
    const originResponse = anonPage.waitForResponse(
      (res) => res.request().resourceType() === "document" && new URL(res.url()).pathname.startsWith("/p/"),
    );
    await anonPage.goto(`${baseURL}/#/public-sites/${address}`);
    const frameDoc = await originResponse;
    expect(frameDoc.status()).toBe(200);
    expect(await frameDoc.text()).toContain('name="robots" content="noindex, nofollow"');

    await expect(anonPage.getByRole("contentinfo")).toHaveText("Contains AI-generated content");
    const publishedPage = anonPage.frameLocator("iframe.ss-frame");
    await expect(publishedPage.getByRole("heading", { name: "Public portal" })).toBeVisible();
    await expect(publishedPage.locator("[data-open-workspace-ai-banner]")).toHaveCount(0);

    // Announcement banner and sandboxed iframe render for anonymous visitor without signing in!
    const banner = anonPage.getByRole("region", { name: "Site announcement" });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText("Welcome to BP38 Public Portal");
    const iframe = anonPage.locator("iframe.ss-frame");
    await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    await assertNoHorizontalOverflow(anonPage, "Public site desktop");

    // Mobile viewport check on anonymous public Site.
    await anonPage.setViewportSize({ width: 390, height: 844 });
    await assertNoHorizontalOverflow(anonPage, "Public site mobile");

    // 5. Back in editor: Analytics tab shows recorded view count!
    await page.locator('.ss-icon[aria-label="Settings"]').click();
    const analyticsDialog = page.getByRole("dialog", { name: "Settings" });
    await analyticsDialog.getByRole("button", { name: "Analytics", exact: true }).click();
    await expect(analyticsDialog.getByText(/[1-9]\d* views in the last 30 days/)).toBeVisible();
    await analyticsDialog.getByRole("button", { name: "Cancel", exact: true }).click();

    // 6. Unpublish site from Publish dialog -> anonymous view immediately reports unavailable!
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    const unpubDialog = page.getByRole("dialog", { name: /Publish/ });
    await unpubDialog.getByRole("button", { name: "Unpublish", exact: true }).click();
    await expect(unpubDialog).toBeHidden();
    await expect(page.getByText("Site unpublished and taken offline.")).toBeVisible();

    await anonPage.reload();
    await expect(anonPage.getByRole("alert")).toContainText(/no such public Site|unavailable/i);

    // 7. zh-CN localization verification on Sites settings dialog.
    await setLanguage(request, "zh-CN");
    await page.goto(`/#/file/${siteId}`);
    await page.reload();
    await page.getByRole("button", { name: "设置" }).click();
    const zhSettings = page.getByRole("dialog", { name: "设置" });
    await expect(zhSettings).toBeVisible();
    await expect(zhSettings.getByRole("button", { name: "自定义网域", exact: true })).toBeVisible();
    await expect(zhSettings.getByRole("button", { name: "公告横幅", exact: true })).toBeVisible();
  } finally {
    await anonContext?.close().catch(() => undefined);
    if (siteId) {
      await call(request, "sites.project.update", { site: siteId, customDomain: null, publicAccess: false }).catch(() => undefined);
      await call(request, "drive.file.trash", { id: siteId }).catch(() => undefined);
      await call(request, "drive.file.delete", { id: siteId }).catch(() => undefined);
    }
    await setOrgSetting(request, "sites.publicPublishing", false).catch(() => undefined);
    await resetPreferences({ request });
  }
});
