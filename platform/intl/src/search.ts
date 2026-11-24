import type { LocaleTag } from "@open-workspace/core/localization";
import { canonicalize } from "./negotiate.ts";
import { intlTextProvider, type TextProvider } from "./text.ts";

/*
 * Finding text in many languages (GLB-048; docs/design/globalization.md, section 8). What is searched is never
 * changed: a name stays as its owner wrote it. Beside it stands a derived index, made by the rules of the text's
 * own language: its words as that language cuts them, each folded as that language compares. English finds
 * "résumé" by "resume" and Swedish keeps å apart from a; Turkish keeps its two letters i; Japanese finds katakana by
 * hiragana and a half-width form by the full one; Arabic leaves out the marks for short vowels and the stretching
 * stroke. Each of these is the language's own collation, asked through `Intl.Collator`, so no table of letters is
 * kept here.
 *
 * A text matches when every piece of the question, as its spaces divide it, begins where a word of the text begins.
 * Where words begin is the text's language's to say: in Japanese the city of Kyoto is not found inside "Tokyo
 * metropolis", though its two characters stand there side by side, and "Tokyo metro" is, across the two words. A
 * question is not cut by a dictionary, so a word no dictionary knows is still found as it was typed. Other spellings
 * of a text, such as a reading in Latin letters or the name a file was imported under, are aliases: derived entries
 * of their own, named as such in a hit, which never replace the original (GLB-048).
 */

/** The rules one language searches by. */
export interface SearchRules {
  language: LocaleTag;
  /** The text as this language compares it: what it holds equal becomes equal. Not for showing to anyone. */
  fold(text: string): string;
  /**
   * What a question can begin at: the text from each place a word begins, folded, up to the next space or
   * punctuation. A file name's glued parts (snake_case, dotted.names, camelCase) begin words too.
   */
  terms(text: string): string[];
  /** The pieces of a question, folded: what stands between its spaces and punctuation. */
  queryTerms(query: string): string[];
}

const KATAKANA = /[\u30A1-\u30F6]/g;
const hiragana = (value: string) => value.replace(KATAKANA, (character) => String.fromCharCode(character.charCodeAt(0) - 0x60));
// What a file name writes in one piece and a person reads as several: snake_case, dotted.names, camelCase.
const GLUE = /[._]+|(?<=\p{Ll})(?=\p{Lu})/gu;
const SEPARATOR = /[._]+/;
const ARTICLE = "\u0627\u0644";
const DIAERESIS = "\u0308";
const PICTURE = /\p{Extended_Pictographic}/u;

const rulesByLanguage = new Map<TextProvider, Map<string, SearchRules>>();

/** The search rules of a language. A tag that is not well-formed gets the rules that hold for every language. */
export function searchRules(language: LocaleTag, provider: TextProvider = intlTextProvider): SearchRules {
  const tag = canonicalize(language) ?? "und";
  const known = rulesByLanguage.get(provider) ?? new Map<string, SearchRules>();
  rulesByLanguage.set(provider, known);
  const existing = known.get(tag);
  if (existing) return existing;

  const collator = provider.collator(tag, { usage: "search", sensitivity: "base" });
  const same = (a: string, b: string) => collator.compare(a, b) === 0;
  const lower = (value: string) => { try { return value.toLocaleLowerCase(tag); } catch { return value.toLowerCase(); } };
  const upper = (value: string) => { try { return value.toLocaleUpperCase(tag); } catch { return value.toUpperCase(); } };
  const folded = new Map<string, string>();
  /** One grapheme as the language compares it: the plainest form the language itself holds equal to it. */
  const foldOne = (grapheme: string) => {
    if (same(grapheme, "")) return "";
    const small = lower(grapheme);
    const bare = hiragana(small.normalize("NFD").replace(/\p{M}+/gu, "")).normalize("NFC");
    // A letter that is two in capitals, as the sharp s is, is found by the two; an umlaut by its vowel and e where
    // the language says so, as German does. Each form counts only when the language's own order holds it equal.
    const forms = [lower(upper(bare)), bare, small.normalize("NFD").includes(DIAERESIS) ? `${bare}e` : "", lower(upper(small)), small];
    for (const candidate of forms) if (candidate && same(candidate, grapheme)) return candidate;
    return small;
  };
  const fold = (value: string) => {
    let out = "";
    for (const { segment } of provider.segment(value.normalize("NFKC"), undefined, "grapheme")) {
      if (/^[a-z0-9 ]$/.test(segment)) { out += segment; continue; }
      let key = folded.get(segment);
      if (key === undefined) {
        key = foldOne(segment);
        if (folded.size > 20_000) folded.clear();
        folded.set(segment, key);
      }
      out += key;
    }
    return out;
  };
  const arabic = /^(ar|fa|ur|ps|ckb)\b/.test(tag);
  /** The runs of words in a text: what stands together with no space or punctuation between, cut into words. */
  const runsOf = (value: string) => {
    const runs: string[][] = [];
    let run: string[] | undefined;
    for (const part of provider.segment(value.normalize("NFKC"), tag, "word")) {
      // An emoji is no word to a segmenter, and is still what a person calls a file by.
      if (!part.isWordLike && !PICTURE.test(part.segment)) { run = undefined; continue; }
      if (!run) runs.push(run = []);
      // What a name glues together begins words too. The glue itself stays, so that the name is found as written.
      let from = 0;
      for (const glue of part.segment.matchAll(GLUE)) {
        const end = glue.index + glue[0].length;
        if (glue.index > from || glue[0]) run.push(part.segment.slice(from, end));
        from = end;
      }
      if (from < part.segment.length) run.push(part.segment.slice(from));
    }
    return runs;
  };
  const terms = (value: string) => {
    const found = new Set<string>();
    for (const run of runsOf(value)) {
      const words = run.map(fold);
      for (let index = 0; index < words.length; index++) {
        const rest = words.slice(index).join("");
        if (!words[index] || !rest) continue;
        found.add(rest);
        // Arabic writes its article onto the word. The word is found with it and without it.
        if (arabic && rest.startsWith(ARTICLE) && words[index].length > ARTICLE.length + 1) found.add(rest.slice(ARTICLE.length));
      }
    }
    return [...found];
  };
  // A question's pieces are what its spaces and punctuation divide, each whole: no dictionary cuts them.
  const queryTerms = (value: string) => [...new Set(runsOf(value).flatMap((run) => run.join("").split(SEPARATOR)).map(fold).filter(Boolean))];
  const rules: SearchRules = { language: tag, fold, terms, queryTerms };
  if (known.size > 200) known.clear();
  known.set(tag, rules);
  return rules;
}

const KANA = /[\u3040-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/;
const HANGUL = /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/;
const HAN = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{323AF}]/u;
const ARABIC = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/;
const THAI = /[\u0E00-\u0E7F]/;
const languageOf = (tag: LocaleTag) => { try { return new Intl.Locale(tag).language; } catch { return ""; } };

/**
 * The language a short text without a stated one is searched in, such as a file's name: by the script it is
 * written in, and by `preferred`, the reader's or the document's language, where a script serves several. Kana
 * means Japanese and Hangul Korean; Han characters alone are the preferred language when that is Chinese, Japanese
 * or Korean, and Chinese otherwise. A text that states its language is searched in that one, and this is not asked.
 */
export function contentLanguage(value: string, preferred: LocaleTag): LocaleTag {
  const language = languageOf(preferred);
  if (KANA.test(value)) return language === "ja" ? preferred : "ja";
  if (HANGUL.test(value)) return language === "ko" ? preferred : "ko";
  if (HAN.test(value)) return ["zh", "ja", "ko"].includes(language) ? preferred : "zh";
  if (ARABIC.test(value)) return ["ar", "fa", "ur", "ps", "ckb"].includes(language) ? preferred : "ar";
  if (THAI.test(value)) return language === "th" ? preferred : "th";
  return preferred;
}

/** One searchable text of a thing, with what was derived from it. The original is kept as it is. */
export interface IndexedText {
  /** `name`, or whatever the owner of the index calls the field; `alias` for a derived spelling. */
  field: string;
  original: string;
  language: LocaleTag;
  terms: string[];
}

/** Other spellings a text is also found by: a reading, a transliteration, an earlier name. */
export type AliasProvider = (text: string, language: LocaleTag) => string[];

const indexed = new Map<string, IndexedText>();

/** The derived index of one text in its language. Made once per text and language, and kept while there is room. */
export function indexText(field: string, original: string, language: LocaleTag, provider: TextProvider = intlTextProvider): IndexedText {
  const key = provider === intlTextProvider ? `${field}\u0000${language}\u0000${original}` : undefined;
  const known = key === undefined ? undefined : indexed.get(key);
  if (known) return known;
  const rules = searchRules(language, provider);
  const made: IndexedText = { field, original, language: rules.language, terms: rules.terms(original) };
  if (key !== undefined) {
    if (indexed.size > 50_000) indexed.clear();
    indexed.set(key, made);
  }
  return made;
}

export interface SearchQuery {
  readonly text: string;
  /** Whether nothing was asked. An empty question finds everything; one of punctuation alone finds nothing. */
  readonly empty: boolean;
  /** The first of `texts` in which every piece of the question begins where a word begins, or `undefined`. */
  match(texts: readonly IndexedText[]): IndexedText | undefined;
}

/**
 * A question, ready to be put to indexed texts. Its words are cut and folded by the language of each text it meets,
 * since the same letters are different words in different languages.
 */
export function searchQuery(query: string, provider: TextProvider = intlTextProvider): SearchQuery {
  const asked = query.trim();
  const byLanguage = new Map<string, string[]>();
  const termsIn = (language: LocaleTag) => {
    let terms = byLanguage.get(language);
    if (!terms) byLanguage.set(language, terms = searchRules(language, provider).queryTerms(asked));
    return terms;
  };
  return {
    text: asked,
    empty: asked === "",
    match(texts) {
      return texts.find((entry) => {
        const wanted = termsIn(entry.language);
        return wanted.length > 0 && wanted.every((term) => entry.terms.some((word) => word.startsWith(term)));
      });
    },
  };
}
