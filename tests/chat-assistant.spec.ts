import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("COP-03: read only the selected Chat and review a personal draft before sending", async ({ page, browser }, info) => {
  test.setTimeout(150_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(WITH_AI + ",chat", "embedded", {
    WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
  });
  const model = await startModelStub();
  const member = await browser.newPage();
  const api = (who: Page) => async (id: string, input: object = {}) => {
    const response = await who.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const call = api(page);
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Conversation model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant"]);
    const room = await call("chat.conversation.create", { kind: "space", name: "Launch", people: [] });
    const secret = await call("chat.conversation.create", { kind: "space", name: "Separate project", people: [] });
    const invitation = await call("organization.invitation.create", { email: "bob@example.test", link: true, destination: { type: "chat.conversation", id: room.id } });
    await member.goto(invitation.link);
    await member.getByLabel("Your name").fill("Bob Partner");
    const password = member.getByRole("button", { name: "Use a password instead" });
    if (await password.isVisible()) await password.click();
    await member.getByLabel("Create a password").fill("orchard river pebble silver");
    await member.getByLabel("Confirm", { exact: true }).fill("orchard river pebble silver");
    await member.getByRole("button", { name: "Create account" }).click();
    await expect(member.getByRole("heading", { name: "Welcome, Bob Partner" })).toBeVisible();
    const bob = (await (await member.request.get(server.origin + "/workspace-api/session")).json()).principal.user.id;
    await call("chat.member.add", { conversation: room.id, people: [bob] });
    const source = "Our delivery is Thursday at 14:00, reference orchard-7241.";
    const unrelated = "Separate project glacier-9342.";
    await api(member)("chat.message.send", { conversation: room.id, text: source });
    await call("chat.message.send", { conversation: secret.id, text: unrelated });
    const address = (id: string) => server.origin + "/#/chat/c/" + id;
    await member.goto(address(room.id));
    const myText = member.getByRole("textbox", { name: "Message", exact: true });
    await expect(myText).toBeVisible();
    const original = "My own opening.";
    await page.goto(address(room.id));
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill(original);
    const probe = page.waitForRequest(req => req.url().endsWith("/copilot.context.resolve") && req.postDataJSON()?.context?.providerId === "chat.conversation");
    await page.getByRole("button", { name: "Ask Copilot" }).click();
    const panel = page.getByRole("complementary", { name: "Ask Copilot" });
    const envelope = (await probe).postDataJSON().context;
    expect(envelope.resources).toEqual([{ type: "chat.conversation", id: room.id, workspace: "default" }]);
    expect(JSON.stringify(envelope)).not.toContain(source);
    expect(JSON.stringify(envelope)).not.toContain(original);
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const resolvePath = "**/workspace-api/capabilities/copilot.context.resolve";
    await page.route(resolvePath, async route => {
      const context = route.request().postDataJSON().context;
      if (context.resources.some((ref: { id: string }) => ref.id === secret.id)) {
        held.resolve();
        await release.promise;
      }
      await route.continue();
    });
    const navigate = (id: string) => page.evaluate(hash => { location.hash = hash; }, "#/chat/c/" + id);
    const summary = panel.getByText("Summarize this Chat conversation", { exact: true });
    await expect(summary).toBeVisible();
    try {
      await navigate(secret.id);
      await held.promise;
      await expect(summary).toHaveCount(0);
      await expect(panel.getByText("Draft a Chat reply for me to review", { exact: true })).toHaveCount(0);
      release.resolve();
      await expect(summary).toBeVisible();
      await navigate(room.id);
      await expect(page.getByRole("log", { name: "Messages" })).toContainText(source);
      await expect(summary).toBeVisible();
    } finally {
      release.resolve();
      await page.unroute(resolvePath);
    }
    const control = `http://127.0.0.1:${model.port}/stub/`;
    const requests = async () => (await (await page.request.get(control + "requests")).json() as { path: string; tools: string[]; messages: { role: string; content: unknown }[] }[])
      .filter(row => row.path === "/v1/chat/completions");
    const script = (responses: object[]) => page.request.post(control + "script", { data: { model: "gpt-4.1", responses } });
    const read = (id: string) => ({ toolCalls: [{ name: "chat_message_list", arguments: { conversation: id } }] });
    await page.request.post(control + "reset");
    const wrongThread = { toolCalls: [{ name: "chat_message_list", arguments: { conversation: room.id, thread: "unselected-thread" } }] };
    await script([read(secret.id), wrongThread, read(room.id), { text: JSON.stringify({ context: source, latest: source }) }]);
    await panel.getByText("Summarize this Chat conversation", { exact: true }).click();
    await expect(panel.locator(".cp-text").last()).toHaveText(source);
    const turns = await requests();
    expect(turns).toHaveLength(4);
    expect(JSON.stringify(turns[2].messages)).toContain("Only the open Chat conversation or thread");
    expect(turns[0].tools).toEqual(["chat_message_list"]);
    expect(JSON.stringify(turns[0].messages)).not.toContain(source);
    expect(JSON.stringify(turns[3].messages)).toContain(source);
    expect(JSON.stringify(turns)).not.toContain(unrelated);
    expect(JSON.stringify(turns)).not.toContain(original);
    const reply = "I will be ready Thursday at 14:00.";
    await script([{ text: "An ungrounded draft from the title alone." }, { text: JSON.stringify({ text: reply }) }]);
    await panel.getByText("Draft a Chat reply for me to review", { exact: true }).click();
    const useReply = panel.getByRole("button", { name: "Use in Chat draft" });
    await expect(useReply).toBeInViewport();
    const composition = (await requests()).at(-1)!;
    expect(composition.tools).toEqual([]);
    expect(JSON.stringify(composition.messages)).toContain(source);
    expect(JSON.stringify(composition.messages)).not.toContain(unrelated);
    const panelBox = await panel.boundingBox(), insertBox = await useReply.boundingBox();
    expect(panelBox?.width).toBeGreaterThan(280);
    expect(insertBox?.height).toBeGreaterThanOrEqual(32);
    await info.attach("desktop-chat-assistant-measures", { body: JSON.stringify({ panel: panelBox, insert: insertBox }), contentType: "application/json" });
    await useReply.click();
    await expect(draft).toHaveValue(original + "\n\n" + reply);
    await expect(myText).toHaveValue("");
    await expect(member.getByRole("log", { name: "Messages" })).not.toContainText(reply);
    const list = async () => (await api(member)("chat.message.list", { conversation: room.id })).messages as { text: string }[];
    expect((await list()).filter(message => message.text.includes(reply))).toEqual([]);
    await info.attach("reviewed-personal-chat-draft", { body: await page.screenshot(), contentType: "image/png" });
    await panel.getByRole("button", { name: "Close" }).click();
    await draft.fill(reply + " See you then.");
    await draft.press("Enter");
    await expect(member.getByRole("log", { name: "Messages" })).toContainText(reply + " See you then.");
    expect((await list()).filter(message => message.text === reply + " See you then.")).toHaveLength(1);
    const mcp = async (who: Page, name: string, args: object) => (await (await who.request.post(server.origin + "/workspace-api/mcp?toolsets=all", {
      headers: { accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    })).json()).result;
    expect((await mcp(member, "chat_message_list", { conversation: room.id, forAssistant: true })).isError).not.toBe(true);
    expect((await mcp(member, "chat_message_list", { conversation: secret.id, forAssistant: true })).isError).toBe(true);
    await page.goto(server.origin + "/#/chat");
    await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
    const unreadRoot = await call("chat.message.send", { conversation: room.id, text: "Read topic before the unread summary" });
    const readRoot = await api(member)("chat.message.send", { conversation: room.id, text: "An unfollowed topic" });
    await call("chat.thread.follow", { conversation: room.id, thread: unreadRoot.id, following: true });
    await call("chat.read.mark", { conversation: room.id });
    const newPlan = "The dock opens Monday at eight.";
    const newAction = "Send the packing list before noon.";
    const unfollowed = "Unfollowed reply identifier sand-5538.";
    await api(member)("chat.message.send", { conversation: room.id, text: newPlan });
    await api(member)("chat.message.send", { conversation: room.id, thread: unreadRoot.id, text: newAction });
    await api(member)("chat.message.send", { conversation: room.id, thread: readRoot.id, text: unfollowed });
    const counts = async () => {
      const view = await call("chat.conversation.get", { conversation: room.id });
      return [view.unread, view.threadUnread, view.readPosition];
    };
    const markers = await counts();
    expect(markers.slice(0, 2)).toEqual([1, 1]);
    const unreadRead = await mcp(page, "chat_message_list", { conversation: room.id, unreadOnly: true, forAssistant: true });
    expect(JSON.parse(unreadRead.content[0].text).messages.map((message: { text: string }) => message.text)).toEqual([newPlan, newAction]);
    await page.request.post(control + "reset");
    await script([read(secret.id), read(room.id), { text: JSON.stringify({ context: newPlan, latest: newAction }) }]);
    const row = page.getByRole("list", { name: "Home" }).getByRole("listitem").filter({ hasText: "Launch" });
    await row.hover();
    const choose = row.getByRole("button", { name: "Ask about unread messages in Launch" });
    const geometry = await choose.boundingBox();
    expect([geometry?.width, geometry?.height]).toEqual([40, 40]);
    await info.attach("desktop-unread-Chat-source", { body: await row.screenshot(), contentType: "image/png" });
    await info.attach("desktop-unread-Chat-control-geometry", { body: JSON.stringify(geometry), contentType: "application/json" });
    await choose.click();
    const unreadShortcut = panel.getByText("Summarize unread messages", { exact: true });
    await expect(unreadShortcut).toBeVisible();
    await unreadShortcut.click();
    const latest = panel.locator(".cp-text").last();
    await expect(latest).toContainText(newAction);
    const privateTurns = await requests();
    const assistantInput = JSON.stringify(privateTurns);
    expect(assistantInput).toContain(newPlan);
    expect(assistantInput).toContain(newAction);
    for (const excluded of [source, unrelated, unfollowed, "Read topic before the unread summary"]) expect(assistantInput).not.toContain(excluded);
    expect(await counts()).toEqual(markers);
    expect(page.url()).toMatch(/#\/chat$/);
    await test.step("Summarize the selected conversation with attached Docs and Smart Docs", async () => {
      const delivery = await call("office.document.create", { kind: "doc", name: "Delivery notes", text: "Unload at the west gate, reference 4311." });
      const capacity = await call("office.document.create", { kind: "smartdoc", name: "Capacity", text: "Reserve three carts, reference 7782." });
      await call("chat.message.send", { conversation: room.id, text: "Monday delivery meeting", files: [delivery.id, capacity.id] });
      await panel.getByRole("button", { name: "Close" }).click();
      await navigate(room.id);
      await expect(page.getByRole("log", { name: "Messages" })).toContainText("Monday delivery meeting");
      await page.getByRole("button", { name: "Ask Copilot" }).click();
      const selected = panel.getByText("Summarize with attached Docs", { exact: true });
      await expect(selected).toBeVisible();
      await selected.scrollIntoViewIfNeeded();
      await info.attach("desktop-chat-attachment-shortcut", { body: await panel.screenshot(), contentType: "image/png" });
      await info.attach("desktop-chat-attachment-geometry", { body: JSON.stringify({ panel: await panel.boundingBox(), shortcut: await selected.boundingBox() }), contentType: "application/json" });
      await page.request.post(control + "reset");
      const answer = "For the Monday delivery, unload at the west gate and reserve three carts.";
      await script([{ text: JSON.stringify({ text: answer }) }]);
      await selected.click();
      await expect(panel.locator(".cp-text").last()).toHaveText(answer);
      const [request, ...extra] = await requests();
      expect(extra).toEqual([]);
      expect(request.tools).toEqual([]);
      const content = JSON.stringify(request.messages);
      for (const passage of ["Monday delivery meeting", "reference 4311", "reference 7782"]) expect(content).toContain(passage);
      expect(content).not.toContain(unrelated);
      await info.attach("desktop-chat-attachment-answer", { body: await panel.screenshot(), contentType: "image/png" });
    });
    await call("chat.member.remove", { conversation: room.id, user: bob });
    expect((await mcp(member, "copilot_run_start", { prompt: "Read it again", chatAction: "summarizeChat", context: envelope })).isError).toBe(true);
  } finally {
    try { await member.close(); } finally {
      try { await server.stop(); } finally { await Promise.allSettled([model.close(), matrix.close()]); }
    }
  }
});
