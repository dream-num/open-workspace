import { createHash, randomBytes } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { organizationDetails, api, call, closeAccounts, make, PAGE, prepareAccounts, remove, visit, workIn } from "./support/accounts";

/*
 * Service accounts and consent (K6, decision 0056; AGF-030, AGF-031), on the server with accounts, as a person sees
 * them: the consent page that names the account and the organization and lets Hedy, who is in two organizations,
 * choose (AGT-24), and Admin › Security › App access control, where she creates the service account "Invoices
 * import", sees its secret once, rotates and revokes it (AGT-25). What programs see of both is tested with the server
 * (apps/api/src/service-accounts.test.ts).
 *
 * The secrets on these pages are made by the server the tests start and end with its data.
 */

const CALLBACK = "http://127.0.0.1:53998/callback";
const form = (values: Record<string, string>) => ({ headers: { "Content-Type": "application/x-www-form-urlencoded" }, data: new URLSearchParams(values).toString() });
const basic = (id: string, secret: string) => `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;

let accounts: Page[];
test.beforeAll(async ({ browser }) => { accounts = await prepareAccounts(browser, "Grace Hopper"); });
test.afterAll(async () => { await closeAccounts(accounts ?? []); });

test("the consent page names Hedy's account and the organization, lets her choose, and each grant is listed under its organization (AGT-24)", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy] = accounts;
  // Hedy administers the deployment: she makes a second organization, which she then owns, and so is in two.
  const first = await call<{ id: string; name: string }>(hedy, "organization.organization.get");
  const second = await call<{ id: string; name: string }>(hedy, "organization.organization.create", { name: `Second ${stamp}` });
  const mine = await make(hedy, "folder", `In the first ${stamp}`);
  try {
    const registered = await hedy.request.post(api("oauth/register"), { data: { client_name: `Assistant ${stamp}`, redirect_uris: [CALLBACK] } });
    const { client_id: client, client_name: name } = await registered.json() as { client_id: string; client_name: string };
    await hedy.route(`${CALLBACK}**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "You can close this tab." }));

    /** The assistant sends Hedy's browser to the workspace; what she chooses and allows there comes back as tokens. */
    async function connect(choose?: string, extra: Record<string, string> = {}) {
      const verifier = randomBytes(32).toString("base64url");
      const query = new URLSearchParams({
        // Listing files through the page's route is decided as drive.file.list is: the assistant asks for that too.
        authorization_details: JSON.stringify([...JSON.parse(organizationDetails), { type: "open_workspace_grant", actions: ["reach"], resource: { kind: "drive.file" } }]), response_type: "code", client_id: client, redirect_uri: CALLBACK, scope: "read write", state: "s",
        code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", ...extra,
      });
      await hedy.goto("about:blank");
      await hedy.goto(`${PAGE}/workspace-api/oauth/authorize?${query}`);
      await expect(hedy.getByRole("heading", { name: `${name} wants to access your Open Workspace account` })).toBeVisible();
      // The page names the account that is signed in, and offers to use another.
      await expect(hedy.getByLabel("Signed in as hedy@example.com")).toBeVisible();
      await expect(hedy.getByRole("button", { name: "Use another account" })).toBeVisible();
      // It names the organization the grant is for: the one she works in, until she chooses another of hers.
      const organization = hedy.getByRole("combobox", { name: "Organization" });
      await expect(organization).toHaveValue(first.id);
      await expect(hedy.getByText(`In ${first.name}`, { exact: true })).toBeVisible();
      if (choose) {
        await organization.selectOption({ label: second.name });
        await expect(hedy.getByText(`In ${second.name}`, { exact: true })).toBeVisible();
        await expect(hedy.getByText(`${name} will work in ${second.name} only.`, { exact: false })).toBeVisible();
      }
      return { verifier };
    }
    async function allow(verifier: string) {
      await hedy.getByRole("checkbox", { name: "Select all" }).check();
      await hedy.getByRole("button", { name: /^Allow / }).click();
      await hedy.waitForURL(`${CALLBACK}**`);
      const code = new URL(hedy.url()).searchParams.get("code")!;
      return await (await hedy.request.post(api("oauth/token"), form({ grant_type: "authorization_code", client_id: client, code, redirect_uri: CALLBACK, code_verifier: verifier }))).json() as {
        access_token: string; organization_id: string; organization_name: string;
      };
    }
    const as = async (token: string) => (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } })).request;

    // Nothing in the app's address answers for her: with approve, an account and an organization in it, the page
    // still asks, for the organization she works in, and nothing was granted.
    await connect(undefined, { approve: "true", account: "someone-else", workspace: second.id, prompt: "none" });
    expect(hedy.url()).not.toContain("approve");
    expect(hedy.url()).not.toContain("someone-else");
    expect((await call<{ name: string }[]>(hedy, "identity.app.list")).some((entry) => entry.name === name)).toBe(false);

    // She allows it in the first organization: the connection says which, and it sees the first organization's files.
    const inFirst = await allow((await connect()).verifier);
    expect([inFirst.organization_id, inFirst.organization_name]).toEqual([first.id, first.name]);
    const firstApp = await as(inFirst.access_token);
    const seen = await (await firstApp.get(api("files"))).json() as { id: string }[];
    expect(seen.some((file) => file.id === mine)).toBe(true);

    // She connects it again and chooses the second organization: a grant of its own, which reaches nothing of the first.
    const inSecond = await allow((await connect(second.name)).verifier);
    expect([inSecond.organization_id, inSecond.organization_name]).toEqual([second.id, second.name]);
    const secondApp = await as(inSecond.access_token);
    expect((await (await secondApp.get(api("files"))).json() as { id: string }[]).some((file) => file.id === mine)).toBe(false);
    expect((await secondApp.post(api("capabilities/drive.access.explain"), { data: { id: mine } })).status()).toBe(404);

    // My agents lists the app once for each organization, under its name; disconnecting one leaves the other.
    await visit(hedy, "#/agents");
    const entries = hedy.getByRole("region", { name, exact: true });
    await expect(entries).toHaveCount(2);
    await expect(entries.filter({ hasText: `In ${first.name}` })).toHaveCount(1);
    await expect(entries.filter({ hasText: `In ${second.name}` })).toHaveCount(1);
    await hedy.getByRole("button", { name: `Disconnect ${name} in ${second.name}`, exact: true }).click();
    await expect(entries).toHaveCount(1);
    await expect(entries).toContainText(`In ${first.name}`);
    expect((await secondApp.get(api("files"))).status()).toBe(401);
    expect((await firstApp.get(api("files"))).status()).toBe(200);
    await hedy.getByRole("button", { name: `Disconnect ${name} in ${first.name}`, exact: true }).click();
    await expect(entries).toHaveCount(0);
    expect((await firstApp.get(api("files"))).status()).toBe(401);
  } finally {
    await workIn(hedy);
    await remove(hedy, mine);
  }
});

test("Hedy creates the service account Invoices import in Admin, sees its secret once, rotates it and revokes it (AGT-25)", async ({ browser }) => {
  test.setTimeout(120_000);
  const stamp = Date.now();
  const [hedy] = accounts;
  const name = `Invoices import ${stamp}`;
  const folder = await make(hedy, "folder", `Invoices ${stamp}`);
  const elsewhere = await make(hedy, "folder", `Not for it ${stamp}`);
  /** A program signs in with the account's credential, as RFC 6749 has it, and answers with the status and the token. */
  const signIn = async (id: string, secret: string) => {
    const program = (await browser.newContext()).request;
    const response = await program.post(api("oauth/token"), { headers: { Authorization: basic(id, secret), "Content-Type": "application/x-www-form-urlencoded" }, data: "grant_type=client_credentials" });
    return { status: response.status(), token: response.ok() ? (await response.json() as { access_token: string }).access_token : "" };
  };
  const as = async (token: string) => (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${token}` } })).request;
  let id = "";
  try {
    // Security › App access control shows the apps people use and the service accounts apart.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Security", "Access policies", "App access control");
    await expect(hedy.getByRole("heading", { name: "App access control", level: 1 })).toBeVisible();
    await expect(hedy.getByRole("heading", { name: "Apps people use", level: 2 })).toBeVisible();
    const section = hedy.getByRole("region", { name: "Service accounts" });
    await expect(section.getByRole("heading", { name: "Service accounts", level: 2 })).toBeVisible();
    await expect(section.getByRole("button", { name: "Create service account" })).toBeEnabled();
    await test.info().attach("service-accounts-enabled.png", { body: await section.screenshot(), contentType: "image/png" });

    // She creates it, with what it is for and who answers for it.
    await section.getByRole("button", { name: "Create service account" }).click();
    const creating = hedy.getByRole("dialog", { name: "Create service account" });
    await expect(creating.getByRole("button", { name: "Create service account" })).toBeDisabled();
    await creating.getByLabel("Name").fill(name);
    await creating.getByLabel("What it is for").fill("Brings the invoices of the accounting system in every night");
    await creating.getByLabel("Answers for it").selectOption({ label: "Hedy Lamarr" });
    await expect(creating.getByRole("checkbox", { name: /^Read/ })).toBeChecked();
    await expect(creating.getByRole("checkbox", { name: /^Write/ })).toBeChecked();
    await expect(creating.getByRole("checkbox", { name: /^Administer/ })).not.toBeChecked();
    await creating.getByRole("button", { name: "Create service account" }).click();

    // The secret is on the screen this once, with the id to sign in with and where.
    const issued = hedy.getByRole("dialog", { name: `Credential of ${name}` });
    await expect(issued.getByRole("alert")).toContainText("It is shown only this once");
    const secret = (await issued.getByText(/^ows_[\w-]{43}$/).textContent())!;
    await expect(issued.getByText(`${PAGE}/workspace-api/oauth/token`, { exact: true })).toBeVisible();
    id = (await call<{ accounts: { id: string; name: string }[] }>(hedy, "identity.serviceaccount.list")).accounts.find((entry) => entry.name === name)!.id;
    await expect(issued.getByText(id, { exact: true })).toBeVisible();
    await issued.getByRole("button", { name: "Done" }).click();
    await expect(issued).toHaveCount(0);

    // It is listed among the service accounts and not among the apps people use; the secret is nowhere on the page.
    const row = section.getByRole("table", { name: "Service accounts" }).getByRole("row", { name: new RegExp(name) });
    await expect(row).toContainText("Hedy Lamarr");
    await expect(row).toContainText("Read · Write");
    await expect(row).toContainText("Never");
    await expect(row).toContainText("Active");
    await expect(hedy.getByText(secret)).toHaveCount(0);
    await expect(hedy.getByRole("table", { name: "App access control" }).getByRole("row", { name: new RegExp(name) })).toHaveCount(0);

    // Given write on one folder by name, the program signs in and writes there; elsewhere there is nothing for it.
    await call(hedy, "drive.access.grant", { id: folder, subject: { kind: "user", id }, role: "editor" });
    const first = await signIn(id, secret);
    expect(first.status).toBe(200);
    const program = await as(first.token);
    expect((await program.post(api("capabilities/drive.folder.create"), { data: { name: "March", folder } })).status()).toBe(200);
    expect((await program.post(api("capabilities/drive.folder.create"), { data: { name: "March", folder: elsewhere } })).status()).toBe(404);
    await row.getByRole("button", { name: `What ${name} reaches` }).click();
    const reach = hedy.getByRole("dialog", { name: `What ${name} reaches` });
    await expect(reach.getByRole("row", { name: new RegExp(`Invoices ${stamp}`) })).toContainText("Editor");
    await expect(reach.getByRole("row")).toHaveCount(2);
    await reach.getByRole("button", { name: "Close" }).click();

    // Rotated without an overlap: the page says the previous credentials end now, and they do; the new secret works.
    await row.getByRole("button", { name: `Rotate the credential of ${name}` }).click();
    const rotating = hedy.getByRole("dialog", { name: `Rotate the credential of ${name}` });
    await expect(rotating.getByLabel("Previous credentials keep working")).toHaveValue("longest");
    await rotating.getByLabel("Previous credentials keep working").selectOption({ label: "Not at all: end them now" });
    await rotating.getByRole("button", { name: "Rotate credential" }).click();
    const again = hedy.getByRole("dialog", { name: `Credential of ${name}` });
    await expect(again.getByText(/^The previous credentials work until /)).toBeVisible();
    const next = (await again.getByText(/^ows_[\w-]{43}$/).textContent())!;
    expect(next).not.toBe(secret);
    await again.getByRole("button", { name: "Done" }).click();
    expect((await signIn(id, secret)).status).toBe(401);
    expect((await program.get(api("files"))).status()).toBe(401);
    const second = await signIn(id, next);
    expect(second.status).toBe(200);
    const renewed = await as(second.token);
    expect((await renewed.get(api("files"))).status()).toBe(200);

    // Revoked, after she is told what stops: the next call is refused, and the row says it has no credential.
    await row.getByRole("button", { name: `Revoke the credentials of ${name}` }).click();
    const revoking = hedy.getByRole("dialog", { name: `Revoke the credentials of ${name}?` });
    await expect(revoking).toContainText("every token made with them stops working at once");
    await revoking.getByRole("button", { name: "Revoke credentials" }).click();
    await expect(revoking).toHaveCount(0);
    await expect(row).toContainText("No credential. Rotate to give it one.");
    expect((await renewed.get(api("files"))).status()).toBe(401);
    expect((await signIn(id, next)).status).toBe(401);

    // Disabled, it says so.
    await row.getByRole("button", { name: `Disable ${name}` }).click();
    await expect(row).toContainText("Disabled");
    await expect(row.getByRole("button", { name: `Enable ${name}` })).toBeVisible();
  } finally {
    if (id) {
      const left = (await call<{ accounts: { id: string; version: number; state: string }[] }>(hedy, "identity.serviceaccount.list")).accounts.find((entry) => entry.id === id);
      if (left?.state === "active") await call(hedy, "identity.serviceaccount.update", { id, expectedVersion: left.version, state: "disabled" });
    }
    await remove(hedy, folder, elsewhere);
  }
});

test("a shared drive manager picks a service account, manages its role, and sees its edits in version history as an app (AGT-25)", async ({ browser }) => {
  test.setTimeout(180_000);
  const stamp = Date.now();
  const [hedy, grace] = accounts;
  const name = `Invoices import ${stamp}`;
  const retiredName = `Retired import ${stamp}`;
  const hedyId = (await (await hedy.request.get(api("session"))).json()).principal.user.id as string;
  const graceSession = await (await grace.request.get(api("session"))).json() as { principal: { workspace: { role: string } } };
  expect(graceSession.principal.workspace.role).toBe("member");
  const created = await call<{ account: { id: string }; credential: { secret: string } }>(hedy, "identity.serviceaccount.create",
    { name, purpose: "Brings the invoices in every night", responsible: hedyId });
  const retired = await call<{ account: { id: string; version: number } }>(hedy, "identity.serviceaccount.create",
    { name: retiredName, purpose: "No longer used", responsible: hedyId });
  await call(hedy, "identity.serviceaccount.update", { id: retired.account.id, expectedVersion: retired.account.version, state: "disabled" });
  const id = created.account.id;
  // Grace (a regular member, not an admin) creates a shared drive that keeps guests out.
  const driveName = `Accounting ${stamp}`;
  const drive = await call<{ id: string }>(grace, "drive.drive.create", { name: driveName });
  try {
    // Grace opens Manage members, picks the active service account from the picker (disabled accounts are excluded),
    // chooses Contributor, and adds it.
    await visit(grace, `#/project/${drive.id}`);
    await grace.getByRole("button", { name: "Manage members" }).click();
    const manage = grace.getByRole("dialog", { name: `Manage “${driveName}”` });
    const picker = manage.getByRole("combobox", { name: "Choose a person or service account to add" });
    await expect(picker.locator("option", { hasText: `${name} (Service account)` })).toHaveCount(1);
    await expect(picker.locator("option", { hasText: retiredName })).toHaveCount(0);
    await picker.selectOption({ label: `${name} (Service account)` });
    await manage.getByRole("combobox", { name: "Role for the new member" }).selectOption("contributor");
    await manage.getByRole("button", { name: "Add member" }).click();
    await expect(manage.getByRole("status")).toHaveText("Member added.");

    // The roster lists it by name, badged as a service account, lets Grace change its role, and removes it from the picker.
    const member = manage.getByRole("list", { name: "Members" }).getByRole("listitem").filter({ hasText: name });
    await expect(member).toContainText("Service account");
    const roleSelect = member.getByRole("combobox", { name: `Role for ${name}` });
    await expect(roleSelect).toHaveValue("contributor");
    await expect(picker.locator("option", { hasText: name })).toHaveCount(0);
    await roleSelect.selectOption("contentManager");
    await expect(manage.getByRole("status")).toHaveText("Role saved.");
    await expect(roleSelect).toHaveValue("contentManager");
    await roleSelect.selectOption("contributor");
    await expect(roleSelect).toHaveValue("contributor");
    await manage.getByRole("button", { name: "Done" }).click();

    // The program signs in and makes a sheet in the drive, then changes it.
    const program = (await browser.newContext()).request;
    const signedIn = await program.post(api("oauth/token"), {
      headers: { Authorization: basic(id, created.credential.secret), "Content-Type": "application/x-www-form-urlencoded" }, data: "grant_type=client_credentials",
    });
    expect(signedIn.ok(), await signedIn.text()).toBe(true);
    const it = (await browser.newContext({ extraHTTPHeaders: { Authorization: `Bearer ${(await signedIn.json() as { access_token: string }).access_token}` } })).request;
    const made = await it.post(api("capabilities/office.document.create"), { data: { kind: "sheet", name: `March invoices ${stamp}`, folder: drive.id, rows: [["Invoice", "Amount"]] } });
    expect(made.ok(), await made.text()).toBe(true);
    const sheet = (await made.json() as { id: string }).id;
    const written = await it.post(api("capabilities/office.sheet.write"), { data: { id: sheet, cell: "A2", rows: [["INV-1", 120]] } });
    expect(written.ok(), await written.text()).toBe(true);

    // The sheet's version history names the change by the account's name, as an app, not as an unknown person.
    await visit(grace, `#/file/${sheet}`);
    await grace.getByRole("button", { name: "Version history", exact: true }).click();
    await expect(grace.getByText("Edit History").first()).toBeVisible({ timeout: 30_000 });
    await expect(grace.getByText(`${name} (app)`).first()).toBeVisible({ timeout: 30_000 });

    // Grace removes the service account from the shared drive in Manage members; it returns to the picker.
    await visit(grace, `#/project/${drive.id}`);
    await grace.getByRole("button", { name: "Manage members" }).click();
    await manage.getByRole("combobox", { name: `Role for ${name}` }).selectOption("remove");
    await expect(manage.getByRole("status")).toHaveText("Member removed.");
    await expect(manage.getByRole("list", { name: "Members" }).getByRole("listitem").filter({ hasText: name })).toHaveCount(0);
    await expect(picker.locator("option", { hasText: `${name} (Service account)` })).toHaveCount(1);
    await manage.getByRole("button", { name: "Done" }).click();

    // Admin › Apps › Manage shared drives also lets an administrator pick and add a service account.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Apps", "Files & documents", "Manage shared drives");
    await hedy.getByRole("searchbox", { name: "Name" }).fill(driveName);
    await hedy.getByRole("table", { name: "Manage shared drives" }).getByRole("button", { name: driveName, exact: true }).click();
    const adminPicker = hedy.getByRole("combobox", { name: "Choose a person or service account to add" });
    await expect(adminPicker.locator("option", { hasText: `${name} (Service account)` })).toHaveCount(1);
    await expect(adminPicker.locator("option", { hasText: retiredName })).toHaveCount(0);
    await adminPicker.selectOption({ label: `${name} (Service account)` });
    await hedy.getByRole("combobox", { name: "Role for the new member" }).selectOption("viewer");
    await hedy.getByRole("button", { name: "Add member" }).click();
    const adminRow = hedy.getByRole("table", { name: "Members" }).getByRole("row", { name: new RegExp(name) });
    await expect(adminRow).toContainText("Service account");
    await expect(adminRow.getByRole("combobox", { name: `Role for ${name}` })).toHaveValue("viewer");
  } finally {
    await call(grace, "drive.drive.delete", { id: drive.id });
    const left = (await call<{ accounts: { id: string; version: number; state: string }[] }>(hedy, "identity.serviceaccount.list")).accounts.find((entry) => entry.id === id);
    if (left?.state === "active") await call(hedy, "identity.serviceaccount.update", { id, expectedVersion: left.version, state: "disabled" });
  }
});
