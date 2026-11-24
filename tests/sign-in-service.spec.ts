import { randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { call, closeAccounts, PAGE, prepareAccounts, signInAs, visit, workIn } from "./support/accounts";
import { startRelyingParty, type RelyingParty } from "./support/relying-party";

/*
 * The workspace as a sign-in service for other tools (K8, ACC-009), on the server with accounts that
 * playwright.config.ts starts: ACT-06, "another tool of the company signs Ada in with her workspace account: it
 * receives the details the administrator allowed and no others; a tool that was not registered is refused".
 *
 * Hedy registers the tool in Admin › Apps › Web and mobile apps. The tool is a relying party this file starts
 * (tests/support/relying-party.ts): it signs Ada in through the workspace's own consent page, checks the ID token as
 * a relying party must, and shows what it received. The client secret is the one Admin showed Hedy, once.
 */

const name = `Team wiki ${Date.now()}`;
let tool: RelyingParty;
let client = "";

async function admin(browser: Browser) {
  const hedy = await browser.newPage();
  await signInAs(hedy, "Hedy Lamarr");
  await workIn(hedy);
  await visit(hedy, "#/admin");
  await hedy.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Web and mobile apps", exact: true }).click();
  await expect(hedy.getByRole("heading", { name: "Web and mobile apps", level: 1 })).toBeVisible();
  return hedy;
}

async function ada(browser: Browser): Promise<Page> {
  const page = await browser.newPage();
  await signInAs(page, "Ada Lovelace");
  await workIn(page);
  return page;
}

test.describe.serial("the workspace as a sign-in service for other tools", () => {
  test.beforeAll(async ({ browser }) => {
    await closeAccounts(await prepareAccounts(browser));
    tool = await startRelyingParty(PAGE);
  });
  test.afterAll(async ({ browser }) => {
    if (client) {
      const hedy = await browser.newPage();
      await signInAs(hedy, "Hedy Lamarr");
      await workIn(hedy);
      await call(hedy, "identity.ssoapp.remove", { id: client });
      await hedy.close();
    }
    await tool?.close();
  });

  test("an administrator registers a tool with the details it may receive, and its secret is shown once", async ({ browser }) => {
    const hedy = await admin(browser);
    await hedy.getByRole("button", { name: "Add app" }).click();
    const dialog = hedy.getByRole("dialog", { name: "Add app" });
    await dialog.getByLabel("Name", { exact: true }).fill(name);
    await dialog.getByLabel("Addresses to return to after signing in, one per line").fill(tool.callback);
    await dialog.getByLabel("Addresses to return to after signing out, one per line (optional)").fill(tool.signedOut);
    // Name and address are offered; the groups are not, so the tool will not receive them.
    await expect(dialog.getByRole("checkbox", { name: "Name and profile picture" })).toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: "Email address" })).toBeChecked();
    await expect(dialog.getByRole("checkbox", { name: "Groups the person is in" })).not.toBeChecked();
    await expect(dialog.getByRole("radio", { name: /Server with a client secret/ })).toBeChecked();
    await dialog.getByRole("button", { name: "Add app" }).click();

    const shown = hedy.getByRole("dialog", { name: `Configure ${name}` });
    await expect(shown.getByRole("alert")).toContainText("shown only this once");
    client = (await shown.getByLabel("Client ID", { exact: true }).textContent())!.trim();
    const secret = (await shown.getByLabel("Client secret", { exact: true }).textContent())!.trim();
    expect(secret).toMatch(/^owc_/);
    await expect(shown.getByLabel("Issuer", { exact: true })).toHaveText(PAGE);
    await shown.getByRole("button", { name: "Done" }).click();
    tool.configure({ id: client, secret });

    // The list names the tool and what it receives, never the secret.
    const row = hedy.getByRole("table", { name: "Apps that sign people in with Open Workspace" }).getByRole("row", { name: new RegExp(name) });
    await expect(row).toContainText("Name and profile picture · Email address");
    await expect(row).toContainText("On");
    await expect(hedy.getByText(secret)).toHaveCount(0);
    await hedy.close();
  });

  test("Ada signs in to the tool with her workspace account; it receives the details allowed and no others (ACT-06)", async ({ browser }) => {
    const page = await ada(browser);
    await page.goto(`${tool.url}/login`);
    // The workspace's own page asks her, naming the tool, her account, the organization and the details.
    await expect(page.getByRole("heading", { name: `Sign in to ${name}` })).toBeVisible();
    await expect(page.getByText(`${name} was added by the administrators of`)).toBeVisible();
    const shared = page.getByRole("list");
    await expect(shared.getByRole("listitem")).toHaveText(["Know who you are in Open Workspace", "See your name and profile picture", "See your email address"]);
    await page.getByRole("button", { name: "Allow" }).click();

    // Back at the tool, which checked the ID token and shows what it received.
    await expect(page.getByRole("heading", { name: "Signed in as Ada Lovelace" })).toBeVisible();
    const received = page.getByLabel("What the tool received");
    await expect(received).toContainText("\"email\": \"ada@example.com\"");
    await expect(received).toContainText("\"name\": \"Ada Lovelace\"");
    await expect(received).not.toContainText("groups");

    // Allowed once, the next sign-in asks nothing.
    await page.goto(`${tool.url}/login`);
    await expect(page.getByRole("heading", { name: "Signed in as Ada Lovelace" })).toBeVisible();

    // Her account lists the tool among the apps with access, with what it was shared.
    await visit(page, "#/files");
    await page.getByRole("button", { name: /^Account: Ada Lovelace/ }).click();
    await page.getByRole("button", { name: "Apps with access to your account" }).click();
    const dialog = page.getByRole("dialog", { name: "Apps with access to your account" });
    await expect(dialog.getByText(name, { exact: true })).toBeVisible();
    await expect(dialog.getByText("Signs you in · Sees your name and picture · Sees your email address")).toBeVisible();
    await page.close();
  });

  test("a tool that asks to sign Ada out without her ID token asks her first; with it, she is signed out and sent back", async ({ browser }) => {
    const page = await ada(browser);
    await page.goto(`${tool.url}/login`);
    await expect(page.getByRole("heading", { name: "Signed in as Ada Lovelace" })).toBeVisible();

    await page.goto(`${tool.url}/logout?hint=no`);
    await expect(page.getByRole("heading", { name: "Sign out of Open Workspace?" })).toBeVisible();
    await page.getByRole("button", { name: "Stay signed in" }).click();
    await visit(page, "#/files");
    await expect(page.getByRole("button", { name: /^Account: Ada Lovelace/ })).toBeVisible();

    await page.goto(`${tool.url}/logout`);
    await expect(page.getByRole("heading", { name: "Signed out of the tool" })).toBeVisible();
    expect(page.url()).toBe(`${tool.signedOut}?state=bye`);
    await visit(page, "#/files");
    await expect(page.getByRole("link", { name: "Continue with Test directory" })).toBeVisible();
    await page.close();
  });

  test("a tool nobody registered is refused before anything is shown", async ({ page }) => {
    await page.goto(`${PAGE}/workspace-api/oauth/authorize?${new URLSearchParams({
      response_type: "code", client_id: "not-registered", redirect_uri: tool.callback, scope: "openid email", state: "s",
      code_challenge: randomBytes(32).toString("base64url"), code_challenge_method: "S256",
    })}`);
    await expect(page.getByText(/This app's request cannot be used: there is no app with this id/)).toBeVisible();
    expect(new URL(page.url()).origin).toBe(PAGE);
  });

  test("turned off, the tool signs nobody in", async ({ browser }) => {
    const hedy = await admin(browser);
    await hedy.getByRole("button", { name: `Turn off ${name}` }).click();
    await expect(hedy.getByRole("table", { name: "Apps that sign people in with Open Workspace" }).getByRole("row", { name: new RegExp(name) })).toContainText("Off");
    await hedy.close();
    const page = await ada(browser);
    await page.goto(`${tool.url}/login`);
    await expect(page.getByText(/This app's request cannot be used: your organization's administrators turned this app off/)).toBeVisible();
    await page.close();
  });
});
