import assert from "node:assert/strict";
import { chromium, expect, type Locator } from "@playwright/test";

/** Enroll using the real OWS form; intercept the one synthetic credential before it can leave the browser test. */
export async function checkCloudImport(section: Locator, personal: boolean, target: string) {
  const service = personal ? "microsoft" : "gmail", source = service + "@example.test";
  const expectedHost = personal ? "outlook.office365.com" : "imap.gmail.com";
  const scope = personal ? "https://outlook.office.com/IMAP.AccessAsUser.All" : "https://mail.google.com/";
  const provider = section.getByLabel("Source mail service");
  await provider.selectOption(service);
  await expect(section).toContainText("Your organization must allow IMAP connections to " + expectedHost);
  await expect(section.getByLabel("IMAP host")).toHaveValue(expectedHost);
  await expect(section.getByLabel("IMAP host")).not.toBeEditable();
  await expect(section.getByLabel("IMAP port")).toHaveValue("993");
  await expect(section.getByLabel("Connection security")).toBeDisabled();
  await section.getByLabel("Old email address").fill(source);
  if (!personal) await section.getByLabel("Target mailbox").fill(target);
  await section.getByRole("button", { name: "Continue to private sign-in" }).click();
  const item = section.getByRole("region", { name: source + " → " + target });
  await expect(item).toContainText(scope);
  await expect(item.getByRole("link", { name: "Provider authorization guide" })).toHaveAttribute("href", personal ? /^https:\/\/learn\.microsoft\.com\// : /^https:\/\/developers\.google\.com\//);
  const credential = item.getByLabel("OAuth access token");
  await expect(credential).toBeHidden();
  await item.getByText("Use an existing IMAP access token", { exact: true }).click();
  await expect(credential).toHaveAttribute("type", "password");
  const route = personal ? "/workspace-api/mail/import/personal/private-source" : "/workspace-api/mail/import/private-source";
  const intercepted = Promise.withResolvers<unknown>();
  await section.page().route("**" + route, async request => {
    intercepted.resolve(request.request().postDataJSON());
    await request.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ message: "Local test sign-in declined" }) });
  }, { times: 1 });
  await credential.fill("test-only");
  await item.getByRole("button", { name: "Test both mailboxes" }).click();
  assert.deepEqual(await intercepted.promise, { id: await item.getAttribute("data-import-id"), revision: 0, login: source, authentication: "oauth", credential: "test-only" });
  await expect(item.getByRole("alert")).toHaveText("Local test sign-in declined");
  await item.getByRole("button", { name: "Authorize this import with " + (personal ? "Microsoft 365" : "Gmail") }).click();
  await expect(item).toContainText("Both mailboxes checked");
  await expect(item.getByRole("button", { name: "Start import" })).toBeVisible();
  await expect(credential).toHaveCount(0);
  await item.getByRole("button", { name: "End import" }).click();
  await item.getByRole("button", { name: "Erase working copy and end" }).click();
  await expect(item).toContainText("Ended", { timeout: 30_000 });
  if (!personal) {
    await section.getByLabel("Source mailbox").selectOption("private");
    await section.getByLabel("Member whose mail is being imported").selectOption("ada");
  }
  await provider.selectOption("");
}


/** Optional native fixture: the page and its worker share the same isolated native mail service and database as the HTTP and MCP checks. */
export async function migrationPage(options: { origin: string; cookie: string; source: string; target: string; imapPort: number; privatePassword: string; screenshots?: string; engine: string }) {
  const browser = await chromium.launch({ channel: "chrome" });
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    const [name, ...value] = options.cookie.split("=");
    await page.context().addCookies([{ name, value: value.join("="), url: options.origin, httpOnly: true }]);
    const listed = Promise.withResolvers<void>(), show = Promise.withResolvers<void>();
    await page.route("**/capabilities/mail.import.list", async route => {
      const response = await route.fetch();
      listed.resolve();
      await show.promise;
      await route.fulfill({ response });
    }, { times: 1 });
    await page.goto(options.origin + "/#/admin/p/mail.settings");
    const section = page.getByRole("region", { name: "Bring mail in" });
    await expect(section).toBeVisible({ timeout: 20_000 });
    const cutover = section.locator("details").filter({ hasText: "Switch incoming mail to this server" });
    await cutover.locator("summary").focus();
    await page.keyboard.press("Enter");
    await expect(cutover.getByRole("listitem")).toHaveCount(6);
    await expect(cutover.getByRole("listitem").nth(2)).toContainText("incoming SMTP on port 25");
    await expect(cutover.getByRole("listitem").nth(3)).toContainText("zero new messages");
    await expect(cutover.getByRole("listitem").last()).toContainText("erase the working copy");
    await page.keyboard.press("Enter");
    await section.getByLabel("Source mailbox").selectOption({ value: JSON.stringify(["ada", options.source]) });
    await section.getByLabel("Target mailbox").fill(options.target);
    const check = section.getByRole("button", { name: "Test both mailboxes" });
    await listed.promise;
    await expect(check).toBeDisabled();
    show.resolve();
    await expect(section.getByText("Ended", { exact: true }).first()).toBeVisible();
    await expect(check).toBeEnabled();
    await check.focus();
    await page.keyboard.press("Enter");
    const addresses = section.getByRole("region", { name: options.source + " → " + options.target });
    const ready = addresses.filter({ has: page.getByRole("button", { name: "Start import" }) });
    await expect(ready).toHaveCount(1);
    const id = await ready.getAttribute("data-import-id");
    assert.match(id ?? "", /^[0-9a-f-]{36}$/u);
    const job = section.locator('[data-import-id="' + id + '"]');
    await expect(job).toContainText("Both mailboxes checked", { timeout: 15_000 });
    const start = job.getByRole("button", { name: "Start import" });
    const desktop = await start.boundingBox();
    assert.ok(desktop);
    await start.click();
    await expect(job).toContainText("Completed", { timeout: 35_000 });
    await expect(job.getByRole("table")).toContainText("Receipts");
    if (options.screenshots) {
      await job.getByRole("heading").scrollIntoViewIfNeeded();
      await page.screenshot({ path: options.screenshots + "/mail-import-" + options.engine + "-desktop.png" });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    const toggle = cutover.locator("summary");
    await toggle.click();
    const toggleBox = await toggle.boundingBox();
    assert.ok(toggleBox && toggleBox.x >= 0 && toggleBox.x + toggleBox.width <= 390 && toggleBox.height >= 44);
    await expect(cutover.getByRole("listitem").last()).toBeVisible();
    assert.ok(await cutover.evaluate(element => element.scrollWidth <= element.clientWidth));
    if (options.screenshots) {
      await toggle.scrollIntoViewIfNeeded();
      await page.screenshot({ path: options.screenshots + "/mail-cutover-" + options.engine + "-phone.png" });
    }
    await toggle.click();
    const end = job.getByRole("button", { name: "End import" });
    await end.scrollIntoViewIfNeeded();
    const phone = await end.boundingBox();
    assert.ok(phone && phone.x + phone.width <= 390);
    await expect(job.locator(".mail-import-count-label").first()).toBeVisible();
    if (options.screenshots) await page.screenshot({ path: options.screenshots + "/mail-import-" + options.engine + "-phone.png" });
    await end.click();
    await job.getByRole("button", { name: "Cancel" }).click();
    await expect(job).toContainText("Completed");
    await end.click();
    await job.getByRole("button", { name: "Erase working copy and end" }).click();
    await expect(job).toContainText("Ended", { timeout: 30_000 });
    await section.getByLabel("Source mailbox").selectOption("private");
    await section.getByLabel("Member whose mail is being imported").selectOption("ada");
    await checkCloudImport(section, false, options.target);
    await section.getByLabel("Old email address").fill(options.source);
    await section.getByLabel("IMAP host").fill("127.0.0.1");
    await section.getByLabel("Connection security").selectOption("none");
    await section.getByLabel("IMAP port").fill(String(options.imapPort));
    await section.getByLabel("Target mailbox").fill(options.target);
    await section.getByRole("button", { name: "Continue to private sign-in" }).click();
    const awaiting = addresses.filter({ hasText: "Waiting for private sign-in" });
    await expect(awaiting).toHaveCount(1);
    const reserved = await awaiting.getAttribute("data-import-id");
    assert.ok(reserved);
    const one = section.locator('[data-import-id="' + reserved + '"]');
    await expect(one.getByLabel("Source sign-in name")).toHaveValue(options.source);
    const privateField = one.getByLabel("Private password or token");
    await expect(privateField).toHaveAttribute("type", "password");
    await privateField.fill(options.privatePassword);
    await one.getByRole("button", { name: "Test both mailboxes" }).click();
    await expect(one).toContainText("Both mailboxes checked");
    await expect(privateField).toHaveCount(0);
    await one.getByRole("button", { name: "Start import" }).click();
    await expect(one).toContainText("Completed", { timeout: 35_000 });
    await one.getByRole("button", { name: "End import" }).click();
    await one.getByRole("button", { name: "Erase working copy and end" }).click();
    await expect(one).toContainText("Ended", { timeout: 30_000 });
    console.log("Mail import controls (CSS px)", options.engine, { desktop: [desktop.width, desktop.height], phone: [phone.width, phone.height], cutover: [toggleBox.width, toggleBox.height] });
  } finally { await browser.close(); }
}
