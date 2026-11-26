import { expect, test, type Page } from "@playwright/test";
import type { LocalizationPreferencesView } from "../platform/core/src/localization-settings";
import { api, call, closeAccounts, prepareAccounts, visit } from "./support/accounts";

const key = "copilot.agentExternalActions";
const directory = "#/admin/p/organization.groups";
async function fitsNarrowScreen(page: Page) {
  // The page learns of the new width from a media query's event, a moment after the window changed.
  await expect(page.locator("html")).toHaveAttribute("data-form-factor", "mobile");
  const widths = await page.evaluate(() => [document.documentElement, document.querySelector("main")!].map((element) => ({
    viewport: element.clientWidth, content: element.scrollWidth,
  })));
  for (const { viewport, content } of widths) expect(content).toBeLessThanOrEqual(viewport + 1);
}

interface Policy {
  key: string;
  effective: { value: string; sourceGroups?: string[] };
  own?: { value?: string; lock?: string; version: number };
}
const policy = async (page: Page, scope: "organization" | "user") =>
  (await call<Policy[]>(page, "admin.setting.list", { scope })).find((row) => row.key === key)!;

test("a delegated group administrator sets member policy within the organization's limits (WAT-25)", async ({ browser }) => {
  test.setTimeout(150_000);
  const pages = await prepareAccounts(browser, "Grace Hopper", "Katherine Johnson");
  const [owner, grace, member] = pages;
  const groups: string[] = [];
  const original = await policy(owner, "organization");
  const restore = async () => {
    const current = await policy(owner, "organization");
    await call(owner, "admin.setting.change", { key, value: original.own?.value, lock: original.own?.lock ?? null, expectedVersion: current.own!.version });
  };
  try {
    const people = await call<{ userId: string; name: string }[]>(owner, "organization.member.list");
    const memberId = people.find((person) => person.name === "Katherine Johnson")!.userId;
    const graceId = people.find((person) => person.name === "Grace Hopper")!.userId;
    const create = async (name: string) => {
      const group = await call<{ id: string; name: string }>(owner, "organization.group.save", { name: name + " " + Date.now() });
      groups.push(group.id);
      await call(owner, "organization.group.add", { id: group.id, member: memberId, kind: "user" });
      return group;
    };
    const sales = await create("Sales"), support = await create("Support");
    await call(owner, "admin.setting.change", { key, groupId: support.id, expectedVersion: 0, value: "forbidden" });

    await visit(owner, directory + "/" + sales.id);
    await owner.getByLabel("Choose a group administrator", { exact: true }).selectOption(graceId);
    await owner.getByRole("button", { name: "Grant administration" }).click();
    await expect(owner.getByRole("table", { name: "Group administrators" })).toContainText("Grace Hopper");
    await visit(grace, "#/files");
    await grace.getByLabel("Apps", { exact: true }).click();
    await grace.locator(".apps-card").getByRole("link", { name: "Admin", exact: true }).click();
    const navigation = grace.getByRole("navigation", { name: "Admin" });
    await expect(navigation.getByRole("link")).toHaveCount(1);
    await expect(navigation.getByRole("link", { name: "Groups" })).toBeVisible();
    await expect(grace.getByRole("link", { name: support.name })).toHaveCount(0);
    await grace.getByRole("link", { name: sales.name }).click();
    await expect(grace.getByRole("table", { name: "Group administrators" })).toContainText("Grace Hopper");
    await expect(grace.getByRole("button", { name: /grant administration|revoke administration/i })).toHaveCount(0);
    const rule = grace.getByRole("region", { name: "Agent actions outside the workspace", exact: true });
    await grace.setViewportSize({ width: 390, height: 844 });
    await fitsNarrowScreen(grace);
    await rule.getByRole("button", { name: "Change" }).click();
    await rule.getByRole("combobox").selectOption("forbidden");
    await rule.getByRole("button", { name: "Preview" }).click();
    await expect(rule.getByRole("status")).toHaveText("Effective value after saving: Forbidden");
    await fitsNarrowScreen(grace);
    await rule.getByRole("button", { name: "Save" }).click();
    await expect(rule.locator(".ad-value")).toHaveText("Forbidden");
    await rule.getByRole("button", { name: "Policy history" }).click();
    await expect(rule.getByRole("listitem")).toContainText("Version 1");
    await fitsNarrowScreen(grace);
    await rule.getByRole("button", { name: /inherit/i }).click();
    await expect(rule.locator(".ad-value")).toHaveText("Ask first");
    expect((await policy(member, "user")).effective).toMatchObject({ value: "forbidden", sourceGroups: [support.id] });

    const preferences = async () => (await call<LocalizationPreferencesView>(grace, "localization.preferences.get")).preferences.uiLocale;
    const language = await preferences();
    const setLanguage = async (value: string, expectedVersion: number) => {
      await call(grace, "localization.preferences.update", { changes: { uiLocale: { value, expectedVersion } } });
    };
    await setLanguage("zh-CN", language.version);
    try {
      await visit(grace, directory + "/" + sales.id);
      await grace.getByRole("button", { name: "主菜单" }).click();
      await expect(grace.getByRole("navigation").getByRole("link", { name: "群组" })).toBeVisible();
      await grace.keyboard.press("Escape");
      await expect(grace.getByRole("table", { name: "群组管理员" })).toContainText("Grace Hopper");
      await expect(grace.getByRole("region", { name: "智能体在工作区外的操作", exact: true })).toContainText("先询问");
    } finally {
      const current = await preferences();
      if (typeof language.own === "string") await setLanguage(language.own, current.version);
      else await call(grace, "localization.preferences.reset", { expectedVersions: { uiLocale: current.version } });
    }

    await visit(grace, directory + "/" + support.id);
    await expect(grace.getByRole("alert")).toBeVisible();
    await expect(grace.getByRole("heading", { name: support.name })).toHaveCount(0);
    await visit(grace, "#/admin/p/organization.users");
    await expect(grace.getByRole("alert")).toBeVisible();
    const blocked = await grace.request.post(api("capabilities/admin.setting.change"), { data: { key, groupId: support.id, value: "ask", expectedVersion: 1 } });
    expect(blocked.status()).toBe(403);

    const current = await policy(owner, "organization");
    await call(owner, "admin.setting.change", { key, value: "ask", lock: "Organization policy", expectedVersion: current.own!.version });
    await visit(grace, directory + "/" + sales.id);
    await expect(rule).toContainText("Organization policy");
    await fitsNarrowScreen(grace);
    await grace.setViewportSize({ width: 1440, height: 900 });
    await expect(rule.getByRole("button", { name: "Change" })).toHaveCount(0);
    await owner.getByRole("button", { name: "Revoke administration for Grace Hopper" }).click();
    await expect(owner.getByRole("table", { name: "Group administrators" })).toHaveCount(0);
    await visit(grace, directory + "/" + sales.id);
    await expect(grace.getByRole("alert")).toBeVisible();
    await expect(grace.getByRole("navigation", { name: "Admin" })).toHaveCount(0);
  } finally {
    try {
      await restore();
      for (const id of groups) await call(owner, "organization.group.delete", { id });
    } finally { await closeAccounts(pages); }
  }
});
