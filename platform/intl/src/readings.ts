/*
 * Finding a name by how it is read (PEO-001, PEO-052; G5): a person types the letters of a name they hear, not the
 * characters it is written in. A Chinese name is found by its full pinyin and by the initial letter of each syllable,
 * a Korean one by its romanization and by the initial consonants Korean search uses, a name in kana by its romaji,
 * and every name by its words with case and accents ignored.
 *
 * The initial letters of Han characters come from the runtime's own collation: CLDR's pinyin order marks where each
 * letter begins, which `Intl.Collator` exposes. A full reading needs a dictionary, which the caller supplies
 * (`pinyin`), so that what only the server needs stays out of the page. A Japanese name written in kanji has no
 * reading that can be worked out; it is found by its characters until the directory carries its reading.
 *
 * Characters outside ASCII are written as escapes, so that the source reads the same in every language.
 */

/** A full reading of Han text: each syllable of a character, in order. Supplied by the server's dictionary. */
export type PinyinReader = (text: string, options: { surname: boolean }) => string[];

const han = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const hangul = /[\uac00-\ud7a3]/;
const kana = /[\u3041-\u3096\u30a1-\u30fa\u30fc]/;

/** Lower case, compatibility forms folded, accents, marks and apostrophes dropped: "Zoë" and "ZOE" are one, "O'Brien" is "obrien". */
export const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").normalize("NFKC").toLowerCase().replace(/['\u2019]/g, "");

/* Han: the letter each character's pinyin starts with, from the collation's index marks (U+FDD0 and a letter). */
const indexLetters = "ABCDEFGHJKLMNOPQRSTWXYZ";
let pinyinOrder: Intl.Collator | undefined;
function initialOf(character: string): string | undefined {
  pinyinOrder ??= new Intl.Collator("zh-u-co-pinyin");
  let found: string | undefined;
  for (const letter of indexLetters) {
    if (pinyinOrder.compare(`\ufdd0${letter}`, character) <= 0) found = letter;
    else break;
  }
  return found?.toLowerCase();
}

/* Hangul: a syllable is an initial, a medial and a final; their places in Unicode give them (Revised Romanization). */
const initials = ["g", "kk", "n", "d", "tt", "r", "m", "b", "pp", "s", "ss", "", "j", "jj", "ch", "k", "t", "p", "h"];
const medials = ["a", "ae", "ya", "yae", "eo", "e", "yeo", "ye", "o", "wa", "wae", "oe", "yo", "u", "wo", "we", "wi", "yu", "eu", "ui", "i"];
const finals = ["", "k", "k", "k", "n", "n", "n", "t", "l", "k", "m", "l", "l", "l", "p", "l", "m", "p", "p", "t", "t", "ng", "t", "t", "k", "t", "p", "t"];
/** The compatibility jamo of the nineteen initials, U+3131 and after, which Korean search matches by. */
const jamo = [0x3131, 0x3132, 0x3134, 0x3137, 0x3138, 0x3139, 0x3141, 0x3142, 0x3143, 0x3145, 0x3146, 0x3147, 0x3148, 0x3149, 0x314a, 0x314b, 0x314c, 0x314d, 0x314e];
const syllable = (character: string) => {
  const index = character.codePointAt(0)! - 0xac00;
  return { initial: Math.floor(index / 588), medial: Math.floor((index % 588) / 28), final: index % 28 };
};

/* Kana: hiragana from U+3041 in code point order, as Hepburn writes each; katakana are the same, U+60 further on. */
const kanaSounds = [
  "a", "a", "i", "i", "u", "u", "e", "e", "o", "o", "ka", "ga", "ki", "gi", "ku", "gu", "ke", "ge", "ko", "go",
  "sa", "za", "shi", "ji", "su", "zu", "se", "ze", "so", "zo", "ta", "da", "chi", "ji", "", "tsu", "zu", "te", "de", "to", "do",
  "na", "ni", "nu", "ne", "no", "ha", "ba", "pa", "hi", "bi", "pi", "fu", "bu", "pu", "he", "be", "pe", "ho", "bo", "po",
  "ma", "mi", "mu", "me", "mo", "ya", "ya", "yu", "yu", "yo", "yo", "ra", "ri", "ru", "re", "ro", "wa", "wa", "i", "e", "o", "n", "vu", "ka", "ke",
];
const smallY = new Set([0x3083, 0x3085, 0x3087]);
const smallTsu = 0x3063;

/** A name in kana as Hepburn romaji: a small ya, yu or yo joins the sound before it, and a small tsu doubles the next. */
export function romajiOf(text: string): string {
  let out = "";
  let doubled = false;
  for (const character of text) {
    let code = character.codePointAt(0)!;
    if (code === 0x30fc) { out += out.slice(-1); continue; }
    if (code >= 0x30a1 && code <= 0x30f6) code -= 0x60;
    if (code < 0x3041 || code > 0x3096) { out += character; doubled = false; continue; }
    if (code === smallTsu) { doubled = true; continue; }
    let sound = kanaSounds[code - 0x3041];
    if (smallY.has(code) && /i$/.test(out)) {
      // ki + small ya is kya; shi, chi and ji drop their i: sha, cha, ja.
      out = /(sh|ch|j)i$/.test(out) ? out.slice(0, -1) + sound.slice(1) : out.slice(0, -1) + sound;
      continue;
    }
    if (doubled) sound = (sound.startsWith("ch") ? "t" : sound[0]) + sound;
    doubled = false;
    out += sound;
  }
  return out;
}

/**
 * The forms a name is found by: its words, folded, and for Chinese, Korean and kana its readings and initials. A
 * query matches when, without its spaces, it begins one of these forms or one of the name's words.
 */
export function readingsOf(name: string, options: { pinyin?: PinyinReader; surname?: boolean } = {}): string[] {
  const forms = new Set<string>();
  const folded = fold(name).trim();
  if (!folded) return [];
  forms.add(folded.replace(/\s+/g, ""));
  for (const word of folded.split(/[\s,.\-_()]+/)) if (word) forms.add(word);
  const characters = [...name.normalize("NFC")];
  if (characters.some((character) => han.test(character))) {
    const letters = characters.map((character) => han.test(character) ? initialOf(character) ?? "" : fold(character)).join("").replace(/\s+/g, "");
    if (letters) forms.add(letters);
    const syllables = options.pinyin?.(characters.filter((character) => han.test(character)).join(""), { surname: options.surname ?? true }) ?? [];
    if (syllables.length) {
      forms.add(syllables.join("").toLowerCase());
      // Given name first, as Latin script writes it: "wei zhang" for zhang wei.
      if (syllables.length > 1) forms.add([...syllables.slice(1), syllables[0]].join("").toLowerCase());
      for (const each of syllables) forms.add(each.toLowerCase());
      forms.add(syllables.map((each) => each[0]).join("").toLowerCase());
    }
  }
  if (characters.some((character) => hangul.test(character))) {
    let initialsOnly = "";
    let romanized = "";
    for (const character of characters) {
      if (!hangul.test(character)) continue;
      const { initial, medial, final } = syllable(character);
      initialsOnly += String.fromCodePoint(jamo[initial]);
      romanized += initials[initial] + medials[medial] + finals[final];
    }
    forms.add(initialsOnly);
    forms.add(romanized);
  }
  if (characters.some((character) => kana.test(character))) forms.add(romajiOf(characters.join("")).replace(/\s+/g, ""));
  // Folded as a query is, so that compatibility forms meet: the initial consonants typed on a Korean keyboard, say.
  return [...new Set([...forms].map((form) => fold(form)))].filter(Boolean);
}

/** Whether a query finds a name by any of its forms. The query is folded and its spaces dropped. */
export function matchesReading(query: string, forms: readonly string[]): boolean {
  const wanted = fold(query).replace(/\s+/g, "");
  if (!wanted) return true;
  // Characters as typed also match inside a name: the given name's character finds the whole name.
  return forms.some((form) => form.startsWith(wanted) || (!/^[a-z0-9]+$/.test(wanted) && form.includes(wanted)));
}

/** Compares names as the reader's language sorts them: by pinyin for Chinese, by the alphabet's own order elsewhere. */
export function nameOrder(locale: string): (left: string, right: string) => number {
  const collator = new Intl.Collator(/^zh(-|$)/i.test(locale) && !/-u-co-/.test(locale) ? `${locale}-u-co-pinyin` : locale, { sensitivity: "base", numeric: true });
  return (left, right) => collator.compare(left, right);
}
