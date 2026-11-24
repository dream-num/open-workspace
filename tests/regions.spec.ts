import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { resetPreferences, setLanguage } from "./support/localization";
import { SERVER } from "./support/workspace";

/*
 * Data regions and the operations view in Admin (modules/region, modules/admin; G9, GAT-30 to GAT-32). The person
 * of a workspace of one's own administers both the organization and the deployment. The server runs for the tests,
 * so the region module's two fixtures are there (modules/region/server/fixture.ts): `regionfixture` stands for the
 * services that ask the residency check, and `regiontarget` for a second region, which also brings the organization
 * back once a case has moved it, so that every case starts where the deployment started.
 */

const api = (id: string) => `${SERVER}/workspace-api/capabilities/${id}`;
async function call<T = Record<string, unknown>>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const answer = await request.post(api(id), { data: input });
  expect(answer.ok(), `${id}: ${await answer.text()}`).toBeTruthy();
  return await answer.json() as T;
}
const POLICY = ["region.storeRegions", "region.processRegions", "region.sendDestinations", "region.oldCopiesDays"];
const TARGET = "e2e-tokyo";

/** The organization at home, without a move under way or a policy of its own, and with a second region to move to. */
async function clean({ request }: { request: APIRequestContext }) {
  await call(request, "regiontarget.transport.set", { failCopies: 0, failVerify: false, unreachable: false, delayMs: 0 });
  for (const move of await call<{ id: string; state: string }[]>(request, "region.migration.list", { limit: 5 })) {
    if (["planned", "queued", "checking", "copying"].includes(move.state)) await call(request, "region.migration.cancel", { id: move.id });
  }
  await call(request, "regiontarget.organization.return");
  const settings = await call<{ key: string; own?: { version: number; value?: unknown } }[]>(request, "admin.setting.list", { scope: "organization" });
  for (const { key, own } of settings) {
    if (POLICY.includes(key) && own && own.value !== undefined) await call(request, "admin.setting.change", { key, expectedVersion: own.version });
  }
  const { regions } = await call<{ regions: { id: string }[] }>(request, "region.region.list");
  if (!regions.some((region) => region.id === TARGET)) await call(request, "region.region.register", { id: TARGET, name: "Tokyo", place: "Tokyo, Japan", expectedVersion: 0 });
}
test.beforeEach(clean);
test.afterEach(clean);

const open = async (page: Page) => {
  await page.goto("/#/admin/p/region.settings");
  await expect(page.getByRole("heading", { name: "Data regions", exact: true, level: 1 })).toBeVisible();
};
const facts = (page: Page) => page.getByRole("table", { name: "Where your organization's data lives" });
const fact = (page: Page, name: string) => facts(page).getByRole("row").filter({ has: page.getByRole("rowheader", { name, exact: true }) });
const setting = (page: Page, name: string) => page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name, exact: true }) });

test("an administrator sees where the organization's data lives, registers a region, limits where data may go, and a refusal is in the audit log", async ({ page, request }) => {
  const frankfurt = `e2e-frankfurt-${Date.now().toString(36)}`;
  await page.goto("/#/admin");
  const nav = page.getByRole("navigation", { name: "Admin" });
  // The place the console kept for it is taken: the page is built.
  await expect(nav.getByRole("link", { name: "Data regions", exact: true })).not.toHaveClass(/planned/);
  await nav.getByRole("link", { name: "Data regions", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Data regions", exact: true, level: 1 })).toBeVisible();

  // A deployment on one machine is local-primary, and nothing limits where its data goes until someone says so.
  await expect(fact(page, "Region")).toContainText("local-primary");
  await expect(fact(page, "Region")).toContainText("This deployment");
  await expect(fact(page, "Since")).toContainText("Since the organization was created");
  for (const line of ["May be stored", "May be processed", "May be sent to"]) await expect(fact(page, line)).toContainText("No limit is set");
  await expect(page.getByText("A policy is a technical limit. It does not claim that any law is met.")).toBeVisible();

  // The deployment's administrator registers a region. Registering moves nothing.
  const regions = page.getByRole("table", { name: "Regions of this deployment" });
  const form = page.getByRole("form", { name: "Register a region" });
  await form.getByLabel("Region id").fill(frankfurt);
  await form.getByLabel("Name").fill("Frankfurt");
  await form.getByLabel("Where it is").fill("Frankfurt, Germany");
  await form.getByRole("button", { name: "Register", exact: true }).click();
  const row = regions.getByRole("row").filter({ hasText: frankfurt });
  await expect(row).toContainText("Frankfurt, Germany");
  await expect(row).toContainText("database, objects");
  await expect(fact(page, "Region")).toContainText("local-primary");

  // The residency policy is the module's settings, drawn by the console under the page: one line is shortened.
  await expect(page.getByRole("heading", { name: "Residency policy", exact: true })).toBeVisible();
  const stored = setting(page, "Regions data may be stored in");
  await expect(stored.locator(".ad-source")).toContainText("A limit: here it can only be made stricter");
  await stored.getByRole("button", { name: "Change" }).click();
  await stored.getByLabel("Regions data may be stored in").fill(frankfurt);
  await stored.getByRole("button", { name: "Save" }).click();
  await expect(stored.locator(".ad-value")).toHaveText(frankfurt);
  await expect(fact(page, "May be stored")).toContainText(`In its own region and ${frankfurt}`, { timeout: 15_000 });
  await expect(fact(page, "May be processed")).toContainText("No limit is set");

  // What the policy forbids is refused before it runs, for a program as for anyone, and what it allows is done.
  const handle = (input: object) => request.post(api("regionfixture.data.handle"), { data: input });
  const before = (await call<{ handled: number }>(request, "regionfixture.data.count")).handled;
  const refused = await handle({ service: "backup", action: "store", region: "elsewhere" });
  expect(refused.status()).toBe(403);
  expect((await refused.json()).message).toBe(`This organization's data may not be stored in region elsewhere. Its residency policy allows its own region, local-primary, and ${frankfurt}.`);
  expect((await handle({ service: "backup", action: "store", region: frankfurt })).status()).toBe(200);
  expect((await handle({ service: "models", action: "process", region: "elsewhere" })).status()).toBe(200);
  expect((await call<{ handled: number }>(request, "regionfixture.data.count")).handled).toBe(before + 2);

  // The refusal is in the organization's audit log.
  await nav.getByRole("link", { name: "Audit and investigation", exact: true }).click();
  await page.getByLabel("Action", { exact: true }).fill("region.residency.check");
  await page.getByLabel("Action", { exact: true }).press("Enter");
  const log = page.getByRole("table", { name: "Audit and investigation" });
  await expect(log.getByRole("row").filter({ hasText: "region.residency.check" }).first()).toContainText("Not allowed");

  // A region nobody belongs to is removed again; the policy that still names it says that it matches nothing now.
  await nav.getByRole("link", { name: "Data regions", exact: true }).click();
  await regions.getByRole("row").filter({ hasText: frankfurt }).getByRole("button", { name: "Remove Frankfurt", exact: true }).click();
  await expect(regions.getByRole("row").filter({ hasText: frankfurt })).toHaveCount(0);
  await expect(page.getByText(`The policy names ${frankfurt}, which nobody registered.`)).toBeVisible({ timeout: 15_000 });
  // This deployment's own region has no Remove.
  await expect(regions.getByRole("row").filter({ hasText: "local-primary" }).getByRole("button")).toHaveCount(0);
});

test("a move is planned and reviewed, cancelled while it copies, then started again and switched; the organization is shown in its new region (GAT-31)", async ({ page, request }) => {
  await open(page);
  const plan = page.getByRole("form", { name: "Plan the move" });
  const move = page.getByRole("group", { name: `Move to ${TARGET}` });
  const checks = move.getByRole("table", { name: "What the checks found" });

  // Planning checks both sides and moves nothing.
  await plan.getByLabel("Move to").selectOption(TARGET);
  await plan.getByLabel("Why (optional)").fill("The team moved to Tokyo");
  await plan.getByRole("button", { name: "Plan the move" }).click();
  await expect(move.getByRole("heading")).toContainText("Planned");
  await expect(move).toContainText("The team moved to Tokyo");
  for (const check of ["Where the data is now", "The target region", "Residency policy", "Outside providers", "Storage in the target", "Search indexes", "Backups"]) {
    await expect(checks.getByRole("row").filter({ has: page.getByRole("cell", { name: check, exact: true }) })).toContainText("Passed");
  }
  // Work the organization has in progress is for whoever reviews the plan to see; it does not block it.
  await expect(checks.getByRole("row").filter({ has: page.getByRole("cell", { name: "Tasks in progress", exact: true }) })).toContainText(/Passed|To review/);
  await expect(move.getByRole("button", { name: "Start the move" })).toBeEnabled();
  await expect(fact(page, "Region")).toContainText("local-primary");
  // While a plan waits, another is not made.
  await expect(plan).toHaveCount(0);

  // Started, it copies in the background; cancelled while it copies, the organization stays.
  await call(request, "regiontarget.transport.set", { delayMs: 2000 });
  await move.getByRole("button", { name: "Start the move" }).click();
  await expect(move.getByRole("heading")).toContainText("Copying", { timeout: 20_000 });
  await move.getByRole("button", { name: "Cancel the move" }).click();
  await expect(move.getByRole("heading")).toContainText("Cancelled");
  await expect(fact(page, "Region")).toContainText("local-primary");
  await call(request, "regiontarget.transport.set", { delayMs: 100 });

  // Planned again and started, it goes through to the switch.
  await plan.getByLabel("Move to").selectOption(TARGET);
  await plan.getByRole("button", { name: "Plan the move" }).click();
  await expect(move.getByRole("heading")).toContainText("Planned");
  await move.getByRole("button", { name: "Start the move" }).click();
  await expect(move.getByRole("heading")).toContainText("Completed", { timeout: 60_000 });
  await expect(move).toContainText("The old copies in local-primary are kept until");
  const trail = move.getByRole("list", { name: "What happened" });
  for (const state of ["Planned", "Waiting to start", "Checking", "Copying", "Switching", "Comparing", "Completed"]) await expect(trail).toContainText(state);
  await expect(fact(page, "Region")).toContainText("Tokyo");
  await expect(fact(page, "Region")).toContainText(TARGET);
  await expect(fact(page, "Since")).not.toContainText("Since the organization was created");
  await expect(page.getByRole("table", { name: "Regions of this deployment" }).getByRole("row").filter({ hasText: TARGET }).getByRole("cell").nth(4)).toHaveText("1");

  // The new routes: this deployment no longer keeps the organization's data, and a move back is asked where the data is.
  const here = await request.post(api("regionfixture.data.handle"), { data: { service: "search", action: "store" } });
  expect(here.status()).toBe(403);
  expect((await here.json()).message).toBe(`This organization's data lives in region ${TARGET}, and this deployment is region local-primary. Nothing of it is stored here.`);
  await plan.getByLabel("Move to").selectOption("local-primary");
  await plan.getByRole("button", { name: "Plan the move" }).click();
  await expect(page.getByRole("alert").filter({ hasText: `This organization's data lives in region ${TARGET}` })).toBeVisible();
});

test("a plan that a check blocks says why and cannot be started", async ({ page, request }) => {
  await call(request, "regiontarget.transport.set", { unreachable: true });
  await open(page);
  const plan = page.getByRole("form", { name: "Plan the move" });
  await plan.getByLabel("Move to").selectOption(TARGET);
  await plan.getByRole("button", { name: "Plan the move" }).click();
  const move = page.getByRole("group", { name: `Move to ${TARGET}` });
  const blocked = move.getByRole("table", { name: "What the checks found" }).getByRole("row").filter({ hasText: "Blocks the move" });
  await expect(blocked).toContainText("The target region's database does not answer.");
  await expect(move.getByRole("button", { name: "Start the move" })).toBeDisabled();
  await expect(move.getByText("A check blocks this plan. Put it right, cancel the plan and plan again.")).toBeVisible();
  await move.getByRole("button", { name: "Cancel the move" }).click();
  await expect(move.getByRole("heading")).toContainText("Cancelled");
});

test("the operations view says what the server runs on, and which shortcomings only show and which stop work (GAT-32)", async ({ page }) => {
  await page.goto("/#/admin");
  await page.getByRole("navigation", { name: "Admin" }).getByRole("link", { name: "Operations", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Operations", exact: true, level: 1 })).toBeVisible();
  const check = (name: string) => page.getByRole("table", { name: "Checks" }).getByRole("row").filter({ has: page.getByRole("cell", { name, exact: true }) });
  // What decides whether work goes on works or does not; it is never merely degraded.
  for (const name of ["Residency check", "Time zones", "Providers' regions", "Moves between regions"]) {
    await expect(check(name)).toContainText("Working");
    await expect(check(name)).toContainText("Whether work goes on");
  }
  // A language shown in its fallback and a font nobody manages are declared, and only change what is shown.
  for (const name of ["Language packs", "Fonts"]) {
    await expect(check(name)).toContainText("Degraded");
    await expect(check(name)).toContainText("Only what is shown");
  }
  const runtime = page.getByRole("table", { name: "Runtime" });
  await expect(runtime.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Deployment region", exact: true }) })).toContainText("local-primary");
  await expect(runtime.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Node.js", exact: true }) })).toContainText(/v\d+\.\d+/);
  await expect(runtime.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Time zone database", exact: true }) })).toContainText(/\d{4}[a-z], \d+ zones/);
  await expect(runtime.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Fonts", exact: true }) })).toContainText("No font set is registered");
  // The languages with texts of their own, with what this page's catalogs lack; the others in their fallback.
  const languages = page.getByRole("table", { name: "Languages" });
  await expect(languages.getByRole("row").filter({ hasText: "zh-CN" })).toContainText("Its own texts");
  await expect(languages.getByRole("row").filter({ hasText: "en-US" })).toContainText("None");
  await expect(languages.getByRole("row").filter({ hasText: "ja-JP" })).toContainText("Shown in its fallback");
  // Where each declared provider keeps and computes data, and whether the organization's policy allows it.
  const providers = page.getByRole("table", { name: "Where providers keep and compute data" });
  await expect(providers.getByRole("row").filter({ hasText: "Test model provider" })).toContainText("us-east");
  await expect(providers.getByRole("row").filter({ hasText: "Test archive" })).toContainText("On your own machines");
  await expect(providers.getByRole("row").filter({ hasText: "Test relay" })).toContainText("Not declared");
  await expect(page.getByRole("heading", { name: "Waiting for a restart", exact: true })).toBeVisible();
});

test("both pages are in Chinese with no text missing, and fit a phone", async ({ page, request }) => {
  await setLanguage(request, "zh-CN");
  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/#/admin/p/region.settings");
    await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
    await expect(page.getByRole("heading", { name: "数据区域", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("heading", { name: "贵组织数据的所在位置" })).toBeVisible();
    await expect(page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name: "可存储数据的区域", exact: true }) })).toBeVisible();
    await page.goto("/#/admin/p/region.operations");
    await expect(page.getByRole("heading", { name: "运维", exact: true, level: 1 })).toBeVisible();
    await expect(page.getByRole("table", { name: "检查" })).toBeVisible();
    type Missing = { id: string }[];
    const missing: Missing = await page.evaluate(() => (globalThis as unknown as { openWorkspaceMessages: { missing: (locale: string) => Missing } }).openWorkspaceMessages.missing("zh-CN"));
    expect(missing.filter(({ id }) => /^admin\.(regions|operations|setting\.region|admin\.region)\./.test(id))).toEqual([]);
    // Nothing is wider than the phone: the tables scroll inside themselves.
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    await resetPreferences({ request });
  }
});
