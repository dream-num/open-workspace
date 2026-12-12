import { createHmac, randomBytes } from "node:crypto";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { securityKey, useSecurityKey, type Device } from "./support/authenticator";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit } from "./support/accounts";

/*
 * What an organization requires of how its members sign in, as an administrator sets it in Admin › Security ›
 * Authentication and as a member meets it at the next sign-in (BP18; ADP-010, ADP-011). Each scenario requires it of a
 * group of its own, so that the other tests on this server meet no requirement. The same scenarios through HTTP and
 * MCP on both databases are apps/api/src/sign-in-requirements.test.ts.
 *
 * The keys are played by tests/support/authenticator.ts: Chrome refuses WebAuthn at an IP address, where these tests
 * run, so its virtual authenticator cannot stand in. Every address, password and code is made by the test.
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

/** A member with an account of the workspace's own and a password, invited by Hedy, signed in in a browser of their own. */
async function member(browser: Browser, hedy: Page, name: string, device?: Device) {
  const email = `${name.split(" ")[0].toLowerCase()}.${Date.now()}@example.com`;
  const password = `${randomBytes(9).toString("base64url")} copper kettle`;
  const invited = await call<{ link: string }>(hedy, "organization.invitation.create", { email, role: "member", link: true });
  const token = /#\/join\/([\w-]+)/.exec(invited.link)![1];
  const context = await browser.newContext();
  if (device) await useSecurityKey(context, device);
  const page = await context.newPage();
  const made = await page.request.post(api("account/create"), { data: { token, name, password }, headers: { origin: PAGE } });
  expect(made.ok(), await made.text()).toBe(true);
  const id = ((await (await page.request.get(api("session"))).json()) as { principal: { user: { id: string } } }).principal.user.id;
  return { email, password, page, id, close: () => context.close() };
}
/** A group of Hedy's organization with these members. */
async function group(hedy: Page, name: string, ...members: string[]) {
  const saved = await call<{ id: string }>(hedy, "organization.group.save", { name });
  for (const member of members) await call(hedy, "organization.group.add", { id: saved.id, kind: "user", member });
  return saved.id;
}
/** Takes a group's own value of a setting away, so that the group follows the organization again. */
async function forget(hedy: Page, groupId: string, key: string) {
  const listed = await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "group", groupId });
  const version = listed.find((entry) => entry.key === key)?.own?.version;
  if (version) await call(hedy, "admin.setting.change", { key, expectedVersion: version, groupId });
}
async function authentication(hedy: Page) {
  await visit(hedy, "#/admin");
  await openAdminPage(hedy, "Security", "Sign-in & accounts", "Authentication");
  await expect(hedy.getByRole("heading", { name: "Authentication", level: 1 })).toBeVisible();
}
/** Signs in on the sign-in page with the address and the password. */
async function withPassword(page: Page, email: string, password: string) {
  await page.request.post(api("sign-out"), { headers: { origin: PAGE } });
  await visit(page, "#/files");
  await page.getByLabel("Email").fill(email);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("button", { name: "Enter your password" }).click();
  await page.getByLabel("Enter your password").fill(password);
  await page.getByRole("button", { name: "Next" }).click();
}

test("an administrator requires 2-Step Verification of a group, and its member sets it up before anything else", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const nora = await member(browser, hedy, "Nora Second");
  const finance = `Finance ${Date.now()}`;
  const groupId = await group(hedy, finance, nora.id);
  try {
    await visit(nora.page, "#/files");
    await expect(account(nora.page, "Nora Second")).toBeVisible();

    // Hedy requires it of the group in Security › Authentication; the organization asks nothing.
    await authentication(hedy);
    await expect(hedy.getByLabel("Enforcement", { exact: true })).toHaveValue("optional");
    await hedy.getByLabel("Group", { exact: true }).selectOption({ label: finance });
    await hedy.getByLabel(`2-Step Verification for ${finance}`, { exact: true }).selectOption({ label: "On" });
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();

    // Nora's session, begun before, reaches nothing until she turns it on: the step is the page's only way on.
    await visit(nora.page, "#/files");
    await expect(nora.page.getByRole("heading", { name: "Turn on 2-Step Verification" })).toBeVisible();
    await expect(nora.page.getByText(/requires 2-Step Verification/)).toBeVisible();
    expect((await nora.page.request.get(api("files"))).status()).toBe(401);
    await nora.page.getByRole("button", { name: "Use an authenticator app" }).click();
    const key = (await nora.page.getByLabel("Setup key").textContent())!.trim();
    await nora.page.getByLabel("Enter code").fill(totp(key, stepNow()));
    await nora.page.getByRole("button", { name: "Turn on" }).click();
    await expect(nora.page.getByRole("heading", { name: "Your backup codes" })).toBeVisible();
    await nora.page.getByRole("button", { name: "Continue" }).click();
    await expect(account(nora.page, "Nora Second")).toBeVisible();
    expect((await nora.page.request.get(api("files"))).status()).toBe(200);

    // From now on her password asks for the code before the workspace opens.
    await withPassword(nora.page, nora.email, nora.password);
    await expect(nora.page.getByRole("heading", { name: "2-Step Verification" })).toBeVisible();
    await nora.page.getByLabel("Enter code").fill(totp(key, stepNow() + 1));
    await nora.page.getByRole("button", { name: "Next" }).click();
    await expect(account(nora.page, "Nora Second")).toBeVisible();
  } finally {
    await forget(hedy, groupId, "identity.secondStep").catch(() => undefined);
    await nora.close();
    await closeAccounts(pages);
  }
});

test("a group that must use security keys signs in with one, and a synced passkey or a password is not enough", async ({ browser }) => {
  test.setTimeout(120_000);
  const pages = await prepareAccounts(browser);
  const [hedy] = pages;
  const key = securityKey();
  const kofi = await member(browser, hedy, "Kofi Keyed", key);
  const lena = await member(browser, hedy, "Lena Synced", securityKey({ synced: true }));
  const treasury = `Treasury ${Date.now()}`;
  const groupId = await group(hedy, treasury, kofi.id, lena.id);
  try {
    await authentication(hedy);
    await hedy.getByLabel("Group", { exact: true }).selectOption({ label: treasury });
    await hedy.getByLabel(`Security key for ${treasury}`, { exact: true }).selectOption({ label: "On" });
    await expect(hedy.getByRole("status").filter({ hasText: "Saved." })).toBeVisible();

    // Kofi adds his security key and is in.
    await visit(kofi.page, "#/files");
    await expect(kofi.page.getByRole("heading", { name: "Add a security key" })).toBeVisible();
    await expect(kofi.page.getByText("A passkey that your phone or computer syncs to your other devices does not count.")).toBeVisible();
    await kofi.page.getByRole("button", { name: "Add a security key" }).click();
    await expect(account(kofi.page, "Kofi Keyed")).toBeVisible();
    // Signed out, he signs in with the key alone.
    await kofi.page.request.post(api("sign-out"), { headers: { origin: PAGE } });
    await visit(kofi.page, "#/files");
    await kofi.page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(account(kofi.page, "Kofi Keyed")).toBeVisible();
    // His password alone is not enough: the page asks him to sign in again with the key.
    await withPassword(kofi.page, kofi.email, kofi.password);
    await expect(kofi.page.getByRole("heading", { name: "Add a security key" })).toBeVisible();
    await expect(kofi.page.getByText(/requires a security key\. Your account has one: sign in again with it\./)).toBeVisible();
    expect((await kofi.page.request.get(api("files"))).status()).toBe(401);

    // Lena's device is a passkey her phone syncs: it is added, and the workspace still asks for a security key.
    await visit(lena.page, "#/files");
    await lena.page.getByRole("button", { name: "Add a security key" }).click();
    await expect(lena.page.getByRole("heading", { name: "Add a security key" })).toBeVisible();
    await expect(account(lena.page, "Lena Synced")).toHaveCount(0);
    expect((await lena.page.request.get(api("files"))).status()).toBe(401);

    // Kofi loses his key: Hedy removes it in "Help a member", and his next sign-in asks him to add another.
    await authentication(hedy);
    await hedy.getByLabel("Member", { exact: true }).selectOption({ label: `Kofi Keyed (${kofi.email})` });
    const keys = hedy.getByRole("table", { name: "Passkeys" });
    await expect(keys.getByRole("row")).toHaveCount(1);
    await expect(keys).toContainText("Security key");
    await keys.getByRole("button", { name: "Remove" }).click();
    const removing = hedy.getByRole("dialog");
    await expect(removing).toContainText("It no longer signs in");
    await removing.getByRole("button", { name: "Remove" }).click();
    await expect(hedy.getByRole("status").filter({ hasText: "they were signed out" })).toBeVisible();
    await expect(hedy.getByText("This member has no passkey.")).toBeVisible();
    await withPassword(kofi.page, kofi.email, kofi.password);
    await expect(kofi.page.getByRole("heading", { name: "Add a security key" })).toBeVisible();
    await expect(kofi.page.getByRole("button", { name: "Add a security key" })).toBeVisible();
  } finally {
    await forget(hedy, groupId, "identity.securityKey").catch(() => undefined);
    await kofi.close();
    await lena.close();
    await closeAccounts(pages);
  }
});
