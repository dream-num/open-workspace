import assert from "node:assert/strict";
import { test } from "node:test";
import { checkEntries, coverage, glossaryFits } from "./packs.ts";

test("a pack is refused for bad ids, syntax, arguments, markup and empty texts; glossary terms only warn (GLB-020, GLB-021, GLB-023)", async () => {
  const entry = (source: string, text: string) => ({ source, text, reviewed: false });
  const { problems, warnings, entries, reviewed } = await checkEntries({
    "drive.copyOf": entry("Copy of {name}", "Copie de {name}"),
    "drive.moved": entry("{count, plural, one {# item moved} other {# items moved}}", "{count, plural, one {# élément déplacé} other {# éléments déplacés}}"),
    "drive.trash": entry("Move to trash", "Placer dans la corbeille"),
    "drive.share": entry("Share {noun}", "Partager {lowerNoun}"),
    "drive.renamed": entry("Renamed to {name}", "Renommé en {title}"),
    "drive.broken": entry("Open", "Ouvrir {"),
    "drive.inject": entry("Open", "<img src=x onerror=alert(1)>Ouvrir"),
    "drive.blank": entry("Open", "  "),
    "Not an id": entry("Open", "Ouvrir"),
  }, [{ source: "trash", target: "Corbeille" }, { source: "Copy", target: "Duplicata" }]);
  assert.equal(entries, 9);
  assert.equal(reviewed, 0);
  assert.deepEqual(problems.map(({ id, code }) => [id, code]), [
    ["drive.renamed", "arguments"], ["drive.broken", "syntax"], ["drive.inject", "markup"], ["drive.blank", "empty"], ["Not an id", "id"],
  ]);
  assert.match(problems[0].message, /-name \+title/);
  assert.deepEqual(warnings.map(({ id, code }) => [id, code]), [["drive.copyOf", "glossary"]]);
});

test("coverage counts only reviewed texts of the current source as complete (GLB-024, GAT-03)", () => {
  const english = { "drive.a": "Open", "drive.b": "Close {name}" };
  assert.equal(coverage(english, {}).state, "fallback");
  const partial = coverage(english, { "drive.a": { source: "Open", reviewed: true }, "drive.b": { source: "Close {name}", reviewed: false } });
  assert.deepEqual([partial.state, partial.translated, partial.reviewed], ["partial", 2, 1]);
  const stale = coverage(english, { "drive.a": { source: "Open", reviewed: true }, "drive.b": { source: "Close", reviewed: true } });
  assert.deepEqual([stale.state, stale.stale], ["partial", ["drive.b"]]);
  assert.equal(coverage(english, { "drive.a": { source: "Open", reviewed: true }, "drive.b": { source: "Close {name}", reviewed: true } }).state, "complete");
});

test("a glossary serves its own language and script only", () => {
  assert.ok(glossaryFits("fr", "fr-FR"));
  assert.ok(glossaryFits("de-DE", "de-de"));
  assert.ok(!glossaryFits("zh-CN", "zh-TW"));
  assert.ok(!glossaryFits("fr-CA", "fr-FR"));
});
