import { createHash, randomUUID } from "node:crypto";
import { translateSettings } from "@open-workspace/core/configuration";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import {
  automaticTranslationChanged, translatedDocumentCreated, translationCapabilities, translationUses,
  type TranslateDocumentInput, type TranslateMessageInput, type TranslateMessagesInput, type TranslationLanguages, type TranslationStatus,
} from "@open-workspace/core/translation";
import { canonicalize } from "@open-workspace/intl/negotiate";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, DOCUMENTS, EDITOR_SNAPSHOTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { GLOSSARIES, type GlossaryReader } from "@open-workspace/server-core/glossaries";
import { MODELS, translateFeatures } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { SERVER_SKILLS } from "@open-workspace/server-core/server-skills";
import { CONFIGURATION } from "@open-workspace/server-core/config/service";
import { TASKS } from "@open-workspace/server-core/tasks";
import { TEXT_TRANSLATOR, type TextTranslator } from "@open-workspace/server-core/translation";
import { automaticSettings, automaticTranslations } from "./automatic.ts";
import { baseOf, detectLanguage } from "./detect.ts";
import { messageTranslator } from "./messages.ts";
import { hasWords } from "./protect.ts";
import { TRANSLATION_REPOSITORY } from "./repository.ts";
import { translateSnapshot } from "./snapshots.ts";
import settingsZhCN from "./settings.zh-CN.ts";
import featuresZhCN from "./features.zh-CN.ts";

async function languages(input: TranslationLanguages, workspace: string, reader?: GlossaryReader) {
  const from = input.from === undefined ? undefined : canonicalize(input.from);
  const to = canonicalize(input.to);
  if (!to || input.from !== undefined && !from) throw new WorkspaceError("invalid_input", "Supply well-formed source and target language tags.");
  if (!input.glossary) return { from, to, key: "" };
  if (!reader) throw new WorkspaceError("not_configured", "Organization glossaries need the localization module.");
  const glossary = await reader.get(workspace, input.glossary);
  if (!glossary) throw new WorkspaceError("not_found", "The glossary is unavailable in this organization.");
  if (to !== glossary.to || from && from !== glossary.from) throw new WorkspaceError("invalid_input", "The glossary is for a different language pair.");
  // A kept translation names the glossary's version: a changed glossary is a new translation (A5).
  return { from: glossary.from, to, glossary: glossary.id, terms: glossary.terms, key: glossary.id + "@" + glossary.version };
}

const unavailable = (reason: string) => ({ state: "not_configured" as const, reason });
const noFiles = "Document translation needs Drive and the editor snapshot service.";
const noChat = "Message translation needs the Chat message service.";
const noModels = "Translation needs the organization's Models service.";
/** Chat's events after which a kept translation can no longer be served, and is removed (CHAT-071). */
const outdating = ["chat.message.edited", "chat.message.removed", "chat.message.transcribed", "chat.conversation.deleted"];

export const translation: ServerModule = {
  manifest: {
    id: "translation", version: "0.1.0", platform: PLATFORM_API,
    requires: [CAPABILITIES, EVENTS, TASKS], provides: [TEXT_TRANSLATOR], optional: [DOCUMENTS, EDITOR_SNAPSHOTS, MODELS, GLOSSARIES, CONFIGURATION, TRANSLATION_REPOSITORY, SERVER_SKILLS],
    events: [translatedDocumentCreated, automaticTranslationChanged],
    configuration: translateSettings(automaticSettings, { "zh-CN": settingsZhCN }),
    resourceRoles: [
      { resourceKind: "translation.preference", label: "Translation preference", roles: [{ role: "viewer", coreRole: "viewer" }, { role: "manager", coreRole: "manager" }] },
    ],
    models: [
      { id: translationUses.document, kind: "translation", label: "Document translation", description: "Translates the text of a document, spreadsheet or presentation.", priority: "batch", sends: ["documents"] },
      { id: translationUses.message, kind: "translation", label: "Message translation", description: "Translates Chat messages for the person reading them: those they ask for, and with automatic translation on, those in another language as they are shown.", sends: ["messages"] },
    ],
    // Decision 0054: "Translation in Chat" is what CHAT-016 calls configured once it is on with its translator (A5).
    aiFeatures: translateFeatures([
      { id: "translation.documents", name: "Document translation", uses: [translationUses.document], runs: "asked", proposed: true,
        description: "Translates a document, spreadsheet or presentation a person asks for into a new file, sending its text." },
      { id: "translation.chat", name: "Translation in Chat", uses: [translationUses.message], runs: "asked", proposed: true,
        description: "Translates Chat messages for the person reading them, by hand or automatically for those who turned it on, sending those messages' text." },
    ], { "zh-CN": featuresZhCN }),
  },
  start(_host, services) {
    // Its runbooks for administrators' agents, beside its code (AGF-018, X9): the registry is the server's, absent in a test that binds none.
    services.find(SERVER_SKILLS)?.add("translation", new URL("../skills/", import.meta.url));
    const documents = services.find(DOCUMENTS);
    const snapshots = services.find(EDITOR_SNAPSHOTS);
    const models = services.find(MODELS);
    const glossaries = services.find(GLOSSARIES);
    const registry = services.get(CAPABILITIES);
    const events = services.get(EVENTS);
    const tasks = services.get(TASKS);
    const repository = services.find(TRANSLATION_REPOSITORY);
    const automatic = automaticTranslations(services.find(CONFIGURATION), events);
    const chatPresent = () => registry.definitions().some(definition => definition.id === "chat.message.get");

    // A caller's declared use governs both availability and dispatch, including its policy and budget.
    const textTranslator: TextTranslator = {
      available: (context, use = translationUses.message) => models?.available(use, context) ?? Promise.resolve(unavailable(noModels)),
      async translate(input, context, use = translationUses.message) {
        if (!models) throw new WorkspaceError("not_configured", noModels);
        const to = canonicalize(input.to);
        const from = input.from === undefined ? undefined : canonicalize(input.from);
        if (!to || (input.from !== undefined && !from)) {
          throw new WorkspaceError("invalid_input", "Supply well-formed source and target language tags.");
        }
        const trimmed = input.text.trim();
        const detected = from ?? detectLanguage(trimmed);
        if (!trimmed || !hasWords(trimmed)) {
          return { text: input.text, ...(detected ? { from: detected } : {}), sameLanguage: true };
        }
        if (detected && baseOf(detected) === baseOf(to)) {
          return { text: input.text, from: detected, sameLanguage: true };
        }
        const [translated] = await models.translate({
          use,
          ...(detected ? { from: detected } : {}),
          to,
          texts: [input.text],
          priority: "interactive",
          ...(input.authorize ? { authorize: input.authorize } : {}),
          ...(input.signal ? { signal: input.signal } : {}),
        }, context);
        const result = translated ?? input.text;
        return {
          text: result,
          ...(detected ? { from: detected } : {}),
          ...(result.trim() === trimmed ? { sameLanguage: true } : {}),
        };
      },
    };
    services.provide(TEXT_TRANSLATOR, textTranslator);

    const document: Capability<TranslateDocumentInput & Record<string, unknown>> = {
      definition: translationCapabilities.document,
      // The task id and its publication event replay this result inside Drive's access-checked transaction.
      retainResult: false,
      availability: context => !documents || !snapshots ? unavailable(noFiles) : models?.available(translationUses.document, context) ?? unavailable(noModels),
      async run(input, context, signal) {
        if (!models || !documents || !snapshots) throw new WorkspaceError("not_configured", !models ? noModels : noFiles);
        const caller = callerOf(context);
        const source = await documents.find(caller, input.id);
        if (!source) throw new WorkspaceError("not_found", "The source file is unavailable.");
        if (!["doc", "smartdoc", "sheet", "slide"].includes(source.kind)) throw new WorkspaceError("invalid_input", "Choose a document, spreadsheet or presentation.");
        const parentId = input.folder === undefined ? source.parentId : input.folder;
        const authorize = async () => {
          await active();
          if (!await documents.allowed(caller, source.id, "duplicate")) {
            // Protected parts the caller does not pass are told by name, with how to ask for them (PP1).
            await documents.protect?.(caller, source.id, "export");
            throw new WorkspaceError("forbidden", "You cannot copy this document.");
          }
          if (parentId !== null && !await documents.allowed(caller, parentId, "create_child")) throw new WorkspaceError("forbidden", "You cannot add a file to this destination.");
        };
        await authorize();
        const language = await languages(input, context.workspace, glossaries);
        const name = input.name === undefined ? source.name + " (" + language.to + ")" : input.name.trim();
        if (!name) throw new WorkspaceError("invalid_input", "Give the translated copy a name.");
        const eventId = context.taskId && createHash("sha256").update(JSON.stringify([translatedDocumentCreated.type, context.workspace, caller.user, context.taskId, context.idempotencyKey])).digest("hex");
        async function previous() {
          const event = eventId && await events.get(eventId);
          if (event && event.workspace === context.workspace && event.type === translatedDocumentCreated.type && event.actorid === caller.user) return event.subject;
        }
        async function active() {
          signal?.throwIfAborted();
          if (!context.taskId) return;
          const task = await tasks.get(context.taskId);
          if (!task || task.cancelRequested || task.state !== "running") throw new WorkspaceError("precondition_failed", "The translation task is no longer running.");
        }
        const kept = await previous();
        if (kept) {
          const result = await documents.find(caller, kept);
          if (!result) throw new WorkspaceError("not_found", "The previous translated copy is unavailable.");
          return result;
        }
        const { snapshot } = await snapshots.read(caller, source.id);
        if (!snapshot || typeof snapshot !== "object") throw new WorkspaceError("precondition_failed", "Open and save the source in its editor before translating it.");
        const id = randomUUID();
        let preview = "";
        const result = await translateSnapshot(source.kind, snapshot, async texts => {
          const translated = await models.translate({ use: translationUses.document, ...language, texts, signal, authorize }, context);
          for (const part of translated) {
            preview = (preview ? preview + " " + part : part).slice(0, 500);
            if (preview.length === 500) break;
          }
          return translated;
        });
        // Opening a copy creates its own collaboration unit and history from revision one.
        const content = { snapshot: { ...result, id, rev: 1, [source.kind === "doc" || source.kind === "smartdoc" ? "title" : "name"]: name }, preview };
        return documents.create(caller, { id, kind: source.kind, name, parentId }, content, async () => {
          await active();
          await events.publish(context, translatedDocumentCreated.type, { id, to: language.to }, { subject: id, id: eventId });
        }, { source: source.id, previous });
      },
    };

    const messageAvailability = (context: ExecutionContext) => !chatPresent() ? Promise.resolve(unavailable(noChat))
      : models?.available(translationUses.message, context) ?? Promise.resolve(unavailable(noModels));
    const translator = models && messageTranslator({ registry, models, repository });
    type MessageInput = TranslateMessageInput & Partial<TranslateMessagesInput> & Record<string, unknown>;
    const message: Capability<MessageInput> = {
      definition: translationCapabilities.message, retainResult: false,
      availability: messageAvailability,
      async run(input, context, signal) {
        if (!translator) throw new WorkspaceError("not_configured", noModels);
        if ((input.message === undefined) === (input.messages === undefined)) throw new WorkspaceError("invalid_input", "Name one message or several messages, not both.");
        const language = await languages(input, context.workspace, glossaries);
        return input.messages ? translator.many({ conversation: input.conversation, messages: input.messages }, language, context, signal)
          : translator.one({ conversation: input.conversation, message: input.message }, language, context, signal);
      },
    };
    const status: Capability<{ conversation?: string }> = {
      definition: translationCapabilities.status,
      async run(input, context): Promise<TranslationStatus> {
        let forMessages = await messageAvailability(context);
        if (input.conversation && forMessages.state === "ready" && translator) {
          const conv = await translator.conversation(input.conversation, context);
          if (conv.encrypted) {
            forMessages = { state: "unsupported", reason: "This conversation is end-to-end encrypted: its messages are never sent to a translator." };
          } else if (conv.ephemeral) {
            forMessages = { state: "unsupported", reason: "This conversation is ephemeral: its messages are never sent to a translator." };
          }
        }
        return {
          message: forMessages,
          document: await document.availability!(context),
          automatic: await automatic.state(context),
        };
      },
    };
    const setAutomatic: Capability<{ value: boolean | null; expectedVersion: number }> = {
      definition: translationCapabilities.automatic,
      run: (input, context) => automatic.set(context, input.value, input.expectedVersion),
    };
    const listGlossaries: Capability<{ to?: string; query?: string; limit?: number }> = {
      definition: translationCapabilities.glossaries,
      async run(input, context) {
        const to = input.to === undefined ? undefined : canonicalize(input.to);
        if (input.to !== undefined && !to) throw new WorkspaceError("invalid_input", "Supply a well-formed target language tag.");
        const items = glossaries?.list ? await glossaries.list(context.workspace, { ...(to ? { to } : {}), ...(input.query ? { query: input.query } : {}), ...(input.limit ? { limit: input.limit } : {}) }) : [];
        return { glossaries: items };
      },
    };
    if (repository) events.subscribe({
      name: "translation.kept", types: outdating,
      async handle(event) {
        const data = event.data as { conversation?: string; message?: string };
        if (!data.conversation) return;
        await repository.remove(event.workspace, data.conversation, event.type === "chat.conversation.deleted" ? undefined : data.message);
      },
    });
    return { capabilities: [document as Capability, message as Capability, status as Capability, setAutomatic as Capability, listGlossaries as Capability] };
  },
};
