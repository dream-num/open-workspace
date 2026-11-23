import type { CapabilityDefinition } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { FILE_RESOURCE_TYPE, fileEntrySchema } from "./files.ts";

/** Language tags are BCP 47. Omit from to let the selected translator detect the source language. */
export interface TranslationLanguages {
  from?: string;
  to: string;
  /** The organization's glossary to use for this language pair. */
  glossary?: string;
}

export interface TranslateDocumentInput extends TranslationLanguages {
  /** Drive id of a document, spreadsheet or presentation that the caller can copy. */
  id: string;
  /** The new file's name. Omit it to derive one from the source name and target language. */
  name?: string;
  /** Omit for the source folder, or pass null for the top of My Drive. */
  folder?: string | null;
}

export interface TranslateMessageInput extends TranslationLanguages {
  conversation: string;
  message: string;
}

/** A reading aid for the requester, separate from the message as posted. */
export interface TranslatedMessage { conversation: string; message: string; to: string; text: string }

export const translationUses = { document: "translation.document", message: "translation.message" } as const;
const id = { type: "string", minLength: 1 };
const language = { type: "string", minLength: 2, maxLength: 255, description: "BCP 47 language tag, for example fr, pt-BR or zh-Hant." };
const languages = {
  from: { ...language, description: "Source language tag. Omit it to detect the source." },
  to: language, glossary: { ...id, description: "A glossary in this organization for this language pair." },
};
const base = {
  module: "translation", version: 1, kind: "command", effect: "external", openWorld: true,
  idempotent: false, channels: ["http", "mcp", "cli", "automation"],
} as const;

export const translationCapabilities = {
  document: {
    ...base, id: "translation.document.create", execution: "task", requires: { scopes: ["read", "write"] },
    description: "Translates a document, spreadsheet or presentation into a new Drive file with the organization's selected translator. The caller needs permission to copy the source and create the result in its destination. Formatting, layout and formulas stay intact. Returns a task whose output is the new file.",
    input: { type: "object", additionalProperties: false, required: ["id", "to"], properties: {
      id, ...languages, name: { type: "string", minLength: 1 },
      folder: { type: ["string", "null"], minLength: 1, description: "Destination folder; omit for the source folder, null for My Drive." },
    } },
    output: fileEntrySchema,
  },
  message: {
    ...base, id: "translation.message.translate", execution: "inline", requires: { scopes: ["read"] },
    description: "Translates one chat message for the requesting reader using the organization's selected translator. Requires current access to the conversation and message. Returns the translated text privately and keeps the original message.",
    input: { type: "object", additionalProperties: false, required: ["conversation", "message", "to"], properties: {
      conversation: id, message: id, ...languages,
    } },
    output: { type: "object", additionalProperties: false, required: ["conversation", "message", "to", "text"], properties: {
      conversation: id, message: id, to: language, text: { type: "string" },
    } },
  },
} satisfies Record<string, CapabilityDefinition>;

/** The event subject is the new file. Subscribers read its content through Drive with their own permissions. */
export const translatedDocumentCreated = {
  type: "translation.document.created", version: 1, resource: FILE_RESOURCE_TYPE,
  description: "A translated copy was committed to Drive. The event identifies the new file and language.",
  data: { type: "object", additionalProperties: false, required: ["id", "to"], properties: { id, to: language } },
} satisfies EventDefinition;
