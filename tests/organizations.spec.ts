import { expect, test, type Page } from "@playwright/test";

/*
 * Organizations in a workspace with accounts (decision 0020), on the second workspace server playwright.config.ts
 * starts. Hedy administers the deployment, so she owns its first organization and makes others; Ada owns the one
 * Hedy makes for her and runs it from Admin; Katherine belongs to no organization until one invites her. Someone
 * invited before they sign in joins as they sign in; an invitation that arrives while they are signed in waits for
 * their answer, in the account menu or, for someone in no organization yet, on the page they see.
 */
const PAGE = "http://127.0.0.1:4383";
const api = (path: string) => `${PAGE}/workspace-api/${path}`;
const account = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^Account: ${name}`) });

async function signInAs(page: Page, person: string) {
  // Whoever was signed in in this browser is not any more, and the page starts again.
  await page.request.post(api("sign-out"));
  await page.goto("about:blank");
  await page.goto(`${PAGE}/#/files`);
  await page.getByRole("link", { name: "Continue with Test directory" }).click();
  await expect(page.getByRole("heading", { name: "Who is signing in?" })).toBeVisible();
  await page.getByRole("link", { name: person, exact: true }).click();
}

async function call<T>(page: Page, id: string, input: object = {}): Promise<T> {
  const response = await page.request.post(api(`capabilities/${id}`), { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

const session = (page: Page) => page.request.get(api("session")).then((response) => response.json());

/** Works in another of one's organizations, as the account menu's switcher does. */
async function workIn(page: Page, workspace: string) {
  expect((await page.request.put(api("session/workspace"), { data: { workspace } })).ok()).toBe(true);
}

interface Summary { id: string; name: string; role: string }

test("a deployment's administrator makes an organization, and its owner runs it from Admin", async ({ browser }) => {
  test.setTimeout(180_000);
  const name = `Analytical Engines ${Date.now()}`;
  // Each person has a browser of their own.
  const [hedyPage, adaPage, katherinePage] = await Promise.all([0, 1, 2].map(async () => (await browser.newContext()).newPage()));

  // Hedy signs in: she administers the deployment, and owns its first organization.
  await signInAs(hedyPage, "Hedy Lamarr");
  await expect(account(hedyPage, "Hedy Lamarr")).toBeVisible();
  const hedy = await session(hedyPage);
  expect(hedy.principal.scopes).toContain("admin");
  expect(hedy.workspaces).toContainEqual({ id: "default", name: "My organization", role: "owner" });

  try {
    // Katherine is to come in by invitation only: for this test the first organization takes in nobody else, and
    // she is in none of the organizations an earlier run made, nor invited to one.
    for (const each of (hedy.workspaces as Summary[])) {
      await workIn(hedyPage, each.id);
      const members = await call<{ userId: string; email?: string }[]>(hedyPage, "organization.member.list");
      const her = members.find((member) => member.email === "katherine@example.com");
      if (her) await call(hedyPage, "organization.member.remove", { userId: her.userId });
      for (const invitation of await call<{ id: string; email: string }[]>(hedyPage, "organization.invitation.list")) {
        if (invitation.email === "katherine@example.com") await call(hedyPage, "organization.invitation.revoke", { id: invitation.id });
      }
    }
    await workIn(hedyPage, "default");
    await call(hedyPage, "organization.organization.update", { joinPolicy: "invitation" });

    // Katherine signs in and belongs to no organization: she is told so, and nothing of the workspace answers her.
    await signInAs(katherinePage, "Katherine Johnson");
    await expect(katherinePage.getByRole("heading", { name: "You're not in an organization yet" })).toBeVisible();
    await expect(katherinePage).toHaveTitle("You're not in an organization yet - Open Workspace");
    await expect(katherinePage.getByText("katherine@example.com")).toBeVisible();
    expect((await katherinePage.request.get(api("files"))).status()).toBe(403);

    // Ada works in the first organization.
    await signInAs(adaPage, "Ada Lovelace");
    await expect(account(adaPage, "Ada Lovelace")).toBeVisible();

    // In Admin, under Account › Organizations, Hedy makes one and invites Ada to own it.
    await hedyPage.goto(`${PAGE}/#/admin`);
    await hedyPage.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Organizations", exact: true }).click();
    await expect(hedyPage.getByRole("heading", { name: "Organizations", exact: true })).toBeVisible();
    await hedyPage.getByRole("button", { name: "Create organization" }).click();
    const dialog = hedyPage.getByRole("dialog");
    await dialog.getByLabel("Name").fill(name);
    await dialog.getByLabel("Invite an owner (optional)").fill("ada@example.com");
    await dialog.getByRole("button", { name: "Create" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(hedyPage.getByRole("table", { name: "Organizations" }).getByRole("row", { name: new RegExp(name) })).toBeVisible();
    const made = (await call<Summary[]>(hedyPage, "organization.organization.list")).find((each) => each.name === name)!;

    // Ada's account menu names her organization and has Hedy's invitation. She joins, and works there.
    await adaPage.reload();
    await account(adaPage, "Ada Lovelace").click();
    await expect(adaPage.locator(".account-organization")).toHaveText("My organization");
    const invitation = adaPage.getByRole("group", { name: `Invitation to ${name}` });
    await expect(invitation).toContainText(`Hedy Lamarr invited you to join ${name}.`);
    await invitation.getByRole("button", { name: "Join" }).click();
    await expect.poll(async () => (await session(adaPage)).principal.workspace).toEqual({ id: made.id, name, role: "owner" });
    await expect(account(adaPage, "Ada Lovelace")).toBeVisible();
    expect((await session(adaPage)).principal.scopes).not.toContain("admin");

    // She owns it, so Admin is in her launcher; the deployment's organizations are not in her console.
    await adaPage.getByLabel("Apps").click();
    await adaPage.locator(".apps-card").getByRole("link", { name: "Admin", exact: true }).click();
    const navigation = adaPage.getByRole("navigation", { name: "Admin" });
    await expect(navigation.getByRole("link", { name: "Users", exact: true })).toBeVisible();
    await expect(navigation.getByRole("link", { name: "Organizations", exact: true })).toHaveCount(0);
    expect((await adaPage.request.post(api("capabilities/organization.organization.create"), { data: { name: "Not hers" } })).status()).toBe(403);

    // Directory › Users: Hedy and Ada own it. Ada invites Katherine as a member.
    await navigation.getByRole("link", { name: "Users", exact: true }).click();
    const users = adaPage.getByRole("table", { name: "Users" });
    await expect(users.getByRole("row", { name: /Hedy Lamarr/ })).toContainText("hedy@example.com");
    await expect(users.getByRole("combobox", { name: "Role of Hedy Lamarr" })).toHaveValue("owner");
    await adaPage.getByRole("button", { name: "Invite new user" }).click();
    await adaPage.getByRole("dialog").getByLabel("Email").fill("katherine@example.com");
    await adaPage.getByRole("dialog").getByRole("button", { name: "Send invitation" }).click();
    await expect(adaPage.getByRole("table", { name: "Invitations" }).getByRole("row", { name: /katherine@example\.com/ })).toContainText("Member");

    // Directory › Groups: a group with Hedy in it.
    await navigation.getByRole("link", { name: "Groups", exact: true }).click();
    await adaPage.getByRole("button", { name: "Create group" }).click();
    await adaPage.getByRole("dialog").getByLabel("Name", { exact: true }).fill("Navigators");
    await adaPage.getByRole("dialog").getByRole("button", { name: "Create" }).click();
    await expect(adaPage.getByRole("heading", { name: "Navigators" })).toBeVisible();
    await expect(adaPage.getByText("This group has no members yet.")).toBeVisible();
    await adaPage.getByLabel("Who to add").selectOption({ label: "Hedy Lamarr (hedy@example.com)" });
    await adaPage.getByRole("button", { name: "Add to group" }).click();
    await expect(adaPage.getByRole("table", { name: "Members" }).getByRole("row", { name: /Hedy Lamarr/ })).toBeVisible();

    // Account › Account settings: the organization's name, and who joins; everyone who signs in is not hers to choose.
    await navigation.getByRole("link", { name: "Account settings", exact: true }).click();
    await expect(adaPage.getByLabel("Organization name")).toHaveValue(name);
    await expect(adaPage.getByRole("radio", { name: /^Only invited people/ })).toBeChecked();
    await expect(adaPage.getByRole("radio", { name: /^Everyone who can sign in/ })).toBeDisabled();
    await adaPage.getByRole("radio", { name: /^People at your verified domains/ }).check();
    await adaPage.getByRole("button", { name: "Save" }).click();
    await expect(adaPage.getByText("Saved", { exact: true })).toBeVisible();
    expect((await call<{ joinPolicy: string }>(adaPage, "organization.organization.get")).joinPolicy).toBe("domain");

    // Account › Domains: a domain waits for its DNS record.
    await navigation.getByRole("link", { name: "Domains", exact: true }).click();
    await adaPage.getByRole("button", { name: "Add a domain" }).click();
    await adaPage.getByRole("dialog").getByLabel("Domain").fill(`engines-${Date.now()}.test`);
    await adaPage.getByRole("dialog").getByRole("button", { name: "Add a domain" }).click();
    const domains = adaPage.getByRole("table", { name: "Domains" });
    await expect(domains).toContainText("Not verified");
    await expect(domains).toContainText("open-workspace-verification=");
    await domains.getByRole("button", { name: "Verify" }).click();
    await expect(adaPage.getByRole("alert")).toContainText("was not found");

    // Files are made and saved in the new organization as anywhere (AT-01).
    const doc = await adaPage.request.post(api("files"), { data: { kind: "doc", name: "Engine notes", parentId: null } }).then((response) => response.json());
    expect((await adaPage.request.put(api(`files/${doc.id}/content`), { data: { content: { body: "Notes" }, preview: "Notes" } })).ok()).toBe(true);
    expect(await adaPage.request.get(api(`files/${doc.id}/content`)).then((response) => response.json())).toEqual({ body: "Notes" });

    // Katherine's page shows the invitation once it is there. She joins, as a member who administers nothing.
    await katherinePage.reload();
    const hers = katherinePage.getByRole("group", { name: `Invitation to ${name}` });
    await expect(hers).toContainText(`Ada Lovelace invited you to join ${name}.`);
    await hers.getByRole("button", { name: "Join" }).click();
    await expect(account(katherinePage, "Katherine Johnson")).toBeVisible();
    expect((await katherinePage.request.get(api("files"))).status()).toBe(200);
    expect((await session(katherinePage)).principal.workspace).toEqual({ id: made.id, name, role: "member" });
    await katherinePage.getByLabel("Apps").click();
    await expect(katherinePage.locator(".apps-card").getByRole("link", { name: "Drive", exact: true })).toBeVisible();
    await expect(katherinePage.locator(".apps-card").getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
    expect((await katherinePage.request.post(api("capabilities/organization.invitation.create"), { data: { email: "someone@example.com" } })).status()).toBe(403);

    // Suspended in one organization, Katherine keeps the other (AT-04). Hedy invites her to the first one too;
    // the invitation waits for her answer, since she is signed in.
    await call(hedyPage, "organization.invitation.create", { email: "katherine@example.com" });
    const waiting = (await session(katherinePage)).invitations as { id: string; workspace: string }[];
    const toFirst = waiting.find((entry) => entry.workspace === "default")!;
    expect((await katherinePage.request.post(api(`invitations/${toFirst.id}`))).ok()).toBe(true);
    await workIn(katherinePage, made.id);
    await adaPage.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Users", exact: true }).click();
    const row = adaPage.getByRole("table", { name: "Users" }).getByRole("row", { name: /Katherine Johnson/ });
    await row.getByRole("button", { name: "Suspend" }).click();
    await expect(row).toContainText("Suspended");
    const after = await session(katherinePage);
    expect(after.principal.workspace).toEqual({ id: "default", name: "My organization", role: "member" });
    expect((after.workspaces as Summary[]).map((each) => each.id)).not.toContain(made.id);
    expect((await katherinePage.request.put(api("session/workspace"), { data: { workspace: made.id } })).status()).toBe(403);
    expect((await katherinePage.request.get(api("files"))).status()).toBe(200);
    await row.getByRole("button", { name: "Reactivate" }).click();
    await expect(row).toContainText("Active");

    // Ada's other organization is a click away in the account menu. Nothing of the new one is reachable from
    // there, by its id either (AT-23).
    await account(adaPage, "Ada Lovelace").click();
    await adaPage.getByRole("group", { name: "Organizations" }).getByRole("button", { name: "My organization" }).click();
    await expect.poll(async () => (await session(adaPage)).principal.workspace.id).toBe("default");
    const there: { id: string }[] = await adaPage.request.get(api("files")).then((response) => response.json());
    expect(there.map((file) => file.id)).not.toContain(doc.id);
    expect((await adaPage.request.get(api(`files/${doc.id}/content`))).status()).toBe(404);
    // Saving into it is refused as saving into a file that does not exist is, so the answer tells nothing.
    const planted = { data: { content: { body: "Planted" }, preview: "Planted" } };
    const foreign = await adaPage.request.put(api(`files/${doc.id}/content`), planted);
    const madeUp = await adaPage.request.put(api(`files/no-such-file-${Date.now()}/content`), planted);
    expect(foreign.ok()).toBe(false);
    expect([foreign.status(), await foreign.json()]).toEqual([madeUp.status(), await madeUp.json()]);
    await workIn(adaPage, made.id);
    expect(await adaPage.request.get(api(`files/${doc.id}/content`)).then((response) => response.json())).toEqual({ body: "Notes" });
  } finally {
    // The first organization lets everyone in again, as the other tests expect.
    await workIn(hedyPage, "default");
    await call(hedyPage, "organization.organization.update", { joinPolicy: "anyone" });
    await Promise.all([hedyPage, adaPage, katherinePage].map((page) => page.context().close()));
  }
});
