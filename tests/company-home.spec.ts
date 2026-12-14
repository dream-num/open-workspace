import { expect, test, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { api, call, closeAccounts, PAGE, prepareAccounts, remove, visit } from "./support/accounts";

/*
 * The company home (S4; SITE-12, SAT-13): an administrator designates a Site an employee made in Admin › Apps › Sites
 * and sets its name, logo, navigation, audience and publisher there; the publisher publishes; someone in the audience
 * signs in and starts on it, in the workspace's header with the organization's logo and navigation around the page;
 * someone outside the audience is refused; the navigation changes without the HTML changing; and with the landing off,
 * signing in opens the usual start while the entry stays.
 */

// A 1×1 PNG, for a logo.
const LOGO = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");
const row = (page: Page, name: string) => page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) });
const frame = (page: Page) => page.locator("iframe.ss-frame").contentFrame();
/** The ids of the organization's people, by their names. */
const people = async (page: Page) => new Map((await call<{ userId: string; name: string }[]>(page, "organization.member.list")).map((member) => [member.name, member.userId]));
/** An earlier run's company home keeps nothing this one would stumble over. */
async function startClean(hedy: Page) {
  if (!(await hedy.request.post(api("capabilities/sites.home.settings.get"), { data: {} })).ok()) return;
  await call(hedy, "sites.home.navigation.set", { items: [] });
  await call(hedy, "sites.home.update", { logo: null });
}

/** Signs in from the workspace's address alone, as someone who asks for no page does. */
async function signInAtTheStart(page: Page, person: string) {
  await page.request.post(api("sign-out"));
  await page.goto("about:blank");
  await page.goto(`${PAGE}/`);
  await page.getByRole("link", { name: "Continue with Test directory" }).click();
  await page.getByRole("link", { name: person, exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Account: ${person}`) })).toBeVisible();
}

test("SAT-13 an administrator sets the company home in Admin › Sites, and its audience lands on it in the workspace's header", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
  const [hedy, ada, grace, katherine] = pages;
  const stamp = Date.now().toString(36);
  const siteName = `Company Home ${stamp}`;
  const made: string[] = [];
  const landingSetting = async () => (await call<{ key: string; own?: { version: number } }[]>(hedy, "admin.setting.list", { scope: "organization" })).find((entry) => entry.key === "sites.home.landing")?.own;
  let site = "";
  try {
    await startClean(hedy);
    const ids = await people(hedy);
    // An employee makes Company Home, and a handbook she shares with Grace alone.
    site = (await call<{ id: string }>(ada, "sites.project.create", {
      name: siteName, files: [{ path: "index.html", content: "<h1>Welcome to Acme</h1>" }, { path: "news.html", content: "<h1>News of the week</h1>" }],
    })).id;
    const handbook = (await call<{ id: string }>(ada, "drive.folder.create", { name: `Handbook ${stamp}` })).id;
    made.push(handbook);
    await call(ada, "drive.access.grant", { id: handbook, subject: { kind: "user", id: ids.get("Grace Hopper") }, role: "viewer" });

    // Step 1. The administrator designates it in Admin › Apps › Sites: the organization owns it from then on.
    await visit(hedy, "#/admin");
    await openAdminPage(hedy, "Apps", "Files & documents", "Sites");
    await expect(hedy.getByRole("heading", { name: "Sites", level: 1 })).toBeVisible();
    const home = row(hedy, "Company home");
    await home.getByRole("button", { name: /^Designate/ }).click();
    await home.getByRole("searchbox", { name: "Find a Site by name" }).fill(siteName);
    await home.getByRole("button", { name: `Designate ${siteName}` }).click();
    await expect(home.locator(".ad-value")).toHaveText(siteName);
    await expect(home.locator(".ad-source")).toContainText("In the shared drive");
    await expect(home.locator(".ad-source")).toContainText("Not published yet");
    await expect(home.locator(".ad-source")).toContainText("Designated by Hedy Lamarr");
    // The employee who made it has nothing on it unless an administrator gives it.
    expect((await ada.request.post(api("capabilities/sites.project.get"), { data: { site } })).status()).toBe(404);

    // Its name, logo and colors.
    const look = row(hedy, "Name, logo and colors");
    await look.getByRole("button", { name: "Change" }).click();
    await look.getByLabel("Name", { exact: true }).fill(`Acme ${stamp}`);
    await look.getByLabel("Logo", { exact: true }).setInputFiles({ name: "logo.png", mimeType: "image/png", buffer: LOGO });
    await look.getByLabel("Primary color").fill("#0b8043");
    await look.getByRole("button", { name: "Save" }).click();
    await expect(look.locator(".ss-admin-brand")).toContainText(`Acme ${stamp}`);
    await expect(look.getByRole("img", { name: "Logo" })).toBeVisible();

    // Its navigation: a page of the Site, and the handbook in Drive.
    const navigation = row(hedy, "Navigation");
    await navigation.getByRole("button", { name: "Change" }).click();
    await navigation.getByRole("button", { name: "Add item" }).click();
    await navigation.getByLabel("Label of item 1").fill("News");
    await navigation.getByLabel("Target of item 1").fill("news.html");
    await navigation.getByRole("button", { name: "Add item" }).click();
    await navigation.getByLabel("Label of item 2").fill("Handbook");
    await navigation.getByLabel("Where item 2 leads").selectOption("file");
    await navigation.getByLabel("Target of item 2").fill(`${PAGE}/d/${handbook}`);
    await navigation.getByRole("button", { name: "Save" }).click();
    await expect(navigation.locator(".ss-admin-items li")).toHaveCount(2);

    // Its audience, Grace and Katherine by name, and its publisher: the employee who made it, now by the administrator's choice.
    const audience = row(hedy, "Audience");
    await audience.getByRole("button", { name: "Change" }).click();
    for (const person of ["Grace Hopper", "Katherine Johnson"]) await audience.getByLabel("Add a person").selectOption(ids.get(person)!);
    await audience.getByRole("button", { name: "Save" }).click();
    await expect(audience.getByRole("list", { name: "Audience" }).getByRole("listitem")).toHaveText(["Grace Hopper", "Katherine Johnson"]);
    const publishers = row(hedy, "Publishers");
    await publishers.getByRole("button", { name: "Change" }).click();
    await publishers.getByLabel("Add a person").selectOption(ids.get("Ada Lovelace")!);
    await publishers.getByRole("button", { name: "Save" }).click();
    await expect(publishers.getByRole("list", { name: "Publishers" }).getByRole("listitem")).toHaveText(["Ada Lovelace"]);
    // Sites' settings are drawn under the company home, the landing among them, on by default.
    const landing = row(hedy, "Start on the company home");
    await expect(landing.locator(".ad-value")).toHaveText("On");
    const before = await landingSetting();
    if (before) await call(hedy, "admin.setting.change", { key: "sites.home.landing", expectedVersion: before.version });

    // The publisher publishes its first release.
    await call(ada, "sites.release.publish", { site });

    // Step 2. Someone in the audience signs in and starts on the company home, in the workspace's own header.
    await signInAtTheStart(grace, "Grace Hopper");
    await expect(grace).toHaveURL(/#\/company$/);
    const bar = grace.locator("header.ph-bar");
    await expect(bar).toHaveCSS("height", "64px");
    await expect(bar.locator(".ph-logo")).toContainText(`Acme ${stamp}`);
    await expect(bar.locator("img.ph-brand-logo")).toHaveCSS("height", "40px");
    const links = grace.getByRole("navigation", { name: "Company home" });
    await expect(links.getByRole("link")).toHaveText(["News", "Handbook"]);
    await expect(links.getByRole("link", { name: "News" })).toHaveCSS("font-size", "14px");
    await expect(bar.getByRole("button", { name: /^Account: Grace Hopper/ })).toBeVisible();
    await expect(grace.locator("iframe.ss-frame")).toHaveAttribute("sandbox", "allow-scripts");
    expect(new URL((await grace.locator("iframe.ss-frame").getAttribute("src"))!).hostname).not.toBe(new URL(grace.url()).hostname);
    await expect(frame(grace).getByRole("heading", { name: "Welcome to Acme" })).toBeVisible();
    await expect(grace).toHaveTitle(`Acme ${stamp}`);
    // The navigation leads to a page of the Site under the same header, and the entry is in the launcher.
    await links.getByRole("link", { name: "News" }).click();
    await expect(grace).toHaveURL(/#\/company\/news\.html$/);
    await expect(frame(grace).getByRole("heading", { name: "News of the week" })).toBeVisible();
    await expect(links.getByRole("link", { name: "News" })).toHaveAttribute("aria-current", "page");
    await grace.getByLabel("Apps").click();
    const [homeTab] = await Promise.all([grace.waitForEvent("popup"), grace.locator(".apps-card").getByRole("link", { name: "Company home", exact: true }).click()]);
    await expect(frame(homeTab).getByRole("heading", { name: "Welcome to Acme" })).toBeVisible();
    await expect(grace).toHaveURL(/#\/company\/news\.html$/);
    await homeTab.close();
    // On a phone the navigation sits under the header's first row.
    await grace.setViewportSize({ width: 390, height: 844 });
    await expect(bar).toHaveCSS("height", "108px");
    await expect(links.getByRole("link", { name: "News" })).toBeVisible();
    await grace.setViewportSize({ width: 1440, height: 900 });

    // Katherine is in the audience and cannot open the handbook: the item is not there. /company is the entry's address.
    await katherine.goto("about:blank");
    await katherine.goto(`${PAGE}/company`);
    await expect(katherine).toHaveURL(/#\/company$/);
    await expect(katherine.getByRole("navigation", { name: "Company home" }).getByRole("link")).toHaveText(["News"]);
    await expect(frame(katherine).getByRole("heading", { name: "Welcome to Acme" })).toBeVisible();
    // The publisher sees what she publishes, and has the entry in the launcher.
    await visit(ada, "#/files");
    await ada.getByLabel("Apps").click();
    await expect(ada.locator(".apps-card").getByRole("link", { name: "Company home", exact: true })).toBeVisible();

    // Step 3. The navigation changes in Admin and the update is published: the same entry shows it, the HTML is as it was.
    await navigation.getByRole("button", { name: "Change" }).click();
    await navigation.getByLabel("Label of item 1").fill("Newsroom");
    await navigation.getByRole("button", { name: "Save" }).click();
    await expect(navigation.locator(".ss-admin-items li").first()).toContainText("Newsroom");
    await call(ada, "sites.release.publish", { site });
    await visit(grace, "#/company");
    await expect(grace.getByRole("navigation", { name: "Company home" }).getByRole("link")).toHaveText(["Newsroom", "Handbook"]);
    await expect(frame(grace).getByRole("heading", { name: "Welcome to Acme" })).toBeVisible();

    // The landing turned off: signing in opens the usual start, and the entry still works.
    await landing.getByRole("button", { name: "Change" }).click();
    await landing.getByRole("checkbox").uncheck();
    await landing.getByRole("button", { name: "Save" }).click();
    await expect(landing.locator(".ad-value")).toHaveText("Off");
    await signInAtTheStart(grace, "Grace Hopper");
    await expect(grace.getByRole("navigation", { name: "Drive" })).toBeVisible();
    await expect(grace).not.toHaveURL(/#\/company/);
    await visit(grace, "#/company");
    await expect(frame(grace).getByRole("heading", { name: "Welcome to Acme" })).toBeVisible();
  } finally {
    // The other cases on this server find it as it was: nobody lands anywhere, and the Site is gone from Drive.
    const landing = await landingSetting().catch(() => undefined);
    if (landing) await call(hedy, "admin.setting.change", { key: "sites.home.landing", expectedVersion: landing.version }).catch(() => undefined);
    await startClean(hedy).catch(() => undefined);
    if (site) await remove(hedy, site).catch(() => undefined);
    await remove(ada, ...made).catch(() => undefined);
    await closeAccounts(pages);
  }
});

test("someone outside the company home's audience is refused at its address and has no entry in the launcher (SAT-13)", async ({ browser }) => {
  test.slow();
  const pages = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper");
  const [hedy, ada, grace] = pages;
  let site = "";
  try {
    await startClean(hedy);
    const ids = await people(hedy);
    site = (await call<{ id: string }>(hedy, "sites.project.create", { name: `Portal ${Date.now().toString(36)}`, files: [{ path: "index.html", content: "<h1>Portal</h1>" }] })).id;
    await call(hedy, "sites.home.designate", { site });
    await call(hedy, "sites.home.audience.set", { subjects: [{ kind: "user", id: ids.get("Ada Lovelace") }] });
    await call(hedy, "sites.home.publishers.set", { subjects: [] });
    await call(hedy, "sites.release.publish", { site });
    await visit(ada, "#/company");
    await expect(frame(ada).getByRole("heading", { name: "Portal" })).toBeVisible();
    // Grace is not in the audience: the page says so in the workspace's header, and the launcher does not offer it.
    await visit(grace, "#/company");
    await expect(grace.getByRole("heading", { name: "You need access" })).toBeVisible();
    await expect(grace.locator("iframe.ss-frame")).toHaveCount(0);
    await grace.getByLabel("Apps").click();
    await expect(grace.locator(".apps-card").getByRole("link", { name: "Drive", exact: true })).toBeVisible();
    await expect(grace.locator(".apps-card").getByRole("link", { name: "Company home", exact: true })).toHaveCount(0);
    // The Site in Trash: there is no company home to open, and Admin says which Site to restore or replace.
    await call(hedy, "drive.file.trash", { id: site });
    await visit(ada, "#/company");
    await expect(ada.getByRole("heading", { name: "No company home yet" })).toBeVisible();
    await visit(hedy, "#/admin/p/sites.settings");
    await expect(row(hedy, "Company home").getByRole("alert")).toHaveText("This Site is in Trash or gone. Restore it in Drive, or designate another.");
  } finally {
    if (site) await remove(hedy, site).catch(() => undefined);
    await closeAccounts(pages);
  }
});
