import { chooseEvent } from "./support/flow-starter";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { applicationId, botToken, channelId, guildId, speakerId } from "../connectors/discord/fixtures.ts";
import { openWorkspaceDatabase } from "../platform/database/src/open.ts";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";

test("BRG-040: a chosen conversation starts its flow only for matching messages", async ({ page }, info) => {
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(CORE + ",files,drive,chat,automation", "embedded", {
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
  });
  const call = async (id: string, input: object, headers?: Record<string, string>) => {
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input, headers });
    expect(response.status(), id + " " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    const room = (name: string) => call("chat.conversation.create", { kind: "space", name, people: [] });
    const orders = await room("Incoming orders"), dispatch = await room("Dispatch"), other = await room("Estimates");
    // The signed-in sender is the 51st member of this space, beyond the conversation preview.
    const people = Array.from({ length: 50 }, (_, i) => "order-clerk-" + String(i + 1).padStart(2, "0"));
    const sender = people[people.length - 1]!;
    const token = randomBytes(32).toString("hex");
    const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
    const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
    try {
      const now = Date.now();
      for (const id of people) {
        await db.accounts.putUser({ id, name: id, email: id + "@example.test" }, now, true);
        await db.organization.putMember(principal.workspace.id, id, "member", "active", principal.user.id, now);
      }
      await db.accounts.putSession(createHash("sha256").update(token).digest("hex"), sender, now, now + 120_000);
    } finally { await db.close(); }
    await call("chat.member.add", { conversation: orders.id, people });
    await call("chat.member.add", { conversation: other.id, people: [sender] });
    const summary = await call("chat.conversation.get", { conversation: orders.id });
    expect(summary.memberCount).toBe(51);
    expect(summary.people).toHaveLength(50);
    expect(summary.people.map((person: { id: string }) => person.id)).not.toContain(sender);
    const flow = await call("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", name: "orders", namespace: "default", title: "Route an order", version: "1.0.0" },
      schedule: { on: { one: { with: { type: "chat.message.created" } } } },
      do: [{ notify: { call: "chat.message.send:2@default", with: { conversation: dispatch.id, text: "An order is ready." } } }],
    } });
    await page.goto(server.origin + "/#/flows/f/" + flow.id);
    await page.locator(".fl-starter .fl-card").click();
    const sourceRoom = page.getByLabel("Chat conversation", { exact: true });
    const sentBy = page.getByLabel("Sent by");
    const rosterReads: string[] = [];
    page.on("request", request => {
      if (request.url().endsWith("/capabilities/chat.member.list")) rosterReads.push(request.postDataJSON().conversation);
    });
    await sourceRoom.selectOption({ label: "Estimates" });
    await expect(sentBy.getByRole("option", { name: "Ada Lovelace" })).toHaveCount(1);
    await sourceRoom.selectOption({ label: "Incoming orders" });
    await sentBy.selectOption({ label: sender });
    expect(rosterReads).toEqual([orders.id]);
    await page.getByLabel("Message contains").fill("quote");
    const source = await page.getByLabel("Chat conversation", { exact: true }).boundingBox();
    const words = await page.getByLabel("Message contains").boundingBox();
    expect(source!.width).toBeGreaterThan(100);
    expect(words!.height).toBeGreaterThan(20);
    await info.attach("chat-starter-controls", { body: JSON.stringify({ source, words }), contentType: "application/json" });
    await expect.poll(async () => {
      const saved = await call("automation.flow.get", { id: flow.id });
      return [saved.definition.schedule.on.one.with.data?.conversation, saved.definition.schedule.on.one.with.data?.sender, saved.definition.document.metadata?.chatMessage?.contains];
    }).toEqual([orders.id, sender, "quote"]);
    const { draftRevision } = await call("automation.flow.get", { id: flow.id });
    const result = await page.request.post(server.origin + "/workspace-api/mcp?toolsets=all", {
      headers: { accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "automation_flow_verify", arguments: { id: flow.id, revision: draftRevision } } },
    });
    const checked = (await result.json()).result;
    expect(checked.isError).not.toBe(true);
    expect(JSON.parse(checked.content[0].text).findings.filter((finding: { severity: string }) => finding.severity === "error")).toEqual([]);
    await call("automation.flow.turnon", { id: flow.id, revision: draftRevision });
    const headers = { cookie: "ow_session=" + token, origin: server.origin };
    await call("chat.message.send", { conversation: other.id, text: "Quote for the other space" }, headers);
    await call("chat.message.send", { conversation: orders.id, text: "Quote from the unselected author" });
    await call("chat.message.send", { conversation: orders.id, text: "Unrelated note" }, headers);
    await call("chat.message.send", { conversation: orders.id, text: "QUOTE 711: private amount 4830" }, headers);
    const texts = async () => (await call("chat.message.list", { conversation: dispatch.id })).messages
      .filter((message: { notice?: unknown }) => !message.notice).map((message: { text: string }) => message.text);
    await expect.poll(texts, { timeout: 25_000 }).toEqual(["An order is ready."]);
    const runs = await call("automation.run.list", { format: "document", flow: flow.id });
    expect(runs).toHaveLength(1);
    await expect.poll(async () => (await call("automation.run.get", { id: runs[0].id })).state).toBe("done");
    const view = await call("automation.run.get", { id: runs[0].id });
    expect(view.steps[0].inputValue).toEqual({ conversation: dispatch.id, text: "An order is ready." });
  } finally {
    try { await server.stop(); } finally { await matrix.close(); }
  }
});

for (const platform of ["test-chat", "discord"] as const) {
  test(`BRG-040: pick a linked ${platform} conversation and see the mentions-only scope`, async ({ page }, info) => {
    const server = await freshServer(CORE + ",files,drive,automation,chat,discord", "off", { WORKSPACE_TESTING: "1" });
    const post = (path: string, data: object, headers?: Record<string, string>) => page.request.post(server.origin + path, { data, headers });
    const call = async (id: string, data: object) => {
      const response = await post("/workspace-api/capabilities/" + id, data);
      expect(response.status(), id + " " + (response.ok() ? "" : await response.text())).toBe(200);
      return response.json();
    };
    try {
      await page.goto(server.link);
      await makeAdministrator(page);
      await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
      const discord = platform === "discord";
      const account = await call("identity.platform.installation.create", { platform, ...(!discord && { installation: "linked-team" }), appName: "Fixture bot" });
      const installation = account.installation.id;
      await call("identity.platform.installation.update", { id: installation, credentials: discord ? { applicationId, guildIds: guildId, botToken } : { signingSecret: "fixture-signing", botToken: "fixture-token" } });
      const source = await call("identity.platform.target.create", { platform, connection: "app", installation,
        ...(discord ? { link: `https://discord.com/channels/${guildId}/${channelId}` } : { conversationId: "fixture-orders" }) });
      const token = randomBytes(32).toString("base64url"), hash = createHash("sha256").update(token).digest("hex");
      if (discord) {
        const db = await openWorkspaceDatabase(server.databaseUrl ? "postgres" : "sqlite", { directory: server.data, url: server.databaseUrl });
        try {
          const { principal } = await (await page.request.get(server.origin + "/workspace-api/session")).json();
          const speaker = { platform, workspace: platform, user: speakerId };
          // Seed only what a private bot message carries. The person still gives consent on the actual page.
          expect(await db.chatPlatforms.issueLinkAddress(hash, { organization: principal.workspace.id, speaker, expiresAt: Date.now() + 60_000 })).toBe(true);
          await db.platformGrants.bindAddress(hash, installation);
        } finally { await db.close(); }
      } else {
        expect((await post("/workspace-api/testing/chat-platform-link", { hash, installation })).status()).toBe(200);
      }
      await page.goto(server.origin + "/#/platform-link/" + token);
      const consent = page.getByRole("main");
      await consent.getByRole("checkbox", { name: "Reply in conversations where you mention Fixture bot", exact: true }).check();
      await consent.getByRole("combobox", { name: "Duration" }).selectOption("P7D");
      await consent.getByRole("button", { name: "Allow replying in conversations where you mention Fixture bot for 7 days", exact: true }).click();
      await expect(consent.getByRole("status")).toContainText("Your chat account is linked");
      const flow = await call("automation.flow.create", { definition: { document: { dsl: "1.0.0", name: "mentions", namespace: "default", version: "1.0.0" },
        do: [{ check: { call: "identity.platform.mentionsource.list:1@default", with: {} } }] } });
      await page.goto(server.origin + "/#/flows/f/" + flow.id);
      await page.locator(".fl-starter .fl-card").click();
      await chooseEvent(page, "I mention the app in a connected conversation");
      const choice = page.getByLabel("Connected conversation", { exact: true });
      await expect(choice.getByRole("option", { name: discord ? /Discord.*#sales/ : /Fixture Chat.*Orders/ })).toHaveCount(1);
      await choice.selectOption(source.id);
      await expect(page.getByText("Only your own verified mentions", { exact: false })).toBeVisible();
      await page.getByLabel("Message contains").fill("approved");
      await expect.poll(async () => (await call("automation.flow.get", { id: flow.id })).definition.document.metadata?.ownMention).toEqual({ target: source.id, contains: "approved" });
      const size = await choice.boundingBox();
      expect(size!.width).toBeGreaterThan(100);
      await info.attach("named-platform-source", { body: await page.locator(".fl-panel-form").screenshot(), contentType: "image/png" });
      await info.attach("source-control", { body: JSON.stringify(size), contentType: "application/json" });
      if (discord) {
        await page.goto(server.origin + "/#/admin/p/identity.platforms/targets/" + encodeURIComponent(source.id));
        const can = page.getByLabel("What it can do", { exact: true });
        await expect(can.locator("div").filter({ hasText: "Receive mentions" }).locator("dd")).toHaveText("Supported");
        await expect(can.locator("div").filter({ hasText: "Send messages" }).locator("dd")).toHaveText("Supported");
        await expect(page.getByRole("button", { name: "Send test message" })).toBeEnabled();
      }
    } finally { await server.stop(); }
  });
}
