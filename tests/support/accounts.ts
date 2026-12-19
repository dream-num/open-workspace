import { expect, type Browser, type Page } from "@playwright/test";
import { clearAttention } from "./workspace";

/*
 * The second workspace server playwright.config.ts starts: one with accounts, where people sign in from the test
 * directory and work in the deployment's first organization. The cases that are about several people use it.
 */

export const organizationDetails = JSON.stringify([{ type: "open_workspace_grant", actions: ["read"], resource: { kind: "organization.organization", id: "default" } }]);
export const PAGE = `http://127.0.0.1:${process.env.PLAYWRIGHT_ACCOUNTS_PREVIEW_PORT ?? 4383}`;
export const api = (path: string) => `${PAGE}/workspace-api/${path}`;

export async function setAccountLanguage(page: Page, value: string) {
  const { preferences } = await call<{ preferences: { uiLocale: { version: number } } }>(page, "localization.preferences.get");
  await call(page, "localization.preferences.update", { changes: { uiLocale: { value, expectedVersion: preferences.uiLocale.version } } });
}

export async function signInAs(page: Page, person: string) {
  await page.request.post(api("sign-out"));
  await visit(page, `#/files`);
  await page.getByRole("link", { name: "Continue with Test directory" }).click();
  await expect(page.getByRole("heading", { name: "Who is signing in?" })).toBeVisible();
  await page.getByRole("link", { name: person, exact: true }).click();
  await page.waitForURL((url) => url.origin === PAGE);
  if (await restoreEnglish(page)) await page.reload();
  await expect(page.getByRole("button", { name: new RegExp(`^Account: ${person}`) })).toBeVisible();
}

/**
 * Clears another language the person chose in the organization they work in, and says whether there was one. The
 * cases find things by their English names, and one stopped by its time limit cannot put the language back itself:
 * without this, every later case that signs the same person in here fails with it.
 */
async function restoreEnglish(page: Page): Promise<boolean> {
  const response = await page.request.post(api("capabilities/localization.preferences.get"), { data: {} });
  // Someone without an organization has no preferences to read.
  if (!response.ok()) return false;
  const { uiLocale } = (await response.json() as { preferences: { uiLocale: { own?: string; version: number } } }).preferences;
  if (!uiLocale.own || uiLocale.own.startsWith("en")) return false;
  await call(page, "localization.preferences.reset", { expectedVersions: { uiLocale: uiLocale.version } });
  return true;
}

export async function call<T>(page: Page, id: string, input: object = {}): Promise<T> {
  const response = await page.request.post(api(`capabilities/${id}`), { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

/** Opens a page of the workspace afresh, so that it reads the files as they are now. */
export async function visit(page: Page, route: string) {
  await page.goto("about:blank");
  await page.goto(`${PAGE}/${route}`);
}

/** The name of the organization the page's session works in now, as the page names it. */
export async function organizationName(page: Page): Promise<string> {
  return (await (await page.request.get(api("session"))).json() as { principal: { workspace: { name: string } } }).principal.workspace.name;
}

/** The signed-in account's ID, including when another member has the same display name. */
export async function sessionUserId(page: Page): Promise<string> {
  const response = await page.request.get(api("session"));
  expect(response.ok()).toBe(true);
  const session = await response.json() as { principal: { user: { id: string } } };
  return session.principal.user.id;
}

/** Selects an organization, defaulting to the deployment's first. */
export async function workIn(page: Page, workspace = "default") {
  expect((await page.request.put(api("session/workspace"), { data: { workspace } })).ok()).toBe(true);
}

/** Give two signed-in people an organization with its own directory, settings and incidents. */
export async function workTogetherInNewOrganization(admin: Page, member: Page, name: string) {
  const { id } = await call<{ id: string }>(admin, "organization.organization.create", { name });
  await workIn(admin, id);
  const { principal } = await (await member.request.get(api("session"))).json();
  const invite = await call<{ id: string }>(admin, "organization.invitation.create", { email: principal.user.email, role: "member" });
  expect((await member.request.post(api(`invitations/${invite.id}`))).ok()).toBe(true);
  await workIn(member, id);
  return id;
}

/** Restores open admission, then signs each fixture member in to the first organization. */
export async function prepareAccounts(browser: Browser, ...people: string[]): Promise<[Page, ...Page[]]> {
  const adaName = "Ada Lovelace";
  const ada = await browser.newPage();
  const hedy = await browser.newPage();
  const pages: [Page, ...Page[]] = [hedy];
  try {
    // The first account inherits the local user's ID. Reserve it for Ada so Hedy can create organizations.
    await signInAs(ada, adaName);
    await openTheOrganization(hedy);
    await clearAttention(hedy.request, PAGE);
    for (const person of people) {
      const page = person === adaName ? ada : await browser.newPage();
      pages.push(page);
      if (page !== ada) await signInAs(page, person);
      await workIn(page);
      await restoreEnglish(page);
      await clearAttention(page.request, PAGE);
    }
    return pages;
  } catch (error) {
    await closeAccounts(pages);
    throw error;
  } finally {
    if (!pages.includes(ada)) await ada.close();
  }
}

export async function closeAccounts(pages: Page[]) {
  await Promise.all(pages.map((page) => page.close()));
}

async function openTheOrganization(hedy: Page) {
  await signInAs(hedy, "Hedy Lamarr");
  await workIn(hedy);
  await restoreEnglish(hedy);
  // The directory verifies addresses, but the test deployment has no verified organization domain.
  await call(hedy, "organization.organization.update", { joinPolicy: "anyone" });
}

export async function make(page: Page, kind: string, name: string, parentId: string | null = null) {
  const response = await page.request.post(api("files"), { data: { kind, name, parentId } });
  expect(response.status(), await response.text()).toBe(201);
  return (await response.json() as { id: string }).id;
}

/** Trashes and deletes files for good, so that the next run, and the other tests on this server, find the workspace as it was. */
export async function remove(page: Page, ...ids: string[]) {
  for (const id of ids) {
    expect((await page.request.patch(api(`files/${id}`), { data: { trashedAt: Date.now() } })).ok()).toBe(true);
    expect((await page.request.delete(api(`files/${id}`))).ok()).toBe(true);
  }
}
