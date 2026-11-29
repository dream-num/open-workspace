import { expect, test } from "@playwright/test";
import { firstDayInbox } from "./support/first-day-inbox";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { STUB_KEY, startModelStub } from "./support/model-stub.mjs";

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
    await page.goto(inbox);
    const compose = page.getByRole("button", { name: "Compose", exact: true });
    await compose.click();
    const help = page.getByRole("button", { name: "Help me write", exact: true });
    await expect(help).toBeDisabled();
    await expect(help).toHaveAttribute("title", /.+/);
    await page.getByRole("button", { name: "Discard draft" }).click();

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
    await writing.getByRole("button", { name: "Insert into draft" }).click();
    await expect(body).toHaveValue(proposal + "\n\nNew manual wording.");
    await expect(dialog.getByRole("textbox", { name: "To", exact: true })).toHaveValue(bob);
    await expect(dialog.getByPlaceholder("Subject")).toHaveValue("Private subject XY-923");
    await dialog.getByRole("button", { name: "Save & close" }).click();
    await expect.poll(async () => (await folder("drafts")).filter(row => row.subject === "Private subject XY-923").length).toBe(1);
    const saved = (await folder("drafts")).find(row => row.subject === "Private subject XY-923")!;
    expect((await call("mail.draft.get", { mailbox: alice, draft: saved.id })).draft.text).toBe(proposal + "\n\nNew manual wording.");
    expect(await folder("sent")).toEqual(before);
  } finally {
    try { await model?.close(); } finally { try { await mail?.stop(); } finally { await site.stop(); } }
  }
});
