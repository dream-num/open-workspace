import { createHmac, randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { startGateway } from "../platform/server-core/src/cluster/gateway.ts";
import { issueCertificate, makeAuthority, makeNodeKeys } from "../platform/server-core/src/cluster/x509.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { rsc, rscLink } from "../apps/api/src/testing-teams-channel";
import { createHomeserver } from "./support/matrix-homeserver.mjs";

test.use({ ignoreHTTPSErrors: true }); // The isolated HTTPS gateway has its own disposable issuer.

test("BRG-014: an opted-in private Slack post shows its original author in Chat and can be forwarded internally", async ({ page }, info) => {
  test.setTimeout(120_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const keys = makeNodeKeys();
  const cert = issueCertificate(makeAuthority("private-slack-test"), { node: "localhost", publicKey: keys.publicKey, names: ["127.0.0.1"] });
  let address = "";
  const gateway = await startGateway({ tls: { bundle: Buffer.from(cert.certificate + keys.privateKey) },
    routes: async () => { const node = { node: "local", name: "local", address }; return { api: [node], collab: [node] }; } });
  const origin = "https://127.0.0.1:" + await gateway.listen(0, "127.0.0.1");
  const server = await freshServer(CORE + ",files,drive,automation,slack,feishu,discord,teams,chat", "embedded", { WORKSPACE_TESTING: "1", WORKSPACE_URL: origin,
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key }).catch(async error => { await gateway.close(0); await matrix.close(); throw error; });
  address = new URL(server.origin).host;
  await gateway.reload();
  const call = async (id: string, data: object) => {
    const res = await page.request.post(origin + "/workspace-api/capabilities/" + id, { data });
    expect(res.status(), id + (res.ok() ? "" : await res.text())).toBe(200);
    return res.json();
  };
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    for (const platform of ["Feishu", "Lark", "Discord"]) {
      const installation = await call("identity.platform.installation.create", { platform: platform.toLowerCase(), appName: "Paired groups" });
      await page.goto(origin + "/#/admin/p/identity.platforms/" + installation.installation.id);
      const ordinary = page.getByRole("checkbox", { name: new RegExp("Receive messages from paired private " + platform) });
      const manifest = page.locator('code[aria-label="App manifest"]');
      await expect(ordinary).not.toBeChecked();
      await ordinary.click();
      await expect(ordinary).toBeChecked();
      if (platform === "Discord") {
        await expect(manifest).toContainText('"messageContent": true');
        await expect(manifest).toContainText("MESSAGE_CONTENT");
      } else {
        await expect(manifest).toContainText("im.message.recalled_v1");
        await expect(manifest).toContainText("im:message.group_msg");
        await expect(manifest).toContainText("im:message:readonly");
      }
      await info.attach(platform + " ordinary-message consent", { body: await ordinary.locator("..").screenshot(), contentType: "image/png" });
      await ordinary.click();
      await expect(ordinary).not.toBeChecked();
      await expect(manifest).not.toContainText(platform === "Discord" ? "MESSAGE_CONTENT" : "im:message.group_msg");
    }
    await test.step("Admin checks the team grant and a space manager explicitly accepts an incoming-only Graph channel", async () => {
      const app = await call("identity.platform.installation.create", { platform: "teams", appName: "RSC board reader" });
      await call("identity.platform.installation.update", { id: app.installation.id, credentials: { appId: rsc.app, appSecret: rsc.secret, tenantId: rsc.tenant } });
      await page.goto(origin + "/#/admin/p/identity.platforms/" + app.installation.id);
      const incoming = page.getByRole("checkbox", { name: /Receive messages from paired private Microsoft Teams/ });
      await expect(incoming).not.toBeChecked();
      await incoming.click();
      await expect(incoming).toBeChecked();
      await expect(page.locator('code[aria-label="App manifest"]')).toContainText("ChannelMessage.Read.Group");
      await page.goto(origin + "/#/admin/p/identity.platforms/targets/new/app");
      await page.locator("#target-installation").selectOption(app.installation.id);
      await page.getByLabel("Conversation link").fill(rscLink);
      await page.getByRole("button", { name: "Add", exact: true }).click();
      await page.getByRole("button", { name: "Check read access" }).click();
      await expect(page.getByRole("status").filter({ hasText: "can read this private space" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Send test message" })).toHaveCount(0);
      const space = await call("chat.conversation.create", { kind: "space", name: "RSC decisions", people: [] });
      await page.goto(origin + "/#/chat/c/" + space.id);
      await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
      await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
      await page.getByRole("button", { name: "Space settings" }).click();
      await page.getByRole("dialog", { name: "Space settings" }).getByRole("button", { name: "Automatic forwarding" }).click();
      const rules = page.getByRole("dialog", { name: "Automatic forwarding" });
      await rules.getByRole("combobox").fill("RSC review board");
      await rules.getByRole("option").filter({ hasText: "RSC review board" }).click();
      const receive = rules.getByRole("checkbox", { name: /Bring new text from this private Microsoft Teams channel/ });
      const enable = rules.getByRole("button", { name: "Start receiving" });
      await expect(enable).toBeDisabled();
      await receive.check();
      await enable.click();
      await expect(rules.getByText("RSC decisions ← Microsoft Teams · RSC review board")).toBeVisible();
      const image = info.outputPath("teams-private-channel.png");
      await rules.screenshot({ path: image });
      await info.attach("Teams read-only source in the space", { path: image, contentType: "image/png" });
      await rules.getByRole("button", { name: "Pause" }).click();
      await expect(rules.getByText("Paused", { exact: true })).toBeVisible();
    });
    const made = await call("identity.platform.installation.create", { platform: "slack", installation: "TBR9TEAM", appName: "Private fixture" });
    const id = made.installation.id;
    await page.goto(origin + "/#/admin/p/identity.platforms/" + id);
    const profile = page.getByRole("checkbox", { name: /Receive messages from paired private Slack channels/ });
    await expect(profile).not.toBeChecked();
    const changed = page.waitForResponse(response => response.request().method() === "POST" && response.url().includes("identity.platform.installation.update"));
    await profile.click();
    const answer = await changed;
    expect(answer.status(), answer.ok() ? "" : await answer.text()).toBe(200);
    await expect(profile).toBeChecked();
    await expect.poll(async () => (await call("identity.platform.installation.list", {})).find((row: { id: string }) => row.id === id)?.privateChannelMessages).toBe(true);
    const secret = randomUUID();
    await call("identity.platform.installation.update", { id, credentials: { signingSecret: secret, botToken: "test-private-channel-browser" } });
    await call("identity.platform.target.create", { platform: "slack", connection: "app", installation: id, conversationId: "GBR9BOARD" });
    const room = await call("chat.conversation.create", { kind: "space", name: "Receiving space", people: [] });
    await page.goto(origin + "/#/chat/c/" + room.id);
    await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
    await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await page.getByRole("button", { name: "Space settings" }).click();
    await page.getByRole("dialog", { name: "Space settings" }).getByRole("button", { name: "Automatic forwarding" }).click();
    const rules = page.getByRole("dialog", { name: "Automatic forwarding" });
    await rules.getByRole("combobox", { name: "Forward new messages to" }).fill("review-board");
    await rules.getByRole("option").filter({ hasText: "review-board" }).click();
    const choice = rules.getByRole("checkbox", { name: /Also receive new text/ });
    await expect(choice).not.toBeChecked();
    await choice.check();
    await rules.getByRole("button", { name: "Enable forwarding" }).click();
    await expect(rules.getByText("New posts from the paired private conversation appear in this space with their original author.")).toBeVisible();
    const panel = await rules.boundingBox();
    expect(panel!.width).toBeGreaterThan(300);
    const screenshot = info.outputPath("paired-private-channel.png");
    await rules.screenshot({ path: screenshot });
    await info.attach("Paired private channel", { path: screenshot, contentType: "image/png" });
    await rules.getByRole("button", { name: "Close" }).click();
    const inbox = await call("chat.conversation.self", {});
    const flow = await call("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", name: "board-deliveries", namespace: "default", version: "1.0.0", metadata: { chatMessage: { mention: "native-review-app" } } },
      schedule: { on: { one: { with: { type: "chat.message.created", data: { conversation: room.id } } } } },
      do: [{ notify: { call: "chat.message.send:2@default", with: { conversation: inbox.id, text: "A shipment was announced." } } }],
    } });
    await page.goto(origin + "/#/flows/f/" + flow.id);
    await page.locator(".fl-starter .fl-card").click();
    const mentionFilter = page.getByLabel("Mentions this app", { exact: true });
    await expect(mentionFilter).toBeEnabled();
    await expect(mentionFilter).toHaveValue("native-review-app");
    const sender = page.getByLabel("Sent by", { exact: true });
    const channel = sender.getByRole("option", { name: /Slack.*review-board/ });
    await expect(channel).toHaveCount(1);
    const pair = (await call("chat.forwardrule.list", { conversation: room.id, incomingOnly: true })).rules[0];
    await sender.selectOption("rule:" + pair.rule.id);
    await expect(mentionFilter).toBeDisabled();
    await expect(mentionFilter).toHaveValue("");
    await expect(mentionFilter).toHaveAccessibleDescription("External mentions arrive as plain text. Use Message contains to match words.");
    await page.getByLabel("Message contains").fill("shipment");
    await expect.poll(async () => {
      const draft = await call("automation.flow.get", { id: flow.id });
      return [draft.definition.schedule.on.one.with.data.sender, draft.definition.document.metadata?.chatMessage?.contains, draft.definition.document.metadata?.chatMessage?.mention];
    }).toEqual(["rule:" + pair.rule.id, "shipment", undefined]);
    const capture = info.outputPath("paired-slack-flow.png");
    await sender.locator("..").screenshot({ path: capture });
    await info.attach("Selected Slack channel", { path: capture, contentType: "image/png" });
    const geometry = await sender.boundingBox();
    await info.attach("Paired source control", { body: JSON.stringify({ viewport: page.viewportSize(), sender: geometry }), contentType: "application/json" });
    const { draftRevision } = await call("automation.flow.get", { id: flow.id });
    await call("automation.flow.turnon", { id: flow.id, revision: draftRevision });
    await page.goto(origin + "/#/chat/c/" + room.id);
    const parent = (Date.now() / 1000).toFixed(6);
    async function deliver(event: string, message: object) {
      const at = String(Math.floor(Date.now() / 1000));
      const body = JSON.stringify({ type: "event_callback", team_id: "TBR9TEAM", event_id: event, is_ext_shared_channel: false, event: {
        type: "message", channel_type: "group", channel: "GBR9BOARD", ...message } });
      const signature = "v0=" + createHmac("sha256", secret).update("v0:" + at + ":" + body).digest("hex");
      const response = await page.request.post(origin + new URL(made.requestUrl).pathname, { data: body,
        headers: { "content-type": "application/json", "x-slack-request-timestamp": at, "x-slack-signature": signature } });
      expect(response.status()).toBe(200);
    }
    const child = (Date.now() / 1000 + 0.001).toFixed(6);
    await deliver("EvBR9Reply", { ts: child, user: "UBR9VISITOR", text: "Please use the east entrance.", thread_ts: parent });
    const shown = "The private shipment arrives on Friday. Ask @Robin Lane.";
    await deliver("EvBR9", { ts: parent, user: "UBR9VISITOR", text: "The private shipment arrives on Friday. Ask <@UBR9PEER>." });
    const post = page.getByRole("log", { name: "Messages", exact: true }).getByRole("article").filter({ hasText: "The private shipment arrives on Friday." });
    await expect(post.getByText("Alex Stone (Slack)", { exact: true })).toBeVisible();
    await expect(post.getByRole("link", { name: /Alex Stone/ })).toHaveCount(0);
    await expect(post.getByText(shown, { exact: true })).toBeVisible();
    await expect.poll(async () => (await call("chat.message.list", { conversation: inbox.id })).messages
      .filter((entry: { text: string }) => entry.text === "A shipment was announced.").length).toBe(1);
    await expect(post.getByRole("link", { name: /Robin Lane/ })).toHaveCount(0);
    const author = post.getByText("Alex Stone (Slack)", { exact: true });
    const label = await author.boundingBox();
    expect(label!.width).toBeGreaterThan(30);
    const receipt = info.outputPath("private-channel-geometry.json");
    await writeFile(receipt, JSON.stringify({ viewport: page.viewportSize(), panel, author: label }));
    await info.attach("Private channel geometry", { path: receipt, contentType: "application/json" });
    const messageImage = info.outputPath("original-slack-author.png");
    await post.screenshot({ path: messageImage });
    await info.attach("Original Slack author", { path: messageImage, contentType: "image/png" });
    await post.getByRole("link", { name: /1 reply/ }).click();
    const thread = page.getByRole("complementary", { name: "Thread" });
    await expect(thread.getByText("Please use the east entrance.", { exact: true })).toBeVisible();
    const draft = thread.getByRole("textbox", { name: "Reply in thread", exact: true });
    await draft.fill("We will meet you there.");
    await draft.press("Enter");
    await expect(thread.getByText("We will meet you there.", { exact: true })).toBeVisible();
    const when = () => (Date.now() / 1000).toFixed(6);
    await deliver("EvBR9Edit", { subtype: "message_changed", message: { type: "message", ts: child, thread_ts: parent,
      user: "UBR9VISITOR", text: "Please use the west entrance.", edited: { user: "UBR9VISITOR", ts: when() } } });
    await expect(thread.getByText("Please use the west entrance.", { exact: true })).toBeVisible();
    await expect(thread.getByText("Please use the east entrance.", { exact: true })).toHaveCount(0);
    await deliver("EvBR9Remove", { subtype: "message_deleted", deleted_ts: child, event_ts: when() });
    await expect(thread.getByText("Message removed", { exact: true })).toBeVisible();
    await expect(thread.getByText("Please use the west entrance.", { exact: true })).toHaveCount(0);
    await expect(thread.getByText("We will meet you there.", { exact: true })).toBeVisible();
    const native = thread.getByRole("article").filter({ hasText: "We will meet you there." });
    await native.locator("[data-message-content]").hover();
    await native.getByRole("button", { name: "Edit" }).click();
    await draft.fill("We will meet you at the gate.");
    await draft.press("Enter");
    const updated = thread.getByRole("article").filter({ hasText: "We will meet you at the gate." });
    await expect(updated.getByText("Edited")).toBeVisible();
    const rootId = (await call("chat.message.list", { conversation: room.id })).messages.find((entry: { text: string }) => entry.text === shown).id;
    const nativeId = (await call("chat.message.list", { conversation: room.id, thread: rootId })).messages.find((entry: { text: string }) => entry.text === "We will meet you at the gate.").id;
    const delivered = async (action: string) => (await call("admin.audit.list", { capability: "chat.message." + action, resource: nativeId }))
      .filter((record: { actor: { kind: string }; operation?: { ending?: string } }) => record.actor.kind === "system" && record.operation?.ending === "sent").length;
    await expect.poll(() => delivered("edit")).toBe(1);
    await info.attach("Paired private thread", { body: await thread.screenshot(), contentType: "image/png" });
    await updated.locator("[data-message-content]").hover();
    await updated.getByRole("button", { name: "More options" }).click();
    await updated.getByRole("menuitem", { name: "Delete", exact: true }).click();
    await expect.poll(() => delivered("remove")).toBe(1);
    await thread.getByRole("link", { name: "Close thread" }).click();
    await expect(post.getByRole("link", { name: /1 reply/ })).toHaveCount(0);
    await post.locator("[data-message-content]").hover();
    await post.getByRole("button", { name: "More options" }).click();
    await post.getByRole("menuitem", { name: "Forward message", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /Forward/ });
    await dialog.getByRole("combobox").click();
    await dialog.getByRole("option").filter({ hasText: "Your own conversation in Chat" }).click();
    await dialog.getByRole("button", { name: "Preview forward" }).click();
    await expect(dialog.getByText("Alex Stone (Slack)", { exact: false }).first()).toBeVisible();
    const quote = dialog.getByText(shown, { exact: true });
    await expect(quote).toBeVisible();
    const previewImage = info.outputPath("slack-mention-preview.png");
    await dialog.screenshot({ path: previewImage });
    await info.attach("Plain name in native forward preview", { path: previewImage, contentType: "image/png" });
    const measurements = info.outputPath("slack-mention-preview.json");
    await writeFile(measurements, JSON.stringify({ viewport: page.viewportSize(), dialog: await dialog.boundingBox(), quotedText: await quote.boundingBox() }));
    await info.attach("Plain name preview geometry", { path: measurements, contentType: "application/json" });
    await dialog.getByRole("button", { name: "Send forward" }).click();
    await expect(dialog.getByRole("status").filter({ hasText: "Delivered" })).toBeVisible();
    const personal = await call("chat.conversation.self", {});
    await page.goto(origin + "/#/chat/c/" + encodeURIComponent(personal.id));
    await expect(page.locator(".ch-forward-origin")).toContainText("Alex Stone (Slack)");
    await expect(page.getByText(shown, { exact: true })).toBeVisible();
  } finally { try { await gateway.close(0); await server.stop(); } finally { await matrix.close(); } }
});
