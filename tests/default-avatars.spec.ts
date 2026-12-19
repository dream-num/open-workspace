import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";

test("member portraits follow the directory policy and uploaded photos take precedence", async ({ page }, testInfo) => {
  test.setTimeout(150_000);
  const server = await freshServer(CORE);
  const settings = `${server.origin}/#/admin/p/organization.directorySettings`;
  const users = `${server.origin}/#/admin/p/organization.users`;
  const call = async (id: string, data: object) => {
    const response = await page.request.post(`${server.origin}/workspace-api/capabilities/${id}`, { data, headers: { origin: server.origin } });
    expect(response.ok(), await response.text()).toBe(true);
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "Workspace starter pack" })).toBeVisible();
    await call("organization.member.import.csv", {
      csv: "email,name\njo@example.com,Jo Park\nsam@example.com,Sam Rivera\nlee@example.com,Lee Chen\nmira@example.com,Mira Patel",
      dryRun: false,
    });
    await page.goto(users);
    const ada = page.getByRole("row", { name: /Ada Lovelace/ });
    const jo = page.getByRole("row", { name: /Jo Park/ });
    await expect(jo.locator("img.pp-avatar")).toHaveAttribute("src", /\/avatars\/(avatarly|fluent)\/\d+\.webp$/);
    const portrait = await jo.locator("img.pp-avatar").getAttribute("src");
    await expect.poll(() => jo.locator("img.pp-avatar").evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await page.screenshot({ path: testInfo.outputPath("directory-portraits.png") });

    const editProfile = async () => {
      await page.getByRole("button", { name: /^Account: Ada Lovelace/ }).click();
      await page.getByRole("button", { name: "Edit profile", exact: true }).click();
      const region = page.getByRole("region", { name: "Edit profile" });
      await expect(region.getByLabel("Display name")).toHaveValue("Ada Lovelace");
      return region;
    };
    const editor = await editProfile();
    await editor.getByRole("button", { name: "Choose a portrait" }).click();
    const gallery = editor.getByRole("group", { name: "Choose a portrait" });
    await expect(gallery.getByRole("button")).toHaveCount(24);
    await gallery.getByRole("button", { name: "Short blonde hair and a black turtleneck" }).click();
    await expect(gallery.getByRole("button", { pressed: true })).toHaveAttribute("title", "Short blonde hair and a black turtleneck");
    await expect(editor.getByRole("status")).toHaveText("Profile updated");
    await editor.screenshot({ path: testInfo.outputPath("choose-portrait.png") });
    await page.reload();
    await expect(ada.locator("img.pp-avatar")).toHaveAttribute("src", "/avatars/avatarly/44.webp");
    await editProfile();
    await editor.getByRole("button", { name: "Choose a portrait" }).click();
    await editor.getByRole("button", { name: "Office workers (15)" }).click();
    await expect(gallery.getByRole("button")).toHaveCount(15);
    await gallery.getByRole("button", { name: "Office worker 6", exact: true }).click();
    await expect(editor.getByRole("status")).toHaveText("Profile updated");
    await expect(gallery.getByRole("button", { pressed: true })).toHaveAccessibleName("Office worker 6");
    await editor.screenshot({ path: testInfo.outputPath("choose-office-portrait.png") });
    await editor.getByRole("button", { name: "Technologists (15)" }).click();
    await expect(gallery.getByRole("button")).toHaveCount(15);
    await gallery.getByRole("button", { name: "Technologist 14", exact: true }).click();
    await expect(gallery.getByRole("button", { pressed: true })).toHaveAccessibleName("Technologist 14");
    await expect(editor.getByRole("status")).toHaveText("Profile updated");
    await editor.screenshot({ path: testInfo.outputPath("choose-tech-portrait.png") });
    await page.locator(".account-close").click();
    await page.goto(settings);
    const portraits = page.getByRole("radio", { name: "3D portraits" });
    const initials = page.getByRole("radio", { name: "Name initials" });
    await expect(portraits).toBeChecked();
    const policy = page.getByRole("region", { name: "Account identity editing" });
    await policy.scrollIntoViewIfNeeded();
    await page.screenshot({ path: testInfo.outputPath("avatar-settings.png") });
    await initials.check();
    await expect(policy.getByRole("status")).toHaveText("Saved");
    await page.reload();
    await expect(initials).toBeChecked();
    await page.goto(users);
    await expect(jo.locator("span.pp-avatar")).toHaveText("J");
    await expect(ada.locator("img.pp-avatar")).toHaveAttribute("src", "/avatars/fluent/129.webp");
    await editProfile();
    await editor.getByLabel("Upload photo").setInputFiles({
      name: "profile.webp", mimeType: "image/webp", buffer: await (await page.request.get(`${server.origin}/avatars/avatarly/21.webp`)).body(),
    });
    await expect(editor.getByRole("status")).toHaveText("Profile updated");
    await page.reload();
    await expect(ada.locator("img.pp-avatar")).toHaveAttribute("src", /\/workspace-api\/identity\/avatar\//);
    await editProfile();
    await editor.getByRole("button", { name: "Use organization default" }).click();
    await expect(editor.getByRole("status")).toHaveText("Profile updated");
    await page.reload();
    await expect(ada.locator("span.pp-avatar")).toHaveText("A");
    await page.screenshot({ path: testInfo.outputPath("directory-initials.png") });

    await page.goto(settings);
    await expect(initials).toBeChecked();
    await portraits.check();
    await expect(policy.getByRole("status")).toHaveText("Saved");
    await page.goto(users);
    await expect(jo.locator("img.pp-avatar")).toHaveAttribute("src", portrait!);

    const preferences = await page.request.post(`${server.origin}/workspace-api/capabilities/localization.preferences.get`, { data: {} });
    const { preferences: { uiLocale } } = await preferences.json();
    await call("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: uiLocale.version } } });
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await page.getByRole("button", { name: /Ada Lovelace/ }).first().click();
    await page.getByRole("button", { name: "编辑个人资料", exact: true }).click();
    const profile = page.getByRole("region", { name: "编辑个人资料" });
    await profile.getByRole("button", { name: "选择虚拟头像" }).click();
    await expect(profile.getByRole("button", { name: "职场人物（24）" })).toBeVisible();
    await profile.screenshot({ path: testInfo.outputPath("team-zh.png") });
    for (const [label, file] of [["办公室职员（15）", "office-zh.png"], ["技术人员（15）", "tech-zh.png"]]) {
      await profile.getByRole("button", { name: label }).click();
      const images = profile.getByRole("group", { name: "选择虚拟头像" }).locator("img");
      await expect(images).toHaveCount(15);
      await expect.poll(() => images.evaluateAll(nodes => nodes.every(img => (img as HTMLImageElement).naturalWidth > 0))).toBe(true);
      await profile.screenshot({ path: testInfo.outputPath(file) });
    }
    await page.locator(".account-close").click();
    await page.goto(settings);
    const options = page.getByRole("group", { name: "默认成员头像" });
    await expect(options.getByRole("radio", { name: "3D 人物头像" })).toBeChecked();
    await options.locator("..").screenshot({ path: testInfo.outputPath("policy-zh.png") });
  } finally {
    await server.stop();
  }
});
