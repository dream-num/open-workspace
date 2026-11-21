import { expect, type Page } from "@playwright/test";

/*
 * The second workspace server playwright.config.ts starts: one with accounts, where people sign in from the test
 * directory and work in the deployment's first organization. The cases that are about several people use it.
 */

export const PAGE = "http://127.0.0.1:4383";
export const api = (path: string) => `${PAGE}/workspace-api/${path}`;

export async function signInAs(page: Page, person: string) {
  await page.request.post(api("sign-out"));
  await page.goto("about:blank");
  await visit(page, `#/files`);
  await page.getByRole("link", { name: "Continue with Test directory" }).click();
  await expect(page.getByRole("heading", { name: "Who is signing in?" })).toBeVisible();
  await page.getByRole("link", { name: person, exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Account: ${person}`) })).toBeVisible();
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

/** Works in the deployment's first organization, whichever an earlier test left the person in. */
export async function workIn(page: Page) {
  expect((await page.request.put(api("session/workspace"), { data: { workspace: "default" } })).ok()).toBe(true);
}

/** Lets everyone with an address of the deployment's domain join its first organization, as Hedy, its administrator. */
export async function openTheOrganization(hedy: Page) {
  await signInAs(hedy, "Hedy Lamarr");
  await workIn(hedy);
  await call(hedy, "organization.organization.update", { joinPolicy: "domain" });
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
