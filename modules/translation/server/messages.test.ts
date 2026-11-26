import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import type { TranslatedMention } from "@open-workspace/core/translation";
import { memoryConfiguration } from "@open-workspace/server-core/config/memory";
import type { Events } from "@open-workspace/server-core/events";
import type { ModelService, TranslateInput } from "@open-workspace/server-core/models";
import { automaticSettings, automaticTranslations } from "./automatic.ts";
import { detectLanguage } from "./detect.ts";
import { messageTranslator, type Languages } from "./messages.ts";
import { placeMentions, protectedPieces } from "./protect.ts";
import { memoryTranslations } from "./repository.ts";

/*
 * Automatic translation on the server (A5; CHAT-016, CAT-44, CAT-45): which messages are translated for whom, what is
 * kept and served to a second reader, what is never sent, and the setting at its three levels. Chat and the models are
 * stand-ins: what each reader may read is a table here, and the translator prefixes the target language.
 */

const as = (id: string, workspace = "default"): ExecutionContext => ({
  workspace, actor: { id, name: id, kind: "person" }, role: "member", scopes: ["read", "write"], channel: "http", requestId: id,
});

interface Message { id: string; text: string; sender: string; mentions?: TranslatedMention[]; removed?: boolean }
function chat(messages: Message[], readers: Record<string, string[]>, encrypted = false) {
  const byId = new Map(messages.map((message) => [message.id, message]));
  return {
    byId,
    registry: {
      async execute(id: string, input: unknown, context: ExecutionContext) {
        const { conversation, message } = input as { conversation: string; message?: string };
        if (!readers[conversation]?.includes(context.actor.id)) throw new WorkspaceError("not_found", "This conversation is unavailable.");
        if (id === "chat.conversation.get") return { id: conversation, ...(encrypted ? { encrypted: true } : {}) };
        const found = byId.get(message!);
        if (!found) throw new WorkspaceError("not_found", "The message is unavailable.");
        return { conversation, id: found.id, text: found.text, mentions: found.mentions ?? [], everyone: false, sender: { id: found.sender }, ...(found.removed ? { removed: { at: 1 } } : {}) };
      },
    },
  };
}
function translatorStub() {
  const calls: TranslateInput[] = [];
  const models = {
    async translate(input: TranslateInput) {
      calls.push(input);
      await input.authorize?.();
      return input.texts.map((text) => `${input.to}: ${text}`);
    },
    available: async () => ({ state: "ready" as const }),
  } as unknown as ModelService;
  return { calls, models };
}
const english: Languages = { to: "en", key: "" };

test("a message in another language is translated for its reader, one in theirs and their own are not, and a second reader reuses it (CAT-44, CAT-45)", async () => {
  const room = chat([
    { id: "m1", text: "Les cellules sont prêtes pour la démonstration.", sender: "ada" },
    { id: "m2", text: "The cells are ready for the demo.", sender: "ada" },
    { id: "m3", text: "Nous avons fini le travail.", sender: "grace" },
    { id: "m4", text: "https://example.com/plan", sender: "ada" },
  ], { room: ["ada", "grace", "hedy"], other: ["katherine"] });
  const { calls, models } = translatorStub();
  const repository = memoryTranslations();
  const translator = messageTranslator({ registry: room.registry, models, repository });
  const ids = ["m1", "m2", "m3", "m4"];
  const grace = await translator.many({ conversation: "room", messages: ids }, english, as("grace"));
  assert.deepEqual(grace.messages, [
    { message: "m1", state: "translated", from: "fr", text: "en: Les cellules sont prêtes pour la démonstration.", mentions: [] },
    { message: "m2", state: "original", from: "en", why: "same_language" },
    { message: "m3", state: "original", from: "fr", why: "own" },
    { message: "m4", state: "original", why: "no_text" },
  ]);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].texts, ["Les cellules sont prêtes pour la démonstration."]);
  // Hedy reads the same message in the same language: what was kept is served after her own check, with no call.
  const hedy = await translator.many({ conversation: "room", messages: ["m1", "m3"] }, english, as("hedy"));
  assert.equal(hedy.messages[0].state, "translated");
  assert.equal(hedy.messages[1].state, "translated", "Grace's message is not Hedy's own");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].texts, ["Nous avons fini le travail."]);
  // Katherine reads another conversation: naming this one's messages gives her nothing, kept or not.
  await assert.rejects(translator.many({ conversation: "room", messages: ["m1"] }, english, as("katherine")), { code: "not_found" });
  // An edit is a new revision: the kept translation is not served for it.
  room.byId.get("m1")!.text = "Les tableaux sont prêts pour la démonstration.";
  const edited = await translator.many({ conversation: "room", messages: ["m1"] }, english, as("grace"));
  assert.deepEqual(edited.messages[0], { message: "m1", state: "translated", from: "fr", text: "en: Les tableaux sont prêts pour la démonstration.", mentions: [] });
  assert.equal(calls.length, 3);
  assert.equal(await repository.remove("default", "room", "m1"), 2);
  // A removed message is refused for that message alone.
  room.byId.get("m1")!.removed = true;
  const refused = await translator.many({ conversation: "room", messages: ["m1", "m2"] }, english, as("grace"));
  assert.deepEqual(refused.messages.map((entry) => entry.state), ["refused", "original"]);
});

test("mentions, links and code are kept as written and the mentions are placed in the translation", async () => {
  const text = "Bonjour @Planning Bot, voici le plan https://example.com/plan et `npm test` pour nous.";
  const ref = { kind: "connector" as const, id: "planner", resource: { workspace: "default", type: "chat.conversation", id: "room" }, anchor: { kind: "message", id: "m1" } };
  const mentions = [{ ref, start: 8, length: 13 }];
  const { terms, prose } = protectedPieces(text, mentions);
  assert.deepEqual(terms.map((term) => term.source), ["@Planning Bot", "https://example.com/plan", "`npm test`"]);
  assert.ok(terms.every((term) => term.source === term.target));
  assert.equal(detectLanguage(prose), "fr");
  assert.deepEqual(placeMentions(text, "en: " + text, mentions), [{ ref, start: 12, length: 13 }]);
  const room = chat([{ id: "m1", text, sender: "ada", mentions }], { room: ["ada", "grace"] });
  const { calls, models } = translatorStub();
  const result = await messageTranslator({ registry: room.registry, models }).one({ conversation: "room", message: "m1" }, { ...english, terms: [{ source: "plan", target: "plan" }] }, as("grace"));
  assert.deepEqual(result.mentions, [{ ref, start: 12, length: 13 }]);
  assert.equal(result.from, "fr");
  assert.deepEqual(calls[0].terms?.map((term) => term.source), ["plan", "@Planning Bot", "https://example.com/plan", "`npm test`"]);
});

test("an end-to-end encrypted conversation is never sent to a translator", async () => {
  const room = chat([{ id: "m1", text: "Les cellules sont prêtes.", sender: "ada" }], { room: ["grace"] }, true);
  const { calls, models } = translatorStub();
  const translator = messageTranslator({ registry: room.registry, models });
  await assert.rejects(translator.one({ conversation: "room", message: "m1" }, english, as("grace")), { code: "unsupported" });
  await assert.rejects(translator.many({ conversation: "room", messages: ["m1"] }, english, as("grace")), { code: "unsupported" });
  assert.deepEqual(await translator.conversation("room", as("grace")), { encrypted: true });
  assert.equal(calls.length, 0);
});

test("a reader who loses the message while the translator works is not given it, and nothing is kept", async () => {
  const room = chat([{ id: "m1", text: "Les cellules sont prêtes pour la démonstration.", sender: "ada" }], { room: ["ada", "grace"] });
  const repository = memoryTranslations();
  const models = {
    async translate(input: TranslateInput) {
      await input.authorize?.();
      room.byId.get("m1")!.removed = true;
      return input.texts.map((value) => "en: " + value);
    },
  } as unknown as ModelService;
  const translator = messageTranslator({ registry: room.registry, models, repository });
  const answer = await translator.many({ conversation: "room", messages: ["m1"] }, english, as("grace"));
  assert.deepEqual(answer.messages, [{ message: "m1", state: "refused", code: "not_found", reason: "The message is unavailable." }]);
  room.byId.get("m1")!.removed = false;
  await assert.rejects(translator.one({ conversation: "room", message: "m1" }, english, as("grace")), { code: "not_found" });
  assert.deepEqual(await repository.find("default", "room", ["m1"], "en", ""), []);
});

test("languages are told by script, and by common words and letters for Latin text; short or mixed text is left untold", () => {
  assert.equal(detectLanguage("こんにちは、元気ですか"), "ja");
  assert.equal(detectLanguage("我们明天开会"), "zh");
  assert.equal(detectLanguage("안녕하세요"), "ko");
  assert.equal(detectLanguage("Привет, как дела?"), "ru");
  assert.equal(detectLanguage("Дякую, і до зустрічі"), "uk");
  assert.equal(detectLanguage("Der Bericht ist fertig und wir sind bereit."), "de");
  assert.equal(detectLanguage("El informe está listo para la reunión."), "es");
  assert.equal(detectLanguage("The report is ready for the meeting."), "en");
  assert.equal(detectLanguage("OK"), undefined);
  assert.equal(detectLanguage("12:30"), undefined);
});

test("automatic translation is off until a level turns it on, a person decides for themselves, and locks hold with their reason (CAT-45)", async () => {
  const published: unknown[] = [];
  const events = { publish: async (_context: unknown, type: string, data: unknown) => { published.push({ type, data }); } } as unknown as Events;
  const configuration = await memoryConfiguration(automaticSettings);
  const automatic = automaticTranslations(configuration, events);
  const grace = as("grace");
  assert.deepEqual(await automatic.state(grace), { value: false, level: "default", version: 0 });
  // The organization turns it on as its members' default; Grace turns it off for herself.
  await configuration.change("translation.automatic", "organization", { organization: "default" }, { value: true, expectedVersion: 0, actor: "ada" });
  assert.deepEqual(await automatic.state(grace), { value: true, level: "organization", version: 0 });
  assert.deepEqual(await automatic.set(grace, false, 0), { value: false, level: "person", own: false, version: 1 });
  assert.deepEqual(published, [{ type: "translation.automatic.changed", data: { value: false, version: 1 } }]);
  await assert.rejects(automatic.set(grace, true, 0), { code: "conflict" });
  // The organization locks it off: Grace's own value no longer counts, and her change is refused with the reason.
  await configuration.change("translation.automatic", "organization", { organization: "default" }, { value: false, lock: "Not for client work", expectedVersion: 1, actor: "ada" });
  assert.deepEqual(await automatic.state(grace), { value: false, level: "organization", locked: { level: "organization", reason: "Not for client work" }, own: false, version: 1 });
  await assert.rejects(automatic.set(grace, true, 1), { code: "forbidden", message: "Automatic translation is locked by the organization: Not for client work" });
  // The deployment locks it: the organization's change is refused with the deployment's reason.
  const locked = await memoryConfiguration(automaticSettings, { WORKSPACE_TRANSLATION_AUTOMATIC_LOCK: "Translation is not offered here" });
  const deployment = automaticTranslations(locked, events);
  assert.deepEqual(await deployment.state(grace), { value: false, level: "deployment", locked: { level: "deployment", reason: "Translation is not offered here" }, version: 0 });
  await assert.rejects(locked.change("translation.automatic", "organization", { organization: "default" }, { value: true, expectedVersion: 0, actor: "ada" }),
    { code: "forbidden", message: "translation.automatic is locked by the deployment: Translation is not offered here" });
  await assert.rejects(deployment.set(grace, true, 0), { code: "forbidden" });
  // The deployment's own value is the organizations' default.
  const onByDefault = automaticTranslations(await memoryConfiguration(automaticSettings, { WORKSPACE_TRANSLATION_AUTOMATIC: "true" }), events);
  assert.deepEqual(await onByDefault.state(grace), { value: true, level: "deployment", version: 0 });
});
