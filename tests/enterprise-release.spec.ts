import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { openAdminPage } from "./support/admin";
import { startTestPostgres, type TestPostgres } from "../platform/database/src/testing/postgres.ts";
import { securityKey, useSecurityKey, type Device } from "./support/authenticator";

/*
 * EAT-01, the first enterprise release accepted in one run (EN3; ENT-040 to ENT-045, with EN1's and EN2's scenarios on
 * the way). The customer's IT follows the guides on a deployment of its own: installation.md and accounts.md to
 * install it with the company's sign-in and name its first administrator, operations.md to keep the journal of
 * revocations on another volume, back it up while it runs and restore the backup apart for a drill. On it, people do
 * what the scenario says, each in a browser of their own:
 *
 *   Hedy, the IT administrator, invites Ada and Grace; they sign in with their company accounts; Ada uploads a file
 *   and shares it; Grace finds it and downloads it in her browser; Ada's laptop is approved for the Finance shared
 *   drive and opens its sheet; the backup is taken; Ada's laptop is lost, and she revokes it from her other browser; Hedy
 *   suspends Ada and hands her files to Grace, who opens Ada's old link; the backup is restored apart, held, with the
 *   suspension and the removal applied again from the journal and every browser approval invalidated, until Hedy
 *   releases it.
 *
 * The company's provider is the test directory playwright.config.ts starts (tests/support/oidc-provider.mjs); the
 * security key is tests/support/authenticator.ts, since browsers refuse WebAuthn at an IP address. With
 * WORKSPACE_DATABASE=postgres both deployments keep their data in PostgreSQL, and the backup needs pg_dump of the
 * server's version or newer: without it the run stops before the backup and says so.
 */

// One step that cannot happen fails the run where it is, instead of waiting out the whole scenario's time.
test.use({ actionTimeout: 60_000 });

const PROVIDER = { issuer: "http://127.0.0.1:3011", id: "workspace", secret: "only-for-tests", name: "Company directory" };

async function freePort() {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("A TCP port is required.");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return address.port;
}

/** The deployment's settings, as /etc/workspace/production.env holds them in the guides. */
function settingsOf(data: string, origin: string, databaseUrl?: string, journal?: string): NodeJS.ProcessEnv {
  const bucketPrefix = process.env.WORKSPACE_S3_PREFIX?.trim().replace(/\/+$/, "");
  return {
    ...process.env,
    WORKSPACE_DATA: data, WORKSPACE_URL: origin, WORKSPACE_WEB_ROOT: "dist",
    WORKSPACE_AUTH: "oidc", WORKSPACE_OIDC_ISSUER: PROVIDER.issuer, WORKSPACE_OIDC_CLIENT_ID: PROVIDER.id, WORKSPACE_OIDC_CLIENT_SECRET: PROVIDER.secret,
    WORKSPACE_OIDC_NAME: PROVIDER.name, WORKSPACE_OIDC_DOMAINS: "example.com",
    WORKSPACE_WORKER_INTERVAL: "200",
    ...(databaseUrl ? { WORKSPACE_DATABASE: "postgres", WORKSPACE_DATABASE_URL: databaseUrl } : { WORKSPACE_DATABASE: "sqlite", WORKSPACE_DATABASE_URL: "" }),
    ...(process.env.WORKSPACE_STORAGE === "s3" && { WORKSPACE_S3_PREFIX: [bucketPrefix, basename(data)].filter(Boolean).join("/") }),
    ...(journal ? { WORKSPACE_JOURNAL: journal } : { WORKSPACE_JOURNAL: "" }),
  };
}

/** Runs one of the guides' commands on the server's machine: `ows <args>` or `pnpm admin:first`. */
// Asynchronous, with a limit of its own: a command that waits would otherwise hold the test's own timeout up as well.
function command(entry: string, args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--experimental-strip-types", "--no-warnings", entry, ...args], { env, encoding: "utf8", timeout: 180_000 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`${entry} ${args[0] ?? ""} failed: ${error.message}\n${stderr}`));
      else resolve(stdout);
    });
  });
}
const cli = (args: string[], env: NodeJS.ProcessEnv) => command("apps/cli/src/main.ts", args, env);

/** Starts the server as installation.md does, and waits until it answers. */
async function serve(env: NodeJS.ProcessEnv, port: number): Promise<{ child: ChildProcess; log: () => string }> {
  const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "apps/api/src/main.ts"], {
    env: { ...env, PORT: String(port), HOST: "127.0.0.1" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout!.on("data", (chunk) => { log = (log + chunk).slice(-16_000); });
  child.stderr!.on("data", (chunk) => { log = (log + chunk).slice(-16_000); });
  await expect.poll(async () => (await fetch(`http://127.0.0.1:${port}/workspace-api/server`).catch(() => undefined))?.ok ?? false, { timeout: 90_000 }).toBe(true);
  return { child, log: () => log };
}
async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null) return;
  const ended = once(child, "exit");
  child.kill("SIGTERM");
  const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
  await ended;
  clearTimeout(deadline);
}

/** A person's own browser: a context of its own, with their security key where they have one. */
async function browserOf(browser: Browser, key?: Device): Promise<Page> {
  const context = await browser.newContext();
  if (key) await useSecurityKey(context, key);
  return context.newPage();
}

/** Signs in with the company's account, as accounts.md says people do. */
async function signIn(page: Page, origin: string, person: string) {
  await page.goto(`${origin}/#/files`);
  await page.getByRole("link", { name: `Continue with ${PROVIDER.name}` }).click();
  await expect(page.getByRole("heading", { name: "Who is signing in?" })).toBeVisible();
  await page.getByRole("link", { name: person, exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(`^Account: ${person}`) })).toBeVisible({ timeout: 60_000 });
}

/** A capability, as the person's page would call it. */
async function call<T>(page: Page, origin: string, id: string, input: object = {}): Promise<T> {
  const response = await page.request.post(`${origin}/workspace-api/capabilities/${id}`, { data: input });
  expect(response.ok(), `${id}: ${await response.text()}`).toBe(true);
  return response.json() as Promise<T>;
}

async function adminPage(page: Page, origin: string, ...path: string[]) {
  await page.goto("about:blank");
  await page.goto(`${origin}/#/admin`);
  await openAdminPage(page, ...path);
  await expect(page.getByRole("heading", { name: path.at(-1), level: 1 })).toBeVisible();
}

test("EAT-01: the customer's IT follows the guides from installing to a drill restore, and every step holds", async ({ browser }) => {
  test.setTimeout(900_000);
  const postgres: TestPostgres | undefined = process.env.WORKSPACE_DATABASE === "postgres" ? await startTestPostgres(process.env.WORKSPACE_DATABASE_URL) : undefined;
  const places = { data: await mkdtemp(join(tmpdir(), "eat-01-data-")), journal: await mkdtemp(join(tmpdir(), "eat-01-journal-")), backups: await mkdtemp(join(tmpdir(), "eat-01-backups-")), drill: await mkdtemp(join(tmpdir(), "eat-01-drill-")) };
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const production = settingsOf(places.data, origin, await postgres?.database(), places.journal);
  const pages: Page[] = [];
  let server: ChildProcess | undefined;
  let drill: ChildProcess | undefined;
  try {
    // installation.md, accounts.md: the first administrator is named on the server's machine, then the server starts
    // with the company's sign-in and, by operations.md section 1, the journal of revocations on another volume.
    expect(await command("apps/api/src/first-administrator.ts", ["hedy@example.com"], production)).toContain("hedy@example.com is the workspace's first administrator");
    server = (await serve(production, port)).child;

    // Hedy signs in with her company account; Admin is hers. She invites Ada and Grace (Directory › Users).
    const hedy = await browserOf(browser);
    pages.push(hedy);
    await signIn(hedy, origin, "Hedy Lamarr");
    await adminPage(hedy, origin, "Directory", "Users");
    for (const address of ["ada@example.com", "grace@example.com"]) {
      await hedy.getByRole("button", { name: "Invite new user" }).click();
      await hedy.getByRole("dialog").getByLabel("Email", { exact: true }).fill(address);
      await hedy.getByRole("dialog").getByRole("button", { name: "Send invitation" }).click();
      await expect(hedy.getByRole("table", { name: "Invitations" }).getByRole("row", { name: new RegExp(address.replace(/\./g, "\\.")) })).toContainText("Member");
    }
    // The journal is written and whole (operations.md section 1, step 3).
    await adminPage(hedy, origin, "Reporting", "Backup and restore");
    await expect(hedy.getByRole("heading", { name: "Journal of revocations", level: 2 })).toBeVisible();
    await expect(hedy.getByText(places.journal).first()).toBeVisible();

    // Ada signs in on her laptop, with her security key, and Grace in her own browser: the invitations let them in.
    const adaKey = securityKey();
    const laptop = await browserOf(browser, adaKey);
    pages.push(laptop);
    await signIn(laptop, origin, "Ada Lovelace");
    const grace = await browserOf(browser);
    pages.push(grace);
    await signIn(grace, origin, "Grace Hopper");
    const members = await call<{ userId: string; name: string; state: string }[]>(hedy, origin, "organization.member.list");
    const graceId = members.find((member) => member.name === "Grace Hopper")!.userId;
    const adaId = members.find((member) => member.name === "Ada Lovelace")!.userId;
    expect(members.filter((member) => ["Ada Lovelace", "Grace Hopper"].includes(member.name)).map((member) => member.state)).toEqual(["active", "active"]);

    // Ada uploads the budget and shares it with Grace as a viewer.
    await laptop.goto(`${origin}/#/files`);
    await laptop.getByLabel("File upload").setInputFiles({ name: "Budget 2027.txt", mimeType: "text/plain", buffer: Buffer.from("Budget 2027: 42") });
    const budgetCell = laptop.getByRole("main").getByTitle("Budget 2027.txt", { exact: true });
    await expect(budgetCell).toBeVisible({ timeout: 30_000 });
    await expect(budgetCell).toHaveText("Budget 2027");
    await budgetCell.click({ button: "right" });
    await laptop.getByRole("menuitem", { name: "Share", exact: true }).hover();
    await laptop.getByRole("menu", { name: "Share" }).getByRole("menuitem", { name: "Share", exact: true }).click();
    const share = laptop.getByRole("dialog", { name: "Share “Budget 2027.txt”" });
    await expect(share.getByText("Owner", { exact: true })).toBeVisible();
    await share.getByRole("combobox", { name: "Add people and groups" }).fill("Grace");
    await share.getByRole("option", { name: /Grace Hopper/ }).click();
    await share.getByRole("combobox", { name: "Role for the people you add" }).selectOption("viewer");
    await share.getByRole("button", { name: "Share", exact: true }).click();
    await expect(share.getByRole("combobox", { name: "Role of Grace Hopper" })).toHaveValue("viewer");
    await share.getByRole("button", { name: "Done" }).click();
    const budget = (await call<{ id: string; name: string }[]>(laptop, origin, "drive.file.list")).find((file) => file.name === "Budget 2027.txt")!;

    // Grace finds it under Shared with me and downloads it in her browser.
    await grace.goto(`${origin}/#/shared`);
    const found = grace.getByRole("main").getByTitle("Budget 2027.txt", { exact: true });
    await found.dblclick();
    await expect(grace.getByRole("heading", { name: "Budget 2027.txt" })).toBeVisible({ timeout: 30_000 });
    const downloading = grace.waitForEvent("download");
    await grace.getByRole("button", { name: "Download", exact: true }).click();
    expect(await readFile(await (await downloading).path(), "utf8")).toBe("Budget 2027: 42");

    // Check the external journal with a real revocation before taking its backup watermark (operations.md section 1).
    const viewer = { id: budget.id, subject: { kind: "user", id: graceId } };
    await call(laptop, origin, "drive.access.revoke", viewer);
    expect((await grace.request.get(`${origin}/workspace-api/files/${budget.id}/content`)).status()).toBe(404);
    await call(laptop, origin, "drive.access.grant", { ...viewer, role: "viewer" });

    const separate = await call<{ id: string }>(hedy, origin, "office.document.create", { kind: "sheet", name: "Withdrawn share" });
    const withdrawn = { id: separate.id, subject: viewer.subject };
    await call(hedy, origin, "drive.access.grant", { ...withdrawn, role: "viewer" });

    // Finance, a shared drive Ada works in, protected by Hedy in Admin › Security › Protected files.
    const finance = await call<{ id: string }>(hedy, origin, "drive.drive.create", { name: "Finance" });
    await call(hedy, origin, "drive.drive.member.add", { id: finance.id, userId: adaId, role: "contentManager" });
    const sheet = await call<{ id: string }>(laptop, origin, "office.document.create", { kind: "sheet", name: "Finance sheet", folder: finance.id, rows: [["Item", "Cost"], ["Audit", 1200]] });
    await adminPage(hedy, origin, "Security", "Data protection", "Protected files");
    await hedy.getByLabel("Shared drive, folder or spreadsheet", { exact: true }).selectOption(finance.id);
    await hedy.getByRole("button", { name: "Protect", exact: true }).click();
    await expect(hedy.getByRole("table", { name: "Protected places" }).getByRole("row").filter({ hasText: "Finance" })).toBeVisible();

    // Ada's laptop asks to be approved for it, with her security key; Hedy approves it; the sheet opens there.
    await laptop.goto("about:blank");
    await laptop.goto(`${origin}/#/file/${sheet.id}`);
    await expect(laptop.getByText(/protected: open it in an approved browser/)).toBeVisible({ timeout: 60_000 });
    await laptop.goto("about:blank");
    await laptop.goto(`${origin}/#/security?protect=drive.file:${finance.id}`);
    const browsers = laptop.getByRole("region", { name: "Browsers for protected files" });
    await browsers.getByRole("button", { name: "Ask for approval", exact: true }).click();
    await expect(browsers.getByRole("status")).toHaveText("Asked. An approver will approve this browser.", { timeout: 30_000 });
    await adminPage(hedy, origin, "Security", "Data protection", "Protected files");
    await hedy.getByRole("button", { name: /^Approve Ada Lovelace, / }).click();
    await expect(hedy.getByRole("table", { name: "Browsers" }).getByRole("row").filter({ hasText: "Ada Lovelace" })).toContainText("Approved");
    await laptop.goto("about:blank");
    await laptop.goto(`${origin}/#/file/${sheet.id}`);
    await expect(laptop.locator(".save-status")).toContainText("Saved to Drive", { timeout: 60_000 });

    // operations.md section 2: the backup, taken while the server runs, encrypted with the customer's key, and checked.
    const key = join(places.backups, "backup.key");
    await writeFile(key, randomBytes(32).toString("base64"), { mode: 0o600 });
    const set = join(places.backups, "workspace-eat-01");
    const taken = JSON.parse(await cli(["backup", "--to", set, "--key-file", key], production)) as { id: string; encrypted: boolean; journal: { last?: { seq: number } } | null };
    expect(taken.encrypted).toBe(true);
    expect(taken.journal?.last?.seq).toBeGreaterThan(0);
    expect(JSON.parse(await cli(["backup", "verify", set, "--key-file", key], production))).toMatchObject({ ok: true, opened: true });

    await call(hedy, origin, "drive.access.revoke", withdrawn);
    expect((await grace.request.get(`${origin}/workspace-api/files/${separate.id}/content`)).status()).toBe(404);

    // Ada's laptop is lost. From her other browser she signs in again and, with her security key, signs the laptop out.
    const secondBrowser = await browserOf(browser, adaKey);
    pages.push(secondBrowser);
    await signIn(secondBrowser, origin, "Ada Lovelace");
    await secondBrowser.goto(`${origin}/#/security`);
    const mine = secondBrowser.getByRole("region", { name: "Browsers for protected files" });
    await mine.getByRole("button", { name: /^Sign out .+ on .+/ }).first().click();
    await expect(mine.getByRole("status")).toHaveText("Signed out. That browser opens no protected file anymore.", { timeout: 30_000 });
    // The laptop opens the Finance sheet no more; the audit names the revocation.
    await laptop.goto("about:blank");
    await laptop.goto(`${origin}/#/file/${sheet.id}`);
    await expect(laptop.getByText(/protected: open it in an approved browser/)).toBeVisible({ timeout: 60_000 });
    const revocations = await call<{ capability: string }[]>(hedy, origin, "admin.audit.list", { capability: "identity.browser.revoke" });
    expect(revocations.length).toBeGreaterThan(0);

    // Hedy suspends Ada in Directory › Users, then removes her with Google's "Transfer data" step: all of hers to Grace.
    await adminPage(hedy, origin, "Directory", "Users");
    const users = hedy.getByRole("table", { name: "Users" });
    await users.getByRole("row", { name: /Ada Lovelace/ }).getByRole("button", { name: /More actions for/ }).click();
    await hedy.getByRole("menuitem", { name: "Suspend", exact: true }).click();
    await expect(users.getByRole("row", { name: /Ada Lovelace/ })).toContainText("Suspended");
    await hedy.getByRole("button", { name: "More actions for Ada Lovelace" }).click();
    await hedy.getByRole("menuitem", { name: "Remove Ada Lovelace from the organization", exact: true }).click();
    const leaving = hedy.getByRole("dialog", { name: "Remove Ada Lovelace?" });
    await expect(leaving.getByRole("checkbox", { name: /Drive and Docs/ })).toBeChecked();
    await leaving.getByLabel("Transfer to", { exact: true }).selectOption(graceId);
    await leaving.getByRole("button", { name: "Remove from organization", exact: true }).click();
    await expect(leaving).toBeHidden({ timeout: 30_000 });
    await expect(users.getByText("Ada Lovelace")).toHaveCount(0);
    // Grace opens Ada's old link, as its owner now; the audit lists the file handed over.
    await grace.goto(`${origin}/d/${budget.id}`);
    await expect(grace.getByRole("heading", { name: "Budget 2027.txt" })).toBeVisible({ timeout: 30_000 });
    const entry = await (await grace.request.get(`${origin}/workspace-api/files/${budget.id}`)).json() as { owner: { id: string } };
    expect(entry.owner.id).toBe(graceId);
    const handed = await call<{ operation: { handover: { from: string; to: string } } }[]>(hedy, origin, "admin.audit.list", { resource: budget.id, capability: "drive.admin.file.transfer" });
    expect(handed.map((record) => record.operation.handover)).toEqual([{ from: adaId, to: graceId }]);
    // Both of Ada's browsers are outside the organization now.
    expect((await laptop.request.post(`${origin}/workspace-api/capabilities/drive.file.list`, { data: {} })).ok()).toBe(false);

    // operations.md section 4: the drill. The backup is restored apart, under another address, with the journal kept on
    // its own volume; the production server keeps running.
    const drillPort = await freePort();
    const drillOrigin = `http://127.0.0.1:${drillPort}`;
    const drillSettings = settingsOf(places.drill, drillOrigin, await postgres?.database());
    const restored = await cli(["restore", set, "--key-file", key, "--journal", places.journal, "--apart", "--address", drillOrigin], drillSettings);
    expect(restored).toContain(taken.id);
    drill = (await serve(drillSettings, drillPort)).child;

    // Held: Grace, who signs in there, is let in by nobody; Hedy, the deployment's administrator, is.
    const graceDrill = await browserOf(browser);
    pages.push(graceDrill);
    await graceDrill.goto(`${drillOrigin}/#/files`);
    await graceDrill.getByRole("link", { name: `Continue with ${PROVIDER.name}` }).click();
    await graceDrill.getByRole("link", { name: "Grace Hopper", exact: true }).click();
    expect((await (await graceDrill.request.get(`${drillOrigin}/workspace-api/session`)).json() as { principal: unknown }).principal).toBeNull();
    const hedyDrill = await browserOf(browser);
    pages.push(hedyDrill);
    await signIn(hedyDrill, drillOrigin, "Hedy Lamarr");
    await adminPage(hedyDrill, drillOrigin, "Reporting", "Backup and restore");
    await expect(hedyDrill.getByText("Restored apart for a drill and held.", { exact: false })).toBeVisible();
    const facts = hedyDrill.getByRole("table", { name: "What the restore did" });
    await expect(facts).toContainText(drillOrigin);
    // Every session ended, and every browser's approval: Ada's laptop, approved before the backup, is not approved here.
    await expect(facts).toContainText("Browsers' approvals for protected files: 1");
    // What was taken away after the backup is taken away again: Ada's suspension and her removal.
    const applied = hedyDrill.getByRole("table", { name: "Applied again" });
    await expect(applied).toContainText(`Suspended ${adaId} again.`);
    await expect(applied).toContainText(`Removed ${adaId} from the organization again.`);
    // The laptop's revocation is covered by the restore itself.
    await expect(hedyDrill.getByRole("table", { name: "Passed over" })).toContainText("Covered by the restore");

    // Hedy releases the hold: Grace signs in there and finds the budget as the backup kept it; Ada is not a member.
    await hedyDrill.getByRole("button", { name: "Release the hold" }).click();
    await hedyDrill.getByRole("group", { name: "Release the hold" }).getByRole("button", { name: "Release", exact: true }).click();
    await expect(hedyDrill.getByText(/^Released /)).toBeVisible({ timeout: 30_000 });
    await signIn(graceDrill, drillOrigin, "Grace Hopper");
    await graceDrill.getByRole("searchbox", { name: "Search in Drive" }).fill("Budget 2027");
    await graceDrill.getByRole("searchbox", { name: "Search in Drive" }).press("Enter");
    const restoredTitle = graceDrill.getByRole("main").getByTitle("Budget 2027.txt", { exact: true });
    await expect(restoredTitle).toBeVisible({ timeout: 30_000 });
    await expect(restoredTitle).toHaveText("Budget 2027");
    const restoredBudget = await graceDrill.request.get(`${drillOrigin}/workspace-api/files/${budget.id}/content`);
    expect(restoredBudget.ok()).toBe(true);
    expect(await restoredBudget.text()).toBe("Budget 2027: 42");
    expect((await graceDrill.request.get(`${drillOrigin}/workspace-api/files/${separate.id}/content`)).status()).toBe(404);
    const drillMembers = await call<{ name: string }[]>(hedyDrill, drillOrigin, "organization.member.list");
    expect(drillMembers.map((member) => member.name)).not.toContain("Ada Lovelace");
  } finally {
    for (const page of pages) await page.context().close().catch(() => undefined);
    await stop(drill);
    await stop(server);
    await postgres?.stop();
    for (const place of Object.values(places)) await rm(place, { recursive: true, force: true });
  }
});
