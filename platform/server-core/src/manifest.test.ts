import assert from "node:assert/strict";
import { test } from "node:test";
import type { EventDefinition } from "@open-workspace/core/event";
import { manifestProblems } from "./manifest.ts";
import { PLATFORM_API, token, type ModuleManifest } from "./module.ts";

const event = (type: string, extra: Partial<EventDefinition> = {}): EventDefinition =>
  ({ type, version: 1, description: "A file was added.", data: { type: "object" }, ...extra });
const module = (manifest: Partial<ModuleManifest> & { id: string }) => ({ manifest: { version: "0.1.0", platform: PLATFORM_API, ...manifest } });

test("a personal attention declaration names its source and only fields its product provides", () => {
  const declared = event("review.item.assigned", { resource: "review.item", data: { type: "object", properties: { reviewer: { type: "string" } } },
    attention: { people: ["reviewer"], read: { capability: "review.item.get", argument: "item" } } });
  assert.deepEqual(manifestProblems([module({ id: "review", events: [declared] })]), []);
  assert.match(manifestProblems([module({ id: "review", events: [{ ...declared, attention: { people: ["reviewer"], read: { capability: "review.item.get", argument: "item", people: [] } } }] })])[0], /attention/);
  assert.match(manifestProblems([module({ id: "review", events: [{ ...declared, attention: { people: ["absent"], read: { capability: "files.file.get", argument: "id" } } }] })])[0], /attention/);
});

test("an actor-private event declares the protected subject that Flow must read", () => {
  const personal = event("review.item.created", { audience: "actor", resource: "review.item" });
  assert.match(manifestProblems([module({ id: "review", events: [personal] })])[0], /private event/);
  assert.deepEqual(manifestProblems([module({ id: "review", events: [{ ...personal, flowSubjectRead: true }] })]), []);
});

test("a module's settings and events carry its name, and each event is declared once (EVT-05, EXT-03)", () => {
  assert.deepEqual(manifestProblems([
    module({ id: "drive", events: [event("drive.file.created"), event("drive.folder.created", { resource: "drive.folder" })] }),
    module({ id: "chat", events: [event("chat.message.posted")] }),
  ]), []);
  assert.deepEqual(manifestProblems([
    module({
      id: "drive",
      configuration: [{ key: "files.limit", version: 1, type: "integer", label: "Limit", description: "A limit.", scopes: [], effect: "live" }],
      events: [event("drive.file.created"), event("drive.file.created"), event("chat.file.created"), event("drive.File"), event("drive.file.moved", { version: 0, description: " ", data: { type: "array" } as never })],
    }),
    module({ id: "copy", events: [event("drive.file.created")] }),
    module({ id: "Bad" }),
    module({ id: "later", state: "planned", provides: [token("later.thing", "a thing")] }),
  ]), [
    "drive declares the setting files.limit, which does not start with its id.",
    "drive declares the event drive.file.created twice.",
    "drive declares the event chat.file.created, which does not start with its id.",
    "drive declares the event drive.File, which is not <module>.<noun>.<verb> in lower case.",
    "drive: the event drive.file.moved needs a version, a whole number from 1.",
    "drive: the data of the event drive.file.moved is described as an object.",
    "drive: the event drive.file.moved says what happened in its description.",
    "copy declares the event drive.file.created, which does not start with its id.",
    "Bad: a module's id is lower-case letters and digits.",
    "later is planned and provides services, which nothing would start.",
  ]);
});

test("a module's uses of models carry its name, a known kind and known needs, each declared once (ADM-02)", () => {
  const use = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "chat", label: "Summary", description: "Summarizes a meeting.", ...extra }) as never;
  const feature = (id: string, uses: string[], extra: Record<string, unknown> = {}) => ({ id, name: "Notes", description: "Writes notes.", uses, runs: "asked", ...extra }) as never;
  assert.deepEqual(manifestProblems([
    module({ id: "minutes", models: [use("minutes.summary", { needs: ["structured-output"], priority: "batch", sends: ["recordings"] }), use("minutes.titleLine", { kind: "fast", sends: ["recordings", "typed"], personal: true })],
      aiFeatures: [feature("minutes.notes", ["minutes.summary", "minutes.titleLine"], { runs: "itself" })] }),
    module({ id: "knowledge", models: [use("knowledge.embedding", { kind: "embedding", sends: ["files"] })], aiFeatures: [feature("knowledge.index", ["knowledge.embedding"], { runs: "itself" })] }),
    module({ id: "meet", models: [use("meet.answer", { kind: "speech", needs: ["live-voice"], sends: ["recordings"] }), use("meet.interpret", { kind: "speech", needs: ["live-interpretation"], sends: ["recordings"] })],
      aiFeatures: [feature("meet.answer", ["meet.answer"]), feature("meet.interpret", ["meet.interpret"])] }),
    module({ id: "translation", models: [use("translation.document", { kind: "translation", priority: "batch", sends: ["documents"] })], aiFeatures: [feature("translation.documents", ["translation.document"], { proposed: true })] }),
  ]), []);
  assert.deepEqual(manifestProblems([
    module({
      id: "minutes",
      models: [use("minutes.summary"), use("minutes.summary"), use("chat.summary"), use("minutes"), use("minutes.film", { kind: "video" }),
        use("minutes.read", { needs: ["telepathy"] }), use("minutes.blank", { label: " " }), use("minutes.embedding", { kind: "embedding", privateConnectionSetting: "other.private" }),
        use("minutes.leak", { sends: ["documents", "secrets"] })],
    }),
  ]), [
    "minutes declares the use minutes.summary twice.",
    "minutes declares the use of a model chat.summary, which does not start with its id.",
    "minutes declares the use of a model minutes, which is not <module>.<name>.",
    "minutes: the use minutes.film is of the kind video, which is not one of chat, fast, vision, embedding, speech, transcription, translation, image.",
    "minutes: the use minutes.read needs telepathy, which is not one of tools, structured-output, images-in, live-voice, live-interpretation.",
    "minutes: the use minutes.blank says what it is for in its label and its description.",
    "minutes: the private connection setting of minutes.embedding must be its own organization boolean for an embedding or chat use.",
    "minutes: the use minutes.leak sends secrets, which is not one of messages, documents, recordings, typed, files.",
    "minutes: the use minutes.summary belongs to none of its AI features.",
    "minutes: the use minutes.film belongs to none of its AI features.",
    "minutes: the use minutes.read belongs to none of its AI features.",
    "minutes: the use minutes.blank belongs to none of its AI features.",
    "minutes: the use minutes.embedding belongs to none of its AI features.",
    "minutes: the use minutes.leak belongs to none of its AI features.",
  ]);
});

test("a module groups each of its uses into exactly one AI feature, whose uses say what they send and which says when it runs (decision 0054) and in which inside agent's line it is metered (AGP-073)", () => {
  const use = (id: string, extra: Record<string, unknown> = {}) => ({ id, kind: "chat", label: "Summary", description: "Summarizes a meeting.", sends: ["documents"], ...extra }) as never;
  const feature = (id: string, uses: string[], extra: Record<string, unknown> = {}) => ({ id, name: "Notes", description: "Writes notes.", uses, runs: "asked", ...extra }) as never;
  assert.deepEqual(manifestProblems([module({
    id: "minutes", models: [use("minutes.summary"), use("minutes.title"), use("minutes.loose"), use("minutes.silent", { sends: undefined })],
    aiFeatures: [
      feature("minutes.notes", ["minutes.summary", "minutes.title"]), feature("minutes.notes", ["minutes.title"]), feature("chat.notes", ["minutes.ghost"]),
      feature("minutes.auto", [], { runs: "sometimes", proposed: true, name: " " }), feature("minutes.background", ["minutes.loose"], { runs: "itself", proposed: true, meter: "everyone" }),
      feature("minutes.quiet", ["minutes.silent"], { meter: "conversation" }),
    ],
  })]), [
    "minutes declares the AI feature minutes.notes twice.",
    "minutes: the use minutes.title belongs to both minutes.notes and minutes.notes.",
    "minutes declares the AI feature chat.notes, which does not start with its id.",
    "minutes: the AI feature chat.notes names the use minutes.ghost, which the module does not declare.",
    "minutes: the AI feature minutes.auto says what it does in its name and its description.",
    "minutes: the AI feature minutes.auto names the uses it is made of.",
    "minutes: the AI feature minutes.auto runs sometimes, which is not one of asked, itself.",
    "minutes: the AI feature minutes.background runs by itself, so the quick set-up never proposes it ticked.",
    "minutes: the AI feature minutes.background is metered as everyone, which is not one of conversation, onItsOwn, meetingHost, spaceAgent.",
    "minutes: the use minutes.silent of the AI feature minutes.quiet says what it sends.",
  ]);
});

test("what a module declares for the knowledge graph is checked against the ontology and its own events (KNO-011)", () => {
  const posted = event("chat.message.posted", { data: { type: "object", properties: { message: { type: "string" }, conversation: { type: "string" } } } });
  const message = { type: "Message", resource: "chat.message", id: "message" };
  const fact = { event: "chat.message.posted", source: { resource: "chat.message", id: "message" } };
  assert.deepEqual(manifestProblems([module({ id: "chat", events: [posted], knowledge: {
    types: [{ id: "chat.Space", description: "A conversation with a name that people join.", kindOf: "Conversation" }],
    facts: [{ ...fact, relations: [{ type: "authorOf", from: { actor: true }, to: message }, { type: "partOf", from: message, to: { type: "chat.Space", resource: "chat.conversation", id: "conversation" } }] }],
  } })]), []);
  assert.deepEqual(manifestProblems([module({ id: "chat", events: [posted], knowledge: {
    types: [{ id: "Space", description: "A conversation with a name." }],
    facts: [{ ...fact, relations: [{ type: "authorOf", from: { type: "Person", principal: "sender" }, to: message }] }, { ...fact, event: "chat.message.edited", relations: [] }],
  } })]), [
    "chat: the type Space is not chat.<Name>, a name of its own in Pascal case.",
    "chat: fact 1 (chat.message.posted) reads a principal's id from sender, which is not a field of the event's data.",
    "chat: fact 2 (chat.message.edited) is fed by an event the module does not declare.",
  ]);
});

test("a module's set-up steps carry its name, say what they decide, name their capabilities and wait only for declared steps (FR1, SET-002)", () => {
  const step = (id: string, extra: object = {}) => ({ id, order: 20, title: "A model", description: "Connect a model.", capabilities: ["models.setup.connect"], ...extra });
  assert.deepEqual(manifestProblems([
    module({ id: "identity", setup: [step("identity.administrator", { required: true })] }),
    module({ id: "models", setup: [step("models.connection", { after: ["identity.administrator"] }), step("models.speech", { useKinds: ["transcription"] })] }),
  ]), []);
  assert.deepEqual(manifestProblems([
    module({ id: "models", setup: [
      step("models.connection"), step("models.connection"), step("drive.files"), step("models.Bad.step"),
      step("models.speech", { useKinds: ["hearing"], title: " ", capabilities: [] }),
      step("models.features", { after: ["copilot.agent"] }), step("models.main", { required: true, after: ["models.connection"] }),
    ] }),
  ]), [
    "models declares the set-up step models.connection twice.",
    "models declares the set-up step drive.files, which does not start with its id.",
    "models declares the set-up step models.Bad.step, which is not <module>.<name>.",
    "models: the set-up step models.speech says what it decides in its title and its description.",
    "models: the set-up step models.speech names the capabilities that do it.",
    "models: the set-up step models.speech is shown for uses of the kind hearing, which is not one of chat, fast, vision, embedding, speech, transcription, translation, image.",
    "models: the set-up step models.main is required, so it waits for no other step.",
    "models: the set-up step models.features waits for copilot.agent, which no module declares.",
  ]);
});
