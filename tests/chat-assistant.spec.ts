import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { knowledgePdf } from "../apps/api/src/knowledge-pdf.testing";
import { expect, test, type Page } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { freePort, freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { createHomeserver } from "./support/matrix-homeserver.mjs";
import { createZipArchive } from "../platform/server-core/src/data-export.ts";
import { makeMinimalPdf } from "./support/pdf";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("COP-03: read only the selected Chat and review a personal draft before sending", async ({ page, browser }, info) => {
  test.setTimeout(150_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(WITH_AI + ",chat,calendar,todos", "embedded", {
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
    await page.locator('button[data-panel="copilot"]').click();
    const panel = page.getByRole("complementary", { name: /^Ask / });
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
    const sessions = await call("copilot.session.list", { limit: 1 });
    expect(sessions).toMatchObject([{ title: "Chat summary · Launch" }]);
    const saved = await call("copilot.session.read", { id: sessions[0].id });
    expect(saved.turns[0].context.pinned).toMatchObject({
      name: "Launch", summary: "summarizeChat", contentRefs: [{ input: { conversation: room.id, forAssistant: true } }],
    });
    await expect(panel.getByRole("button", { name: "Summarize again" })).toBeVisible();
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
    const review = panel.locator(".cp-review");
    await expect(review.locator(".cp-passage")).toHaveText(reply);
    await expect(review.getByRole("button", { name: "Use in Chat draft" })).toBeVisible();
    await info.attach("chat-reply-review", { body: await review.screenshot(), contentType: "image/png" });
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
    await expect(page.getByRole("heading", { name: "Today", exact: true })).toBeVisible();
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
    const topics = await mcp(page, "chat_thread_list", { conversation: room.id, includeLatestReply: true });
    expect(JSON.parse(topics.content[0].text)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: unreadRoot.id, replies: expect.objectContaining({
        latestReply: expect.objectContaining({ state: "available", text: newAction }),
      }) }),
    ]));
    const unreadRead = await mcp(page, "chat_message_list", { conversation: room.id, unreadOnly: true, forAssistant: true });
    expect(JSON.parse(unreadRead.content[0].text).messages.map((message: { text: string }) => message.text)).toEqual([newPlan, newAction]);
    await page.request.post(control + "reset");
    await script([read(secret.id), read(room.id), { text: JSON.stringify({ context: newPlan, latest: newAction }) }]);
    const row = page.getByRole("list", { name: "Home" }).getByRole("listitem").filter({ hasText: newPlan });
    await row.hover();
    const choose = row.getByRole("button", { name: "Ask about unread messages in Launch" });
    await expect(choose.locator("img")).toHaveAttribute("src", (await page.locator('button[data-panel="copilot"] img').getAttribute("src"))!);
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
      await page.locator('button[data-panel="copilot"]').click();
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
    await test.step("Plan an employee's private work block and edit an unsent reply from a direct highlight", async () => {
      await call("models.default.set", { kind: "fast", model: { connection: connection.id, model: "gpt-4.1-mini" } });
      await turnOnWithDefaults(call, ["copilot.agentWork"]);
      await call("copilot.agent.get");
      const zone = new Date().getUTCHours() === 23 ? "Asia/Tokyo" : "UTC";
      await call("calendar.workinghours.save", { expectedVersion: 0, rules: { timeZone: zone, workingDays: [1, 2, 3, 4, 5, 6, 7], hours: [{ start: "00:00", end: "23:59" }], holidays: [], exceptions: [] } });
      await call("copilot.agent.highlights.configure", { version: 0, sources: ["direct"], minutes: 15 });
      const direct = await call("chat.conversation.create", { kind: "direct", people: [bob] });
      const question = "Which figures should I use for Thursday?";
      await api(member)("chat.message.send", { conversation: direct.id, text: question });
      await expect.poll(async () => {
        await call("copilot.agent.wake");
        const thread = await call("copilot.agent.conversation.get");
        return thread.notices.some((row: { highlight?: { excerpt: string }[] }) => row.highlight?.some(item => item.excerpt === question));
      }, { timeout: 30000 }).toBe(true);
      const privateChat = server.origin + "/#/chat/agent";
      await page.goto(privateChat);
      const card = page.getByRole("article").filter({ hasText: question });
      await card.getByRole("button", { name: "Plan a private work block" }).click();
      const dialog = page.getByRole("dialog", { name: "Task", exact: true });
      await expect(dialog.getByPlaceholder("Title")).toHaveValue(question);
      const task = page.url().split("/").pop()!;
      await dialog.getByLabel("Start date of task").fill("2026-12-03");
      await dialog.getByLabel("Task start time").fill("14:00");
      await dialog.getByLabel("Task end time").fill("14:45");
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect.poll(async () => (await call("todos.item.get", { item: task })).planned?.start).toBe("2026-12-03T14:00:00");
      await page.goto(privateChat);
      await script([{ text: "Could you confirm which cost categories you need?" }]);
      await card.getByRole("button", { name: "Draft a reply in Chat" }).click();
      const editor = page.getByRole("textbox", { name: "Message", exact: true });
      await expect(editor).toHaveValue("Could you confirm which cost categories you need?");
      await editor.fill("Should I include travel expenses?");
      await page.goto(privateChat);
      await card.getByRole("button", { name: "Draft a reply in Chat" }).click();
      await expect(editor).toHaveValue("Should I include travel expenses?");
      const received = await api(member)("chat.message.list", { conversation: direct.id });
      expect(received.messages.map((entry: { text: string }) => entry.text)).toEqual([question]);
    });
    await call("chat.member.remove", { conversation: room.id, user: bob });
    expect((await mcp(member, "copilot_run_start", { prompt: "Read it again", chatAction: "summarizeChat", context: envelope })).isError).toBe(true);
  } finally {
    try { await member.close(); } finally {
      try { await server.stop(); } finally { await Promise.allSettled([model.close(), matrix.close()]); }
    }
  }
});

function driveUpload(page: Page, api: string) {
  return async (name: string, mediaType: string, data: Buffer) => {
    const created = await page.request.post(api + "files", { data: { kind: "upload", name, mediaType, parentId: null, size: data.length } });
    expect(created.status()).toBe(201);
    const { id } = await created.json();
    expect((await page.request.put(api + "files/" + id + "/bytes", { data })).status()).toBe(200);
    return id;
  };
}

test("CHAT-134, COP-03: a Chat card opens separately and immediately summarizes only its Drive file", async ({ page }) => {
  test.setTimeout(150_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const ocrPort = await freePort();
  const ocr = createServer(async (req, res) => {
    for await (const _chunk of req) { /* Consume the fixture. */ }
    const page = Number(req.headers["x-ocr-pages"]);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ tier: "small", pages: [{ page, text: "Scanned inventory 293" }] }));
  });
  ocr.listen(ocrPort, "127.0.0.1");
  await once(ocr, "listening");
  const server = await freshServer(WITH_AI + ",chat,knowledge", "embedded", {
    WORKSPACE_OCR_PORT: String(ocrPort),
    WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
  });
  const model = await startModelStub();
  const control = `http://127.0.0.1:${model.port}/stub/`;
  const api = server.origin + "/workspace-api/";
  const call = async (id: string, input: object = {}) => {
    const response = await page.request.post(api + "capabilities/" + id, { data: input });
    expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  };
  const upload = driveUpload(page, api);
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Card summaries", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant", "drive.ai"]);
    const room = await call("chat.conversation.create", { kind: "space", name: "Presentation review", people: [] });
    const deck = await call("office.document.create", { kind: "slide", name: "Winter launch" });
    await call("office.slide.add", { id: deck.id, slides: [
      { layout: "title", title: "Launch 492" }, { layout: "title", title: "Stores", notes: "Pilot location 863" },
    ] });
    const pdf = await upload("Agenda.pdf", "application/pdf", makeMinimalPdf(["PDF agenda 724"]));
    const native = await page.request.post(api + "files", { data: { kind: "pdf", name: "Minutes", parentId: null } });
    expect(native.status()).toBe(201);
    const { id: minutes } = await native.json();
    const document = {
      pages: [{ layers: [{ objectIds: ["note"] }] }],
      objects: { note: { runs: [{ text: "Native minutes 682" }] } },
    };
    expect((await page.request.put(api + "files/" + minutes + "/content", { data: { content: { document }, preview: "Minutes" } })).status()).toBe(200);
    const md = await upload("Notes.MD", "application/octet-stream", Buffer.from("# Markdown plan 615"));
    await call("admin.setting.change", { key: "knowledge.ocrMode", value: "local", expectedVersion: 0 });
    const mixed = await upload("Mixed.pdf", "application/pdf", Buffer.from(knowledgePdf()));
    const archive = await upload("Report.zip", "application/zip", createZipArchive([
      { path: "launch/brief.md", data: Buffer.from("Launch plan 882") },
      { path: "agenda.pdf", data: makeMinimalPdf(["Budget 109"]) },
    ]));
    await call("chat.message.send", { conversation: room.id, text: "Unrelated chat 314", files: [deck.id, pdf, minutes, md, archive, mixed] });
    const chat = server.origin + "/#/chat/c/" + room.id;
    await page.goto(chat);
    const card = (name: string) => page.getByTestId("resource-card").filter({ hasText: name });
    const draft = page.getByRole("textbox", { name: "Message", exact: true });
    await draft.fill("Unsent draft");
    for (const selector of [".ow-rc-title", ".ow-rc-well"]) {
      const opening = page.waitForEvent("popup");
      await card("Winter launch").locator(selector).click();
      const file = await opening;
      await expect(file).toHaveURL(new RegExp("#/file/" + deck.id + "\\?from="));
      await file.close();
      await expect(page).toHaveURL(chat);
      await expect(draft).toHaveValue("Unsent draft");
    }
    const cases = [
      { id: deck.id, name: "Winter launch", evidence: ["Launch 492", "Pilot location 863"] },
      { id: pdf, name: "Agenda.pdf", evidence: ["PDF agenda 724"] },
      { id: minutes, name: "Minutes", evidence: ["Native minutes 682"] },
      { id: mixed, name: "Mixed.pdf", evidence: ["February contract", "Scanned inventory 293"] },
      { id: archive, name: "Report.zip", evidence: ["launch/brief.md", "Launch plan 882", "Budget 109"] },
      { id: md, name: "Notes.MD", evidence: ["Markdown plan 615"] },
    ];
    for (const item of cases) {
      if (item.id === md) {
        const prefs = await call("localization.preferences.get");
        await call("localization.preferences.update", { changes: { uiLocale: { value: "zh-CN", expectedVersion: prefs.preferences.uiLocale.version } } });
        await page.reload();
        await expect(page.locator("html")).toHaveAttribute("lang", "zh-CN");
      }
      await page.request.post(control + "reset");
      const answer = "Summary of " + item.name;
      await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ text: answer }] } });
      const release = Promise.withResolvers<void>();
      const start = "**/capabilities/copilot.run.start";
      await page.route(start, async route => { await release.promise; await route.continue(); }, { times: 1 });
      try {
        const sent = page.waitForRequest(start);
        await card(item.name).getByRole("button", { name: item.id === md ? "总结此文件" : "Summarize this file" }).click();
        const input = (await sent).postDataJSON();
        expect(input.attachments).toEqual([item.id]);
        expect(input.context).toBeUndefined();
        await expect(page.locator(".cp-turn[aria-busy=true] .cp-thinking")).toBeVisible();
      } finally {
        release.resolve();
      }
      await expect(page.locator(".cp-text").last()).toHaveText(answer, { timeout: 15000 });
      const link = page.locator(".cp-turn-att-card").last();
      await expect(link).toHaveAttribute("href", "#/file/" + item.id);
      await expect(link).toHaveAttribute("target", "_blank");
      const requests = (await (await page.request.get(control + "requests")).json()).filter((row: { path: string }) => row.path === "/v1/chat/completions");
      expect(requests).toHaveLength(1);
      expect(requests[0].tools).toEqual([]);
      const content = JSON.stringify(requests[0].messages);
      for (const other of cases) for (const text of other.evidence) expect(content.includes(text)).toBe(other === item);
      expect(content).not.toContain("Unrelated chat 314");
      if (item.id === deck.id) {
        const prompt = "Translate the summary to English";
        const composer = page.locator(".cp-composer textarea");
        const resume = Promise.withResolvers<void>();
        await page.route(start, async route => { await resume.promise; await route.continue(); }, { times: 1 });
        await page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ text: "Translated summary" }] } });
        try {
          await composer.fill(prompt);
          await page.locator(".cp-send").click();
          await expect(page.locator(".cp-turn[aria-busy=true] .cp-prompt")).toHaveText(prompt);
          await composer.fill("Next question");
          await expect(page.locator(".cp-send")).toBeDisabled();
        } finally {
          resume.resolve();
        }
        await expect(page.locator(".cp-text").last()).toHaveText("Translated summary", { timeout: 15000 });
        await expect(composer).toHaveValue("Next question");
      }
    }
    // A PDF without selectable text must never produce a summary guessed from its name.
    await call("admin.setting.change", { key: "knowledge.ocrMode", value: "off", expectedVersion: 1 });
    const scan = await upload("scan.pdf", "application/pdf", makeMinimalPdf([""]));
    await page.request.post(control + "reset");
    await call("chat.message.send", { conversation: room.id, text: "Scan", files: [scan] });
    await page.reload();
    await card("scan.pdf").getByRole("button", { name: "总结此文件" }).click();
    await expect(page.locator(".cp-failed").last()).toContainText("文件中没有可读取的文字", { timeout: 15000 });
    const log = await (await page.request.get(control + "requests")).json();
    expect(log.filter((row: { path: string }) => row.path === "/v1/chat/completions")).toEqual([]);
  } finally {
    ocr.close();
    try { await server.stop(); } finally { await Promise.allSettled([model.close(), matrix.close()]); }
  }
});

test("CHAT-134, COP-03: reopen separate Chat and file summaries and follow up in both packs", async ({ page }, info) => {
  test.setTimeout(150_000);
  const key = randomUUID();
  const matrix = createHomeserver({ jwtKey: key, jwtIssuer: "open-workspace", jwtAudience: "open-workspace-chat" });
  const port = await matrix.listen(0);
  const server = await freshServer(WITH_AI + ",chat,knowledge", "embedded", {
    WORKSPACE_CHAT_MATRIX_URL: `http://127.0.0.1:${port}`, WORKSPACE_CHAT_MATRIX_JWT_KEY: key,
  });
  const model = await startModelStub();
  const control = `http://127.0.0.1:${model.port}/stub/`;
  const call = async (id: string, input: object = {}) => {
    const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
    expect(response.status(), id + ": " + (response.ok() ? "" : await response.text())).toBe(200);
    return response.json();
  };
  const script = (text: string) => page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ text }] } });
  const panel = page.locator(".cp-panel");
  const upload = driveUpload(page, server.origin + "/workspace-api/");
  const history = panel.getByRole("button", { name: "历史对话", exact: true });
  const open = () => page.locator('button[data-panel="copilot"]').click();
  const capture = async (name: string) => {
    const path = info.outputPath(name + ".png");
    await page.mouse.move(0, 0);
    await page.screenshot({ path, animations: "disabled" });
    await info.attach(name, { path, contentType: "image/png" });
  };
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Assistant", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await turnOnWithDefaults(call, ["copilot.assistant", "drive.ai", "chat.catchUp"]);
    const prefs = await call("localization.preferences.get");
    await call("localization.preferences.update", { changes: {
      uiLocale: { value: "zh-CN", expectedVersion: prefs.preferences.uiLocale.version },
      formatLocale: { value: "zh-CN", expectedVersion: prefs.preferences.formatLocale.version },
    } });
    const starts: { session?: string; context?: { resources: { id: string }[]; contentRefs?: { input: { thread?: string } }[] } }[] = [];
    page.on("request", request => {
      if (request.url().endsWith("/copilot.run.start") || request.url().endsWith("/chat.summary.create")) starts.push(request.postDataJSON());
    });
    for (const pack of ["google", "slack"]) {
      const name = pack === "google" ? "春季发布会" : "产品体验日";
      const room = await call("chat.conversation.create", { kind: "space", name, people: [] });
      const plan = "周四下午三点在二号会议室彩排。";
      const update = "请各组提前十分钟到场，带上演示设备。";
      const brief = "演示顺序为新品介绍、现场体验和观众问答。";
      const filename = name + "流程.md";
      const file = await upload(filename, "text/markdown", Buffer.from("# " + name + "\n\n" + brief));
      const root = await call("chat.message.send", { conversation: room.id, text: plan });
      await call("chat.message.send", { conversation: room.id, text: update, files: [file] });
      const messageIds = async () => (await call("chat.message.list", { conversation: room.id })).messages.map((message: { id: string }) => message.id);
      const beforeSummary = await messageIds();
      await page.goto(server.origin + "/?pack=" + pack + "#/chat/c/" + room.id);
      if (pack === "slack") await expect(page.getByTestId("slack-topbar")).toBeVisible();
      const fileButton = page.getByTestId("resource-card").getByRole("button", { name: "总结此文件" });
      await expect(fileButton).toBeVisible();
      await expect(page.getByRole("button", { name: "总结会话", exact: true })).toHaveCount(0);
      const original = starts.length;
      await open();
      const summarize = panel.getByText("总结当前会话", { exact: true });
      const draftReply = panel.getByText("起草聊天回复，供我审阅", { exact: true });
      await expect(summarize).toBeVisible();
      await expect(draftReply).toBeVisible();
      await capture(pack + "-summary-actions");
      expect(starts).toHaveLength(original);
      await script(JSON.stringify({ context: plan, latest: update }));
      await summarize.click();
      await expect(panel.locator(".cp-text")).toContainText(update, { timeout: 15000 });
      await expect(draftReply).toBeVisible();
      await capture(pack + "-summary-chat");
      const chatId = starts.at(-1)?.session;
      expect(chatId).toBeTruthy();
      await script(brief);
      await fileButton.click();
      await expect(panel.locator(".cp-text")).toHaveText(brief, { timeout: 15000 });
      await expect(draftReply).toHaveCount(0);
      await expect(panel.locator(".cp-turn-att-card")).toHaveAttribute("href", "#/file/" + file);
      await capture(pack + "-summary-file");
      const fileId = starts.at(-1)?.session;
      expect(fileId).toBeTruthy();
      expect(fileId).not.toBe(chatId);
      expect(starts).toHaveLength(original + 2);
      await page.reload();
      await expect(fileButton).toBeVisible();
      await open();
      const summaries = [
        { kind: "file", title: "文件总结 · " + filename, evidence: brief, other: update, prompt: "最后一个环节是什么？", reply: "最后一个环节是观众问答。" },
        { kind: "chat", title: "会话总结 · " + name, evidence: update, other: brief, prompt: "最晚几点到场？", reply: "周四下午两点五十分到二号会议室。" },
      ];
      const entry = (title: string) => panel.locator(".cp-history-open").filter({ hasText: title });
      for (const item of summaries) {
        const before = starts.length;
        await history.click();
        for (const summary of summaries) await expect(entry(summary.title)).toBeVisible();
        if (item.kind === "file") await capture(pack + "-summary-history");
        await entry(item.title).click();
        await expect(panel.locator(".cp-text")).toContainText(item.evidence);
        expect(starts).toHaveLength(before);
        await page.request.post(control + "reset");
        await script(item.reply);
        await panel.locator(".cp-composer textarea").fill(item.prompt);
        await panel.locator(".cp-send").click();
        await expect(panel.locator(".cp-text").last()).toHaveText(item.reply, { timeout: 15000 });
        const requests = (await (await page.request.get(control + "requests")).json()).filter((row: { path: string }) => row.path === "/v1/chat/completions");
        const messages = JSON.stringify(requests.at(-1).messages);
        expect(messages).toContain(item.evidence);
        expect(messages).not.toContain(item.other);
        expect(starts.at(-1)?.session).toBe(item.kind === "file" ? fileId : chatId);
        expect(starts.at(-1)?.context?.resources[0].id).toBe(item.kind === "file" ? file : room.id);
        await capture(pack + "-" + item.kind + "-followup");
      }
      await history.click();
      const resume = Promise.withResolvers<void>();
      await page.route("**/capabilities/copilot.session.read", async route => { await resume.promise; await route.continue(); }, { times: 1 });
      try {
        await entry(summaries[0].title).click();
        await expect(panel.locator(".cp-history-empty[role=status]")).toBeVisible();
        await expect(panel.locator(".cp-text, .cp-composer textarea")).toHaveCount(0);
      } finally {
        resume.resolve();
      }
      await expect(panel.locator(".cp-text")).toHaveText([brief, summaries[0].reply]);
      expect(starts).toHaveLength(original + 4);
      expect(await messageIds()).toEqual(beforeSummary);

      const answers = panel.locator(".cp-text");
      const sourceBar = panel.locator(".cp-source-bar");
      const refresh = panel.getByRole("button", { name: "重新总结" });
      const fresh = panel.getByRole("button", { name: "新对话", exact: true });
      const navigate = (id: string, thread?: string) => page.evaluate(hash => { location.hash = hash; }, "#/chat/c/" + id + (thread ? "/t/" + thread : ""));
      const ask = async (question: string, answer: string) => {
        await script(answer);
        await panel.locator(".cp-composer textarea").fill(question);
        await panel.locator(".cp-send").click();
        await expect(answers.last()).toHaveText(answer, { timeout: 15000 });
      };
      await fresh.click();
      await summarize.click();
      await expect(answers.last()).toHaveText(summaries[1].reply);
      await expect(sourceBar).toContainText("已固定 · " + name);
      expect(starts).toHaveLength(original + 4);
      const change = "地点改到三号会议室，时间不变。";
      await call("chat.message.send", { conversation: room.id, text: change });
      await script(JSON.stringify({ context: plan, latest: change }));
      await refresh.click();
      await expect(answers.last()).toContainText(change);
      expect(starts.at(-1)?.session).toBe(chatId);
      await capture(pack + "-chat-refresh");

      const other = await call("chat.conversation.create", { kind: "space", name: "活动筹备 · " + name, people: [] });
      await call("chat.message.send", { conversation: other.id, text: "请查阅活动流程。", files: [file] });
      await navigate(other.id);
      await expect(page.getByText("请查阅活动流程。").first()).toBeVisible();
      await fileButton.click();
      await expect(answers).toHaveText([brief, summaries[0].reply]);
      expect(starts).toHaveLength(original + 5);
      const revised = "这份流程安排了三个环节，最后是观众问答。";
      await script(revised);
      await refresh.click();
      await expect(answers.last()).toHaveText(revised);
      expect(starts.at(-1)?.session).toBe(fileId);
      await capture(pack + "-file-refresh");

      await fresh.click();
      await expect(sourceBar).toContainText("跟随页面 · " + other.name);
      await ask("打开的是哪个群？", other.name);
      expect(starts.at(-1)?.context?.resources[0].id).toBe(other.id);
      await navigate(room.id);
      await expect(sourceBar).toContainText("跟随页面 · " + name);
      await ask("这个群在哪里彩排？", "在三号会议室。");
      expect(starts.at(-1)?.context?.resources[0].id).toBe(room.id);
      await capture(pack + "-page-follow");
      await sourceBar.getByRole("button", { name: "固定上下文" }).click();
      // Switching conversations before sending another turn must keep the local pin.
      await history.click();
      await entry("打开的是哪个群？").first().click();
      await expect(sourceBar).toContainText("已固定 · " + name);
      await navigate(other.id);
      await expect(page.getByText("请查阅活动流程。").first()).toBeVisible();
      await expect(sourceBar).toContainText("已固定 · " + name);
      await expect(draftReply).toHaveCount(0);
      await ask("彩排时间有调整吗？", "没有调整，仍是周四下午三点。");
      expect(starts.at(-1)?.context?.resources[0].id).toBe(room.id);
      await capture(pack + "-page-pinned");
      await history.click();
      await entry("打开的是哪个群？").first().click();
      await expect(sourceBar).toContainText("已固定 · " + name);
      await sourceBar.getByRole("button", { name: "取消固定" }).click();
      await history.click();
      await entry("打开的是哪个群？").first().click();
      await expect(sourceBar).toContainText("跟随页面 · " + other.name);
      await expect(draftReply).toBeVisible();
      await ask("现在看的是哪个群？", other.name);
      expect(starts.at(-1)?.context?.resources[0].id).toBe(other.id);

      const reply = "请安排专人检查话筒。";
      await call("chat.message.send", { conversation: room.id, thread: root.id, text: reply });
      await fresh.click();
      await navigate(room.id, root.id);
      await expect(sourceBar).toContainText(name + " · 话题");
      const summarizeThread = panel.getByText("总结当前话题", { exact: true });
      await script(JSON.stringify({ context: plan, latest: reply }));
      await summarizeThread.click();
      await expect(answers.last()).toContainText(reply);
      const threadId = starts.at(-1)?.session;
      expect(threadId).toBeTruthy();
      expect(threadId).not.toBe(chatId);
      const beforeReopen = starts.length;
      await fresh.click();
      await summarizeThread.click();
      await expect(answers.last()).toContainText(reply);
      expect(starts).toHaveLength(beforeReopen);
      await capture(pack + "-thread-reopen");
      await navigate(other.id);
      await expect(page.getByText("请查阅活动流程。").first()).toBeVisible();
      await ask("还要检查什么？", "需要检查话筒。");
      expect(starts.at(-1)?.context?.contentRefs?.[0].input.thread).toBe(root.id);
      await script(JSON.stringify({ context: plan, latest: reply }));
      await refresh.click();
      await expect(answers).toHaveCount(3);
      expect(starts.at(-1)?.session).toBe(threadId);
      expect(starts.at(-1)?.context?.contentRefs?.[0].input.thread).toBe(root.id);
      await history.click();
      await expect(entry("话题总结 · " + name)).toHaveCount(1);
      await expect(entry(summaries[0].title)).toHaveCount(1);
      await expect(entry(summaries[1].title)).toHaveCount(1);
      await capture(pack + "-reuse-history");

      if (pack === "slack") {
        // Neither display names nor the parent conversation alone identify a source.
        await entry("话题总结 · " + name).click();
        await expect(answers).toHaveCount(3);
        const twin = await call("chat.conversation.create", { kind: "space", name, people: [] });
        const agenda = "周五下午四点在礼堂开幕。";
        await call("chat.message.send", { conversation: twin.id, text: agenda });
        await fresh.click();
        await navigate(twin.id);
        await expect(page.getByText(agenda, { exact: true })).toBeVisible();
        await expect(sourceBar).toContainText("跟随页面 · " + name);
        await script(JSON.stringify({ context: agenda, latest: agenda }));
        await summarize.click();
        await expect(answers.last()).toContainText(agenda);
        expect(starts.at(-1)?.session).not.toBe(chatId);
        expect(starts.at(-1)?.context?.resources[0].id).toBe(twin.id);

        const second = await call("chat.message.send", { conversation: room.id, text: "在哪里签到？" });
        const location = "请到服务台签到。";
        await call("chat.message.send", { conversation: room.id, thread: second.id, text: location });
        await fresh.click();
        await navigate(room.id, second.id);
        await expect(sourceBar).toContainText(name + " · 话题");
        await script(JSON.stringify({ context: "在哪里签到？", latest: location }));
        await summarizeThread.click();
        await expect(answers.last()).toContainText(location);
        expect(starts.at(-1)?.session).not.toBe(threadId);
        expect(starts.at(-1)?.context?.contentRefs?.[0].input.thread).toBe(second.id);
      }
    }
  } finally {
    try { await server.stop(); } finally { await Promise.allSettled([model.close(), matrix.close()]); }
  }
});
