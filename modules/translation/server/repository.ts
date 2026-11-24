import type { TranslatedMention } from "@open-workspace/core/translation";
import { token } from "@open-workspace/server-core/module";

/*
 * Kept translations of Chat messages (A5; CAT-45; design/models.md, section 8). A translation made for one reader is
 * kept with the message's text as translated, the target language and the glossary's version, so that the next reader
 * of that language costs no call. It is served only after that reader's own check of the message, and never across
 * conversations: the key names the conversation and the message. An edit changes `source`, so an earlier translation
 * is never served again; Chat's events for an edited or removed message and a deleted conversation remove it.
 */

export interface KeptTranslation {
  conversation: string;
  message: string;
  /** A digest of the text and mentions that were translated: the message's revision as this module sees it. */
  source: string;
  /** The target language, canonical. */
  to: string;
  /** The glossary and its version, `<id>@<version>`, or empty without one. */
  glossary: string;
  /** The language the message was found to be in, where it could be told. */
  from?: string;
  text: string;
  mentions: TranslatedMention[];
  keptAt: number;
}

export interface TranslationRepository {
  /** The translations kept for these messages of one conversation into one language with one glossary. */
  find(workspace: string, conversation: string, messages: string[], to: string, glossary: string): Promise<KeptTranslation[]>;
  /** Keeps a translation; one kept already under the same key stays as it is. */
  keep(workspace: string, translation: KeptTranslation): Promise<void>;
  /** Removes every translation of one message, or of every message of a conversation. Answers how many went. */
  remove(workspace: string, conversation: string, message?: string): Promise<number>;
  atomically<T>(work: (repository: TranslationRepository) => Promise<T>): Promise<T>;
}

export const TRANSLATION_REPOSITORY = token<TranslationRepository>("translation.repository", "kept translations of Chat messages");

/** A repository in memory, for the module's own tests and a server without a database. */
export function memoryTranslations(): TranslationRepository {
  const rows = new Map<string, KeptTranslation & { workspace: string }>();
  const keyOf = (workspace: string, entry: Pick<KeptTranslation, "conversation" | "message" | "source" | "to" | "glossary">) =>
    JSON.stringify([workspace, entry.conversation, entry.message, entry.source, entry.to, entry.glossary]);
  const repository: TranslationRepository = {
    async find(workspace, conversation, messages, to, glossary) {
      return [...rows.values()].filter((row) => row.workspace === workspace && row.conversation === conversation && messages.includes(row.message)
        && row.to === to && row.glossary === glossary).map(({ workspace: _workspace, ...kept }) => structuredClone(kept));
    },
    async keep(workspace, translation) {
      const key = keyOf(workspace, translation);
      if (!rows.has(key)) rows.set(key, { ...structuredClone(translation), workspace });
    },
    async remove(workspace, conversation, message) {
      let removed = 0;
      for (const [key, row] of rows) {
        if (row.workspace === workspace && row.conversation === conversation && (message === undefined || row.message === message)) { rows.delete(key); removed++; }
      }
      return removed;
    },
    atomically: (work) => work(repository),
  };
  return repository;
}
