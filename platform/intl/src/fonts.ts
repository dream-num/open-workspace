import { WorkspaceError } from "@open-workspace/core/errors";
import type { LocaleTag } from "@open-workspace/core/localization";

/*
 * The fonts of a deployment (GLB-043; docs/design/globalization.md, section 8). A deployment declares the fonts it
 * ships in a manifest: each set names its family, the scripts it covers, its version, its license and its files,
 * which lie beside the manifest. Nothing here names a public font service, and a manifest that points to another
 * origin is refused: a private deployment works without the Internet, and no reader's address reaches a third
 * party because a page was opened.
 *
 * From a manifest and a language this works out which families a text is drawn with, in order: the language's own
 * scripts first, then the others, each with the deployment's fonts before the fonts an operating system brings.
 * The order matters for Han characters, which Chinese, Japanese and Korean share and draw differently: a Japanese
 * reader gets the Japanese shapes because the Japanese set comes first. The page uses it for its interface and an
 * export on the server for the documents it writes, so both name the same fonts and their versions.
 */

/** A script by its ISO 15924 code, as `Intl.Locale` names it: `Latn`, `Hans`, `Hant`, `Jpan`, `Kore`, `Arab`. */
export type ScriptCode = string;

export interface FontFace {
  /** The file, beside the manifest: a relative path, or one from the root of the same origin. Never another origin. */
  src: string;
  format: "woff2" | "woff" | "truetype" | "opentype";
  /** One weight (`400`) or the range of a variable font (`100 900`). */
  weight?: string;
  style?: "normal" | "italic";
  /** The characters this file holds, as CSS writes them. With it a browser fetches the file only when it needs one of them. */
  unicodeRange?: string;
}

export interface FontSet {
  family: string;
  scripts: ScriptCode[];
  /** `sans` unless said. A `mono` set is only used where code is shown. */
  role?: "sans" | "serif" | "mono";
  /** The font's own version, which an export records with what it wrote. */
  version: string;
  /** The SPDX id of its license, kept with the dependency inventory (docs/licenses.md). */
  license: string;
  /** Where it came from: a package and its version, or a foundry's release. */
  source?: string;
  faces: FontFace[];
}

export interface FontManifest { version: 1; sets: FontSet[] }

const SCRIPT = /^[A-Z][a-z]{3}$/;
const WEIGHT = /^[1-9]\d{0,2}( [1-9]\d{0,2})?$/;
const RANGE = /^U\+[0-9A-F?]{1,6}(-[0-9A-F]{1,6})?(, ?U\+[0-9A-F?]{1,6}(-[0-9A-F]{1,6})?)*$/i;
// A family and a path go into a stylesheet between quotes; nothing that could end the quotes or the rule is taken.
const FAMILY = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,79}$/u;
const PATH = /^\/?[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/;
const formats = ["woff2", "woff", "truetype", "opentype"];

/**
 * A manifest, checked. What is wrong is refused with the place and the reason, and nothing is repaired: a font file
 * on another origin, a path that climbs out of its directory, a set without a license or a version.
 */
export function parseFontManifest(value: unknown): FontManifest {
  const refuse = (where: string, why: string): never => { throw new WorkspaceError("invalid_input", `The font manifest is not valid at ${where}: ${why}`); };
  const text = (input: unknown, where: string) => (typeof input === "string" && input.trim() ? input.trim() : refuse(where, "a text is needed."));
  const root = value as { version?: unknown; sets?: unknown };
  if (!root || typeof root !== "object") refuse("the top", "an object is needed.");
  if (root.version !== 1) refuse("version", "this workspace reads version 1.");
  if (!Array.isArray(root.sets)) refuse("sets", "a list is needed.");
  const sets = (root.sets as Record<string, unknown>[]).map((set, index): FontSet => {
    const at = `sets[${index}]`;
    if (!set || typeof set !== "object") refuse(at, "an object is needed.");
    const family = text(set.family, `${at}.family`);
    if (!FAMILY.test(family)) refuse(`${at}.family`, "a family name is letters, digits, spaces, dots and hyphens.");
    const scripts = Array.isArray(set.scripts) && set.scripts.length ? set.scripts as unknown[] : refuse(`${at}.scripts`, "at least one script is needed.");
    for (const script of scripts) if (typeof script !== "string" || !SCRIPT.test(script)) refuse(`${at}.scripts`, `"${String(script)}" is not an ISO 15924 script code such as Hans or Arab.`);
    const role = set.role ?? "sans";
    if (role !== "sans" && role !== "serif" && role !== "mono") refuse(`${at}.role`, "sans, serif or mono.");
    const faces = Array.isArray(set.faces) && set.faces.length ? set.faces as Record<string, unknown>[] : refuse(`${at}.faces`, "at least one file is needed.");
    return {
      family, scripts: scripts as string[], role: role as FontSet["role"],
      version: text(set.version, `${at}.version`), license: text(set.license, `${at}.license`),
      ...(set.source === undefined ? {} : { source: text(set.source, `${at}.source`) }),
      faces: faces.map((face, faceIndex): FontFace => {
        const where = `${at}.faces[${faceIndex}]`;
        if (!face || typeof face !== "object") refuse(where, "an object is needed.");
        const src = text(face.src, `${where}.src`);
        if (!PATH.test(src) || src.split("/").includes("..")) refuse(`${where}.src`, "a font file lies beside the manifest or on the same origin: a plain path, with no scheme, no host and no \"..\".");
        const format = formats.includes(face.format as string) ? face.format as FontFace["format"] : refuse(`${where}.format`, `one of ${formats.join(", ")}.`);
        if (face.weight !== undefined && (typeof face.weight !== "string" || !WEIGHT.test(face.weight))) refuse(`${where}.weight`, "a weight such as \"400\", or a range such as \"100 900\".");
        if (face.style !== undefined && face.style !== "normal" && face.style !== "italic") refuse(`${where}.style`, "normal or italic.");
        if (face.unicodeRange !== undefined && (typeof face.unicodeRange !== "string" || !RANGE.test(face.unicodeRange))) refuse(`${where}.unicodeRange`, "ranges as CSS writes them, such as \"U+4E00-9FFF, U+3000-303F\".");
        return {
          src, format, ...(face.weight === undefined ? {} : { weight: face.weight as string }),
          ...(face.style === undefined ? {} : { style: face.style as FontFace["style"] }),
          ...(face.unicodeRange === undefined ? {} : { unicodeRange: face.unicodeRange as string }),
        };
      }),
    };
  });
  return { version: 1, sets };
}

/**
 * The fonts operating systems bring for a script, the usual ones of macOS, Windows, Android and Linux in that
 * order. They stand behind a deployment's own fonts, and alone where it ships none for a script.
 */
export const systemFonts: Readonly<Record<ScriptCode, readonly string[]>> = {
  Hans: ["PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Noto Sans SC", "Source Han Sans SC"],
  Hant: ["PingFang TC", "Microsoft JhengHei", "Noto Sans CJK TC", "Noto Sans TC", "Source Han Sans TC"],
  Jpan: ["Hiragino Sans", "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Meiryo", "Noto Sans CJK JP", "Noto Sans JP"],
  Kore: ["Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans CJK KR", "Noto Sans KR"],
  Arab: ["Geeza Pro", "Segoe UI", "Tahoma", "Noto Sans Arabic", "Noto Naskh Arabic"],
};

/** The scripts that share Han characters, in the order used when a reader's languages say nothing. */
const HAN_SCRIPTS = ["Hans", "Hant", "Jpan", "Kore"];

/** The script a language is written in, or `undefined` for a tag that is not one. */
export function scriptOf(locale: LocaleTag): ScriptCode | undefined {
  try { return new Intl.Locale(locale).maximize().script; } catch { return undefined; }
}

const CONTENT: [ScriptCode, RegExp][] = [
  ["Arab", /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFC]/],
  ["Jpan", /[\u3040-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/],
  ["Kore", /[\u1100-\u11FF\u3130-\u318F\uAC00-\uD7AF]/],
  ["Hani", /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u{20000}-\u{323AF}]/u],
];

/**
 * The scripts a text needs a font for, beyond Latin. Han characters alone say `Hani`: whose shapes they are drawn
 * in is the reader's languages' to say (`scriptOrder`).
 */
export function scriptsIn(text: string): ScriptCode[] {
  if (/^[\u0000-\u024F]*$/.test(text)) return [];
  return CONTENT.filter(([, pattern]) => pattern.test(text)).map(([script]) => script);
}

/**
 * The order scripts are tried in for a reader: the scripts of their languages, first to last, then every other
 * script with Han characters, so that a character one set lacks is still drawn, then whatever else was asked for.
 */
export function scriptOrder(languages: readonly LocaleTag[], also: readonly ScriptCode[] = []): ScriptCode[] {
  const order: ScriptCode[] = [];
  const add = (script: ScriptCode | undefined) => { if (script && script !== "Latn" && script !== "Hani" && !order.includes(script)) order.push(script); };
  languages.forEach((language) => add(scriptOf(language)));
  const han = also.includes("Hani") || order.some((script) => HAN_SCRIPTS.includes(script));
  also.forEach(add);
  if (han) HAN_SCRIPTS.forEach(add);
  return order;
}

/**
 * The families a reader's text falls back to after the interface's own, in order: for each script of `scripts`, the
 * deployment's sets and then the system's fonts. Sets for code are left out unless `role` is `mono`.
 */
export function fontStack(scripts: readonly ScriptCode[], manifest?: FontManifest, role: "sans" | "serif" | "mono" = "sans"): string[] {
  const families: string[] = [];
  const add = (family: string) => { if (!families.includes(family)) families.push(family); };
  const setsFor = (script: ScriptCode) => (manifest?.sets ?? []).filter((set) => set.scripts.includes(script));
  for (const script of scripts) {
    const sets = setsFor(script);
    // The role asked for first; a script with no set of that role is still better drawn by another than not at all.
    [...sets.filter((set) => (set.role ?? "sans") === role), ...sets.filter((set) => (set.role ?? "sans") !== role && (set.role ?? "sans") !== "mono")].forEach((set) => add(set.family));
    (systemFonts[script] ?? []).forEach(add);
  }
  return families;
}

const quoted = (family: string) => (/^[a-z-]+$/.test(family) ? family : `"${family.replace(/["\\]/g, "")}"`);

/** A list of families as CSS writes it. Generic names such as `sans-serif` stay bare. */
export const cssFamilies = (families: readonly string[]) => families.map(quoted).join(", ");

/**
 * A stack with `extra` put in before its generic families (`system-ui`, `sans-serif`, `monospace`), where a
 * browser looks for a character the named families lack.
 */
export function withFallbacks(stack: string, extra: readonly string[]): string {
  const generic = /^(system-ui|ui-[a-z-]+|sans-serif|serif|monospace|cursive|fantasy|emoji|math|fangsong|-apple-system|BlinkMacSystemFont)$/;
  const named = stack.split(",").map((family) => family.trim()).filter(Boolean);
  const first = named.findIndex((family) => generic.test(family));
  const own = new Set(named.map((family) => family.replace(/^["']|["']$/g, "")));
  const added = extra.filter((family) => !own.has(family)).map(quoted);
  return (first < 0 ? [...named, ...added] : [...named.slice(0, first), ...added, ...named.slice(first)]).join(", ");
}

/**
 * The `@font-face` rules of a manifest's sets, for a page or a document that is written out. `base` is where the
 * manifest lies; a file's address is its path from there. With `scripts`, only the sets of those scripts.
 */
export function fontFaceRules(manifest: FontManifest, base: string, scripts?: readonly ScriptCode[]): string {
  const directory = base.endsWith("/") ? base : `${base}/`;
  return manifest.sets.filter((set) => !scripts || set.scripts.some((script) => scripts.includes(script))).flatMap((set) => set.faces.map((face) => [
    "@font-face {", ` font-family: ${quoted(set.family)};`,
    ` src: url("${face.src.startsWith("/") ? face.src : directory + face.src}") format("${face.format}");`,
    ` font-weight: ${face.weight ?? "400"};`, ` font-style: ${face.style ?? "normal"};`,
    // The text shows at once in a system font and changes when the file is here; a page is never blank for a font.
    " font-display: swap;", ...(face.unicodeRange ? [` unicode-range: ${face.unicodeRange};`] : []), "}",
  ].join("\n"))).join("\n");
}

/** What the dependency inventory and an export's record need of each set: no more than what the manifest says. */
export function fontInventory(manifest: FontManifest) {
  return manifest.sets.map(({ family, scripts, version, license, source }) => ({ family, scripts: [...scripts], version, license, ...(source ? { source } : {}) }));
}
