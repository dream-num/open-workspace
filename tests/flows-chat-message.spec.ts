import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";

test("BAT-06 and BAT-07: preview a quote for a real room and Me, then preview a standing rule before saving", async ({ page }, info) => {
  test.setTimeout(120_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(CORE + ",files,drive,chat,automation", "embedded", {
    WORKSPACE_CHAT_MATRIX_URL: "http://127.0.0.1:" + port, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
  });
  const call = async (id: string, input: object) => {
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status(), id + " " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "The administrator and the organization" })).toHaveCount(0);
    const room = (name: string) => call("chat.conversation.create", { kind: "space", name, people: [] });
    const sales = await room("Japan sales"), source = await room("Approved quotes");
    const quote = { customer: "Northwind", number: "Q-83", amount: "Private amount 7941" };
    const selected = '${ $workflow.input.customer + " " + $workflow.input.number }';
    const flow = await call("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", namespace: "default", name: "private-quote", version: "1.0.0" },
      input: { schema: { format: "json", document: { type: "object", properties: Object.fromEntries(Object.keys(quote).map(key => [key, { type: "string" }])) } } },
      do: [{ deliver: { call: "chat.flowmessage.send:1@default", with: { text: selected, recipients: [{ kind: "conversation", id: sales.id }] } } }],
    } });
    const messages = async (conversation: string) => (await call("chat.message.list", { conversation })).messages.filter((m: { notice?: unknown }) => !m.notice);
    await page.goto(server.origin + "/#/flows/f/" + flow.id);
    await page.getByRole("button", { name: /Send message/ }).first().click();
    const picker = page.getByRole("combobox", { name: "Recipients" });
    await picker.click();
    await page.getByRole("option").getByText("Me", { exact: true }).click();
    await page.getByLabel("Example values for the input and previous steps (JSON)").fill(JSON.stringify({ input: quote }));
    const preview = page.getByRole("region", { name: "Preview message" });
    const request = page.waitForRequest(req => req.url().endsWith("/chat.flowmessage.preview") && req.postDataJSON()?.text);
    await page.getByRole("button", { name: "Preview message" }).click();
    expect((await request).postData()).not.toContain(quote.amount);
    await expect(preview.getByText("Northwind Q-83", { exact: true })).toHaveCount(2);
    expect((await call("automation.flow.get", { id: flow.id })).draftRevision).toBe(flow.draftRevision);
    expect(await messages(sales.id)).toHaveLength(0);
    const apply = await preview.getByRole("button", { name: "Use this message" }).boundingBox();
    expect(apply!.height).toBeGreaterThanOrEqual(36);
    const previewFile = info.outputPath("flow-message.png");
    await preview.screenshot({ path: previewFile });
    await info.attach("Selected message fields and recipients", { path: previewFile, contentType: "image/png" });
    await preview.getByRole("button", { name: "Use this message" }).click();
    await expect.poll(async () => (await call("automation.flow.get", { id: flow.id })).definition.do[0].deliver.with.recipients.map((r: { kind: string }) => r.kind)).toEqual(["conversation", "me"]);
    const { draftRevision } = await call("automation.flow.get", { id: flow.id });
    await call("automation.flow.turnon", { id: flow.id, revision: draftRevision });
    await call("automation.flow.run", { id: flow.id, mode: "live", input: quote });
    const self = await call("chat.conversation.self", {});
    for (const conversation of [sales.id, self.id]) {
      await expect.poll(async () => (await messages(conversation)).map((m: { text: string }) => m.text)).toEqual(["Northwind Q-83"]);
    }

    const example = await call("chat.message.send", { conversation: source.id, text: "Only this original message is shown." });
    await page.goto(server.origin + "/#/chat/c/" + source.id);
    await page.locator(".ch-conversation-head").getByRole("button", { name: "More options" }).click();
    await page.locator(".ch-conversation-menu").getByText("Manage conversation", { exact: true }).click();
    await page.getByRole("button", { name: "Space settings" }).click();
    await page.getByRole("dialog", { name: "Space settings" }).getByRole("button", { name: "Automatic forwarding" }).click();
    const rules = page.getByRole("dialog", { name: "Automatic forwarding" });
    await rules.getByRole("combobox", { name: "Forward new messages to" }).fill("Japan sales");
    await rules.getByRole("option").filter({ hasText: "Japan sales" }).click();
    const rulePreview = rules.getByRole("region", { name: "Message preview" });
    await rulePreview.getByLabel("Example message").selectOption(example.id);
    await expect(rulePreview.getByText("Only this original message is shown.", { exact: true }).last()).toBeVisible();
    await expect(rulePreview.getByRole("heading", { name: "Japan sales" })).toBeVisible();
    expect((await call("chat.forwardrule.list", { conversation: source.id })).rules).toHaveLength(0);
    expect(await messages(sales.id)).toHaveLength(1);
    const selector = await rulePreview.getByLabel("Example message").boundingBox();
    expect(selector!.width).toBeGreaterThan(150);
    const ruleFile = info.outputPath("rule-message.png");
    await rulePreview.screenshot({ path: ruleFile });
    await info.attach("Forwarding rule example", { path: ruleFile, contentType: "image/png" });
    await info.attach("Preview controls in CSS pixels", { body: JSON.stringify({ apply, selector }), contentType: "application/json" });
    await rules.getByRole("button", { name: "Enable forwarding" }).click();
    await expect(rules).toContainText("Approved quotes → Japan sales");
    const customize = rules.getByRole("button", { name: "Customize in Flows" });
    const control = await customize.boundingBox();
    expect(control!.height).toBeGreaterThanOrEqual(36);
    await info.attach("Customize in Flows settings", { body: await rules.screenshot(), contentType: "image/png" });
    await info.attach("Customize control in CSS pixels", { body: JSON.stringify(control), contentType: "application/json" });
    await customize.click();
    await expect(page).toHaveURL(/#\/flows\/f\/chat-rule-/);
    const converted = decodeURIComponent(page.url().split("/").pop()!);
    expect((await call("chat.forwardrule.list", { conversation: source.id })).rules.map((r: { flow?: string }) => r.flow)).toEqual([converted]);
    await page.getByRole("button", { name: /Send message/ }).first().click();
    const message = page.locator(".fl-field").filter({ has: page.getByText("Message text", { exact: true }) });
    await message.getByRole("button", { name: /remove/i }).click();
    const expression = '${ $context.forward.destinations[0].text | split("|") | .[0] + " / " + .[1] }';
    await message.getByRole("textbox", { name: "Message text" }).fill(expression);
    const incoming = "Grace|Q-481|private amount 6800";
    await page.getByLabel("Example values for the input and previous steps (JSON)").fill(JSON.stringify({ steps: { forward: { destinations: [{ text: incoming }] } } }));
    await page.getByRole("button", { name: "Preview message" }).click();
    await expect(preview.getByText("Grace / Q-481", { exact: true })).toBeVisible();
    await expect(preview).not.toContainText("6800");
    await preview.getByRole("button", { name: "Use this message" }).click();
    await expect.poll(async () => (await call("automation.flow.get", { id: converted })).definition.do[1].send.with.text).toBe(expression);
    const latest = await call("automation.flow.get", { id: converted });
    await call("automation.flow.turnon", { id: converted, revision: latest.draftRevision });
    await call("chat.message.send", { conversation: source.id, text: incoming });
    await expect.poll(async () => (await messages(sales.id)).map((m: { text: string }) => m.text)).toEqual(["Northwind Q-83", "Grace / Q-481"]);

  } finally {
    try { await server.stop(); } finally { await matrix.close(); }
  }
});
