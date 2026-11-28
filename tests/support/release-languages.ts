import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { packLanguage } from "../../modules/office/client/commands.ts";
import { interfaceLanguages } from "../../platform/core/src/localization.ts";
import { compareCatalogs } from "../../platform/intl/src/messages.ts";

/** GLB-004 names the first release cohort; other supported format regions are outside this qualification. */
export const firstTen = ["en-US", "zh-CN", "zh-TW", "ja-JP", "ko-KR", "de-DE", "fr-FR", "es-ES", "pt-BR", "ar-SA"] as const;
type Catalog = Record<string, string>;
type Sources = Map<string, Map<string, string>>;

function inspect(path: string, sources: Sources, sdk: Map<string, Set<string>>) {
  const text = readFileSync(path, "utf8");
  if (!text.includes("registerMessages(") && !(path.startsWith("modules/office/client/") && text.includes("/locale"))) return;
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "registerMessages") {
      const [name, loaders] = node.arguments;
      if (!ts.isStringLiteral(name) || !ts.isObjectLiteralExpression(loaders)) throw Error("Unrecognized message registration in " + path);
      const byLocale = sources.get(name.text) ?? new Map<string, string>();
      for (const prop of loaders.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteral(prop.name) || !ts.isArrowFunction(prop.initializer)) throw Error("Unrecognized catalog in " + path);
        const load = prop.initializer.body;
        if (!ts.isCallExpression(load) || load.expression.kind !== ts.SyntaxKind.ImportKeyword || !ts.isStringLiteral(load.arguments[0])) throw Error("Unrecognized catalog loader in " + path);
        const file = resolve(dirname(path), load.arguments[0].text.replace(/\.ts$/, "") + ".ts");
        if (byLocale.has(prop.name.text) && byLocale.get(prop.name.text) !== file) throw Error("Conflicting catalog for " + name.text + " " + prop.name.text);
        byLocale.set(prop.name.text, file);
      }
      sources.set(name.text, byLocale);
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && ts.isStringLiteral(node.arguments[0])) {
      const match = /^(@univerjs(?:-pro)?\/[^/]+\/locales?)\/([^/]+)$/.exec(node.arguments[0].text);
      if (match) {
        const active = sdk.get(match[1]) ?? new Set<string>();
        active.add(match[2]);
        sdk.set(match[1], active);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}

/** Count complete English-source dictionaries separately from labels whose English is contributed inline by menus. */
export async function releaseLanguageReport() {
  const sources: Sources = new Map();
  const sdk = new Map<string, Set<string>>();
  const files = globSync(["modules/*/client/**/*.{ts,tsx}", "platform/client-core/src/i18n/index.ts"], { exclude: ["**/node_modules/**"] });
  for (const path of files.filter(path => !path.endsWith(".test.ts")).sort()) inspect(path, sources, sdk);
  const catalogs = new Map<string, Map<string, Catalog>>();
  for (const [namespace, files] of sources) {
    const translated = new Map<string, Catalog>();
    for (const [locale, path] of files) translated.set(locale, (await import(pathToFileURL(path).href)).default);
    catalogs.set(namespace, translated);
  }
  const require = createRequire(resolve("modules/office/client/package.json"));
  const inline = [...catalogs].filter(([, translations]) => !translations.has("en-US")).map(([name]) => name);
  const languages = [];
  for (const locale of firstTen) {
    const declared = interfaceLanguages.find(language => language.tag === locale);
    if (!declared) throw Error("The release does not declare " + locale);
    const modules = [];
    for (const [name, translations] of catalogs) {
      const english = translations.get("en-US");
      if (!english) continue;
      const own = translations.get(locale) ?? {};
      const keys = Object.keys(english);
      const covered = Object.fromEntries(keys.filter(key => typeof own[key] === "string" && own[key].trim()).map(key => [key, own[key]]));
      const problems = await compareCatalogs(english, covered, false);
      modules.push({ name, source: keys.length, own: Object.keys(covered).length, fallback: keys.length - Object.keys(covered).length, invalid: problems });
    }
    const absent = [...sdk.keys()].filter(prefix => {
      try { require.resolve(prefix + "/" + locale); return false; } catch { return true; }
    });
    const bundled = [...sdk.values()].filter(tags => tags.has(locale)).length;
    languages.push({ locale, declared: declared.state, direction: declared.direction, source: modules.reduce((n, row) => n + row.source, 0),
      fallback: modules.reduce((n, row) => n + row.fallback, 0), modules, sdk: { installed: sdk.size - absent.length, bundled, selected: packLanguage(locale), total: sdk.size, absent } });
  }
  return { languages, inline };
}
