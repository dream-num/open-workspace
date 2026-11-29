import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { CORE, freshServer, makeAdministrator } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";

test("BRG-040: a chosen conversation starts its flow only for matching messages", async ({ page }, info) => {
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
    const orders = await room("Incoming orders"), dispatch = await room("Dispatch"), other = await room("Estimates");
    const flow = await call("automation.flow.create", { definition: {
      document: { dsl: "1.0.0", name: "orders", namespace: "default", title: "Route an order", version: "1.0.0" },
      schedule: { on: { one: { with: { type: "chat.message.created" } } } },
      do: [{ notify: { call: "chat.message.send:2@default", with: { conversation: dispatch.id, text: "An order is ready." } } }],
    } });
    await page.goto(server.origin + "/#/flows/f/" + flow.id);
    await page.locator(".fl-starter .fl-card").click();
    await page.getByLabel("Chat conversation", { exact: true }).selectOption({ label: "Incoming orders" });
    await page.getByLabel("Message contains").fill("quote");
    const source = await page.getByLabel("Chat conversation", { exact: true }).boundingBox();
    const words = await page.getByLabel("Message contains").boundingBox();
    expect(source!.width).toBeGreaterThan(100);
    expect(words!.height).toBeGreaterThan(20);
    await info.attach("chat-starter-controls", { body: JSON.stringify({ source, words }), contentType: "application/json" });
    await expect.poll(async () => {
      const saved = await call("automation.flow.get", { id: flow.id });
      return [saved.definition.schedule.on.one.with.data?.conversation, saved.definition.document.metadata?.chatMessage?.contains];
    }).toEqual([orders.id, "quote"]);
    const { draftRevision } = await call("automation.flow.get", { id: flow.id });
    const result = await page.request.post(server.origin + "/workspace-api/mcp?toolsets=all", {
      headers: { accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "automation_flow_verify", arguments: { id: flow.id, revision: draftRevision } } },
    });
    const checked = (await result.json()).result;
    expect(checked.isError).not.toBe(true);
    expect(JSON.parse(checked.content[0].text).findings.filter((finding: { severity: string }) => finding.severity === "error")).toEqual([]);
    await call("automation.flow.turnon", { id: flow.id, revision: draftRevision });
    for (const [conversation, text] of [[other.id, "Quote for the other space"], [orders.id, "Unrelated note"], [orders.id, "QUOTE 711: private amount 4830"]]) {
      await call("chat.message.send", { conversation, text });
    }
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
