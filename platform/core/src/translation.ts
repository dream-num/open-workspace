import type { Availability, CapabilityDefinition } from "./capability.ts";
import type { EventDefinition } from "./event.ts";
import { FILE_RESOURCE_TYPE, fileEntrySchema } from "./files.ts";
import { mentionRefSchema, type MentionRef } from "./mention.ts";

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
export interface TranslatedMessage {
  conversation: string; message: string; to: string; text: string;
  /** The language the message was found to be in, where it could be told (A5). */
  from?: string;
  /** The mentions of the message, at their places in the translated text (A5). */
  mentions?: TranslatedMention[];
}

/** A mention, as Chat keeps one: who, and which part of the text names them, in UTF-16 code units. */
export interface TranslatedMention { ref: MentionRef; start: number; length: number }

/** Several messages of one conversation, as a page shows them (A5; CHAT-016). */
export interface TranslateMessagesInput extends TranslationLanguages {
  conversation: string;
  messages: string[];
}

/**
 * One message's answer in a request for several: its translation; the message as written, because it is in the
 * reader's language, is the reader's own or has no text to translate; or why the reader is not given it.
 */
export type MessageTranslation =
  | { message: string; state: "translated"; from?: string; text: string; mentions: TranslatedMention[] }
  | { message: string; state: "original"; from?: string; why: "same_language" | "own" | "no_text" }
  | { message: string; state: "refused"; code: string; reason: string };

export interface TranslatedMessages { conversation: string; to: string; messages: MessageTranslation[] }

/** The most messages one request names: a page of Chat's timeline. */
export const MESSAGES_PER_REQUEST = 50;

/*
 * Automatic translation (A5; CHAT-016, CFG-04; decision 0053). One setting, off by default, that the deployment, an
 * organization and each person set, each giving the default for the level below. A higher level fixes it for those
 * below with a lock: an organization with the configuration service's lock, the deployment with its own variable,
 * since the configuration service keeps no lock for values the deployment's environment sets.
 */
export const translationSettingKeys = {
  automatic: "translation.automatic",
  /** The deployment's lock on `translation.automatic`: the reason, which fixes it at the deployment's value. */
  automaticLock: "translation.automaticLock",
} as const;

/** Who gave a value: the workspace's default, the deployment, the organization or the person. */
export type TranslationLevel = "default" | "deployment" | "organization" | "person";

/** Automatic translation for one person, with where its value comes from and what they may change. */
export interface AutomaticTranslation {
  value: boolean;
  level: TranslationLevel;
  /** Set by a level above the person, who cannot change it, with why. */
  locked?: { level: TranslationLevel; reason: string };
  /** The person's own value, where they gave one. */
  own?: boolean;
  /** The version of the person's own value, which a change names: 0 when they have none. */
  version: number;
}

/** Whether translation is offered to the caller, and their automatic translation (A5; CAT-46). */
export interface TranslationStatus {
  /** Translating Chat messages: ready only where a translator serves `translation.message`. */
  message: Availability;
  /** Translating documents into new files. */
  document: Availability;
  automatic: AutomaticTranslation;
}

export const translationUses = { document: "translation.document", message: "translation.message" } as const;
const id = { type: "string", minLength: 1 };
const language = { type: "string", minLength: 2, maxLength: 255, description: "BCP 47 language tag, for example fr, pt-BR or zh-Hant." };
const languages = {
  from: { ...language, description: "Source language tag. Omit it to detect the source." },
  to: language, glossary: { ...id, description: "A glossary in this organization for this language pair." },
};
const mention = { type: "object", additionalProperties: false, required: ["ref", "start", "length"], properties: {
  ref: mentionRefSchema, start: { type: "integer", minimum: 0 }, length: { type: "integer", minimum: 1 },
} };
const single = { type: "object", additionalProperties: false, required: ["conversation", "message", "to", "text"], properties: {
  conversation: id, message: id, to: language, text: { type: "string" },
  from: { ...language, description: "The language the message was found to be in, where it could be told." },
  mentions: { type: "array", items: mention, description: "The message's mentions at their places in the translation." },
} };
const answer = { type: "object", required: ["message", "state"], properties: {
  message: id,
  state: { enum: ["translated", "original", "refused"], description: "translated: `text` is for the reader; original: show it as written; refused: `code` and `reason` say why." },
  from: single.properties.from, text: { type: "string" }, mentions: single.properties.mentions,
  why: { enum: ["same_language", "own", "no_text"], description: "Why an original needs no translation." },
  code: { type: "string" }, reason: { type: "string" },
} };
const many = { type: "object", additionalProperties: false, required: ["conversation", "to", "messages"], properties: {
  conversation: id, to: language, messages: { type: "array", items: answer },
} };
const availability = { type: "object", required: ["state"], properties: {
  state: { enum: ["ready", "not_enabled", "not_configured", "unavailable", "unsupported"] }, reason: { type: "string" },
} };
const level = { enum: ["default", "deployment", "organization", "person"] };
const automatic = { type: "object", additionalProperties: false, required: ["value", "level", "version"], properties: {
  value: { type: "boolean", description: "Whether messages in another language show translated for the caller." },
  level: { ...level, description: "Who gave the value in effect." },
  locked: { type: "object", required: ["level", "reason"], properties: { level, reason: { type: "string" } }, description: "Locked by a level above the caller, with why." },
  own: { type: "boolean", description: "The caller's own value, where they gave one." },
  version: { type: "integer", minimum: 0 },
} };
const base = {
  module: "translation", version: 1, kind: "command", effect: "external", openWorld: true,
  idempotent: false, channels: ["http", "mcp", "cli", "automation"],
} as const;

export const translationCapabilities = {
  document: {
    ...base, id: "translation.document.create", execution: "task", requires: { scopes: ["read", "write"] },
    acts: [{ act: "translate", resource: "drive.file", reaches: ["outside"], undo: "drive.file.trash" }, { act: "spend", resource: "models.use" }],
    description: "Translates a document, spreadsheet or presentation into a new Drive file with the organization's selected translator. The caller needs permission to copy the source and create the result in its destination. Formatting, layout and formulas stay intact. Returns a task whose output is the new file.",
    input: { type: "object", additionalProperties: false, required: ["id", "to"], properties: {
      id, ...languages, name: { type: "string", minLength: 1 },
      folder: { type: ["string", "null"], minLength: 1, description: "Destination folder; omit for the source folder, null for My Drive." },
    } },
    output: fileEntrySchema,
  },
  message: {
    ...base, id: "translation.message.translate", version: 2, execution: "inline", requires: { scopes: ["read"] },
    acts: [{ act: "translate", resource: "chat.message", reaches: ["outside"] }, { act: "spend", resource: "models.use" }],
    description: "Translates chat messages for the requesting reader using the organization's selected translator. Name one `message`, or up to 50 `messages` of the conversation as a page shows them. Requires current access to the conversation and each message. Answers privately with the translated text and the language found; with `messages`, each answer says instead when the message needs no translation (the reader's language, their own message, no text) or why it was not given. The messages as posted never change.",
    input: { type: "object", additionalProperties: false, required: ["conversation", "to"], properties: {
      conversation: id,
      message: { ...id, description: "One message to translate. Give this or `messages`." },
      messages: { type: "array", minItems: 1, maxItems: MESSAGES_PER_REQUEST, uniqueItems: true, items: id,
        description: "Several messages of the conversation, for automatic translation. Give this or `message`." },
      ...languages,
    } },
    output: { anyOf: [single, many] },
  },
  status: {
    ...base, id: "translation.status.get", kind: "query", effect: "none", openWorld: false, idempotent: true, execution: "inline",
    acts: [{ act: "read", resource: "translation.preference" }],
    requires: { scopes: ["read"] },
    description: "Says whether translation is offered to the caller: whether a translator serves Chat messages and documents in their organization, with the reason when not, and the caller's automatic translation of Chat messages with where its value comes from and any lock. Name a conversation to learn whether its messages may be sent to a translator: an end-to-end encrypted one may not.",
    input: { type: "object", additionalProperties: false, properties: {
      conversation: { ...id, description: "A conversation the caller reads, to check that its messages may be translated." },
    } },
    output: { type: "object", additionalProperties: false, required: ["message", "document", "automatic"], properties: {
      message: availability, document: availability, automatic,
    } },
  },
  automatic: {
    ...base, id: "translation.automatic.set", effect: "write", openWorld: false, idempotent: true, execution: "inline",
    acts: [{ act: "edit", resource: "translation.preference" }],
    requires: { scopes: ["write"] },
    description: "Turns automatic translation of Chat messages on or off for the caller, or with null returns them to their organization's default. Refused with the reason when a level above locked it, or when the caller's own value changed since `expectedVersion`. Answers with the setting in effect, as translation.status.get gives it.",
    input: { type: "object", additionalProperties: false, required: ["value", "expectedVersion"], properties: {
      value: { type: ["boolean", "null"], description: "On, off, or null for the organization's default." },
      expectedVersion: { type: "integer", minimum: 0, description: "The version of the caller's own value when it was read: 0 when they had none." },
    } },
    output: automatic,
  },
  glossaries: {
    ...base, id: "translation.glossary.list", kind: "query", effect: "none", openWorld: false, idempotent: true, execution: "inline",
    acts: [{ act: "read", resource: "localization.glossary" }],
    requires: { scopes: ["read"] },
    description: "Lists the organization's translation glossaries available for translating documents or messages, optionally filtered by target language (`to`) or a search term (`query`). Returns each glossary's ID, language pair, term count and version.",
    input: { type: "object", additionalProperties: false, properties: {
      to: { ...language, description: "Optional target language tag to match glossaries for this target language." },
      query: { type: "string", maxLength: 128, description: "Optional search text matched against glossary ID and language tags." },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Maximum number of glossaries returned; defaults to 50." },
    } },
    output: { type: "object", additionalProperties: false, required: ["glossaries"], properties: {
      glossaries: {
        type: "array",
        items: {
          type: "object", additionalProperties: false, required: ["id", "from", "to", "termCount", "version"],
          properties: {
            id,
            from: language,
            to: language,
            termCount: { type: "integer", minimum: 0 },
            version: { type: "integer", minimum: 1 },
          },
        },
      },
    } },
  },
} satisfies Record<string, CapabilityDefinition>;

/** The event subject is the new file. Subscribers read its content through Drive with their own permissions. */
export const translatedDocumentCreated = {
  type: "translation.document.created", version: 1, resource: FILE_RESOURCE_TYPE,
  description: "A translated copy was committed to Drive. The event identifies the new file and language.",
  data: { type: "object", additionalProperties: false, required: ["id", "to"], properties: { id, to: language } },
} satisfies EventDefinition;

/** A person turned automatic translation on or off, or back to their organization's default. */
export const automaticTranslationChanged = {
  type: "translation.automatic.changed", version: 1,
  description: "A person turned automatic translation of Chat messages on or off for themselves, or returned to their organization's default. The actor is the person.",
  data: { type: "object", additionalProperties: false, required: ["value", "version"], properties: {
    value: { type: ["boolean", "null"], description: "Their own value, or null for the organization's default." },
    version: { type: "integer", minimum: 1, description: "The version of their own value after the change." },
  } },
} satisfies EventDefinition;
