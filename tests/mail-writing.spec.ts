import { expect, test, type Page, type Route } from "@playwright/test";
import { firstDayInbox } from "./support/first-day-inbox";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

const saveRoute = "**/workspace-api/capabilities/mail.draft.save";

/** Holds the response after the provider has saved this exact text and allocated its actual draft ID. */
async function holdSavedDraft(page: Page, text: string) {
  const committed = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const handler = async (route: Route) => {
    if (route.request().postDataJSON().text !== text) return route.continue();
    try {
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      committed.resolve((await response.json()).draft.id);
      await resume.promise;
      await route.fulfill({ response });
    } catch (error) { committed.reject(error); throw error; }
    finally { delivered.resolve(); }
  };
  await page.route(saveRoute, handler);
  return { id: committed.promise, release: async () => {
    resume.resolve();
    await delivered.promise;
    await page.unroute(saveRoute, handler);
  } };
}

test("a writer reviews proposed text for a new email and inserts it without sending", async ({ page }, info) => {
  test.setTimeout(120_000);
  const site = await freshServer(WITH_AI, "embedded");
  let mail: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  let model: Awaited<ReturnType<typeof startModelStub>> | undefined;
  try {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    const post = (id: string, data: object = {}) => page.request.post(site.origin + "/workspace-api/capabilities/" + id, { data });
    const call = async (id: string, data: object = {}) => {
      const response = await post(id, data);
      expect(response.status(), id).toBe(200);
      return response.json();
    };
    const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";
    mail = await firstDayInbox();
    for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", mail.url], ["mail.stalwart.secret", mail.secret]]) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const session = await (await page.request.get(site.origin + "/workspace-api/session")).json();
    await call("mail.admin.binding.set", { user: session.principal.user.id, address: alice, bound: true });
    const inbox = site.origin + "/#/mail/" + encodeURIComponent(alice) + "/inbox";
    const shared = "support@openworkspace.test";
    await call("mail.shared.create", { address: shared, name: "Support" });
    await call("mail.shared.member.set", { mailbox: shared, user: session.principal.user.id, read: true, sendAs: false, manage: false });
    await page.goto(site.origin + "/#/mail/" + encodeURIComponent(shared) + "/inbox");
    await expect(page.getByRole("button", { name: "Mailbox: " + shared })).toBeVisible();
    await page.goto(inbox);
    const compose = page.getByRole("button", { name: "Compose", exact: true });
    await compose.click();
    const help = page.getByRole("button", { name: "Help me write", exact: true });
    await expect(help).toBeDisabled();
    await expect(help).toHaveAttribute("title", /.+/);
    await test.step("browser Back and Forward preserve a pending create and subsequent edits", async () => {
      const message = page.getByRole("textbox", { name: "Message", exact: true });
      const first = "Pending on the personal mailbox.";
      const revised = "Edited after returning to the personal mailbox.";
      const pending = await holdSavedDraft(page, first);
      const update = page.waitForRequest(request => request.url().endsWith("/capabilities/mail.draft.save") && request.postDataJSON().text === revised);
      let firstId: string;
      try {
        await page.getByPlaceholder("Subject").fill("History draft");
        await message.fill(first);
        firstId = await pending.id;
        await page.goBack();
        await expect(page.getByRole("button", { name: "Mailbox: " + shared })).toBeVisible();
        await expect(page.locator(".ml-composer")).toHaveCount(0);
        await page.goForward();
        await expect(message).toHaveValue(first);
        await message.fill(revised);
      } finally { await pending.release(); }
      await page.getByRole("button", { name: "Save & close" }).click();
      expect((await update).postDataJSON().draft).toBe(firstId);
      await expect(page.locator(".ml-composer")).toHaveCount(0);
      const { messages } = await call("mail.message.search", { mailbox: alice, folder: "drafts" });
      expect(messages).toHaveLength(1);
      expect((await call("mail.draft.get", { mailbox: alice, draft: messages[0].id })).draft.text).toBe(revised);
      await compose.click();
      await expect(message).toHaveValue(revised);
      await page.getByRole("button", { name: "Discard draft" }).click();
      await expect(page.locator(".ml-composer")).toHaveCount(0);
    });

    model = await startModelStub();
    const connection = await call("models.connection.create", { preset: "openai-compatible", name: "Mail writing model", address: model.url, key: STUB_KEY });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model: "gpt-4.1" } });
    await call("models.feature.enable", { feature: "mail.writing", expectedVersion: 0 });
    const control = "http://127.0.0.1:" + model.port + "/stub/";
    await page.request.post(control + "reset");
    const proposal = "Please join me for lunch on Friday.";
    const script = () => page.request.post(control + "script", { data: { model: "gpt-4.1", responses: [{ text: proposal }] } });
    const calls = async () => (await (await page.request.get(control + "requests")).json()).filter((entry: { path: string }) => entry.path === "/v1/chat/completions");
    const folder = async (name: string) => (await call("mail.message.search", { mailbox: alice, folder: name })).messages as { id: string; subject: string }[];
    expect((await post("mail.draft.suggest", { mailbox: "stranger@example.test", prompt: "Lunch" })).status()).toBe(403);
    expect(await calls()).toHaveLength(0);

    const prompt = "Invite my colleague to lunch on Friday.";
    await script();
    const program = await page.request.post(site.origin + "/workspace-api/mcp?toolsets=all", {
      headers: { accept: "application/json, text/event-stream" }, data: { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "mail_draft_suggest", arguments: { mailbox: alice, prompt } } },
    });
    const result = (await program.json()).result;
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text).text).toBe(proposal);
    const before = await folder("sent");
    await page.reload();
    await compose.click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("textbox", { name: "To", exact: true }).fill(bob);
    await dialog.getByPlaceholder("Subject").fill("Private subject XY-923");
    const body = dialog.getByRole("textbox", { name: "Message", exact: true });
    await body.fill("Retain this signature.");
    await help.click();
    const writing = dialog.getByRole("region", { name: "Help me write" });
    await writing.getByRole("textbox").fill(prompt);
    await script();
    await writing.getByRole("button", { name: "Generate", exact: true }).click();
    await expect(writing.getByText(proposal, { exact: true })).toBeVisible();
    await expect(body).toHaveValue("Retain this signature.");
    await body.fill("New manual wording.");
    await expect(writing).toHaveCount(0);
    await help.click();
    await writing.getByRole("textbox").fill(prompt);
    await script();
    await writing.getByRole("button", { name: "Generate", exact: true }).click();
    await expect(writing.getByText(proposal, { exact: true })).toBeVisible();
    await info.attach("mail-writing-review", { body: await dialog.screenshot(), contentType: "image/png" });
    const requests = await calls();
    expect(requests).toHaveLength(3);
    for (const entry of requests) {
      expect(entry.tools).toEqual([]);
      expect(entry.messages.filter((message: { role: string }) => message.role === "user")).toEqual([{ role: "user", content: prompt }]);
      for (const privateText of [alice, bob, "XY-923", "signature", "New manual wording."]) {
        expect(JSON.stringify(entry.messages.filter((message: { role: string }) => message.role !== "system"))).not.toContain(privateText);
      }
    }
    const finalBody = proposal + "\n\nNew manual wording.";
    const pendingClose = await holdSavedDraft(page, finalBody);
    await writing.getByRole("button", { name: "Insert into draft" }).click();
    await expect(body).toHaveValue(proposal + "\n\nNew manual wording.");
    await expect(dialog.getByRole("textbox", { name: "To", exact: true })).toHaveValue(bob);
    await expect(dialog.getByPlaceholder("Subject")).toHaveValue("Private subject XY-923");
    let savedId: string;
    try {
      savedId = await pendingClose.id;
      await dialog.getByRole("button", { name: "Save & close" }).click();
      await expect(page.locator(".ml-composer")).toHaveAttribute("aria-busy", "true");
    } finally { await pendingClose.release(); }
    await expect(page.locator(".ml-composer")).toHaveCount(0);
    expect((await folder("drafts")).filter(row => row.subject === "Private subject XY-923").map(row => row.id)).toEqual([savedId]);
    expect((await call("mail.draft.get", { mailbox: alice, draft: savedId })).draft.text).toBe(finalBody);

    await test.step("a refused save keeps the wording and the previous provider draft", async () => {
      await compose.click();
      await expect(body).toHaveValue(finalBody);
      await body.fill("Keep this edit after a refused save.");
      await page.route(saveRoute, route => route.fulfill({ status: 503, json: { code: "unavailable", message: "Draft store unavailable" } }));
      try {
        await dialog.getByRole("button", { name: "Save & close" }).click();
        await expect(dialog.getByText("Draft not saved: Draft store unavailable", { exact: true })).toBeVisible();
        await expect(body).toHaveValue("Keep this edit after a refused save.");
        expect((await call("mail.draft.get", { mailbox: alice, draft: savedId })).draft.text).toBe(finalBody);
      } finally { await page.unroute(saveRoute); }
      await dialog.getByRole("button", { name: "Save & close" }).click();
      await expect(page.locator(".ml-composer")).toHaveCount(0);
      const drafts = (await folder("drafts")).filter(row => row.subject === "Private subject XY-923");
      expect(drafts).toHaveLength(1);
      expect((await call("mail.draft.get", { mailbox: alice, draft: drafts[0].id })).draft.text).toBe("Keep this edit after a refused save.");
    });
    await test.step("opening another draft joins the outgoing write; discard removes its actual saved copy", async () => {
      const otherText = "A different provider draft.";
      await call("mail.draft.save", { mailbox: alice, subject: "Second provider draft", text: otherText, to: [bob] });
      await page.getByRole("navigation", { name: "Mail folders" }).getByRole("link", { name: /Drafts/ }).click();
      await compose.click();
      const outgoing = "Keep this when the other draft opens.";
      const opening = await holdSavedDraft(page, outgoing);
      let outgoingId: string;
      try {
        await body.fill(outgoing);
        outgoingId = await opening.id;
        await page.getByRole("list", { name: "Messages" }).getByRole("link", { name: /Second provider draft/ }).click();
        await expect(page.locator(".ml-composer")).toHaveAttribute("aria-busy", "true");
      } finally { await opening.release(); }
      await expect(body).toHaveValue(otherText);
      expect((await call("mail.draft.get", { mailbox: alice, draft: outgoingId })).draft.text).toBe(outgoing);

      const discarded = "Discard this saved revision.";
      const discarding = await holdSavedDraft(page, discarded);
      try {
        await body.fill(discarded);
        await discarding.id;
        await dialog.getByRole("button", { name: "Discard draft" }).click();
        await expect(page.locator(".ml-composer")).toHaveAttribute("aria-busy", "true");
      } finally { await discarding.release(); }
      await expect(page.locator(".ml-composer")).toHaveCount(0);
      expect((await folder("drafts")).map(row => row.id)).toEqual([outgoingId]);
    });
    expect(await folder("sent")).toEqual(before);
  } finally {
    try { await model?.close(); } finally { try { await mail?.stop(); } finally { await site.stop(); } }
  }
});
