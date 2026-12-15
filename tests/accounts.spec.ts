import { expect, test, type Page } from "@playwright/test";
import { api, closeAccounts, PAGE, prepareAccounts } from "./support/accounts";

/*
 * A workspace with accounts. playwright.config.ts starts a second workspace server for these cases, set up to
 * sign people in with OpenID Connect, a stand-in provider for it to ask (tests/support/oidc-provider.mjs),
 * and the page in front of that server. The provider knows Ada and Grace, whom the workspace admits, and
 * Mallory, whose address is outside the domains it admits.
 */
const SERVER = `http://127.0.0.1:${process.env.PLAYWRIGHT_ACCOUNTS_PORT ?? 3012}`;
const account = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^Account: ${name}`) });

test.beforeAll(async ({ browser }) => {
  // The case exercises Ada's and Grace's sign-in flow in its own browser.
  await closeAccounts(await prepareAccounts(browser));
});

/** Goes to the provider from the sign-in page and says there who is signing in. */
async function signInAs(page: Page, person: string) {
  await page.getByRole("link", { name: "Continue with Test directory" }).click();
  await expect(page.getByRole("heading", { name: "Who is signing in?" })).toBeVisible();
  await page.getByRole("link", { name: person, exact: true }).click();
}

test("serves nobody who has not signed in, and no page from another site", async ({ request }) => {
  const session = await request.get(`${SERVER}/workspace-api/session`).then((response) => response.json());
  // The workspace keeps accounts of its own beside the directory (K7): those have no address to go to.
  expect(session).toEqual({ principal: null, methods: [
    { id: "account", kind: "password", name: "Open Workspace account" },
    { id: "oidc", kind: "oidc", name: "Test directory", start: "/workspace-api/sign-in/oidc" },
  ] });

  // The routes of the page, the capabilities over HTTP and MCP, and the Univer SDK's own routes all ask who is there.
  expect((await request.get(`${SERVER}/workspace-api/files`)).status()).toBe(401);
  expect((await request.post(`${SERVER}/workspace-api/files`, { data: { kind: "folder", name: "Nobody's", parentId: null } })).status()).toBe(401);
  expect((await request.post(`${SERVER}/workspace-api/mcp`, {
    headers: { Accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
  })).status()).toBe(401);
  expect((await request.get(`${SERVER}/workspace-api/capabilities`)).status()).toBe(401);
  expect((await request.post(`${SERVER}/workspace-api/capabilities/drive.file.list`, { data: {} })).status()).toBe(401);
  expect((await request.get(`${SERVER}/universer-api/exchange/task/none`)).status()).toBe(401);

  // An answer that no attempt in this browser asked for signs nobody in.
  const stray = await request.get(`${SERVER}/workspace-api/sign-in/oidc/callback?code=made-up&state=made-up`, { maxRedirects: 0 });
  expect(stray.status()).toBe(302);
  expect(stray.headers().location).toBe(`${PAGE}/?sign-in-error=failed`);
  expect((await request.get(`${SERVER}/workspace-api/sign-in/saml`, { maxRedirects: 0 })).status()).toBe(404);
  // Signing in ends on the workspace's own page, wherever the request asks to be sent.
  const start = await request.get(`${SERVER}/workspace-api/sign-in/oidc?return=${encodeURIComponent("https://elsewhere.example/")}`, { maxRedirects: 0 });
  expect(start.status()).toBe(302);
  const asked = new URL(start.headers().location);
  expect(asked.origin).toBe(`http://127.0.0.1:${process.env.PLAYWRIGHT_DIRECTORY_PORT ?? 3011}`);
  expect(asked.searchParams.get("redirect_uri")).toBe(`${PAGE}/workspace-api/sign-in/oidc/callback`);
  expect(asked.searchParams.get("code_challenge_method")).toBe("S256");
  expect(asked.searchParams.get("scope")).toBe("openid profile email");
});

test("signs people in through the directory, keeps their files apart and signs them out", async ({ page }) => {
  // Someone the workspace does not know gets the sign-in page, whichever address they asked for.
  await page.goto(`${PAGE}/#/sheet`);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  await expect(page).toHaveTitle("Sign in - Open Workspace");

  // Saying no at the provider, or being someone the workspace does not admit, comes back with the reason.
  await page.getByRole("link", { name: "Continue with Test directory" }).click();
  await page.getByRole("link", { name: "Cancel" }).click();
  await expect(page.getByRole("alert")).toHaveText("Signing in was cancelled.");
  await expect(page).toHaveURL(`${PAGE}/#/sheet`);
  await signInAs(page, "Mallory Outside");
  await expect(page.getByRole("alert")).toHaveText("That account may not use this workspace. Ask whoever runs it to let you in.");
  expect((await page.request.get(api("files"))).status()).toBe(401);

  // Ada signs in and lands on the address she asked for.
  await signInAs(page, "Ada Lovelace");
  await expect(page).toHaveURL(`${PAGE}/#/sheet`);
  await expect(page.getByRole("heading", { name: "Start a new spreadsheet" })).toBeVisible();
  await expect(account(page, "Ada Lovelace")).toHaveAccessibleName("Account: Ada Lovelace (ada@example.com)");
  const ada = (await page.request.get(api("session")).then((response) => response.json())).principal;
  expect(ada).toMatchObject({ user: { name: "Ada Lovelace", email: "ada@example.com" }, kind: "person", scopes: ["read", "write"] });
  // She does not administer the workspace: Admin is not offered to her, and the server refuses its settings.
  await page.getByLabel("Apps").click();
  await expect(page.locator(".apps-card").getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  expect((await page.request.post(api("capabilities/admin.setting.list"), { data: { scope: "organization" } })).status()).toBe(403);

  // Her browser hands the sample files it starts with to her empty workspace. She adds a folder of her own.
  await page.goto(`${PAGE}/#/files`);
  await expect(page.getByRole("gridcell", { name: "Studio projects", exact: true })).toBeVisible();
  const folder = `Ada's plans ${Date.now()}`;
  expect((await page.request.post(api("files"), { data: { kind: "folder", name: folder, parentId: null } })).status()).toBe(201);
  await page.reload();
  await expect(page.getByRole("gridcell", { name: folder, exact: true })).toBeVisible();
  // Her session is hers on the workspace's page only: cross-origin state-changing requests are refused.
  expect((await page.request.post(api("files"), { headers: { Origin: "http://elsewhere.example" }, data: { kind: "folder", name: "Planted", parentId: null } })).status()).toBe(403);
  expect((await page.request.post(api("sign-out"), { headers: { Origin: "http://elsewhere.example" } })).status()).toBe(403);
  expect((await page.request.get(api("session")).then((response) => response.json())).principal.user.name).toBe("Ada Lovelace");

  // The account menu says who she is and signs her out; the files then answer to nobody.
  await account(page, "Ada Lovelace").click();
  await expect(page.locator(".account-person")).toContainText("Ada Lovelaceada@example.com");
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  expect((await page.request.get(api("files"))).status()).toBe(401);

  // Grace has her own workspace: none of Ada's files are in it.
  await signInAs(page, "Grace Hopper");
  await expect(account(page, "Grace Hopper")).toBeVisible();
  const hers: { name: string }[] = await page.request.get(api("files")).then((response) => response.json());
  expect(hers.map((file) => file.name)).not.toContain(folder);
  await expect(page.getByRole("gridcell", { name: folder, exact: true })).toHaveCount(0);
  const grace = (await page.request.get(api("session")).then((response) => response.json())).principal;
  expect(grace.user.id).not.toBe(ada.user.id);

  // A browser brings its files with the ids it made up, and its sample files have the same ids in every
  // browser. Where Ada's file has the id already, Grace's arrives under a new one, and what points at it follows.
  expect((await page.request.post(api("testing/reset"))).status()).toBe(204);
  const now = Date.now();
  const brought = [
    { id: "sample-studio", kind: "folder", name: "Grace's studio", parentId: null, createdAt: now, modifiedAt: now },
    { id: `grace-note-${now}`, kind: "doc", name: "Grace's note", parentId: "sample-studio", createdAt: now, modifiedAt: now },
  ];
  const { ids } = await page.request.post(api("import"), { data: { files: brought } }).then((response) => response.json());
  expect(Object.keys(ids)).toEqual(["sample-studio"]);
  // What others shared with her is theirs, and stays apart from what she brought.
  const arrived: { id: string; name: string; parentId: string | null; owner: { me: boolean } }[] = await page.request.get(api("files")).then((response) => response.json());
  expect(arrived.filter((file) => file.owner.me).map(({ id, name, parentId }) => ({ id, name, parentId })).sort((left, right) => left.name.localeCompare(right.name))).toEqual([
    { id: brought[1].id, name: "Grace's note", parentId: ids["sample-studio"] },
    { id: ids["sample-studio"], name: "Grace's studio", parentId: null },
  ]);
  expect((await page.request.put(api(`import/${brought[1].id}/snapshot`), { data: { id: brought[1].id, body: { dataStream: "Hers\r\n" } } })).ok()).toBe(true);

  // A session that ends while the page is open sends the page back to signing in by itself: the live channel is closed
  // within seconds and says why (K2), as the page's next request would.
  expect((await page.request.post(api("sign-out"))).status()).toBe(204);
  await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible({ timeout: 10_000 });

  // Ada comes back to what she left, and tidies up for the next run.
  await signInAs(page, "Ada Lovelace");
  await expect(page.getByRole("gridcell", { name: folder, exact: true })).toHaveCount(0);
  await page.goto(`${PAGE}/#/files`);
  await expect(page.getByRole("gridcell", { name: folder, exact: true })).toBeVisible();
  await expect(page.getByRole("gridcell", { name: "Studio projects", exact: true })).toBeVisible();
  expect((await page.request.post(api("testing/reset"))).status()).toBe(204);
});
