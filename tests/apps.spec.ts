import { createHash, randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { organizationDetails, api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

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

test("Grace allows an app on the consent screen, it works as her, and stops once she removes it; a program signs in with a device code (K1)", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy, grace] = accounts;

  // The app registers itself and sends Grace's browser to the workspace with a PKCE challenge.
  const registered = await grace.request.post(api("oauth/register"), { data: { client_name: `Notes app ${stamp}`, redirect_uris: [CALLBACK] } });
  expect(registered.status()).toBe(201);
  const { client_id: client, client_name: name } = await registered.json() as { client_id: string; client_name: string };
  const verifier = randomBytes(32).toString("base64url");
  const query = new URLSearchParams({
    authorization_details: JSON.stringify([
      { type: "open_workspace_grant", actions: ["drive.file.read"], resource: { kind: "drive.file", id: "sales" } },
      { type: "open_workspace_grant", actions: ["office.sheet.write"], resource: { kind: "drive.file", id: "quote" } },
    ]),
    response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "read write", state: "xyz",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  });
  // Where the app listens for the answer, nothing runs in the test: the browser's arrival there is what counts.
  await grace.route(`${CALLBACK}**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "You can close this tab." }));
  await grace.goto(`${PAGE}/workspace-api/oauth/authorize?${query}`);
  await expect(grace.getByRole("heading", { name: `${name} wants to access your Open Workspace account` })).toBeVisible();
  await expect(grace.getByText("See your files and what is in them, and your organization's directory")).toBeVisible();
  await expect(grace.getByText("Make, change and organize files, as you can")).toBeVisible();
  await grace.getByRole("checkbox", { name: /office.sheet.write/ }).uncheck();
  await grace.getByRole("combobox", { name: "Duration" }).first().selectOption("P7D");
  await grace.getByRole("button", { name: "Allow", exact: true }).click();
  await grace.waitForURL(`${CALLBACK}**`);
  const answer = new URL(grace.url());
  expect(answer.searchParams.get("state")).toBe("xyz");
  const saved = await (await grace.request.post(api("capabilities/identity.app.grant.list"), { headers: { origin: PAGE }, data: { app: client } })).json();
  expect(saved).toEqual([
    expect.objectContaining({ acts: ["drive.file.read"], resource: { kind: "drive.file", id: "sales" } }),
  ]);
  expect(saved[0].expiresAt - saved[0].createdAt).toBe(7 * 86_400_000);

  const tokens = await (await grace.request.post(api("oauth/token"), form({
    grant_type: "authorization_code", client_id: client, code: answer.searchParams.get("code")!, redirect_uri: CALLBACK, code_verifier: verifier,
  }))).json() as { access_token: string };
  const asApp = async () => (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${tokens.access_token}` } })).request;
  const app = await asApp();
  expect((await app.get(api("files"))).status()).toBe(200);

  // In her account menu she finds the app and removes its access; its next call is refused.
  await visit(grace, "#/files");
  await grace.getByRole("button", { name: /^Account: Grace Hopper/ }).click();
  await grace.getByRole("button", { name: "Apps with access to your account" }).click();
  const dialog = grace.getByRole("dialog", { name: "Apps with access to your account" });
  await expect(dialog.getByText(name, { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: `Remove the access of ${name}` }).click();
  await expect(dialog.getByText(name, { exact: true })).toHaveCount(0);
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
  await expect(grace.getByText("See your files and what is in them, and your organization's directory")).toBeVisible();
  await grace.getByRole("button", { name: "Allow", exact: true }).click();
  await expect(grace.getByRole("heading", { name: "You're signed in" })).toBeVisible();
  const polled = await (await grace.request.post(api("oauth/token"), form({
    grant_type: "urn:ietf:params:oauth:grant-type:device_code", client_id: cli.client_id, device_code: device.device_code,
  }))).json() as { access_token: string; scope: string };
  expect(polled.scope).toBe("read");

  // Hedy, an administrator, blocks the program in Admin: its token stops at once.
  const program = await (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${polled.access_token}` } })).request;
  expect((await program.get(api("files"))).status()).toBe(200);
  await visit(hedy, "#/admin");
  await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "App access control", exact: true }).click();
  await hedy.getByRole("combobox", { name: `Access of Workspace CLI ${stamp}`, exact: true }).selectOption("blocked");
  await expect.poll(async () => (await program.get(api("files"))).status()).toBe(401);
  await call(hedy, "identity.client.policy", { id: cli.client_id, policy: null });
});
