import { createHash, randomUUID } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { translatedDocumentCreated, translationCapabilities, translationUses, type TranslateDocumentInput, type TranslateMessageInput, type TranslationLanguages } from "@open-workspace/core/translation";
import { canonicalize } from "@open-workspace/intl/negotiate";
import { CAPABILITIES, type Capability } from "@open-workspace/server-core/capabilities";
import { callerOf, DOCUMENTS, EDITOR_SNAPSHOTS } from "@open-workspace/server-core/documents";
import { EVENTS } from "@open-workspace/server-core/events";
import { GLOSSARIES, type GlossaryReader } from "@open-workspace/server-core/glossaries";
import { MODELS } from "@open-workspace/server-core/models";
import { PLATFORM_API, type ServerModule } from "@open-workspace/server-core/module";
import { TASKS } from "@open-workspace/server-core/tasks";
import { translateSnapshot } from "./snapshots.ts";

async function languages(input: TranslationLanguages, workspace: string, reader?: GlossaryReader) {
  const from = input.from === undefined ? undefined : canonicalize(input.from);
  const to = canonicalize(input.to);
  if (!to || input.from !== undefined && !from) throw new WorkspaceError("invalid_input", "Supply well-formed source and target language tags.");
  if (!input.glossary) return { from, to };
  if (!reader) throw new WorkspaceError("not_configured", "Organization glossaries need the localization module.");
  const glossary = await reader.get(workspace, input.glossary);
  if (!glossary) throw new WorkspaceError("not_found", "The glossary is unavailable in this organization.");
  if (to !== glossary.to || from && from !== glossary.from) throw new WorkspaceError("invalid_input", "The glossary is for a different language pair.");
  return { from: glossary.from, to, glossary: glossary.id, terms: glossary.terms };
}

const unavailable = (reason: string) => ({ state: "not_configured" as const, reason });
const noFiles = "Document translation needs Drive and the editor snapshot service.";
const noChat = "Message translation needs the Chat message service.";
const noModels = "Translation needs the organization's Models service.";

export const translation: ServerModule = {
  manifest: {
    id: "translation", version: "0.1.0", platform: PLATFORM_API,
    requires: [CAPABILITIES, EVENTS, TASKS], optional: [DOCUMENTS, EDITOR_SNAPSHOTS, MODELS, GLOSSARIES],
    events: [translatedDocumentCreated],
    models: [
      { id: translationUses.document, kind: "translation", label: "Document translation", description: "Translates the text of a document, spreadsheet or presentation.", priority: "batch" },
      { id: translationUses.message, kind: "translation", label: "Message translation", description: "Translates a chat message for the person reading it." },
    ],
    // Decision 0054: "Translation in Chat" is what CHAT-016 calls configured once it is on with its translator (A5).
    aiFeatures: [
      { id: "translation.documents", name: "Document translation", uses: [translationUses.document], sends: ["documents"], runs: "asked", proposed: true,
        description: "Translates a document, spreadsheet or presentation a person asks for into a new file, sending its text." },
      { id: "translation.chat", name: "Translation in Chat", uses: [translationUses.message], sends: ["messages"], runs: "asked", proposed: true,
        description: "Translates Chat messages for the person reading them, sending those messages' text." },
    ],
  },
  start(_host, services) {
    const documents = services.find(DOCUMENTS);
    const snapshots = services.find(EDITOR_SNAPSHOTS);
    const models = services.find(MODELS);
    const glossaries = services.find(GLOSSARIES);
    const registry = services.get(CAPABILITIES);
    const events = services.get(EVENTS);
    const tasks = services.get(TASKS);
    const chatPresent = () => registry.definitions().some(definition => definition.id === "chat.message.get");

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
          if (!await documents.allowed(caller, source.id, "duplicate")) throw new WorkspaceError("forbidden", "You cannot copy this document.");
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

    type ChatView = { conversation: string; id: string; text: string; removed?: unknown; notice?: unknown; unavailable?: boolean };
    async function readMessage(input: TranslateMessageInput, context: ExecutionContext) {
      const reply = await registry.execute("chat.message.get", { conversation: input.conversation, message: input.message }, context) as ChatView;
      if (reply.conversation !== input.conversation || reply.id !== input.message || reply.removed || reply.notice) throw new WorkspaceError("not_found", "The message is unavailable.");
      if (reply.unavailable) throw new WorkspaceError("unavailable", "The chat service could not load this message.");
      if (!reply.text?.trim()) throw new WorkspaceError("invalid_input", "The message contains no text to translate.");
      return reply.text;
    }
    const message: Capability<TranslateMessageInput & Record<string, unknown>> = {
      definition: translationCapabilities.message, retainResult: false,
      availability: context => !chatPresent() ? unavailable(noChat) : models?.available(translationUses.message, context) ?? unavailable(noModels),
      async run(input, context, signal) {
        if (!models) throw new WorkspaceError("not_configured", noModels);
        const source = await readMessage(input, context);
        const language = await languages(input, context.workspace, glossaries);
        const authorize = async () => {
          if (await readMessage(input, context) !== source) throw new WorkspaceError("conflict", "The message changed during translation. Request the current version.");
        };
        const [text] = await models.translate({ use: translationUses.message, ...language, texts: [source], signal, authorize }, context);
        // A withdrawn message or a reader who lost access while the provider worked must not receive its text.
        await authorize();
        return { conversation: input.conversation, message: input.message, to: language.to, text };
      },
    };
    return { capabilities: [document as Capability, message as Capability] };
  },
};
