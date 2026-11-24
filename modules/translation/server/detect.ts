/*
 * The language a Chat message is written in, told on the server before anything is sent (A5; CHAT-016): a message in
 * the reader's language needs no translation, and costs no call. The translators the models module calls answer with
 * the translation only, so this is told here, from the text: its script first, which settles most languages, then,
 * for text in Latin or Cyrillic letters, the short words and letters each language uses most. Where nothing is
 * certain it answers nothing, and the message is translated; a translation that comes back unchanged is then taken
 * for one the reader can read as it is (messages.ts).
 */

/** Scripts that belong to one language, or to one language unless letters of another show. */
const scripts: [RegExp, string][] = [
  [/[\p{Script=Hiragana}\p{Script=Katakana}]/u, "ja"],
  [/\p{Script=Hangul}/u, "ko"],
  [/\p{Script=Han}/u, "zh"],
  [/\p{Script=Thai}/u, "th"],
  [/\p{Script=Hebrew}/u, "he"],
  [/\p{Script=Greek}/u, "el"],
  [/\p{Script=Devanagari}/u, "hi"],
  [/\p{Script=Bengali}/u, "bn"],
  [/\p{Script=Tamil}/u, "ta"],
  [/\p{Script=Armenian}/u, "hy"],
  [/\p{Script=Georgian}/u, "ka"],
];

/** The commonest short words of each language written in Latin letters, and letters only it uses. */
const latin: Record<string, { words: string[]; letters?: RegExp }> = {
  en: { words: ["the", "and", "is", "are", "you", "to", "of", "it", "that", "this", "with", "for", "on", "we", "have", "be", "will", "can", "not", "what", "was", "please", "thanks", "ready", "hello", "hi"] },
  fr: { words: ["le", "la", "les", "des", "est", "et", "un", "une", "pour", "pas", "que", "qui", "nous", "vous", "dans", "sur", "avec", "sont", "bonjour", "merci", "ce", "je", "du", "au"], letters: /[œàèùâêîôûëïç]/u },
  de: { words: ["der", "die", "das", "und", "ist", "nicht", "ein", "eine", "ich", "wir", "sie", "mit", "auf", "für", "den", "dem", "sind", "zu", "es", "hallo", "danke", "bitte"], letters: /[äöüß]/u },
  es: { words: ["el", "la", "los", "las", "es", "y", "un", "una", "por", "para", "que", "no", "con", "está", "están", "son", "hola", "gracias", "del", "lo", "yo", "nosotros"], letters: /[ñ¿¡]/u },
  it: { words: ["il", "lo", "la", "gli", "le", "è", "e", "un", "una", "per", "che", "non", "con", "sono", "ciao", "grazie", "di", "del", "della", "noi"] },
  pt: { words: ["o", "a", "os", "as", "é", "e", "um", "uma", "para", "que", "não", "com", "está", "estão", "são", "olá", "obrigado", "obrigada", "do", "da", "nós", "você"], letters: /[ãõ]/u },
  nl: { words: ["de", "het", "een", "en", "is", "niet", "ik", "wij", "je", "met", "op", "voor", "zijn", "van", "dat", "hallo", "bedankt", "dank"], letters: /ij/u },
  pl: { words: ["i", "w", "nie", "jest", "to", "na", "się", "z", "że", "do", "dzień", "dobry", "dziękuję", "czy"], letters: /[ąęłńśźż]/u },
  tr: { words: ["ve", "bir", "bu", "için", "değil", "ile", "da", "de", "merhaba", "teşekkürler", "evet", "hayır"], letters: /[ğış]/u },
  vi: { words: ["và", "là", "của", "không", "có", "những", "một", "được", "xin", "chào", "cảm", "ơn"], letters: /[ăđơư]/u },
  id: { words: ["dan", "yang", "di", "ini", "itu", "tidak", "dengan", "untuk", "saya", "kami", "terima", "kasih", "selamat"] },
};

/** Cyrillic letters of one language only; the rest is taken for Russian. */
const cyrillic: [RegExp, string][] = [[/[іїєґ]/u, "uk"], [/[ўі]/u, "be"], [/[ђћџљњ]/u, "sr"], [/[ѓќѕ]/u, "mk"], [/[ъ]/u, "ru"]];

/** The base language of a tag: `pt-BR` is `pt`. */
export const baseOf = (tag: string) => {
  try { return new Intl.Locale(tag).language; } catch { return tag.toLowerCase().split("-")[0]; }
};

/** The language a text is in, as a base language tag, or nothing where it cannot be told with confidence. */
export function detectLanguage(text: string): string | undefined {
  const letters = text.replace(/[^\p{L}]/gu, "");
  if (!letters) return undefined;
  const counted = (pattern: RegExp) => [...letters].filter((char) => pattern.test(char)).length;
  // Japanese is written with Han characters among its kana, so kana settles it before Han does.
  for (const [pattern, language] of scripts) {
    if (counted(pattern) * 3 >= [...letters].length || (language === "ja" && counted(pattern) > 0 && counted(/\p{Script=Han}/u) > 0)) return language;
  }
  if (counted(/\p{Script=Arabic}/u) * 2 >= [...letters].length) return /[پچژگ]/u.test(text) ? "fa" : "ar";
  const lower = text.toLowerCase();
  if (counted(/\p{Script=Cyrillic}/u) * 2 >= [...letters].length) return cyrillic.find(([pattern]) => pattern.test(lower))?.[1] ?? "ru";
  if (counted(/\p{Script=Latin}/u) * 2 < [...letters].length) return undefined;
  const words = lower.match(/[\p{L}']+/gu) ?? [];
  const scores = Object.entries(latin).map(([language, { words: common, letters: own }]) => {
    let score = words.filter((word) => common.includes(word)).length;
    if (own && own.test(lower)) score += 1.5;
    return { language, score };
  }).sort((a, b) => b.score - a.score);
  const [best, second] = scores;
  // One short word in common is not enough to tell a language: a lead of a whole word, and two signs at least.
  if (best.score < 2 || best.score - second.score < 1) return undefined;
  return best.language;
}
