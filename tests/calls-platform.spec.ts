import { expect, test, type APIRequestContext } from "@playwright/test";
import { CORE, freshServer, makeAdministrator, skipStarterPack } from "./support/first-run";
import { SERVER } from "./support/workspace";

/*
 * Calls as a part of the platform, as a person sees it (R8; RAT-01, RAT-02, RTC-049, RTC-050): Admin › Apps › Calls
 * with the provider, what it declares and the deployment's checks above the module's settings, and Meet's home page
 * once the organization turned calls off. The person of a workspace of one's own administers the organization and
 * the deployment. The test servers have no media service, so the media check is degraded, as it is said to be.
 */

const api = (id: string) => `${SERVER}/workspace-api/capabilities/${id}`;
async function call<T = Record<string, unknown>>(request: APIRequestContext, id: string, input: object = {}): Promise<T> {
  const answer = await request.post(api(id), { data: input });
  expect(answer.ok(), `${id}: ${await answer.text()}`).toBeTruthy();
  return await answer.json() as T;
}
const callsOn = ({ request }: { request: APIRequestContext }) => call(request, "workspace.module.turn", { module: "rtc", on: true });
test.beforeEach(callsOn);
test.afterEach(callsOn);

test("Admin › Apps › Calls shows the provider, what it declares, the checks and the settings under them (RAT-02, RTC-049, RTC-050)", async ({ page }) => {
  await page.goto("/#/admin/p/rtc.settings");
  await expect(page.getByRole("heading", { name: "Calls", exact: true, level: 1 })).toBeVisible();
  const provider = page.getByRole("table", { name: "Media provider" });
  await expect(provider.getByRole("cell", { name: /Media service \(mediasoup\)/ })).toBeVisible();
  await expect(provider.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "Outside clients that can join", exact: true }) }))
    .toContainText("not Matrix clients, SIP or the telephone network");
  const checks = page.getByRole("table", { name: "Checks" });
  // Each check is named, with a line under its name that says what it looks at.
  const row = (name: string) => checks.getByRole("row").filter({ has: page.locator(".ad-check-name").getByText(name, { exact: true }) });
  await expect(row("Provider")).toContainText("Working");
  await expect(row("Provider").locator(".ad-hint")).toHaveText("The media engine calls are bound to, the protocols it speaks and the outside clients that can join its calls.");
  await expect(row("Media service").locator(".ad-hint")).toContainText("signed with the workspace's secret");
  // Without a media service calls still ring and are joined; that only changes what people get.
  await expect(row("Media service")).toContainText("Degraded");
  await expect(row("Media service")).toContainText("Only what is shown");
  await expect(row("Media service")).toContainText("WORKSPACE_RTC_MEDIA_URL");
  // Nothing the deployment keeps to itself is shown: no address, no secret.
  await expect(checks).not.toContainText("http://");
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(row("Provider")).toContainText("Working");
  // The module's settings, drawn by the console under the page: the organization's and the deployment's.
  await expect(page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name: "Screen sharing in new calls", exact: true }) })).toBeVisible();
  await expect(page.locator(".ad-setting").filter({ has: page.getByRole("heading", { name: "Media service region", exact: true }) })).toBeVisible();
});

test("with calls turned off, Meet plans meetings and offers nothing that holds one, with the reason (RAT-01)", async ({ page, request }) => {
  await call(request, "workspace.module.turn", { module: "rtc", on: false });
  await page.goto("/#/meet");
  const reason = "Your organization has turned calls off. Meetings can still be planned and shared; nobody can start or join one until an administrator turns Calls on in Admin › Apps.";
  await expect(page.getByRole("status").filter({ hasText: reason })).toBeVisible();
  await page.getByLabel("Enter a code or link").fill("abc-defg-hij");
  await expect(page.getByRole("button", { name: "Join", exact: true }).first()).toBeDisabled();
  await page.getByRole("button", { name: "New meeting" }).click();
  await expect(page.getByRole("menuitem", { name: "Start an instant meeting" })).toBeDisabled();
  // A meeting for later is a business object of its own: it is still made, and its link shared.
  await page.getByRole("menuitem", { name: "Create a meeting for later" }).click();
  await expect(page.getByTestId("meeting-link")).toContainText("#/meet/");
  await expect(page.getByRole("dialog").getByRole("button", { name: "Join now" })).toBeDisabled();

  // Turned on again, the entries come back as the server's state says.
  await call(request, "workspace.module.turn", { module: "rtc", on: true });
  await page.reload();
  await expect(page.getByRole("status").filter({ hasText: reason })).toHaveCount(0);
  await page.getByRole("button", { name: "New meeting" }).click();
  await expect(page.getByRole("menuitem", { name: "Start an instant meeting" })).toBeEnabled();
});

test("the deployment operator changes the call relay in Admin and restores the host settings", async ({ page }) => {
  test.setTimeout(90_000);
  const server = await freshServer(CORE + ",rtc");
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await skipStarterPack(page);
    await page.getByRole("button", { name: "Open the workspace" }).click();
    await expect.poll(async () => (await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.workspace?.id).toBe("default");
    await page.goto(server.origin + "/#/admin/p/rtc.settings");
    const form = page.getByRole("region", { name: "Call relays" });
    const urls = form.getByLabel("STUN and TURN URLs, one per line");
    await urls.fill("stun:127.0.0.1:9");
    await form.getByLabel("Credential lifetime in seconds").fill("300");
    await form.getByRole("button", { name: "Save and check relays" }).click();
    await expect(form.getByRole("status")).toContainText("Relay settings saved");
    await page.reload();
    await expect(urls).toHaveValue("stun:127.0.0.1:9");
    await form.getByRole("button", { name: "Use host settings" }).click();
    await expect(form.getByText("This installation inherits its host settings.")).toBeVisible();
  } finally {
    await page.close();
    await server.stop();
  }
});
