// Fails the build when the script every visit starts with grows past its budget (docs/ui/README.md, "Size budget").
// Editors and other heavy parts load on demand; this catches one of them being imported by the first page,
// which is easy to do by accident from an app manifest.
import { existsSync, readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

const BUDGET = 100 * 1024;
const dist = new URL("../dist/", import.meta.url);
const page = new URL("index.html", dist);
const entry = existsSync(page) ? /<script[^>]+src="\.?\/?([^"]+\.js)"/.exec(readFileSync(page, "utf8"))?.[1] : undefined;
if (!entry) {
  console.error("There is no built page to measure: dist/index.html is missing or names no script. Run the build first.");
  process.exit(1);
}
const size = gzipSync(readFileSync(new URL(entry, dist))).length;
const text = `${(size / 1024).toFixed(1)} KB gzip`;
if (size > BUDGET) {
  console.error(`The entry script is ${text}, over its ${BUDGET / 1024} KB budget. Something heavy is imported by the first page: load it with import() instead.`);
  process.exit(1);
}
console.log(`Entry script: ${text} (budget ${BUDGET / 1024} KB).`);
