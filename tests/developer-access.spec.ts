import { expect, test } from "@playwright/test";
import type { LocalizationPreferencesView } from "@open-workspace/core/localization-settings";
import type { CatalogEvent } from "@open-workspace/core/developer";
import { organizationDetails, api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

test("an organization administrator inspects event schemas and revokes one person's app grant in Developer tools (X5)", async ({ browser, request }) => {
  test.setTimeout(120_000);
  const people = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = people;
  try {
    const name = "Reports for review " + Date.now();
    const deviceGrant = "urn:ietf:params:oauth:grant-type:device_code";
    const app = await (await grace.request.post(api("oauth/register"), { data: { client_name: name, grant_types: [deviceGrant, "refresh_token"] } })).json();
    const device = await (await grace.request.post(api("oauth/device"), { form: { authorization_details: organizationDetails, client_id: app.client_id, scope: "read" } })).json();
    // The page's answer names the account and the organization it showed (AGF-030).
    const asked = await (await grace.request.post(api("oauth/request"), { headers: { origin: PAGE }, data: { userCode: device.user_code } })).json();
    const consent = await grace.request.post(api("oauth/consent"), {
      headers: { origin: PAGE }, data: { userCode: device.user_code, approve: true, selected: [{ index: 0, duration: "once" }], account: asked.person.id, workspace: asked.workspace.id },
    });
    expect(consent.ok(), await consent.text()).toBeTruthy();
    const tokens = await (await grace.request.post(api("oauth/token"), { form: { grant_type: deviceGrant, client_id: app.client_id, device_code: device.device_code } })).json();
    await grace.close();
    const headers = { Authorization: `Bearer ${tokens.access_token}` };
    // The token is taken while the grant stands: listing files is not what was allowed (403), which is not a sign-in gone (401).
    expect((await request.get(api("files"), { headers })).status()).toBe(403);
    await visit(hedy, "#/admin/p/console.developers");
    const nav = hedy.getByRole("navigation", { name: "Developer tools", exact: true });
    await nav.getByRole("link", { name: "Event schemas" }).click();
    const table = hedy.getByRole("table", { name: "Event schemas" });
    const event = "identity.grant.revoked";
    await table.getByText(event, { exact: true }).click();
    const expected = (await call<CatalogEvent[]>(hedy, "workspace.eventtype.list", { module: "identity" })).find(row => row.type === event)!;
    await expect(table.getByRole("row").filter({ has: hedy.getByText(event, { exact: true }) }).getByLabel("Event data schema")).toHaveText(JSON.stringify(expected.data, null, 2));
    await nav.getByRole("link", { name: "Apps and grants" }).click();
    const selected = hedy.getByRole("link", { name, exact: true });
    await selected.click();
    const grants = hedy.getByRole("table", { name: "Grants for " + name });
    await expect(grants).toContainText("Grace Hopper");
    await expect(grants).toContainText("read");
    await grants.getByRole("button", { name: "Revoke access" }).click();
    const dialog = hedy.getByRole("dialog", { name: "Revoke access" });
    await expect(dialog).toContainText("Grace Hopper");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect((await request.get(api("files"), { headers })).status()).toBe(403);
    await hedy.setViewportSize({ width: 390, height: 844 });
    await grants.getByRole("button", { name: "Revoke access" }).click();
    await expect(dialog).toBeVisible();
    expect(await hedy.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await dialog.getByRole("button", { name: "Revoke access" }).click();
    await expect(hedy.getByText("This app has no active grants in this organization.")).toBeVisible();
    expect((await request.get(api("files"), { headers })).status()).toBe(401);
    await expect(selected).toBeVisible();

    const language = async () => (await call<LocalizationPreferencesView>(hedy, "localization.preferences.get")).preferences.uiLocale;
    const before = await language();
    const setLocale = (value: string, expectedVersion: number) =>
      call(hedy, "localization.preferences.update", { changes: { uiLocale: { value, expectedVersion } } });
    await setLocale("zh-CN", before.version);
    try {
      await visit(hedy, "#/admin/p/console.developers/events");
      await expect(hedy.getByRole("table", { name: "事件架构" })).toBeVisible();
      await hedy.getByRole("link", { name: "应用和授权", exact: true }).click();
      await expect(selected).toBeVisible();
      expect(await hedy.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    } finally {
      const current = await language();
      if (typeof before.own === "string") await setLocale(before.own, current.version);
      else await call(hedy, "localization.preferences.reset", { expectedVersions: { uiLocale: current.version } });
    }
  } finally {
    await closeAccounts(people.filter(page => !page.isClosed()));
  }
});
