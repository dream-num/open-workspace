import { createHash, randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { organizationDetails, api, call, closeAccounts, make, PAGE, prepareAccounts, remove, visit, organizationName } from "./support/accounts";

/*
 * Apps and programs signing in (K1; modules/identity/server/apps.ts), on the server with accounts. Grace gives an
 * app access from Google's consent screen and takes it back from her account menu; a program without a browser
 * signs in with a device code she confirms; Hedy, who administers the organization, blocks an app in Admin.
 */

const CALLBACK = "http://127.0.0.1:53999/callback";
const form = (values: Record<string, string>) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, data: new URLSearchParams(values).toString() });

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("A request for scopes alone shows the one wide item it would be given as a box Grace can untick (AGP-023, AGP-030, AGP-032)", async ({ browser }, testInfo) => {
  const [, grace] = accounts;
  const everything = "everything these permissions cover";
  const register = async (name: string) => {
    const registered = await grace.request.post(api("oauth/register"), { data: { client_name: name, redirect_uris: [CALLBACK] } });
    expect(registered.status()).toBe(201);
    return (await registered.json() as { client_id: string }).client_id;
  };
  /** Sends Grace to the consent page for scopes alone; answers with what turns the code she leaves with into a token. */
  const ask = async (client: string) => {
    const verifier = randomBytes(32).toString("base64url");
    const query = new URLSearchParams({
      response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "read write",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    await grace.goto(`${PAGE}/workspace-api/oauth/authorize?${query}`);
    return async () => {
      await grace.waitForURL(`${CALLBACK}**`);
      const tokens = await (await grace.request.post(api("oauth/token"), form({
        grant_type: "authorization_code", client_id: client, code: new URL(grace.url()).searchParams.get("code")!, redirect_uri: CALLBACK, code_verifier: verifier,
      }))).json() as { access_token: string };
      return (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokens.access_token}` } })).request;
    };
  };
  const items = async (client: string) => await (await grace.request.post(api("capabilities/identity.app.grant.list"), { headers: { origin: PAGE }, data: { app: client } })).json() as
    { acts: string[]; resource: { kind: string; id?: string }; createdAt: number; expiresAt?: number; revokedAt?: number }[];
  await grace.route(`${CALLBACK}**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "You can close this tab." }));
  await grace.emulateMedia({ colorScheme: "light" });

  // The page lists what the scopes mean, and under them the item the app would be given: ticked, and said to be wide.
  const narrow = await register("Sales assistant");
  let signedIn = await ask(narrow);
  const box = grace.getByRole("checkbox", { name: /^Let Sales assistant do everything the permissions above cover, on everything you can reach in / });
  const duration = grace.getByRole("combobox", { name: "Duration" });
  const warning = grace.getByText(/^This is wide\. Sales assistant named nothing in particular, so it would not ask again/);
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await grace.setViewportSize(viewport);
    await expect(grace.getByRole("list").first().getByRole("listitem")).toHaveText(["See your files and what is in them, and your organization's directory", "Make, change and organize files, as you can"]);
    await expect(grace.getByRole("checkbox")).toHaveCount(1);
    // An app that signs in in a browser is never offered to be trusted as a terminal is (section 11, item 23).
    await expect(grace.getByRole("checkbox", { name: "Trust this terminal" })).toHaveCount(0);
    await expect(box).toBeChecked();
    await expect(warning).toBeVisible();
    await expect(warning).toContainText("Untick it to connect Sales assistant with no access; it then has to ask you for each thing it needs.");
    await expect(duration).toHaveValue("P30D");
    await expect(grace.getByRole("button", { name: `Allow ${everything} for 30 days` })).toBeEnabled();
    expect(await grace.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await grace.screenshot({ path: testInfo.outputPath(`consent-${viewport.width}-scopes-only.png`), fullPage: viewport.width === 390 });
  }
  await grace.setViewportSize({ width: 1440, height: 900 });

  // Unticked, the duration goes and the button says what is left: the app is connected and may do nothing yet.
  await box.uncheck();
  await expect(duration).toHaveCount(0);
  await expect(grace.getByRole("button", { name: /^Allow / })).toHaveCount(0);
  await grace.screenshot({ path: testInfo.outputPath("consent-1440-scopes-only-unticked.png") });
  await grace.getByRole("button", { name: "Connect with no access" }).click();
  let app = await signedIn();
  expect(await items(narrow)).toEqual([]);
  const refused = await app.post(api("capabilities/drive.file.list"), { data: {} });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).detail.resolution).toBe("approve_yourself");

  // Left ticked with a shorter time, the app is given that one item for that long, and its calls run.
  const wide = await register("Wide assistant");
  signedIn = await ask(wide);
  await expect(grace.getByRole("checkbox", { name: /^Let Wide assistant do everything/ })).toBeChecked();
  await duration.selectOption("P7D");
  await grace.getByRole("button", { name: `Allow ${everything} for 7 days` }).click();
  app = await signedIn();
  const given = await items(wide);
  expect(given).toEqual([expect.objectContaining({ acts: ["*"], resource: { kind: "*" } })]);
  expect(given[0].expiresAt! - given[0].createdAt).toBe(7 * 86_400_000);
  expect((await app.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(200);

  // Asked again and unticked, the item that stood is taken back.
  signedIn = await ask(wide);
  await grace.getByRole("checkbox", { name: /^Let Wide assistant do everything/ }).uncheck();
  await grace.getByRole("button", { name: "Connect with no access" }).click();
  app = await signedIn();
  expect((await items(wide)).filter((item) => item.revokedAt === undefined)).toEqual([]);
  expect((await app.post(api("capabilities/drive.file.list"), { data: {} })).status()).toBe(403);
});

test("Grace selects the acts and their durations (AGP-030, AGP-032), allows an app on the consent screen, it works as her, and stops once she removes it; a program signs in with a device code (K1)", async ({ browser }, testInfo) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, grace] = accounts;

  // The app registers itself and sends Grace's browser to the workspace with a PKCE challenge.
  const registered = await grace.request.post(api("oauth/register"), { data: { client_name: `Sales assistant ${stamp}`, redirect_uris: [CALLBACK] } });
  expect(registered.status()).toBe(201);
  const { client_id: client, client_name: name } = await registered.json() as { client_id: string; client_name: string };
  const verifier = randomBytes(32).toString("base64url");
  const sales = await make(grace, "sheet", "Sales forecast");
  const quote = await make(grace, "doc", "Quarterly report");
  const hidden = await make(hedy, "doc", "Private planning notes");
  const key = "identity.grantAppRules";
  const settings = await call<{ key: string; own?: { version: number; value: string[] } }[]>(hedy, "admin.setting.list", { scope: "organization" });
  const original = settings.find(setting => setting.key === key)?.own;
  const policy = await call<{ own: { version: number } }>(hedy, "admin.setting.change", {
    key, expectedVersion: original?.version ?? 0, value: [...original?.value ?? [], `${client} P30D P30D false`],
  });
  let answer: URL;
  try {
    const query = new URLSearchParams({
      authorization_details: JSON.stringify([
        { type: "open_workspace_grant", actions: ["edit"], resource: { kind: "drive.file", id: sales } },
        { type: "open_workspace_grant", actions: ["read"], resource: { kind: "drive.file", id: quote }, audience: "organization" },
      ]),
      response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "read write", state: "xyz",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    });
    // Where the app listens for the answer, nothing runs in the test: the browser's arrival there is what counts.
    await grace.route(`${CALLBACK}**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "You can close this tab." }));
    await grace.goto(`${PAGE}/workspace-api/oauth/authorize?${query}`);
    await expect(grace.getByRole("heading", { name: `${name} wants to access your Open Workspace account` })).toBeVisible();
    await expect(grace.getByText("This app can only do what you select below, within your own permissions. You can remove access to each item later in your account.")).toBeVisible();
    await expect(grace.getByText("See your files and what is in them, and your organization's directory")).toHaveCount(0);
    await expect(grace.getByText("Make, change and organize files, as you can")).toHaveCount(0);
    const selectAll = grace.getByRole("checkbox", { name: "Select all" });
    const edit = grace.getByRole("checkbox", { name: "Edit Sales forecast" });
    const read = grace.getByRole("checkbox", { name: "Read Quarterly report" });
    const duration = grace.getByRole("combobox", { name: "Duration" });
    const fileName = grace.locator("label").filter({ hasText: "Edit Sales forecast" }).getByText("Sales forecast", { exact: true });
    await expect(fileName).toHaveCSS("font-weight", "500");
    await expect(edit).not.toBeChecked();
    await expect(read).not.toBeChecked();
    await expect(duration).toHaveCount(0);
    await expect(grace.getByRole("button", { name: "Allow", exact: true })).toBeDisabled();

    const privateView = await grace.request.post(api("oauth/request"), { headers: { origin: PAGE }, data: {
      ...Object.fromEntries(query), authorization_details: JSON.stringify([
        { type: "open_workspace_grant", actions: ["read"], resource: { kind: "drive.file", id: hidden } },
      ]),
    } });
    expect(privateView.ok()).toBe(true);
    const [privateItem] = (await privateView.json()).items;
    expect(privateItem.resourceName).toBeUndefined();

    const title = grace.getByRole("heading", { level: 1 });
    const options = grace.getByRole("heading", { name: `Select what ${name} can access` });
    await grace.emulateMedia({ colorScheme: "light" });
    const row = grace.getByRole("listitem").filter({ has: read });
    for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
      await grace.setViewportSize(viewport);
      const left = (await title.boundingBox())!;
      const right = (await options.boundingBox())!;
      if (viewport.width === 390) {
        expect(right.y).toBeGreaterThan(left.y + left.height);
        expect(Math.abs(left.x - right.x)).toBeLessThan(2);
        expect(await grace.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
      } else {
        expect(right.x).toBeGreaterThanOrEqual(left.x + left.width);
      }
      const capture = (state: string) => grace.screenshot({
        path: testInfo.outputPath(`consent-${viewport.width}-${state}.png`), fullPage: viewport.width === 390,
      });
      await capture("none");
      await edit.check();
      await expect(selectAll).toBeChecked({ indeterminate: true });
      await expect(grace.getByRole("button", { name: "Allow editing Sales forecast for 30 days" })).toBeEnabled();
      await duration.evaluate(field => field.scrollIntoView({ block: "center" }));
      await duration.click();
      const firstChoice = duration.getByRole("option", { name: "Once", exact: true });
      await expect(firstChoice).toBeInViewport();
      const menuTop = (await firstChoice.boundingBox())!.y;
      const field = (await duration.boundingBox())!;
      const sentence = (await fileName.boundingBox())!;
      expect(menuTop).toBeGreaterThanOrEqual(field.y + field.height);
      expect(menuTop).toBeGreaterThanOrEqual(sentence.y + sentence.height);
      await capture("one");
      await duration.press("Escape");
      await read.check();
      await expect(selectAll).toBeChecked();
      await expect(grace.getByRole("button", { name: "Allow 2 items" })).toBeEnabled();
      await capture("two");
      if (viewport.width === 390) {
        const lastField = row.getByRole("combobox", { name: "Duration" });
        await lastField.evaluate(field => field.scrollIntoView({ block: "end" }));
        await lastField.click();
        const lastChoice = lastField.getByRole("option", { name: "30 days" });
        await expect(lastChoice).toBeInViewport();
        const menuEnd = (await lastChoice.boundingBox())!;
        expect(menuEnd.y + menuEnd.height).toBeLessThanOrEqual((await row.boundingBox())!.y);
        await lastField.press("Escape");
      }
      await selectAll.uncheck();
      await row.getByText("See access details").click();
      await expect(row.getByText("Audience: this organization")).toBeVisible();
      await capture("details");
      await row.getByText("See access details").click();
    }
    await row.getByText("See access details").click();
    await expect(row.getByText("Actions: read")).toBeVisible();
    await expect(row.getByText(`Resource: Quarterly report · drive.file · ${quote}`)).toBeVisible();
    await expect(row.getByText("Audience: this organization")).toBeVisible();
    await expect(row.getByText("Each use can proceed without confirmation")).toBeVisible();
    await selectAll.check();
    await expect(grace.getByRole("button", { name: "Allow 2 items" })).toBeEnabled();
    await read.uncheck();
    await expect(duration).toHaveCount(1);
    await expect(duration).toHaveValue("P30D");
    await expect(duration.getByRole("option")).toHaveText(["Once", "1 day", "7 days", "30 days"]);
    await expect(grace.getByRole("button", { name: "Allow editing Sales forecast for 30 days" })).toBeEnabled();
    await duration.selectOption("P7D");
    await grace.getByRole("button", { name: "Allow editing Sales forecast for 7 days" }).click();
    await grace.waitForURL(`${CALLBACK}**`);
    answer = new URL(grace.url());
    expect(answer.searchParams.get("state")).toBe("xyz");
    const saved = await (await grace.request.post(api("capabilities/identity.app.grant.list"), { headers: { origin: PAGE }, data: { app: client } })).json();
    expect(saved).toEqual([
      expect.objectContaining({ acts: ["edit"], resource: { kind: "drive.file", id: sales } }),
    ]);
    expect(saved[0].expiresAt - saved[0].createdAt).toBe(7 * 86_400_000);
  } finally {
    await call(hedy, "admin.setting.change", { key, expectedVersion: policy.own.version, value: original?.value });
    await remove(grace, sales, quote);
    await remove(hedy, hidden);
  }

  const tokens = await (await grace.request.post(api("oauth/token"), form({
    grant_type: "authorization_code", client_id: client, code: answer.searchParams.get("code")!, redirect_uri: CALLBACK, code_verifier: verifier,
  }))).json() as { access_token: string };
  const asApp = async () => (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokens.access_token}` } })).request;
  const app = await asApp();
  // The token is taken; the list of files is not what Grace allowed, so the pipeline refuses it and says how to ask.
  const listing = await app.get(api("files"));
  expect(listing.status()).toBe(403);
  expect((await listing.json()).detail.resolution).toBe("approve_yourself");

  await grace.setViewportSize({ width: 1440, height: 900 });
  // In her account menu she opens My agents, finds the app and disconnects it; its next call is refused.
  await visit(grace, "#/files");
  await grace.getByRole("button", { name: /^Account: Grace Hopper/ }).click();
  await grace.getByRole("link", { name: "My agents", exact: true }).click();
  await expect(grace.getByRole("heading", { name: "My agents", level: 1 })).toBeVisible();
  const connected = grace.getByRole("region", { name, exact: true });
  await expect(connected).toBeVisible();
  await connected.getByRole("button", { name: `Disconnect ${name} in ${await organizationName(grace)}`, exact: true }).click();
  await expect(connected).toHaveCount(0);
  expect((await app.get(api("files"))).status()).toBe(401);

  // A program without a browser shows a code; Grace confirms it on the page, and the program gets its tokens.
  const cli = await (await grace.request.post(api("oauth/register"), {
    data: { client_name: `Workspace CLI ${stamp}`, grant_types: ["urn:ietf:params:oauth:grant-type:device_code", "refresh_token"] },
  })).json() as { client_id: string };
  const device = await (await grace.request.post(api("oauth/device"), form({ authorization_details: organizationDetails, client_id: cli.client_id, scope: "read" }))).json() as {
    device_code: string; user_code: string; verification_uri: string;
  };
  expect(device.verification_uri).toBe(`${PAGE}/#/device`);
  await visit(grace, "#/device");
  await grace.getByLabel("Enter the code shown on your device").fill(device.user_code);
  await grace.getByRole("button", { name: "Next", exact: true }).click();
  await expect(grace.getByText("This app can only do what you select below, within your own permissions. You can remove access to each item later in your account.")).toBeVisible();
  await grace.getByRole("checkbox", { name: "Select all" }).check();
  await grace.getByRole("button", { name: /^Allow reading / }).click();
  await expect(grace.getByRole("heading", { name: "You're signed in" })).toBeVisible();
  const polled = await (await grace.request.post(api("oauth/token"), form({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: cli.client_id, device_code: device.device_code,
  }))).json() as { access_token: string; scope: string };
  expect(polled.scope).toBe("read");

  // Hedy, an administrator, blocks the program in Admin: its token stops at once.
  const program = await (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${polled.access_token}` } })).request;
  // Its token is taken; it was allowed to read the organization, not to list files, and is told so (403, not 401).
  expect((await program.get(api("files"))).status()).toBe(403);
  await visit(hedy, "#/admin");
  await openAdminPage(hedy, "Security", "Access policies", "App access control");
  await hedy.getByRole("combobox", { name: `Access of Workspace CLI ${stamp}`, exact: true }).selectOption("blocked");
  await expect.poll(async () => (await program.get(api("files"))).status()).toBe(401);
  await call(hedy, "identity.client.policy", { id: cli.client_id, policy: null });
});
