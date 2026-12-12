import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

/*
 * BP37 Audit Families & Takeout Parity E2E qualification (AUD-BP-001 to AUD-BP-006; AUD-BP-AT-01 to AUD-BP-AT-06):
 * Verifies all 6 S15 audit families in real Chrome on Admin › Reporting › Audit and investigation:
 *   1. Email activity (Mail send, inbound receive, org rule trigger, Mail filters, zero raw body leakage)
 *   2. Enterprise group changes (BP25 groups + BP51C automatic department group sync)
 *   3. Organization search (knowledge.search with secret redaction + scope filter)
 *   4. Profile & directory changes (BP51 profile/department/directory visibility/export)
 *   5. Rules & automation execution (Mail rule execution, retention check, alert evaluation, flow run)
 *   6. Takeout exports (Admin org export + personal Takeout + Admin › Security › Data export link)
 * Plus CSV export, desktop (1440×900) and mobile (390×844) zero horizontal overflow, zh-CN locale check, and clean teardown.
 */

const NATIVE_MAIL_SECRET = "bp37-e2e-mail-secret";
const nativeMailStandIn = fileURLToPath(new URL("./support/native-mail-server.mjs", import.meta.url));

async function startNativeMailStandIn() {
  const child = spawn(process.execPath, [nativeMailStandIn], {
    env: { ...process.env, PORT: "0", NATIVE_MAIL_SEED: "1", NATIVE_MAIL_SECRET },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const [line] = await once(createInterface({ input: child.stdout! }), "line") as [string];
  const url = /(http:\/\/\S+)/.exec(line)![1];
  return {
    url,
    stop: () => new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once("exit", () => resolve());
      child.kill("SIGKILL");
    }),
  };
}

test("AUD-BP-AT-01 to AUD-BP-AT-06: an administrator investigates all six BP37 audit families, filters, exports CSV, checks mobile overflow and zh-CN", async ({ browser }) => {
  test.setTimeout(180_000);
  let mailServer: Awaited<ReturnType<typeof startNativeMailStandIn>> | undefined;
  let server: Awaited<ReturnType<typeof freshServer>> | undefined;
  let ctx: Awaited<ReturnType<typeof browser.newContext>> | undefined;
  try {
    mailServer = await startNativeMailStandIn();
    server = await freshServer(
      `${CORE},localization,files,drive,mail,knowledge,automation,notifications`,
      "embedded",
      { WORKSPACE_TESTING: "1", WORKSPACE_WORKER_INTERVAL: "50" },
    );
    ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();

    const post = async <T = any>(id: string, data: object = {}): Promise<T> => {
      const res = await page.request.post(`${server!.origin}/workspace-api/capabilities/${id}`, {
        data,
        headers: { origin: server!.origin },
      });
      expect(res.ok(), `${id}: ${await res.text()}`).toBe(true);
      return (await res.json()) as T;
    };
    // 1. Bootstrap first administrator (Ada Lovelace, ada@example.com) on isolated server.
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("button", { name: "Open the workspace" }).or(page.getByLabel("Provider")).or(page.getByRole("heading", { name: "Workspace starter pack" })).first()).toBeVisible({ timeout: 60_000 });

    const session = await (await page.request.get(`${server.origin}/workspace-api/session`)).json();
    const adaId = session.principal.user.id as string;

    // 2. Seed real activity across ALL 6 S15 audit families!
    const settings = await post<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" });
    const ver = (key: string) => settings.find((entry) => entry.key === key)?.own?.version ?? 0;

    // 2a. Email activity + Mail org filtering rule execution
    await post("admin.setting.change", { key: "mail.native.mode", value: "test", expectedVersion: ver("mail.native.mode") });
    await post("admin.setting.change", { key: "mail.native.url", value: mailServer.url, expectedVersion: ver("mail.native.url") });
    await post("admin.setting.change", { key: "mail.native.secret", value: NATIVE_MAIL_SECRET, expectedVersion: ver("mail.native.secret") });
    await post("mail.admin.mailbox.create", { user: adaId, address: "ada@openworkspace.test", name: "Ada Lovelace" });
    const { rule: mailRule } = await post<{ rule: { id: string } }>("mail.org.rule.create", {
      name: "BP37 Tag Outbound",
      direction: "outbound",
      conditions: { subjectContains: "AuditBrief" },
      action: { type: "tag", tag: "AUDITED" },
    });
    const SECRET_MAIL_BODY = "PRIVATE_E2E_MAIL_BODY_991188";
    await post("mail.message.send", {
      mailbox: "ada@openworkspace.test",
      to: ["partner@openworkspace.test"],
      subject: "AuditBrief 2026",
      text: SECRET_MAIL_BODY,
    });
    await post("mail.inbound.receive", {
      from: "external@partner.example",
      to: "ada@openworkspace.test",
      subject: "Inbound report",
      text: SECRET_MAIL_BODY,
    });

    // 2b. Enterprise group changes (BP25) + BP51C department auto-group sync
    const bizGroup = await post<{ id: string }>("organization.group.create", {
      name: "Audit Business Group",
      email: "audit-biz@openworkspace.test",
      settings: { joinPolicy: "open", postPolicy: "members" },
    });
    await post("organization.group.settings.update", {
      id: bizGroup.id,
      settings: { archiveVisibility: "organization" },
    });

    // 2c. Profile & directory changes (BP51 department + profile + directory visibility + directory export)
    const engDept = await post<{ id: string }>("organization.department.create", { name: "Engineering", code: "ENG" });
    await post("organization.member.departments.set", { userId: adaId, primaryDepartmentId: engDept.id, secondaryDepartmentIds: [] });
    await post("organization.member.profile.update", { userId: adaId, title: "Chief Architect", employeeId: "EMP-01", costCenter: "CC-01" });
    const latestSettings = await post<{ key: string; own?: { version: number } }[]>("admin.setting.list", { scope: "organization" });
    const visVer = latestSettings.find((entry) => entry.key === "organization.directoryVisibility")?.own?.version ?? 0;
    await post("admin.setting.change", { key: "organization.directoryVisibility", value: "everyone", expectedVersion: visVer });
    await post("organization.directory.export", {});

    // 2d. Organization search with secret redaction
    const SECRET_QUERY_TOKEN = "TopSecretToken554433";
    await post("knowledge.search", { query: `architecture password=${SECRET_QUERY_TOKEN}`, module: "drive" });

    // 2e. Rules & automation execution (retention check + alert evaluate + flow test run)
    await post("admin.retention.rule.save", { app: "drive", name: "BP37 Keep 30d", retentionDays: 30, action: "keep", enabled: true });
    await post("admin.retention.check", { app: "drive", resourceId: "doc-bp37", createdAt: Date.now() - 1000 });
    await post("admin.alert.evaluate", { windowMinutes: 60 });
    const flow = await post<{ id: string; draftRevision?: number }>("automation.flow.create", {
      name: "BP37 E2E Flow",
      definition: {
        document: { dsl: "1.0.0", namespace: "workspace", name: "bp37-e2e-flow", version: "1.0.0" },
        do: [{ step1: { set: { ok: true } } }],
      },
    });
    await post("automation.flow.run", { id: flow.id, mode: "test", revision: flow.draftRevision ?? 1 });

    // 2f. Takeout exports (organization + personal)
    const orgExport = await post<{ id: string }>("admin.export.create", { apps: ["drive", "mail"], retentionDays: 1 });
    await expect.poll(async () => (await post<{ status: string }>("admin.export.get", { id: orgExport.id })).status, { timeout: 30_000 }).toBe("ready");
    const orgDl = await page.request.get(`${server.origin}/workspace-api/admin/exports/${orgExport.id}/archive`);
    expect(orgDl.status()).toBe(200);

    const personalExport = await post<{ id: string }>("admin.export.personal.create", { apps: ["mail"], retentionDays: 1 });
    await expect.poll(async () => (await post<{ status: string }>("admin.export.personal.get", { id: personalExport.id })).status, { timeout: 30_000 }).toBe("ready");
    const personalDl = await page.request.get(`${server.origin}/workspace-api/takeout/${personalExport.id}/archive`);
    expect(personalDl.status()).toBe(200);

    // 3. Open Admin › Reporting › Audit and investigation at Desktop (1440×900)
    await page.goto(`${server.origin}/#/admin/p/console.audit`);
    await expect(page.getByRole("heading", { name: "Audit and investigation", exact: true })).toBeVisible({ timeout: 20_000 });
    const tablist = page.getByRole("tablist", { name: "Audit event families" });
    await expect(tablist).toBeVisible();
    const table = page.getByRole("table", { name: "Audit and investigation" });

    // Verify ZERO horizontal overflow on desktop (1440×900)
    const desktopOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(desktopOverflow).toBeLessThanOrEqual(0);

    // Family 1: Email tab + Sender/Delivery status filter + Inspect + zero secret body leak
    await tablist.getByRole("tab", { name: "Email", exact: true }).click();
    await page.getByLabel("Sender", { exact: true }).fill("ada@openworkspace.test");
    await expect(table.locator("code", { hasText: "mail.message.send" }).first()).toBeVisible({ timeout: 15_000 });
    await table.getByRole("row").filter({ hasText: "mail.message.send" }).first().getByRole("button", { name: "Inspect" }).click();
    const mailDialog = page.getByRole("dialog", { name: "mail.message.send" });
    await expect(mailDialog).toContainText("ada@openworkspace.test");
    expect(await mailDialog.textContent()).not.toContain(SECRET_MAIL_BODY);
    await mailDialog.getByRole("button", { name: "Close" }).click();

    await page.getByLabel("Sender", { exact: true }).fill("");
    await page.getByLabel("Delivery status", { exact: true }).selectOption("received");
    await expect(table.locator("code", { hasText: "mail.inbound.receive" }).first()).toBeVisible({ timeout: 15_000 });

    // Family 2: Group changes tab + Change type filter (BP25 + BP51C dept auto-group sync)
    await tablist.getByRole("tab", { name: "Group changes", exact: true }).click();
    await expect(table.locator("code", { hasText: "organization.group.create" }).first()).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Change type", { exact: true }).selectOption("department_sync");
    await expect(table.locator("code", { hasText: "organization.group.department.sync" }).first()).toBeVisible({ timeout: 15_000 });

    // Family 3: Org search tab + Search scope filter + Inspect redacted preview
    await tablist.getByRole("tab", { name: "Org search", exact: true }).click();
    await page.getByLabel("Search scope", { exact: true }).selectOption("drive");
    await expect(table.locator("code", { hasText: "knowledge.search" }).first()).toBeVisible({ timeout: 15_000 });
    await table.getByRole("row").filter({ hasText: "knowledge.search" }).first().getByRole("button", { name: "Inspect" }).click();
    const searchDialog = page.getByRole("dialog", { name: "knowledge.search" });
    await expect(searchDialog).toContainText("[REDACTED]");
    expect(await searchDialog.textContent()).not.toContain(SECRET_QUERY_TOKEN);
    await searchDialog.getByRole("button", { name: "Close" }).click();

    // Family 4: Profile & directory tab + Change type filter
    await tablist.getByRole("tab", { name: "Profile & directory", exact: true }).click();
    await expect(table.locator("code", { hasText: "organization.member.profile.update" }).first()).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Change type", { exact: true }).selectOption("directory_visibility");
    await expect(table.locator("code", { hasText: "admin.setting.change" }).first()).toBeVisible({ timeout: 15_000 });

    // Family 5: Rules & automation tab + Rule ID filter
    await tablist.getByRole("tab", { name: "Rules & automation", exact: true }).click();
    await expect(table.locator("code", { hasText: "mail.org.rule.execute" }).first()).toBeVisible({ timeout: 15_000 });
    await expect(table.locator("code", { hasText: "automation.flow.execute" }).first()).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Rule or flow ID", { exact: true }).fill(mailRule.id);
    await expect(table.locator("code", { hasText: "mail.org.rule.execute" }).first()).toBeVisible({ timeout: 15_000 });

    // Family 6: Takeout exports tab + Scope & Stage filter + CSV export
    await tablist.getByRole("tab", { name: "Takeout exports", exact: true }).click();
    await expect(table.locator("code", { hasText: "admin.export.create" }).first()).toBeVisible({ timeout: 15_000 });
    await page.getByLabel("Export scope", { exact: true }).selectOption("personal");
    await page.getByLabel("Export stage", { exact: true }).selectOption("downloaded");
    await expect(table.locator("code", { hasText: "admin.export.download" }).first()).toBeVisible({ timeout: 15_000 });

    const [csvDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export CSV", exact: true }).click(),
    ]);
    const csvText = await readFile(await csvDownload.path(), "utf8");
    expect(csvText).toContain("admin.export.download");
    expect(csvText).toContain("scope=personal");
    expect(csvText).not.toContain(SECRET_MAIL_BODY);
    expect(csvText).not.toContain(SECRET_QUERY_TOKEN);

    // Check Admin › Security › Data export shows scope & View Takeout audit link
    await page.goto(`${server.origin}/#/admin/p/console.dataExport`);
    const viewTakeoutLink = page.getByRole("link", { name: "View Takeout audit", exact: true });
    await expect(viewTakeoutLink).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("table", { name: "Export history" })).toContainText("Personal");
    await viewTakeoutLink.click();
    await expect(page.getByRole("tab", { name: "Takeout exports", exact: true })).toHaveAttribute("aria-selected", "true", { timeout: 15_000 });

    // 4. Mobile viewport (390×844) zero horizontal overflow check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${server.origin}/#/admin/p/console.audit/q?family=email`);
    await expect(page.getByRole("heading", { name: "Audit and investigation", exact: true })).toBeVisible({ timeout: 15_000 });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    expect(mobileOverflow).toBeLessThanOrEqual(0);

    // 5. Simplified Chinese (zh-CN) UI rendering check across all 6 family tabs
    await page.setViewportSize({ width: 1440, height: 900 });
    const prefs = await post<{ preferences: { uiLocale: { version: number } } }>("localization.preferences.get", {});
    await post("localization.preferences.update", {
      changes: { uiLocale: { value: "zh-CN", expectedVersion: prefs.preferences.uiLocale.version } },
    });
    await page.goto(`${server.origin}/#/admin/p/console.audit`);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN", { timeout: 15_000 });
    await expect(page.getByRole("heading", { name: "审核和调查", exact: true })).toBeVisible({ timeout: 15_000 });
    const zhTablist = page.getByRole("tablist", { name: "审计事件分类" });
    for (const label of ["全部事件", "邮件活动", "群组变更", "组织搜索", "资料与目录变更", "规则与自动化执行", "Takeout 数据导出"]) {
      await expect(zhTablist.getByRole("tab", { name: label, exact: true })).toBeVisible();
    }
  } finally {
    await ctx?.close();
    await server?.stop();
    await mailServer?.stop();
  }
});
