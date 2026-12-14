import type { Availability } from "@open-workspace/core/capability";
import type { ExecutionContext } from "@open-workspace/core/context";
import { token } from "./module.ts";

/*
 * Text translation port (MA11; AGH-195, CHAT-016, decision 0053): modules that translate short live text (such as
 * Meet's live captions) call the organization's configured translator through this port without importing
 * `modules/translation` directly.
 */

export interface TextTranslationResult {
  /** Translated text, or the original text when `sameLanguage` is true. */
  text: string;
  /** Detected or supplied source BCP 47 language tag, when known. */
  from?: string;
  /** True when the source was already in the target language or contained no translatable prose. */
  sameLanguage?: boolean;
}

export interface TextTranslator {
  /**
   * A server module may pass its own declared model use to both methods. Never take it from request data.
   * Omitting it selects the message translator used for comments.
   */
  available(context: ExecutionContext, use?: string): Promise<Availability>;
  /**
   * Translates a single text segment into `to` (canonical BCP 47 tag) using the organization's translator.
   * Calls `authorize` right before releasing text to the model provider.
   */
  translate(input: { text: string; from?: string; to: string; authorize?: () => Promise<void>; signal?: AbortSignal }, context: ExecutionContext, use?: string): Promise<TextTranslationResult>;
}

/** `modules/translation` provides it; `modules/meet` names it under `optional` and disables live translation without it. */
export const TEXT_TRANSLATOR = token<TextTranslator>("translation.text", "translates short texts through the organization's configured translator", "on-use");
