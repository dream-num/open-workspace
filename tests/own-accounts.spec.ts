import { createHmac, randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, closeAccounts, PAGE, prepareAccounts, signInAs, workIn } from "./support/accounts";

/*
 * Accounts of the workspace's own (K7, decision 0059; ACC-002 to ACC-005, ACC-008), on the server with accounts that
 * playwright.config.ts starts: it keeps accounts of its own beside the test directory. Hedy administers it.
 *
 * The sign-in page's new steps: the address, the password and the second step, an invitation link that makes an
 * account once, and an administrator's recovery link. A passkey is not made here: Chrome refuses one at an IP
 * address, which is where these tests run, so the passkey's ceremonies are tested over HTTP with a software
 * authenticator (apps/api/src/own-accounts.test.ts). Every address, password and code is made by the test.
 */

/** A one-time code from the authenticator's key, as an authenticator app makes it (RFC 6238). */
function totp(key: string, step: number) {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = "";
  for (const character of key.replace(/[\s=]/g, "").toUpperCase()) bits += alphabet.indexOf(character).toString(2).padStart(5, "0");
  const secret = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => parseInt(byte, 2)));
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const digest = createHmac("sha1", secret).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}
const stepNow = () => Math.floor(Date.now() / 30_000);
const account = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^Account: ${name}`) });

const address = `olivia.${Date.now()}@example.com`;
const name = "Olivia Own";
const password = `${randomBytes(9).toString("base64url")} copper kettle`;
let invitationLink = "";

/** A browser that has never signed in here. */
async function stranger(browser: Browser) {
  const context = await browser.newContext();
  return context.newPage();
}

/** Hedy's Admin › Directory › Users. */
async function users(browser: Browser) {
  const hedy = await browser.newPage();
  await signInAs(hedy, "Hedy Lamarr");
  await workIn(hedy);
  await hedy.goto(`${PAGE}/#/admin`);
  await openAdminPage(hedy, "Directory", "Users");
  await expect(hedy.getByRole("table", { name: "Users" })).toBeVisible();
  return hedy;
}

test.describe.serial("accounts of the workspace's own", () => {
  test.beforeAll(async ({ browser }) => {
    // The first account through the directory takes over the workspace as it was; that stays Ada's.
    await closeAccounts(await prepareAccounts(browser));
  });

  test("an administrator invites by a link that makes an account once, and nobody uninvited registers (ACT-03)", async ({ browser }) => {
    const hedy = await users(browser);
    await hedy.getByRole("button", { name: "Invite new user" }).click();
    const dialog = hedy.getByRole("dialog");
    await dialog.getByLabel("Email", { exact: true }).fill(address);
    await expect(dialog.getByRole("checkbox", { name: "Create a link to share instead of sending an email" })).toBeChecked();
    await dialog.getByRole("button", { name: "Create link" }).click();
    const shown = hedy.getByRole("dialog", { name: "Share this invitation link" });
    invitationLink = await shown.getByLabel("Link").inputValue();
    expect(invitationLink).toMatch(new RegExp(`^${PAGE}/#/join/[\\w-]{43}$`));
    await shown.getByRole("button", { name: "Done" }).click();
    await expect(hedy.getByRole("table", { name: "Invitations" }).getByRole("row", { name: new RegExp(address.replaceAll(".", "\\.")) })).toBeVisible();
    await hedy.close();

    // Someone uninvited at an address of the kind links have finds no way to register.
    const outsider = await stranger(browser);
    await outsider.goto(`${PAGE}/#/join/${randomBytes(32).toString("base64url")}`);
    await expect(outsider.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
    await outsider.context().close();

    // Olivia opens her link and makes her account with a password: a common one is refused with the reason.
    const olivia = await stranger(browser);
    await olivia.goto(invitationLink);
    await expect(olivia.getByRole("heading", { name: /^Join / })).toBeVisible();
    await expect(olivia.getByText(address)).toBeVisible();
    await olivia.getByLabel("Your name").fill(name);
    await olivia.getByRole("button", { name: "Use a password instead" }).click();
    await olivia.getByLabel("Create a password").fill("password1234");
    await olivia.getByLabel("Confirm").fill("password1234");
    await olivia.getByRole("button", { name: "Create account" }).click();
    await expect(olivia.getByRole("alert")).toContainText("This password is too common");
    await olivia.getByLabel("Create a password").fill(password);
    await olivia.getByLabel("Confirm").fill(password);
    await olivia.getByRole("button", { name: "Create account" }).click();
    await expect(olivia.getByRole("heading", { name: `Welcome, ${name}` })).toBeVisible();
    await expect(olivia).toHaveURL(/#\/welcome\//);
    await olivia.reload();
    await expect(olivia.getByRole("heading", { name: `Welcome, ${name}` })).toBeVisible();
    await olivia.getByRole("button", { name: "Enter workspace" }).click();
    await expect(account(olivia, name)).toBeVisible();
    await olivia.context().close();

    // The second opening of the link is refused.
    const again = await stranger(browser);
    await again.goto(invitationLink);
    await expect(again.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
    await again.context().close();
  });

  test("the sign-in page asks for the address, the password and then the code; a wrong password and an unknown address read alike (ACT-02, ACC-008)", async ({ browser }) => {
    const olivia = await stranger(browser);
    await olivia.goto(`${PAGE}/#/files`);
    await expect(olivia.getByRole("heading", { name: "Sign in" })).toBeVisible();
    // The company's directory stays offered beside.
    await expect(olivia.getByRole("link", { name: "Continue with Test directory" })).toBeVisible();

    /** Signs in with the address and a password, as far as the page lets it. */
    const signIn = async (email: string, secret: string) => {
      // The page keeps the address it was given until it is opened again.
      await olivia.goto(`${PAGE}/#/files`);
      await olivia.reload();
      await olivia.getByLabel("Email").fill(email);
      await olivia.getByRole("button", { name: "Next" }).click();
      await expect(olivia.getByRole("heading", { name: "Welcome" })).toBeVisible();
      await expect(olivia.getByText(email)).toBeVisible();
      // A passkey is offered first, and the password is the other way.
      await expect(olivia.getByRole("button", { name: "Use your passkey" })).toBeVisible();
      await olivia.getByRole("button", { name: "Enter your password" }).click();
      await olivia.getByLabel("Enter your password").fill(secret);
      await olivia.getByRole("button", { name: "Next" }).click();
    };
    await signIn(address, `${password} nope`);
    const wrong = await olivia.getByRole("alert").textContent();
    expect(wrong).toContain("Wrong password");
    await signIn(`nobody.${Date.now()}@example.com`, password);
    await expect(olivia.getByRole("alert")).toHaveText(wrong!);

    // She signs in and turns the second step on in Signing in and security.
    await signIn(address, password);
    await expect(account(olivia, name)).toBeVisible();
    await account(olivia, name).click();
    await olivia.getByRole("link", { name: "Signing in and security", exact: true }).click();
    await expect(olivia.getByRole("heading", { name: "Signing in and security", level: 1 })).toBeVisible();
    await expect(olivia.getByRole("region", { name: "Password" })).toContainText("Last changed");
    await olivia.getByRole("button", { name: "Set up" }).click();
    const key = (await olivia.getByLabel("Setup key").textContent())!.trim();
    await olivia.getByLabel("Enter code").fill(totp(key, stepNow()));
    await olivia.getByRole("button", { name: "Turn on" }).click();
    await expect(olivia.getByLabel("Backup codes")).toBeVisible();

    // Signing in again asks for the code after the password.
    await olivia.request.post(api("sign-out"), { headers: { Origin: PAGE } });
    await signIn(address, password);
    await expect(olivia.getByRole("heading", { name: "2-Step Verification" })).toBeVisible();
    await olivia.getByLabel("Enter code").fill(totp(key, stepNow() + 1));
    await olivia.getByRole("button", { name: "Next" }).click();
    await expect(account(olivia, name)).toBeVisible();
    await olivia.context().close();
  });

  test("an administrator's recovery link signs the member in once, to choose a new password (ACT-04)", async ({ browser }) => {
    const hedy = await users(browser);
    const row = hedy.getByRole("table", { name: "Users" }).getByRole("row", { name: new RegExp(name) });
    await row.getByRole("button", { name: /More actions for/ }).click();
    await hedy.getByRole("menuitem", { name: "Recovery link" }).click();
    const shown = hedy.getByRole("dialog", { name: `Recovery link for ${name}` });
    const link = await shown.getByLabel("Link").inputValue();
    expect(link).toMatch(new RegExp(`^${PAGE}/#/recover/[\\w-]{43}$`));
    await shown.getByRole("button", { name: "Done" }).click();
    await hedy.close();

    const olivia = await stranger(browser);
    await olivia.goto(link);
    await expect(olivia.getByRole("heading", { name: "Get back into your account" })).toBeVisible();
    await olivia.getByRole("button", { name: "Continue" }).click();
    await expect(olivia.getByRole("heading", { name: "Signing in and security", level: 1 })).toBeVisible();
    // The link stands in for the password she lost.
    await olivia.getByRole("button", { name: "Change password" }).click();
    await expect(olivia.getByLabel("Current password")).toHaveCount(0);
    await olivia.getByLabel("New password").fill(`${password} renewed`);
    await olivia.getByRole("button", { name: "Save" }).click();
    await expect(olivia.getByRole("status")).toContainText("Password changed");
    await olivia.context().close();

    const again = await stranger(browser);
    await again.goto(link);
    await expect(again.getByRole("heading", { name: "This link doesn't work" })).toBeVisible();
    await again.context().close();
  });
});
