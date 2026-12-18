import { expect, test } from "@playwright/test";
import { turnOnWithDefaults } from "./support/features";
import { firstDayInbox } from "./support/first-day-inbox";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

test("COP-03: summarize only the open mail conversation and review a reply in Drafts", async ({ page }, info) => {
  test.setTimeout(150_000);
  page.setDefaultTimeout(15_000);
  const server = await freshServer(WITH_AI, "embedded");
  let mail: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  let model: Awaited<ReturnType<typeof startModelStub>> | undefined;
  let duringHistoryCall: ((prompt: string) => Promise<void>) | undefined;
  try {
    await page.goto(server.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible({ timeout: 30_000 });
    const call = async (id: string, input: object = {}) => {
      const response = await page.request.post(server.origin + "/workspace-api/capabilities/" + id, { data: input });
      const result = await response.json();
      expect(response.status(), response.ok() ? id : id + ": " + result.message).toBe(200);
      return result;
    };
    await expect.poll(async () => (await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal?.user?.name).toBe("Ada Lovelace");
    model = await startModelStub({ onChat: async (prompt: string) => duringHistoryCall?.(prompt) });
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Mail conversation model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    expect(await turnOnWithDefaults(call, ["copilot.assistant"])).toContain("copilot.assistant");
    mail = await firstDayInbox();
    for (const [key, value] of [["mail.native.mode", "test"], ["mail.native.url", mail.url], ["mail.native.secret", mail.secret]]) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";
    const session = (await (await page.request.get(server.origin + "/workspace-api/session")).json()).principal;
    // Test mode provides the two local demonstration accounts to the installation administrator.
    const body = "The private handoff reference is orchard-7241.";
    const other = "Only the second project may know glacier-9342.";
    for (const [subject, text] of [["Project handoff", body], ["Unrelated project", other]]) {
      await call("mail.message.send", { mailbox: bob, to: [alice], subject, text });
    }
    await call("mail.admin.binding.set", { user: session.user.id, address: alice, bound: true });
    const mcp = async (name: string, args: object) => {
      const response = await page.request.post(server.origin + "/workspace-api/mcp?toolsets=all", {
        headers: { accept: "application/json, text/event-stream" },
        data: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      });
      expect(response.ok()).toBe(true);
      return (await response.json()).result;
    };
    const search = async (folder: string) => (await call("mail.message.search", { mailbox: alice, folder })).messages as { id: string; subject: string }[];
    await expect.poll(async () => (await search("inbox")).map(row => row.subject), { timeout: 20_000 }).toContain("Project handoff");
    const opened = (await search("inbox")).find(row => row.subject === "Project handoff")!;
    const target = { mailbox: alice, message: opened.id };
    const sentBefore = (await search("sent")).map(row => row.id);
    const bobInbox = async () => (await call("mail.message.search", { mailbox: bob, folder: "inbox" })).messages.map((row: { id: string }) => row.id);
    const receivedBefore = await bobInbox();
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    const script = (responses: object[]) => page.request.post(control + "script", { data: { model: "gpt-4.1", responses } });
    const requests = async () => (await (await page.request.get(control + "requests")).json() as { path: string; tools: string[]; messages: { role: string; content: unknown }[] }[])
      .filter(row => row.path === "/v1/chat/completions");
    await page.request.post(control + "reset");
    await page.goto(server.origin + "/#/mail/" + encodeURIComponent(alice) + "/inbox/" + encodeURIComponent(opened.id));
    await expect(page.getByRole("heading", { name: "Project handoff" })).toBeVisible();
    const probe = page.waitForRequest(request => request.url().endsWith("/copilot.context.resolve") &&
      request.postDataJSON()?.context?.providerId === "mail.thread");
    await page.locator('button[data-panel="copilot"]').click();
    const side = page.getByRole("complementary", { name: /^Ask / });
    const summary = side.getByText("Summarize this email conversation", { exact: true });
    await expect(summary).toBeVisible();
    await expect(side.getByText("Prepare a reply in Drafts for me to review")).toBeVisible();
    await expect(side.getByRole("status").filter({ hasText: "Can read this conversation when you ask" })).toBeVisible();
    const envelope = (await probe).postDataJSON().context;
    expect(envelope.contentRefs.map((ref: { input: unknown }) => ref.input)).toEqual([target]);
    expect(JSON.stringify(envelope)).not.toContain(body);
    const publicContext = await mcp("copilot_context_resolve", { context: envelope });
    expect(publicContext.isError).not.toBe(true);
    expect(JSON.parse(publicContext.content[0].text).contentRefs).toEqual(envelope.contentRefs);

    // While the next mailbox read is pending, neither the screen nor the panel offers the previous message.
    const otherId = (await search("inbox")).find(row => row.subject === "Unrelated project")!.id;
    const pending = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const path = "**/workspace-api/capabilities/mail.thread.get";
    await page.route(path, async route => {
      if (route.request().postDataJSON().message === otherId) {
        entered.resolve();
        await pending.promise;
      }
      await route.continue();
    });
    const open = (message: string) => page.evaluate(hash => { location.hash = hash; }, "#/mail/" + encodeURIComponent(alice) + "/inbox/" + encodeURIComponent(message));
    try {
      await open(otherId);
      await entered.promise;
      await expect(side.locator(".cp-context")).toHaveAttribute("data-sight", "page");
      await expect(page.getByRole("heading", { name: "Project handoff" })).toHaveCount(0);
      await expect(summary).toHaveCount(0);
      pending.resolve();
      await expect(page.getByRole("heading", { name: "Unrelated project" })).toBeVisible();
      await open(opened.id);
      await expect(summary).toBeVisible();
    } finally { pending.resolve(); }
    // Both messages belong to the same mailbox. Pinning the first must exclude actions on the second.
    await side.getByRole("button", { name: "Pin context" }).click();
    const next = page.waitForResponse(response => response.url().endsWith("/copilot.context.resolve") &&
      response.request().postDataJSON()?.context?.contentRefs?.[0]?.input?.message === otherId);
    await open(otherId);
    await expect(page.getByRole("heading", { name: "Unrelated project" })).toBeVisible();
    await next;
    await expect(summary).toHaveCount(0);
    await expect(side.getByText("Prepare a reply in Drafts for me to review")).toHaveCount(0);
    await side.getByRole("button", { name: "Unpin" }).click();
    await expect(summary).toBeVisible();
    await open(opened.id);
    await expect(page.getByRole("heading", { name: "Project handoff" })).toBeVisible();
    await expect(summary).toBeVisible();
    expect(await requests()).toEqual([]);
    const read = { toolCalls: [{ name: "mail_thread_get", arguments: target }] };
    const unrelated = { toolCalls: [{ name: "mail_thread_get", arguments: { mailbox: alice, message: otherId } }] };
    await script([unrelated, read, { text: JSON.stringify({ text: "The handoff reference is orchard-7241." }) }]);
    await summary.click();
    const confirm = side.getByRole("alertdialog");
    // Each read outside the workspace follows the organization's normal approval policy.
    const allow = async (id: string) => {
      await expect.poll(async () => await confirm.isVisible() ? "ask" : await side.locator('[data-capability="' + id + '"]').last().getAttribute("class").catch(() => "")).toMatch(/ask|done/);
      if (await confirm.isVisible()) {
        await expect(confirm.locator(".cp-ask-what")).toHaveText(id === "mail.thread.get" ? "Read an email thread" : "Save an email draft");
        await expect(confirm.locator("details code")).toHaveText(id);
        await confirm.getByRole("button", { name: "Allow", exact: true }).click();
      }
    };
    await allow("mail.thread.get");
    await expect(side.locator(".cp-text").last()).toHaveText("The handoff reference is orchard-7241.");
    const turns = await requests();
    expect(turns).toHaveLength(3);
    expect(turns[0].tools).toEqual(["mail_thread_get"]);
    expect(JSON.stringify(turns[0].messages)).toContain("mail_thread_get");
    expect(JSON.stringify(turns[0].messages)).not.toContain(body);
    expect(JSON.stringify(turns[1].messages.filter(message => message.role === "tool"))).toContain("selected mail conversation");
    expect(turns[2].tools).toEqual([]);
    expect(JSON.stringify(turns[2].messages.filter(message => message.role === "user"))).toContain(body);
    expect(JSON.stringify(turns)).not.toContain(other);
    const answer = "I received orchard-7241 and will complete the handoff.";
    await script([{ toolCalls: [{ name: "mail_draft_save", arguments: { mailbox: alice, reply: opened.id, subject: "Unverified guess", to: [bob], text: "Not from the conversation." } }] }, { text: "Your reply was saved without a write." }, { text: JSON.stringify({ text: answer }) }]);
    await side.getByRole("button", { name: "New conversation" }).click();
    await side.getByText("Prepare a reply in Drafts for me to review", { exact: true }).click();
    await allow("mail.thread.get");
    await allow("mail.draft.save");
    await expect(side.locator(".cp-text").last()).toHaveText(answer);
    const drafting = (await requests()).slice(turns.length);
    expect(drafting).toHaveLength(3);
    expect(drafting[0].tools).toEqual(["mail_thread_get"]);
    expect(drafting[1].tools.sort()).toEqual(["mail_draft_save", "mail_thread_get"]);
    expect(drafting[2].tools).toEqual([]);
    expect(JSON.stringify(drafting[0].messages)).not.toContain(body);
    expect(JSON.stringify(drafting[1].messages.filter(message => message.role === "tool"))).toContain(body);
    expect((await search("sent")).map(row => row.id)).toEqual(sentBefore);
    expect(await bobInbox()).toEqual(receivedBefore);
    const drafts = await search("drafts");
    expect(drafts.map(row => row.subject)).toEqual(["Re: Project handoff"]);
    const { draft } = await call("mail.draft.get", { mailbox: alice, draft: drafts[0].id });
    expect(draft).toMatchObject({ text: answer, to: [bob] });
    const desktopPanel = await side.boundingBox();
    expect(desktopPanel?.width).toBeGreaterThan(280);
    const conversationCapture = info.outputPath("personal-mail-conversation.png");
    await side.screenshot({ path: conversationCapture });
    await info.attach("mail-conversation-and-unsent-reply", { path: conversationCapture, contentType: "image/png" });
    await side.getByRole("button", { name: "Close" }).click();
    await page.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: /Drafts/ }).click();
    await page.getByRole("list", { name: "Messages" }).getByText("Re: Project handoff", { exact: true }).click();
    await expect(page.getByRole("dialog", { name: "Re: Project handoff" }).getByRole("textbox", { name: "Message", exact: true })).toHaveValue(answer);
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/mail/" + encodeURIComponent(alice) + "/inbox/" + encodeURIComponent(opened.id));
    await expect(page.getByRole("heading", { name: "Project handoff" })).toBeVisible();
    if (!await side.isVisible()) await page.locator('button[data-panel="copilot"]').click();
    await side.getByRole("button", { name: "New conversation" }).click();
    const autonomy = (await call("copilot.policy.get")).find((rule: { key: string }) => rule.key === "copilot.agentAutonomy");
    await call("copilot.policy.update", { key: autonomy.key, value: "suggest", expectedVersion: autonomy.version });
    const declined = "Private proposed reply that never enters Drafts.";
    await script([read, { toolCalls: [{ name: "mail_draft_save", arguments: { mailbox: alice, reply: opened.id, text: declined } }] }]);
    await side.getByText("Prepare a reply in Drafts for me to review", { exact: true }).click();
    await expect.poll(async () => {
      if (!await confirm.isVisible()) return "";
      const question = await confirm.locator(".cp-ask-what").innerText();
      if (question === "Read an email thread") await confirm.getByRole("button", { name: "Allow", exact: true }).click();
      return question;
    }, { timeout: 20_000 }).toBe("Save an email draft");
    await expect(confirm.locator("details code")).toHaveText("mail.draft.save");
    await info.attach("mail-draft-approval", { body: await confirm.screenshot(), contentType: "image/png" });
    await confirm.getByRole("button", { name: "Don't allow", exact: true }).click();
    const declinedTurn = side.locator(".cp-turn").last();
    await expect(declinedTurn).toHaveAttribute("data-state", "failed");
    const replay = await call("copilot.run.read", { id: await declinedTurn.getAttribute("data-run"), after: 0 });
    expect(replay.run.answer).toBe("");
    expect(JSON.stringify(replay.events)).not.toContain(declined);
    expect((await search("drafts")).map(row => row.id)).toEqual(drafts.map(row => row.id));
    const beforeRevocation = await requests();
    expect(beforeRevocation).toHaveLength(turns.length + drafting.length + 2);
    // A viewer gets the read action alone. A cached reference ceases to work as soon as membership is withdrawn.
    const shared = "support@openworkspace.test";
    await call("mail.shared.create", { address: shared, name: "Support" });
    const membership = { mailbox: shared, user: session.user.id, sendAs: false, manage: false };
    await call("mail.shared.member.set", { ...membership, read: true });
    const { mailboxes } = await call("mail.mailbox.list");
    expect(mailboxes.find((box: { address: string }) => box.address === shared)).toMatchObject({ kind: "shared", rights: { read: true, sendAs: false } });
    await call("mail.message.send", { mailbox: bob, to: [shared], subject: "Shared question", text: "Only members may read this." });
    const sharedInbox = async () => (await call("mail.message.search", { mailbox: shared, folder: "inbox" })).messages;
    await expect.poll(async () => (await sharedInbox()).length, { timeout: 20_000 }).toBe(1);
    const sharedTarget = { mailbox: shared, message: (await sharedInbox())[0].id };
    await page.goto("about:blank");
    await page.goto(server.origin + "/#/mail/" + encodeURIComponent(shared) + "/inbox/" + encodeURIComponent(sharedTarget.message));
    await expect(page.getByRole("heading", { name: "Shared question" })).toBeVisible();
    const askInShared = page.locator('button[data-panel="copilot"]');
    await expect(askInShared).toBeInViewport();
    await expect(page.getByRole("searchbox", { name: "Search mail" })).toBeInViewport();
    const sharedProbe = page.waitForRequest(request => request.url().endsWith("/copilot.context.resolve") &&
      request.postDataJSON()?.context?.providerId === "mail.thread");
    await askInShared.click();
    const sharedEnvelope = (await sharedProbe).postDataJSON().context;
    await expect(summary).toBeInViewport();
    await expect(side.getByText("Prepare a reply in Drafts for me to review")).toHaveCount(0);
    expect((await side.boundingBox())?.width).toBe(desktopPanel?.width);
    const screenshot = info.outputPath("shared-mail-conversation.png");
    await page.screenshot({ path: screenshot });
    await info.attach("read-only-mail-assistant", { path: screenshot, contentType: "image/png" });
    await call("mail.shared.member.set", { ...membership, read: false });
    const denied = await call("copilot.context.resolve", { context: sharedEnvelope });
    expect(denied.resources).toEqual([]);
    expect(denied.contentRefs).toEqual([]);
    const refused = await page.request.post(server.origin + "/workspace-api/capabilities/mail.thread.get", { data: sharedTarget });
    expect(refused.status()).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "forbidden" });
    expect((await mcp("mail_thread_get", sharedTarget)).isError).toBe(true);
    const refusedRun = await mcp("copilot_run_start", {
      prompt: "Summarize this email conversation", mailAction: "summarizeConversation", context: sharedEnvelope,
    });
    expect(refusedRun.isError).toBe(true);
    expect(refusedRun.content[0].text).toContain("Open a readable mail conversation");
    expect(await requests()).toEqual(beforeRevocation);

    await test.step("ask about archived mail, then open its exact source with the other mailbox excluded", async () => {
      await call("mail.message.send", { mailbox: bob, to: [alice], subject: "Cedar delivery", text: "The crates ship on 3 June." });
      await expect.poll(async () => (await search("inbox")).map(row => row.subject)).toContain("Cedar delivery");
      const archived = (await search("inbox")).find(row => row.subject === "Cedar delivery")!;
      const sibling = "Only the other mailbox uses juniper-3457.";
      await call("mail.message.send", { mailbox: bob, to: [bob], subject: "Bob Cedar details", text: sibling });
      const siblingRows = async () => (await call("mail.message.search", { mailbox: bob, folder: "inbox", subject: "Bob Cedar details" })).messages;
      await expect.poll(async () => (await siblingRows()).length).toBe(1);

      await call("mail.message.move", { mailbox: alice, messages: [archived.id], to: "archive" });
      expect((await search("inbox")).map(row => row.id)).not.toContain(archived.id);
      await page.goto(server.origin + "/#/mail/" + encodeURIComponent(alice) + "/inbox");
      if (!await side.isVisible()) await page.locator('button[data-panel="copilot"]').click();
      await side.getByText("Ask about earlier mail", { exact: true }).click();
      const history = side.locator("details").filter({ hasText: "Ask about earlier mail" });
      await history.getByRole("textbox").fill("When does Cedar ship?");
      await page.request.post(control + "reset");
      await script([{ text: JSON.stringify({ term: "Cedar" }) }, { text: JSON.stringify({ source: 1, excerpt: "on 3 June" }) }]);
      await history.getByRole("button", { name: "Find an answer" }).click();
      const citation = history.getByRole("link", { name: "Open email: Cedar delivery" });
      await expect(citation).toHaveAttribute("href", "#/mail/" + encodeURIComponent(alice) + "/all/" + encodeURIComponent(archived.id));
      await expect(history.locator("blockquote")).toHaveText("on 3 June");
      expect(await history.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
      const historyCalls = await requests();
      expect(historyCalls).toHaveLength(2);
      const modelInputs = JSON.stringify(historyCalls.map(row => row.messages));
      for (const privateValue of [sibling, "Bob Cedar details", bob]) expect(modelInputs).not.toContain(privateValue);
      const sourceData = historyCalls[1].messages.find(message => message.role === "user")!.content;
      expect(JSON.parse(sourceData as string)).toEqual({ question: "When does Cedar ship?",
        messages: [{ source: 1, subject: "Cedar delivery", text: "The crates ship on 3 June." }] });
      const screenshot = info.outputPath("mail-history-answer.png");
      await side.screenshot({ path: screenshot });
      await info.attach("Mailbox answer and source", { path: screenshot, contentType: "image/png" });
      await citation.click();
      await expect(page.getByRole("heading", { name: "Cedar delivery" })).toBeVisible();
      await expect(page).toHaveURL(new RegExp("/all/" + encodeURIComponent(archived.id) + "$"));
      // A real response still in flight for Alice must not appear after the mailbox selector changes to Bob.
      let waiting = false;
      const resume = Promise.withResolvers<void>();
      duringHistoryCall = async prompt => { if (prompt.includes('"messages"')) { waiting = true; await resume.promise; } };
      await script([{ text: JSON.stringify({ term: "Cedar" }) }, { text: JSON.stringify({ source: 1, excerpt: "on 3 June" }) }]);
      try {
        const summary = history.locator("summary");
        if (!await history.getByRole("textbox").isVisible()) await summary.click();
        await history.getByRole("textbox").fill("When does Cedar ship?");
        const response = page.waitForResponse(row => row.url().endsWith("/copilot.mail.answer"));
        await history.getByRole("button", { name: "Find an answer" }).click();
        await expect.poll(() => waiting).toBe(true);
        await page.getByRole("button", { name: "Mailbox: " + alice }).click();
        await page.getByRole("menuitemradio", { name: new RegExp(bob) }).click();
        await expect(page).toHaveURL(new RegExp("/mail/" + encodeURIComponent(bob) + "/inbox$"));
        resume.resolve();
        expect(await (await response).json()).toEqual({ found: true, excerpt: "on 3 June", source: { mailbox: alice, message: archived.id, subject: "Cedar delivery" } });
        await expect(history.getByRole("link", { name: "Open email: Cedar delivery" })).toHaveCount(0);
        await history.locator("summary").click();
        await expect(history.getByRole("textbox", { name: "Question about " + bob })).toHaveValue("");
        await expect(history).not.toContainText("on 3 June");
      } finally { resume.resolve(); duringHistoryCall = undefined; }
      // A message moved to Trash is still readable through its direct link.
      for (const trashAt of [1, 2]) {
        await page.request.post(control + "reset");
        await call("mail.message.move", { mailbox: alice, messages: [archived.id], to: "inbox" });
        let calls = 0;
        duringHistoryCall = async () => {
          if (++calls === trashAt) await call("mail.message.move", { mailbox: alice, messages: [archived.id], to: "trash" });
        };
        await script([{ text: JSON.stringify({ term: "Cedar" }) }, { text: JSON.stringify({ source: 1, excerpt: "on 3 June" }) }]);
        const moved = await mcp("copilot_mail_answer", { mailbox: alice, question: "When does Cedar ship?" });
        duringHistoryCall = undefined;
        if (trashAt === 1) expect(JSON.parse(moved.content[0].text)).toEqual({ found: false });
        else expect(moved.isError).toBe(true);
        expect(JSON.stringify(moved)).not.toContain("on 3 June");
        expect((await call("mail.thread.get", { mailbox: alice, message: archived.id })).messages[0].text).toContain("on 3 June");
        expect(calls).toBe(trashAt);
      }
      await page.request.post(control + "reset");
      await script([{ text: JSON.stringify({ term: "absent-without-matches" }) }]);
      const missing = await mcp("copilot_mail_answer", { mailbox: alice, question: "When does the submarine arrive?" });
      expect(missing.isError).not.toBe(true);
      expect(JSON.parse(missing.content[0].text)).toEqual({ found: false });
    });

    await test.step("revoking shared access during either model leg yields no answer or metadata", async () => {
      for (const revokeAt of [1, 2]) {
        await call("mail.shared.member.set", { ...membership, read: true });
        await page.request.post(control + "reset");
        let calls = 0;
        duringHistoryCall = async () => {
          if (++calls === revokeAt) await call("mail.shared.member.set", { ...membership, read: false });
        };
        await script([{ text: JSON.stringify({ term: "Shared" }) }, { text: JSON.stringify({ source: 1, excerpt: "Only members may read this." }) }]);
        const denied = await mcp("copilot_mail_answer", { mailbox: shared, question: "What did the team say?" });
        duringHistoryCall = undefined;
        expect(denied.isError).toBe(true);
        const error = JSON.stringify(denied);
        for (const secret of ["Only members may read this.", "Shared question", sharedTarget.message]) expect(error).not.toContain(secret);
        expect(calls).toBe(revokeAt);
      }
    });
  } finally {
    try { await server.stop(); } finally {
      try { await mail?.stop(); } finally { await model?.close(); }
    }
  }
});
