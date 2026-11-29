import { writeFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { firstDayInbox } from "./support/first-day-inbox";
import { freshServer, makeAdministrator, WITH_AI } from "./support/first-run";
import { startModelStub, STUB_KEY } from "./support/model-stub.mjs";

test("a writer reviews, dismisses and applies corrections to the current draft without sending", async ({ page }, info) => {
  test.setTimeout(150_000);
  const native = process.env.WORKSPACE_TEST_PROOFREAD_NATIVE === "1";
  if (native) {
    expect(process.env.WORKSPACE_TEST_STALWART).toBe("1");
    expect(Number(process.env.WORKSPACE_TEST_PROOFREAD_PORT)).toBeGreaterThan(0);
    expect(Number(process.env.WORKSPACE_TEST_PROOFREAD_PORT)).toBeLessThanOrEqual(65535);
    expect(process.env.WORKSPACE_LLM_SECRET?.length).toBeGreaterThanOrEqual(32);
  }
  const site = await freshServer(WITH_AI, "embedded");
  let mail: Awaited<ReturnType<typeof firstDayInbox>> | undefined;
  let stub: Awaited<ReturnType<typeof startModelStub>> | undefined;
  const original = "We recieved the files for Cedar Dock on Friday.";
  const manual = "I changed the cargo to copper.";
  const corrected = "We received the files for Cedar Dock on Friday.";
  const alice = "alice@openworkspace.test", bob = "bob@openworkspace.test";
  const subject = "Review docket YX-154";
  const id = "mail.draft.proofread";
  const post = (capability: string, data: object = {}) => page.request.post(site.origin + "/workspace-api/capabilities/" + capability, { data });
  async function call(capability: string, data: object = {}) {
    const response = await post(capability, data);
    expect(response.status(), capability).toBe(200);
    return response.json();
  }
  try {
    await page.goto(site.link);
    await makeAdministrator(page);
    await expect(page.getByRole("heading", { name: "A model that works" })).toBeVisible();
    mail = await firstDayInbox();
    for (const [key, value] of [["mail.stalwart.mode", "test"], ["mail.stalwart.url", mail.url], ["mail.stalwart.secret", mail.secret]]) {
      await call("admin.setting.change", { key, value, expectedVersion: 0 });
    }
    const session = await (await page.request.get(site.origin + "/workspace-api/session")).json();
    await call("mail.admin.binding.set", { user: session.principal.user.id, address: alice, bound: true });
    const shared = "support@openworkspace.test";
    await call("mail.shared.create", { address: shared, name: "Support" });
    await call("mail.shared.member.set", { mailbox: shared, user: session.principal.user.id, read: true, sendAs: false, manage: false });
    if (!native) stub = await startModelStub();
    const model = native ? "qwen2.5-0.5b-instruct" : "gpt-4.1";
    const connection = await call("models.connection.create", { preset: native ? "self-hosted" : "openai-compatible",
      name: "Draft review model", address: stub?.url ?? "http://127.0.0.1:" + process.env.WORKSPACE_TEST_PROOFREAD_PORT + "/v1",
      key: stub ? STUB_KEY : process.env.WORKSPACE_LLM_SECRET, private: true });
    await call("models.connection.test", { id: connection.id });
    await call("models.default.set", { kind: "chat", model: { connection: connection.id, model } });
    await call("models.feature.enable", { feature: "mail.writing", expectedVersion: 0 });
    async function prepare(proposed = corrected) {
      if (!stub) return;
      const response = await page.request.post("http://127.0.0.1:" + stub.port + "/stub/script", {
        data: { model, responses: [{ text: JSON.stringify({ text: proposed }) }] },
      });
      expect(response.ok()).toBe(true);
    }

    const sent = () => call("mail.message.search", { mailbox: alice, folder: "sent" });
    const before = await sent();
    await page.goto(site.origin + "/#/mail/" + encodeURIComponent(shared) + "/inbox");
    await expect(page.getByRole("button", { name: "Mailbox: " + shared })).toBeVisible();
    await page.goto(site.origin + "/#/mail/" + encodeURIComponent(alice) + "/inbox");
    await page.getByRole("button", { name: "Compose", exact: true }).click();
    const composer = page.getByRole("dialog");
    const body = composer.getByRole("textbox", { name: "Message", exact: true });
    await composer.getByRole("textbox", { name: "To", exact: true }).fill(bob);
    await composer.getByPlaceholder("Subject").fill(subject);
    const help = composer.getByRole("button", { name: "Help me write", exact: true });
    await body.fill("\u{1f4e7}".repeat(4000));
    await help.click();
    await expect(composer.getByRole("button", { name: "Proofread this draft" })).toBeEnabled();
    await body.fill("a".repeat(4001));
    await help.click();
    await expect(composer.getByRole("button", { name: "Proofread this draft" })).toBeDisabled();
    await expect(composer.getByText(/complete draft of up to/)).toBeVisible();
    await body.fill(original);
    const review = composer.getByRole("region", { name: "Proofread this draft" });
    const apply = review.getByRole("button", { name: "Apply corrections" });
    async function ask() {
      await prepare();
      await help.click();
      await composer.getByRole("button", { name: "Proofread this draft" }).click();
    }

    // Hold a completed, genuine response and edit the original before the browser sees it.
    const pending = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const route = "**/workspace-api/capabilities/" + id;
    await page.route(route, async handler => {
      try {
        expect(handler.request().postDataJSON()).toEqual({ mailbox: alice, body: original });
        const answer = await handler.fetch();
        expect(answer.status(), "Proofreading response").toBe(200);
        pending.resolve();
        await release.promise;
        await handler.fulfill({ response: answer });
      } catch (error) { pending.reject(error); throw error; }
    });
    try {
      await ask();
      await pending.promise;
      await body.fill(manual);
      await expect(review).toHaveCount(0);
    } finally { release.resolve(); await page.unrouteAll({ behavior: "wait" }); }
    await expect(body).toHaveValue(manual);
    await expect(apply).toHaveCount(0);
    await body.fill(original);

    await ask();
    await expect(apply).toBeVisible({ timeout: 45_000 });
    await page.goBack();
    await expect(page.getByRole("button", { name: "Mailbox: " + shared })).toBeVisible();
    await expect(composer).toHaveCount(0);
    await page.goForward();
    await expect(body).toHaveValue(original);
    await expect(apply).toHaveCount(0);
    await ask();
    await expect(apply).toBeVisible({ timeout: 45_000 });
    await expect(body).toHaveValue(original);
    await review.getByRole("button", { name: "Close", exact: true }).click();
    await expect(body).toHaveValue(original);
    await ask();
    await expect(apply).toBeVisible({ timeout: 45_000 });
    const words = await review.locator(".ml-writing-proposal").allTextContents();
    expect(words).toHaveLength(2);
    expect(words[0]).toBe(original);
    expect(words[1]).toMatch(/\breceived\b/i);
    expect(words[1]).toContain("Cedar Dock");
    expect(words[1]).toContain("Friday");
    expect(words[1]).not.toMatch(/recieved|YX-154|Subject:|Dear Alice/i);
    // Select a subset across repeated words, punctuation and paragraph boundaries. Nothing is sent or saved by the review itself.
    if (stub) {
      await review.getByRole("button", { name: "Close", exact: true }).click();
      const several = "We recieved the files.\nWe recieved a late reply.";
      await body.fill(several);
      await prepare("We received the files!\nWe received a late reply.");
      await help.click();
      await composer.getByRole("button", { name: "Proofread this draft" }).click();
      const replacements = review.getByRole("button", { name: "Replace “recieved” with “received”" });
      await expect(replacements).toHaveCount(2);
      await replacements.last().focus();
      await page.keyboard.press("Space");
      await expect(replacements.last()).toHaveAttribute("aria-pressed", "false");
      await expect(body).toHaveValue(several);
      await expect(review.locator(".ml-writing-proposal").last()).toHaveText("We received the files!\nWe recieved a late reply.");
      await apply.click();
      await expect(body).toHaveValue("We received the files!\nWe recieved a late reply.");
      await expect(composer.getByRole("textbox", { name: "To", exact: true })).toHaveValue(bob);
      await body.fill(original);
      await ask();
      await expect(apply).toBeVisible();
    }
    const screenshot = info.outputPath("draft-proofreading.png");
    await composer.screenshot({ path: screenshot });
    await info.attach("draft-proofreading", { path: screenshot, contentType: "image/png" });
    const bounds = await review.boundingBox();
    expect(bounds?.width).toBeGreaterThan(350);
    const receipt = info.outputPath("proofreading.json");
    await writeFile(receipt, JSON.stringify({ viewport: page.viewportSize(), panel: bounds, corrected: words[1] }), { mode: 0o600 });
    await info.attach("proofreading-measures", { path: receipt, contentType: "application/json" });
    await apply.click();
    await expect(body).toHaveValue(words[1]);
    await expect(composer.getByPlaceholder("Subject")).toHaveValue(subject);
    await expect(composer.getByRole("textbox", { name: "To", exact: true })).toHaveValue(bob);
    await composer.getByRole("button", { name: "Save & close" }).click();
    await expect(composer).toHaveCount(0);
    const { messages } = await call("mail.message.search", { mailbox: alice, folder: "drafts" });
    expect(messages).toHaveLength(1);
    const { draft } = await call("mail.draft.get", { mailbox: alice, draft: messages[0].id });
    expect(draft).toMatchObject({ text: words[1], subject });
    expect(await sent()).toEqual(before);
  } finally {
    try { await stub?.close(); } finally { try { await mail?.stop(); } finally { await site.stop(); } }
  }
});
