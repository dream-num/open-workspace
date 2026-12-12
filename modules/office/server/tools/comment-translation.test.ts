import assert from "node:assert/strict";
import { test } from "node:test";
import { contextFor, createRegistry } from "@open-workspace/server-core/capabilities";
import type { TextTranslator } from "@open-workspace/server-core/translation";
import { commentTranslation } from "./comment-translation.ts";

const reader = contextFor({ user: { id: "ada", name: "Ada" }, kind: "person", scopes: ["read"],
  workspace: { id: "sales", name: "Sales", role: "member" } }, "http");
const action = "office.comment.translate";
const target = { id: "doc", threadId: "thread", commentId: "reply", to: "fr-FR" };

function setup(change?: "edited" | "revoked" | "missing" | "disabled") {
  const registry = createRegistry({ authorize: (_context, _definition, resources) => {
    assert.deepEqual(resources, [{ resource: { workspace: "sales", type: "drive.file", id: "doc" }, action: "read" }]);
  } });
  let source = "Hello";
  let visible = true;
  const sent: string[] = [];
  const translator: TextTranslator = {
    async available() { return change === "disabled" ? { state: "not_configured", reason: "No model selected" } : { state: "ready" }; },
    async translate({ text, to, authorize }, context) {
      assert.equal(to, "fr-FR");
      assert.equal(context.actor.id, reader.actor.id);
      if (change === "edited") source = "Goodbye";
      assert.ok(authorize);
      await authorize();
      sent.push(text);
      if (change === "revoked") visible = false;
      return { text: "Bonjour" };
    },
  };
  registry.register([commentTranslation({
    async threads(context, file, thread) {
      assert.equal(context.actor.id, reader.actor.id);
      if (!visible || file !== target.id || thread !== target.threadId) return [];
      const comment = (commentId: string, message: string) => ({
        commentId, author: { id: "bob", name: "Bob" }, content: message, createdAt: 1, body: { dataStream: message + "\r\n" },
      });
      return [{ threadId: thread, resolved: false, place: {}, comments: [comment("root", "Other"), comment("reply", source), comment("attachment", "")] }];
    },
  }, () => change === "missing" ? undefined : translator)]);
  return { registry, sent };
}

test("comment translation sends only the selected reply, under the reader's file access", async () => {
  const { registry, sent } = setup();
  const result = await registry.execute(action, target, reader);
  assert.equal((result as { text: string }).text, "Bonjour");
  assert.deepEqual(sent, ["Hello"]);
  await assert.rejects(registry.execute(action, { ...target, text: "Injected" }, reader), { code: "invalid_input" });
  await assert.rejects(registry.execute(action, { ...target, to: "unknown" }, reader), { code: "invalid_input" });
  await assert.rejects(registry.execute(action, { ...target, commentId: "attachment" }, reader), { code: "invalid_input" });
  await assert.rejects(registry.execute(action, { ...target, commentId: "deleted" }, reader), { code: "not_found" });
  await assert.rejects(registry.execute(action, { ...target, threadId: "other" }, reader), { code: "not_found" });
  assert.deepEqual(sent, ["Hello"]);
});

test("a queued edit prevents disclosure and losing access during translation suppresses the answer", async () => {
  const edited = setup("edited");
  await assert.rejects(edited.registry.execute(action, target, reader), { code: "conflict" });
  assert.deepEqual(edited.sent, []);
  const revoked = setup("revoked");
  await assert.rejects(revoked.registry.execute(action, target, reader), { code: "not_found" });
  assert.deepEqual(revoked.sent, ["Hello"]);
});

test("comment translation requires the organization's translator", async () => {
  for (const state of ["missing", "disabled"] as const) {
    const { registry, sent } = setup(state);
    assert.equal((await registry.catalog(reader))[0].availability.state, "not_configured");
    await assert.rejects(registry.execute(action, target, reader), { code: "not_configured" });
    assert.deepEqual(sent, []);
  }
});
