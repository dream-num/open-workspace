import { expect, test, type Browser, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, PAGE, prepareAccounts, signInAs, visit, workIn } from "./support/accounts";

/*
 * Session control as an administrator sees it in Admin › Security › Session control (BP18; ADP-001 to ADP-003), on the
 * server with accounts. The same scenarios through HTTP and MCP on both databases are apps/api/src/session-control.test.ts.
 *
 * A sign-in cannot be made hours old by waiting, so the test server makes the caller's own session, or an app's token,
 * as old as asked (modules/identity/server/session-control-fixture.ts, WORKSPACE_TESTING alone).
 */

const form = (values: Record<string, string>) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, data: new URLSearchParams(values).toString() });
const DEVICE = "urn:ietf:params:oauth:grant-type:device_code";
const own = { headers: { origin: PAGE } };
/** A phone's browser, as it names itself: the list of sessions tells it from a laptop's Chrome by that. */
const PHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const signedIn = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^Account: ${name}`) });
const askedToSignIn = (page: Page) => page.getByRole("link", { name: "Continue with Test directory" });

async function openSessionControl(hedy: Page) {
  await visit(hedy, "#/admin");
  await openAdminPage(hedy, "Security", "Sign-in & accounts", "Session control");
  await expect(hedy.getByRole("heading", { name: "Session control", level: 1 })).toBeVisible();
}
/** A second device of someone: a browser of its own, signed in and working in the first organization. */
async function secondDevice(browser: Browser, person: string, userAgent?: string) {
  const context = await browser.newContext(userAgent ? { userAgent } : {});
  const page = await context.newPage();
  await signInAs(page, person);
  await workIn(page);
  return { page, close: () => context.close() };
}
const age = async (page: Page, hours: number) => expect((await page.request.post(api("testing/session-age"), { data: { hours } })).status()).toBe(204);
/** Puts an organization setting back, whatever version it stands at, so that the other tests on this server find it as it was. */
async function restore(hedy: Page, key: string, value: number | boolean | string) {
  const listed = await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" });
  await call(hedy, "admin.setting.change", { key, value, expectedVersion: listed.find((entry) => entry.key === key)?.own?.version ?? 0 });
}
/** An app `person` connects with the device flow, as the command line does. */
async function connect(person: Page, name: string, client?: string) {
  client ??= (await (await person.request.post(api("oauth/register"), { data: { client_name: name, grant_types: [DEVICE, "refresh_token"] } })).json() as { client_id: string }).client_id;
  const device = await (await person.request.post(api("oauth/device"), form({ client_id: client, scope: "read write" }))).json() as { device_code: string; user_code: string };
  const asked = await (await person.request.post(api("oauth/request"), { ...own, data: { userCode: device.user_code } })).json() as { person: { id: string }; workspace: { id: string } };
  const approved = await person.request.post(api("oauth/consent"), { ...own, data: { userCode: device.user_code, approve: true, account: asked.person.id, workspace: asked.workspace.id } });
  expect(approved.ok(), await approved.text()).toBe(true);
  const tokens = await (await person.request.post(api("oauth/token"), form({ grant_type: DEVICE, client_id: client, device_code: device.device_code }))).json() as { access_token: string; refresh_token: string };
  return { client, ...tokens };
}

test("an administrator shortens the web session and every older session must sign in again", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Ada Lovelace");
  const [hedy, ada] = pages;
  const phone = await secondDevice(browser, "Ada Lovelace");
  try {
    // Ada signed in on her laptop three hours ago, and on her phone just now.
    await age(ada, 3);
    await openSessionControl(hedy);
    const duration = hedy.getByLabel("Web session duration", { exact: true });
    await expect(duration).toHaveValue("336");
    await expect(duration.locator("option:checked")).toHaveText("14 days");
    await duration.selectOption({ label: "1 hour" });
    await expect(hedy.getByRole("status").filter({ hasText: "Saved. It holds from each person's next call." })).toBeVisible();

    // The laptop is asked to sign in again; the phone, signed in within the hour, goes on, and so does Hedy.
    await visit(ada, "#/files");
    await expect(askedToSignIn(ada)).toBeVisible();
    await visit(phone.page, "#/files");
    await expect(signedIn(phone.page, "Ada Lovelace")).toBeVisible();
    // Once the phone's sign-in is that old too, it is asked as well: the setting holds on every device.
    await age(phone.page, 3);
    await visit(phone.page, "#/files");
    await expect(askedToSignIn(phone.page)).toBeVisible();
    expect((await phone.page.request.get(api("files"))).status()).toBe(401);
    // Opening the page again shows what stands.
    await openSessionControl(hedy);
    await expect(hedy.getByLabel("Web session duration", { exact: true })).toHaveValue("1");
  } finally {
    await restore(hedy, "identity.sessionMaxHours", 336).catch(() => undefined);
    await phone.close();
    await closeAccounts(pages);
  }
});

test("an administrator makes connected apps sign in again, and an app signed in before is refused until its person does", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser, "Grace Hopper");
  const [hedy, grace] = pages;
  try {
    const app = await connect(grace, `Terminal ${Date.now()}`);
    // Grace signed the app in ten hours ago. It does not administer, so it follows the web session: 14 days.
    const old = await (await grace.request.post(api("testing/app-sign-in-age"), { data: { hours: 10, token: app.access_token } })).json() as { access_token: string; refresh_token: string };
    const program = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${old.access_token}` } })).request;
    expect((await program.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(200);

    await openSessionControl(hedy);
    // The 16 hours hold for apps that administer until the organization asks them of every app.
    const scope = hedy.getByLabel("Applies to", { exact: true });
    const every = hedy.getByLabel("Sign in again every", { exact: true });
    await expect(scope.locator("option:checked")).toHaveText("Apps that hold administration");
    await expect(every.locator("option:checked")).toHaveText("16 hours");
    await every.selectOption({ label: "8 hours" });
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
    expect((await program.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(200);
    await scope.selectOption({ label: "All connected apps" });
    await expect(scope).toHaveValue("all");
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();

    // The token minted before the change is refused, over the API and over MCP, and so is its refresh.
    expect((await program.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(401);
    expect((await program.post(api("mcp"), { data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, headers: { accept: "application/json, text/event-stream" } })).status()).toBe(401);
    const refreshed = await grace.request.post(api("oauth/token"), form({ grant_type: "refresh_token", client_id: app.client, refresh_token: old.refresh_token }));
    expect(refreshed.status()).toBe(400);
    expect((await refreshed.json() as { error: string; error_description: string })).toMatchObject({ error: "invalid_grant", error_description: expect.stringContaining("every 8 hours") });
    // Grace signs it in again and it works.
    const again = await connect(grace, "", app.client);
    const renewed = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${again.access_token}` } })).request;
    expect((await renewed.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(200);

    // The organization may exempt the apps it trusts.
    await hedy.getByRole("checkbox", { name: /Exempt trusted apps/ }).check();
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();
    await openSessionControl(hedy);
    await expect(hedy.getByRole("checkbox", { name: /Exempt trusted apps/ })).toBeChecked();
    await expect(hedy.getByLabel("Sign in again every", { exact: true })).toHaveValue("8");
  } finally {
    await restore(hedy, "identity.appSessionMaxHours", 16).catch(() => undefined);
    await restore(hedy, "identity.appSessionScope", "administration").catch(() => undefined);
    await restore(hedy, "identity.appSessionTrustedExempt", false).catch(() => undefined);
    await closeAccounts(pages);
  }
});

test("an administrator signs a member out of one device and then of the organization", async ({ browser }) => {
  test.setTimeout(120_000);
  const started = Date.now();
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const laptop = await secondDevice(browser, "Katherine Johnson");
  const katherine = laptop.page;
  const members = await call<{ userId: string; name: string }[]>(hedy, "organization.member.list");
  const id = members.find((member) => member.name === "Katherine Johnson")!.userId;
  // Other tests on this server left sessions of hers behind: she starts with a laptop and a phone alone.
  await call(hedy, "identity.session.end", { user: id, all: true });
  await signInAs(katherine, "Katherine Johnson");
  await workIn(katherine);
  const phone = await secondDevice(browser, "Katherine Johnson", PHONE);
  try {
    const app = await connect(katherine, `Notebook ${Date.now()}`);
    const program = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${app.access_token}` } })).request;
    expect((await program.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(200);
    // The sign-out above is a time: a session made older than it would count as signed out, so none is aged here.

    await openSessionControl(hedy);
    await hedy.getByLabel("Member", { exact: true }).selectOption(id);
    const sessions = hedy.getByRole("table", { name: "Sessions of Katherine Johnson" });
    await expect(sessions.getByRole("row")).toHaveCount(3);
    await expect(hedy.getByText(/^\d+ connected apps? in this organization\.$/)).toBeVisible();

    // The list names each browser: Hedy signs the phone out.
    await expect(sessions.getByRole("row").filter({ hasText: "Safari on iOS" })).toHaveCount(1);
    await sessions.getByRole("button", { name: "Sign Katherine Johnson out of Safari on iOS", exact: true }).click();
    await expect(hedy.getByRole("status").filter({ hasText: "Katherine Johnson was signed out of that device." })).toBeVisible();
    await expect(sessions.getByRole("row")).toHaveCount(2);
    await visit(phone.page, "#/files");
    await expect(askedToSignIn(phone.page)).toBeVisible();
    // Her laptop and her app go on.
    await visit(katherine, "#/files");
    await expect(signedIn(katherine, "Katherine Johnson")).toBeVisible();
    expect((await program.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(200);

    // Out of the organization: the laptop is asked to sign in, and the app is refused.
    await hedy.getByRole("button", { name: "Sign out of this organization", exact: true }).click();
    const dialog = hedy.getByRole("dialog", { name: "Sign Katherine Johnson out of this organization?" });
    await expect(dialog).toContainText("Their sessions in other organizations are not touched.");
    await expect(dialog).toContainText("What they allowed those apps stands.");
    await dialog.getByRole("button", { name: "Sign out of this organization", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(hedy.getByRole("status").filter({ hasText: /Katherine Johnson was signed out of this organization: 1 session and \d+ apps?\./ })).toBeVisible();
    await expect(hedy.getByText("Katherine Johnson is not signed in to this organization anywhere.")).toBeVisible();
    await visit(katherine, "#/files");
    await expect(askedToSignIn(katherine)).toBeVisible();
    expect((await program.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(401);
    // Hedy is still signed in, and the audit names her and Katherine.
    const records = await call<{ outcome: string; at: number }[]>(hedy, "admin.audit.list", { capability: "identity.session.end", resource: id });
    expect(records.filter((record) => record.outcome === "done" && record.at >= started).length).toBe(3);
  } finally {
    await laptop.close();
    await phone.close();
    await closeAccounts(pages);
  }
});
