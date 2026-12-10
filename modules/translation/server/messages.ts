import { createHash } from "node:crypto";
import type { ExecutionContext } from "@open-workspace/core/context";
import { WorkspaceError } from "@open-workspace/core/errors";
import { translationUses, type MessageTranslation, type TranslatedMention, type TranslatedMessage, type TranslatedMessages } from "@open-workspace/core/translation";
import type { CapabilityRegistry } from "@open-workspace/server-core/capabilities";
import type { ModelService } from "@open-workspace/server-core/models";
import { baseOf, detectLanguage } from "./detect.ts";
import { hasWords, placeMentions, protectedPieces } from "./protect.ts";
import type { KeptTranslation, TranslationRepository } from "./repository.ts";

/*
 * Chat messages translated for the reader who asks, or who turned automatic translation on (A3, A5; CHAT-016,
 * GLB-006). Every message is read through Chat as the reader, with Chat's own checks, when it is asked for, again
 * when the call to the translator is admitted to its queue, and again when the answer is given; only what the reader
 * may read now is translated or given. A translation is the reader's: the message as posted, what others see, the
 * search index and the events do not change. It is kept, with what was translated, the language and the glossary's
 * version, so that the next reader of that language who may read the message costs no call (repository.ts).
 */

/** What this module reads of a Chat message, as chat.message.get answers it for the reader. */
interface ChatView {
  conversation: string; id: string; text: string; mentions?: TranslatedMention[]; everyone?: boolean; sender?: { id: string };
  removed?: unknown; notice?: unknown; unavailable?: boolean;
}

/** The language pair and glossary of a request, resolved once for it. */
export interface Languages { from?: string; to: string; glossary?: string; terms?: readonly { source: string; target: string }[]; key: string }

/** One message as it is translated: its view, what is kept as written, and the revision it was read at. */
interface Prepared { view: ChatView; source: string; terms: { source: string; target: string }[]; prose: string }

const ENCRYPTED = "This conversation is end-to-end encrypted: its messages are never sent to a translator.";
const EPHEMERAL = "This conversation is ephemeral: its messages are never sent to a translator.";

export interface MessageTranslator {
  one(input: { conversation: string; message: string }, languages: Languages, context: ExecutionContext, signal?: AbortSignal): Promise<TranslatedMessage>;
  many(input: { conversation: string; messages: string[] }, languages: Languages, context: ExecutionContext, signal?: AbortSignal): Promise<TranslatedMessages>;
  /** Refuses where the conversation's messages may not be sent to a translator. */
  conversation(conversation: string, context: ExecutionContext): Promise<{ encrypted: boolean; ephemeral?: boolean }>;
}

export function messageTranslator(deps: {
  registry: Pick<CapabilityRegistry, "execute">; models: ModelService; repository?: TranslationRepository; now?: () => number;
}): MessageTranslator {
  const { registry, models, repository } = deps;
  const now = deps.now ?? Date.now;

  async function read(conversation: string, message: string, context: ExecutionContext): Promise<ChatView> {
    const reply = await registry.execute("chat.message.get", { conversation, message }, context) as ChatView;
    if (reply.conversation !== conversation || reply.id !== message || reply.removed || reply.notice) throw new WorkspaceError("not_found", "The message is unavailable.");
    if (reply.unavailable) throw new WorkspaceError("unavailable", "The chat service could not load this message.");
    return reply;
  }
  function prepare(view: ChatView): Prepared {
    const mentions = view.mentions ?? [];
    const { terms, prose } = protectedPieces(view.text ?? "", mentions, Boolean(view.everyone));
    const source = createHash("sha256").update(JSON.stringify([view.text, mentions, Boolean(view.everyone)])).digest("hex");
    return { view, source, terms, prose };
  }
  /** The message again, as the reader may read it now: refused when it is gone for them or changed since. */
  async function still(prepared: Prepared, context: ExecutionContext) {
    const again = prepare(await read(prepared.view.conversation, prepared.view.id, context));
    if (again.source !== prepared.source) throw new WorkspaceError("conflict", "The message changed during translation. Request the current version.");
  }
  async function conversation(id: string, context: ExecutionContext) {
    const view = await registry.execute("chat.conversation.get", { conversation: id }, context) as { id: string; encrypted?: boolean; kind?: string };
    return { encrypted: Boolean(view.encrypted), ...(view.kind === "ephemeral" ? { ephemeral: true } : {}) };
  }
  async function plain(id: string, context: ExecutionContext) {
    const state = await conversation(id, context);
    if (state.encrypted) throw new WorkspaceError("unsupported", ENCRYPTED);
    if (state.ephemeral) throw new WorkspaceError("unsupported", EPHEMERAL);
  }
  const kept = async (context: ExecutionContext, conversationId: string, prepared: Prepared[], languages: Languages) => {
    if (!repository || !prepared.length) return new Map<string, KeptTranslation>();
    const found = await repository.find(context.workspace, conversationId, prepared.map((entry) => entry.view.id), languages.to, languages.key);
    const sources = new Map(prepared.map((entry) => [entry.view.id, entry.source]));
    return new Map(found.filter((entry) => sources.get(entry.message) === entry.source).map((entry) => [entry.message, entry]));
  };
  /** One call for every message not kept, each checked again before the call and when it answers. */
  async function translate(prepared: Prepared[], languages: Languages, context: ExecutionContext, signal?: AbortSignal) {
    const terms = [...languages.terms ?? [], ...prepared.flatMap((entry) => entry.terms)];
    const texts = await models.translate({
      use: translationUses.message, from: languages.from, to: languages.to, glossary: languages.glossary, terms, texts: prepared.map((entry) => entry.view.text),
      signal, authorize: async () => { for (const entry of prepared) await still(entry, context); },
    }, context);
    return prepared.map((entry, index): KeptTranslation => {
      const text = texts[index];
      const from = languages.from ?? detectLanguage(entry.prose);
      return {
        conversation: entry.view.conversation, message: entry.view.id, source: entry.source, to: languages.to, glossary: languages.key,
        ...(from ? { from } : {}), text, mentions: placeMentions(entry.view.text, text, entry.view.mentions ?? []), keptAt: now(),
      };
    });
  }
  const keep = async (context: ExecutionContext, entry: KeptTranslation) => { await repository?.keep(context.workspace, entry); };
  const refusal = (message: string, error: unknown): MessageTranslation => {
    if (!(error instanceof WorkspaceError)) throw error;
    return { message, state: "refused", code: error.code, reason: error.message };
  };

  return {
    conversation,
    async one(input, languages, context, signal) {
      await plain(input.conversation, context);
      const prepared = prepare(await read(input.conversation, input.message, context));
      if (!prepared.view.text?.trim()) throw new WorkspaceError("invalid_input", "The message contains no text to translate.");
      let result = (await kept(context, input.conversation, [prepared], languages)).get(input.message);
      if (!result) {
        [result] = await translate([prepared], languages, context, signal);
        // A withdrawn message or a reader who lost access while the provider worked must not receive its text.
        await still(prepared, context);
        await keep(context, result);
      }
      return { conversation: input.conversation, message: input.message, to: languages.to, text: result.text, ...(result.from ? { from: result.from } : {}),
        ...(result.mentions.length ? { mentions: result.mentions } : {}) };
    },
    async many(input, languages, context, signal) {
      await plain(input.conversation, context);
      const answers = new Map<string, MessageTranslation>();
      const wanted: Prepared[] = [];
      for (const id of input.messages) {
        let prepared: Prepared;
        try { prepared = prepare(await read(input.conversation, id, context)); } catch (error) { answers.set(id, refusal(id, error)); continue; }
        const from = languages.from ?? detectLanguage(prepared.prose);
        if (!prepared.view.text?.trim() || !hasWords(prepared.prose)) answers.set(id, { message: id, state: "original", why: "no_text" });
        else if (prepared.view.sender?.id === context.actor.id) answers.set(id, { message: id, state: "original", ...(from ? { from } : {}), why: "own" });
        else if (from && baseOf(from) === baseOf(languages.to)) answers.set(id, { message: id, state: "original", from, why: "same_language" });
        else wanted.push(prepared);
      }
      const found = await kept(context, input.conversation, wanted, languages);
      const missing = wanted.filter((entry) => !found.has(entry.view.id));
      const made = missing.length ? await translate(missing, languages, context, signal) : [];
      for (const [index, entry] of made.entries()) {
        try { await still(missing[index], context); } catch (error) { answers.set(entry.message, refusal(entry.message, error)); continue; }
        await keep(context, entry);
        found.set(entry.message, entry);
      }
      for (const entry of found.values()) {
        // A message the translator gave back unchanged is one the reader can read as it is.
        const original = missing.find((each) => each.view.id === entry.message)?.view.text ?? wanted.find((each) => each.view.id === entry.message)?.view.text;
        answers.set(entry.message, entry.text.trim() === original?.trim()
          ? { message: entry.message, state: "original", ...(entry.from ? { from: entry.from } : {}), why: "same_language" }
          : { message: entry.message, state: "translated", ...(entry.from ? { from: entry.from } : {}), text: entry.text, mentions: entry.mentions });
      }
      return { conversation: input.conversation, to: languages.to, messages: input.messages.map((id) => answers.get(id)!) };
    },
  };
}
