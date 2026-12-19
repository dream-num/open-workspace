import { createHmac, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, PAGE, prepareAccounts, visit, workIn } from "./support/accounts";
import { attachChatScreen, chatViewports, openChatPlatforms } from "./support/chat-platforms";

for (const viewport of chatViewports) {
  test(`AGP-091: set up Slack and Feishu from the connector permissions at ${viewport.width}x${viewport.height}`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const pages = await prepareAccounts(browser);
    const [page] = pages;
    try {
      await page.setViewportSize(viewport);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE });
      const org = await call<{ id: string }>(page, "organization.organization.create", { name: "Bot setup " + randomUUID() });
      await workIn(page, org.id);
      await visit(page, "#/admin");
      await openChatPlatforms(page);
      const main = page.getByRole("main");
      const step = main.locator('[aria-current="step"]');
      const fits = async () => expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await expect(step).toContainText("Choose platform");
      for (const name of ["Slack", "Feishu", "Lark", "DingTalk", "Discord", "Microsoft Teams", "Google Chat", "WeCom"]) {
        const card = main.locator(".id-platform-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
        await expect(card.locator(".id-platform-mark use")).toHaveAttribute("href", /#chat-/);
        await expect.poll(() => card.locator(".id-platform-mark").evaluate(el => (el as SVGSVGElement).getBBox().width)).toBeGreaterThan(0);
      }
      await fits();
      for (const name of ["Slack", "Feishu"]) {
        const slack = name === "Slack";
        await main.getByRole("link", { name: "Set up " + name }).click();
        await expect(step).toContainText("Create app");
        await expect(main.getByRole("link", { name: "Open " + name + " developer console" }))
          .toHaveAttribute("href", slack ? "https://api.slack.com/apps" : "https://open.feishu.cn/app");
        await expect(main.getByRole("radio", { name: "Long connection" })).toBeChecked();
        await main.getByRole("radio", { name: "HTTPS callback" }).check();
        await expect(main.getByText(/Set WORKSPACE_URL/)).toBeVisible();
        await main.getByRole("radio", { name: "Long connection" }).check();
        if (slack) await main.getByLabel("Slack workspace ID (team ID)").fill("T" + randomUUID().slice(0, 8));
        await main.getByRole("button", { name: "Generate configuration" }).click();
        await expect(step).toContainText("Enter credentials");
        await expect(main.getByLabel("App manifest", { exact: true })).toBeHidden();
        await expect(main.getByLabel("Request address", { exact: true })).toHaveCount(0);
        await expect(main.getByRole("status").filter({ hasText: "Waiting for the secrets" })).toBeInViewport();
        await fits();
        await attachChatScreen(page, info, name + " credentials");
        if (slack) {
          await main.getByRole("button", { name: "Copy App manifest" }).click();
          const manifest = JSON.parse(await page.evaluate(() => navigator.clipboard.readText()));
          expect(manifest.settings.socket_mode_enabled).toBe(true);
          await main.getByText("Check permissions and events").click();
          await expect(main.locator(".id-permissions code")).toHaveText([...manifest.oauth_config.scopes.bot, ...manifest.settings.event_subscriptions.bot_events]);
          await main.getByRole("button", { name: "Copy connections:write" }).click();
          expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("connections:write");
        } else {
          await expect(main.locator(".id-permissions code")).toHaveText(["im:message.group_at_msg:readonly", "im:message.p2p_msg:readonly",
            "im:message:send_as_bot", "im:chat:readonly", "im.message.receive_v1"]);
          await main.getByRole("button", { name: "Copy im:message:send_as_bot" }).click();
          expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("im:message:send_as_bot");
        }
        await main.getByText("Advanced settings", { exact: true }).click();
        const pairing = main.getByRole("checkbox", { name: /Receive messages from paired/ });
        await expect(pairing).not.toBeChecked();
        // The server confirms the change before the checkbox and generated manifest update.
        await pairing.click();
        await expect(pairing).toBeChecked();
        await expect(main.locator(".id-permissions")).toContainText([slack ? "groups:history" : "im:message.group_msg", slack ? "message.groups" : "im.message.recalled_v1"]);
        await fits();
        if (viewport.width === 390) {
          await main.getByRole("button", { name: "Enter credentials" }).click();
          await expect(main.locator("form input").first()).toBeFocused();
        }
        await expect(main.getByLabel(slack ? "Bot token" : "App Secret", { exact: true })).toHaveAttribute("type", "password");
        await main.getByRole("button", { name: "Remove", exact: true }).click();
        await page.getByRole("dialog").getByRole("button", { name: "Remove", exact: true }).click();
        await expect(step).toContainText("Choose platform");
      }
    } finally { await closeAccounts(pages); }
  });

  test(`AGP-091: set up and remove a chat platform at ${viewport.width}x${viewport.height}`, async ({ browser }, info) => {
    test.setTimeout(120_000);
    const pages = await prepareAccounts(browser);
    const [page] = pages;
    try {
      await page.setViewportSize(viewport);
      await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin: PAGE });
      const stamp = randomUUID();
      const organization = (name: string) => call<{ id: string }>(page, "organization.organization.create", { name: name + " " + stamp });
      const first = await organization("Setup"), second = await organization("Other");
      await workIn(page, first.id);
      const secret = "test-only-signing-value", token = "test-only-bot-value";
      const containsCredential = (value: string) => value.includes(secret) || value.includes(token);
      let disclosed = false;
      page.on("console", message => { disclosed ||= containsCredential(message.text()); });
      page.on("pageerror", error => { disclosed ||= containsCredential(error.message); });
      await page.route("**/workspace-api/capabilities/identity.platform.**", async route => {
        const response = await route.fetch();
        disclosed ||= containsCredential(await response.text());
        await route.fulfill({ response });
      });
      await visit(page, "#/admin");
      await openChatPlatforms(page);
      const main = page.getByRole("main");
      async function expectSetupState(label: string) {
        const line = main.getByRole("status").filter({ hasText: label });
        await expect(line).toBeVisible();
        // Form and copy actions can scroll the Admin pane. Check what fits from the top.
        await main.evaluate(pane => { pane.scrollTop = 0; });
        if (viewport.width === 1440) await expect(line).toBeInViewport({ ratio: 1 });
      }
      await expect(main.getByRole("heading", { name: "test-chat" })).toBeVisible();
      const platform = main.locator(".ad-card").filter({ has: page.getByRole("heading", { name: "test-chat", exact: true }) });
      for (const [label, supported] of [["Thread replies", true], ["File replies", false], ["Links in replies", true], ["Automatic bot identification", true]] as const) {
        await expect(platform.locator("dl div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd"))
          .toHaveText(supported ? "Supported" : "Not supported");
      }
      await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
      await attachChatScreen(page, info, "Chat platforms");
      await platform.getByRole("link", { name: "Set up" }).click();
      const team = "team-" + stamp.slice(0, 8);
      await main.getByLabel("App name").fill("Example chat app");
      await main.getByLabel("Platform installation ID").fill(team);
      await main.getByRole("button", { name: "Generate configuration" }).click();
      const address = api("chat-platforms/test-chat/" + team + "/events");
      await expect(main.getByLabel("Request address", { exact: true })).toHaveText(address);
      await main.getByRole("button", { name: "Copy App manifest" }).click();
      await expect(main.getByText("Copied", { exact: true })).toHaveCount(1);
      expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual({ appName: "Example chat app", requestUrl: address });
      await main.getByRole("button", { name: "Copy Request address" }).click();
      await expect(main.getByText("Copied", { exact: true })).toHaveCount(2);
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(address);
      // The page draws one input for each credential the connector declares. It has no words for the fixture platform, so the labels are the ids.
      const signing = main.getByLabel("signingSecret", { exact: true }), bot = main.getByLabel("botToken", { exact: true });
      await expect(main.locator("form.id-form fieldset")).toHaveCount(2);
      await expect(signing).toHaveAttribute("type", "password");
      await expect(bot).toHaveAttribute("type", "password");
      await expectSetupState("Waiting for the secrets");
      await attachChatScreen(page, info, "Waiting for the secrets");
      await signing.fill(secret);
      await bot.fill(token);
      await expect(main.getByLabel("Bot user ID", { exact: true })).toHaveCount(0);
      await expect(main.getByRole("button", { name: "Activate", exact: true })).toHaveCount(0);
      await main.getByRole("button", { name: "Save credentials" }).click();
      await expect(main.getByText("Set", { exact: true })).toHaveCount(2);
      expect(await signing.inputValue() === "").toBe(true);
      expect(await bot.inputValue() === "").toBe(true);
      await expectSetupState("Waiting for the platform's first request");
      await expect(main.locator('[aria-current="step"]')).toContainText("Verify connection");
      await expect(main.getByText("Bot user ID: test-bot")).toBeVisible();
      await attachChatScreen(page, info, "Waiting for the first request");
      const data = JSON.stringify({ type: "url_verification", challenge: "test-challenge" });
      const timestamp = String(Math.floor(Date.now() / 1000));
      const signature = createHmac("sha256", secret).update(`v0:${timestamp}:${data}`).digest("hex");
      const answer = await page.request.post(address, { data, headers: { "content-type": "application/json",
        "x-slack-request-timestamp": timestamp, "x-slack-signature": "v0=" + signature } });
      expect(answer.status()).toBe(200);
      expect(await answer.json()).toEqual({ challenge: "test-challenge" });
      await main.getByRole("button", { name: "Refresh status" }).click();
      await expect(main.getByText("Receiving", { exact: true })).toBeVisible();
      await attachChatScreen(page, info, "Receiving");
      expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      expect(containsCredential(await page.content())).toBe(false);

      await workIn(page, second.id);
      await page.reload();
      await expect(main.getByText("This installation or platform is unavailable.")).toBeVisible();
      await main.getByRole("link", { name: "Chat platforms" }).click();
      await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
      await workIn(page, first.id);
      await page.reload();
      const row = main.getByRole("row").filter({ has: page.getByRole("link", { name: team }) });
      await expect(row).toContainText("Receiving");
      await row.getByRole("link").click();
      await expect(main.getByLabel("Request address", { exact: true })).toHaveText(address);
      await expect(main.getByLabel("App manifest", { exact: true })).toContainText("Example chat app");
      await expect(main.getByText("Set", { exact: true })).toHaveCount(2);
      expect(await signing.inputValue() === "").toBe(true);
      expect(await bot.inputValue() === "").toBe(true);
      await main.getByRole("button", { name: "Turn off" }).click();
      await expect(main.getByText("Off", { exact: true })).toBeVisible();
      await main.getByRole("button", { name: "Turn on" }).click();
      await expect(main.getByText("Receiving", { exact: true })).toBeVisible();
      // The revocation alert can cover Remove on a phone. Dismiss only this installation's notification.
      const alert = page.getByTestId("attention-card").filter({ hasText: team });
      await page.addLocatorHandler(alert, card => card.getByRole("button", { name: "Dismiss", exact: true }).click());
      await bot.fill("test-revoked");
      await main.getByRole("button", { name: "Save credentials" }).click();
      await expect(main.getByText("Off", { exact: true })).toBeVisible();
      await expect(main.getByText(/The platform refused the credentials at .+/)).toBeVisible();
      await expect(main.getByRole("button", { name: "Turn on" })).toBeDisabled();
      await attachChatScreen(page, info, "Off after revocation");
      await main.getByRole("button", { name: "Remove" }).click();
      const dialog = page.getByRole("dialog", { name: `Remove ${team}?` });
      await expect(dialog).toBeVisible();
      await attachChatScreen(page, info, "Remove installation");
      await dialog.getByRole("button", { name: "Cancel" }).click();
      await expect(main.getByRole("heading", { name: team })).toBeVisible();
      await main.getByRole("button", { name: "Remove" }).click();
      await dialog.getByRole("button", { name: "Remove" }).click();
      await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
      await page.unrouteAll({ behavior: "wait" });
      expect(disclosed, "a credential appeared in a response or browser output").toBe(false);
    } finally { await closeAccounts(pages); }
  });
}

test("AGP-091: Slack, Feishu, Lark, Microsoft Teams and Google Chat are offered with what they support and the credentials each declares, and Feishu's, Teams' and Google Chat's setup ask for the app's id only with them", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  try {
    // Only an organization's administrator reaches the page, and whoever makes an organization owns it.
    const organization = await call<{ id: string }>(page, "organization.organization.create", { name: "Feishu setup " + randomUUID() });
    await workIn(page, organization.id);
    await visit(page, "#/admin");
    await openChatPlatforms(page);
    const main = page.getByRole("main");
    // Each card names what the platform's connector declares, in its order and with the labels of the installation's form.
    for (const [name, credentials] of [["Slack", [["Signing secret", true], ["Bot token", true]]],
      ...["Feishu", "Lark"].map(name => [name, [["App ID", false], ["App Secret", true], ["Verification Token", true], ["Encrypt Key", true]]] as const),
      ["Microsoft Teams", [["Microsoft App ID", false], ["Client secret", true], ["App Tenant ID", false]]],
      ["Google Chat", [["Project number", false], ["Service account email", false], ["Service account key (JSON)", true], ["Google Workspace customer ID", false], ["Google Workspace domain ID", false]]]] as const) {
      const card = main.locator(".id-platform-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
      await card.locator("summary").click();
      const declared = main.getByLabel(`Credentials ${name} issues`, { exact: true });
      await expect(declared.locator("dt")).toHaveText(credentials.map(([label]) => label));
      await expect(declared.locator("dd")).toHaveText(credentials.map(([, secret]) => secret ? "Secret, never shown again" : "Shown once entered"));
    }
    for (const name of ["Slack", "Feishu", "Lark", "Microsoft Teams", "Google Chat"]) {
      const platform = main.locator(".ad-card").filter({ has: page.getByRole("heading", { name, exact: true }) });
      for (const [label, supported] of [["Automatic bot identification", true], ["Private replies", true], ["Thread replies", true], ["Editing replies", true],
        ["Task status updates", true], ["Direct messages", true], ["File replies", false], ["Links in replies", true]] as const) {
        await expect(platform.locator("dl div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd"))
          .toHaveText(supported ? "Supported" : "Not supported");
      }
    }
    await main.getByRole("link", { name: "Set up Feishu", exact: true }).click();
    await expect(main.getByRole("heading", { name: "Set up Feishu" })).toBeVisible();
    await expect(main.getByLabel("App name")).toBeVisible();
    // The App ID is the installation's id, entered once with the credentials after the configuration is generated.
    await expect(main.getByText("You enter the App ID with the credentials, after the configuration is generated.")).toBeVisible();
    await expect(main.getByLabel("App ID", { exact: true })).toHaveCount(0);
    await expect(main.getByLabel("Platform installation ID")).toHaveCount(0);
    await expect(main.getByRole("button", { name: "Generate configuration" })).toBeVisible();
    // Teams' bot is registered in Azure, and its Microsoft App ID is the installation's id in the same way.
    await visit(page, "#/admin");
    await openChatPlatforms(page);
    await main.getByRole("link", { name: "Set up Microsoft Teams", exact: true }).click();
    await expect(main.getByRole("heading", { name: "Set up Microsoft Teams" })).toBeVisible();
    await expect(main.getByText("You enter the Microsoft App ID with the credentials, after the configuration is generated.")).toBeVisible();
    await expect(main.getByLabel("Platform installation ID")).toHaveCount(0);
    // Google Chat's app is configured in a Google Cloud project, whose number is the installation's id in the same way.
    await visit(page, "#/admin");
    await openChatPlatforms(page);
    await main.getByRole("link", { name: "Set up Google Chat", exact: true }).click();
    await expect(main.getByRole("heading", { name: "Set up Google Chat" })).toBeVisible();
    await expect(main.getByText("You enter the Project number with the credentials, after the configuration is generated.")).toBeVisible();
    await expect(main.getByLabel("Platform installation ID")).toHaveCount(0);
  } finally { await closeAccounts(pages); }
});

test("BRG-061: Discord is offered with the connection the workers keep, and its installation has no request address", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  try {
    const organization = await call<{ id: string }>(page, "organization.organization.create", { name: "Discord setup " + randomUUID() });
    await workIn(page, organization.id);
    await visit(page, "#/admin");
    await openChatPlatforms(page);
    const main = page.getByRole("main");
    const declared = main.getByLabel("Credentials Discord issues", { exact: true });
    await expect(declared.locator("dt")).toHaveText(["Application ID", "Bot token", "Server IDs"]);
    await expect(declared.locator("dd")).toHaveText(["Shown once entered", "Secret, never shown again", "Shown once entered"]);
    const card = main.locator(".ad-card").filter({ has: page.getByRole("heading", { name: "Discord", exact: true }) });
    for (const [label, supported] of [["Automatic bot identification", true], ["Private replies", true], ["Thread replies", true], ["Editing replies", true],
      ["Task status updates", true], ["Direct messages", true], ["File replies", false], ["Links in replies", true]] as const) {
      await expect(card.locator("dl div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd")).toHaveText(supported ? "Supported" : "Not supported");
    }
    await main.getByRole("link", { name: "Set up Discord", exact: true }).click();
    await expect(main.getByText("You enter the Application ID with the credentials, after the configuration is generated.")).toBeVisible();
    await main.getByLabel("App name").fill("Workspace on Discord");
    await main.getByRole("button", { name: "Generate configuration" }).click();
    // Discord delivers over the Gateway the workers keep open: there is no address to copy, and nothing is connected yet.
    await expect(main.getByText("Discord delivers over a connection the workspace's workers keep open, so this installation has no request address.")).toBeVisible();
    await expect(main.getByLabel("Request address", { exact: true })).toHaveCount(0);
    await expect(main.getByRole("status", { name: "Connection" })).toHaveText("Connection Closed while the installation is not receiving");
    await expect(main.getByLabel("Application ID", { exact: true })).toBeVisible();
    await expect(main.getByLabel("Bot token", { exact: true })).toHaveAttribute("type", "password");
    await expect(main.getByLabel("Server IDs", { exact: true })).toHaveAttribute("type", "text");
    expect(await main.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await main.getByRole("button", { name: "Remove" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
    await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
  } finally { await closeAccounts(pages); }
});

test("AGP-091: DingTalk is offered with what it supports, and its setup asks for the RobotCode only with the credentials", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  try {
    const organization = await call<{ id: string }>(page, "organization.organization.create", { name: "DingTalk setup " + randomUUID() });
    await workIn(page, organization.id);
    await visit(page, "#/admin");
    await page.getByRole("main").getByRole("link", { name: "Chat platforms" }).click();
    const main = page.getByRole("main");
    const platform = main.locator(".ad-card").filter({ has: page.getByRole("heading", { name: "DingTalk", exact: true }) });
    // A robot's plain messages reply to no message and are not changed, and links and files are not sent: each says so.
    for (const [label, supported] of [["Automatic bot identification", true], ["Private replies", true], ["Thread replies", false], ["Editing replies", false],
      ["Task status updates", true], ["Direct messages", true], ["File replies", false], ["Links in replies", false]] as const) {
      await expect(platform.locator("dl div").filter({ has: page.getByText(label, { exact: true }) }).locator("dd"))
        .toHaveText(supported ? "Supported" : "Not supported");
    }
    await platform.getByRole("link", { name: "Set up" }).click();
    await expect(main.getByRole("heading", { name: "Set up DingTalk" })).toBeVisible();
    await expect(main.getByLabel("App name")).toBeVisible();
    // The RobotCode is the installation's id, entered once with the credentials after the configuration is generated.
    await expect(main.getByText("You enter the RobotCode with the credentials, after the configuration is generated.")).toBeVisible();
    await expect(main.getByLabel("RobotCode", { exact: true })).toHaveCount(0);
    await expect(main.getByLabel("Platform installation ID")).toHaveCount(0);
    // DingTalk posts to a public HTTPS address, which this test server does not have: nothing is made without one.
    await main.getByLabel("App name").fill("Workspace robot");
    await main.getByRole("button", { name: "Generate configuration" }).click();
    await expect(main.getByRole("alert")).toHaveText("Set WORKSPACE_URL to the workspace\u2019s public HTTPS address before creating an installation.");
  } finally { await closeAccounts(pages); }
});

test("AGP-091: Slack and Feishu default to long connections and ask for only the matching credentials", async ({ browser }) => {
  const pages = await prepareAccounts(browser);
  const [page] = pages;
  try {
    const organization = await call<{ id: string }>(page, "organization.organization.create", { name: "Bot setup " + randomUUID() });
    await workIn(page, organization.id);
    await visit(page, "#/admin");
    await openChatPlatforms(page);
    const main = page.getByRole("main");
    for (const platform of ["Slack", "Feishu"]) {
      await main.getByRole("link", { name: "Set up " + platform, exact: true }).click();
      await expect(main.getByRole("radio", { name: "Long connection" })).toBeChecked();
      await expect(main.getByRole("radio", { name: "HTTPS callback" })).not.toBeChecked();
      if (platform === "Slack") await main.getByLabel("Slack workspace ID (team ID)").fill("T" + randomUUID().slice(0, 8));
      await main.getByRole("button", { name: "Generate configuration" }).click();
      await main.getByText("Advanced settings", { exact: true }).click();
      await main.getByRole("button", { name: "Change connection method" }).click();
      const method = page.getByRole("dialog", { name: "Change connection method" });
      await expect(method.getByRole("button", { name: "HTTPS callback" })).toBeVisible();
      await method.getByRole("button", { name: "Cancel" }).click();
      await main.getByText("View configuration JSON").click();
      await expect(main.getByLabel("Request address", { exact: true })).toHaveCount(0);
      const fields = platform === "Slack" ? ["App-level token (xapp-)", "Bot token"] : ["App ID", "App Secret"];
      await expect(main.locator('input[name^="credential."]')).toHaveCount(2);
      for (const name of fields) await expect(main.getByLabel(name, { exact: true })).toBeVisible();
      const manifest = main.getByLabel("App manifest", { exact: true });
      await expect(manifest).toContainText(platform === "Slack" ? '"socket_mode_enabled": true' : '"delivery": "websocket"');
      await expect(manifest).not.toContainText("request_url");
      await main.getByRole("button", { name: "Remove" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
      await expect(main.getByText("Your organization has no chat platform installations.")).toBeVisible();
    }
  } finally { await closeAccounts(pages); }
});
