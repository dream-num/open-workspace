import { expect, test } from "@playwright/test";
import { api, call, closeAccounts, prepareAccounts, visit } from "../../support/accounts";
import { startModelStub } from "../../support/model-stub.mjs";

for (const [width, height] of [[1440, 900], [390, 844]]) {
  test("A3: normal message translation stays private at " + width + "×" + height, async ({ browser }) => {
    test.setTimeout(180_000);
    const stub = await startModelStub();
    const accounts = await prepareAccounts(browser, "Ada Lovelace", "Grace Hopper", "Katherine Johnson");
    const [hedy, ada, grace, outsider] = accounts;
    try {
      const provider = await call<{id: string}>(hedy, "models.connection.create", {
        preset: "openai-compatible", address: "http://127.0.0.1:" + stub.port + "/v1", name: "A3 qualification " + width, key: "stub-key-for-tests",
      });
      expect((await call<{ok: boolean}>(hedy, "models.connection.test", { id: provider.id })).ok).toBe(true);
      await call(hedy, "models.default.set", { kind: "translation", model: { connection: provider.id, model: "gpt-4.1" } });
      const session = await (await grace.request.get(api("session"))).json();
      const room = await call<{id: string}>(ada, "chat.conversation.create", { kind: "space", name: "A3 private " + width, people: [session.principal.user.id] });
      const original = "Les cellules sont prêtes.";
      const posted = await call<{id: string}>(ada, "chat.message.send", { conversation: room.id, text: original });
      const input = { conversation: room.id, message: posted.id, to: "en-US" };
      const url = api("capabilities/translation.message.translate");
      const denied = await outsider.request.post(url, { data: input });
      expect([403, 404]).toContain(denied.status());
      await grace.setViewportSize({ width, height });
      await visit(grace, "#/chat/c/" + room.id);
      await visit(ada, "#/chat/c/" + room.id);
      const article = (page: typeof grace, text: string) => page.getByRole("article", { name: /^Message from / }).filter({ hasText: text });
      const source = article(grace, original);
      const count = async () => (await (await grace.request.get("http://127.0.0.1:" + stub.port + "/stub/requests")).json() as { model?: string }[]).filter(x => x.model === "gpt-4.1").length;
      await expect(source).toBeVisible();
      expect(await count()).toBe(0);
      await source.focus();
      const response = grace.waitForResponse(r => r.url() === url && r.request().method() === "POST");
      await source.getByRole("button", { name: "Translate message" }).click();
      expect(await (await response).json()).toEqual({ conversation: room.id, message: posted.id, to: "en-US", text: "en-US: " + original });
      await expect(source.getByRole("status")).toHaveText("en-US: " + original);
      await expect(article(ada, original)).toBeVisible();
      await expect(article(ada, original).getByRole("status")).toHaveCount(0);
      expect((await call<{text: string}>(ada, "chat.message.get", {conversation: room.id, message: posted.id})).text).toBe(original);
      expect(await count()).toBe(1);
      expect(await grace.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const geometry = (element: Element) => {
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return { width: rect.width, height: rect.height, radius: style.borderRadius, padding: style.padding, font: style.font, lineHeight: style.lineHeight, background: style.backgroundColor };
      };
      console.log("A3 translation UI", JSON.stringify({ width, height,
        toolbar: await source.getByRole("toolbar", { name: "Message actions" }).evaluate(geometry),
        result: await source.getByRole("status").evaluate(geometry),
      }));
      await grace.screenshot({ path: "test-results/a3-chat-" + width + ".png" });
      const edited = "Le nouveau message.";
      await call(ada, "chat.message.edit", { conversation: room.id, message: posted.id, text: edited });
      await expect(article(grace, edited)).toBeVisible();
      await expect(article(grace, edited).getByRole("status")).toHaveCount(0);
      await call(ada, "chat.member.remove", { conversation: room.id, user: session.principal.user.id });
      await expect(grace.getByRole("heading", { name: "You can't open this conversation" })).toBeVisible();
      expect([403, 404]).toContain((await grace.request.post(url, { data: input })).status());
      expect(await count()).toBe(1);
    } finally {
      await closeAccounts(accounts);
      await stub.close();
    }
  });
}
