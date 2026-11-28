// BP0 checks release evidence against the composed API and Playwright's collected tests, without starting a browser.
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installedFeatures } from "./features.mjs";
import { moduleLists } from "./modules.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const header = "| Google feature | Source | OWS part | Capabilities | Browser scenario | State | Evidence or remaining work |";
const states = ["done", "partial", "missing", "out of scope"];

export function parityProblems(markdown, capabilities, scenarios) {
  const problems = [];
  const names = new Set();
  const inventory = /<!-- inventory -->\r?\n([\s\S]*?)\r?\n<!-- end inventory -->/.exec(markdown);
  if (!inventory) return ["Missing parity inventory"];
  let section = "";
  for (const line of inventory[1].split(/\r?\n/).map(line => line.trim())) {
    if (line.startsWith("### ")) { section = line.slice(4); continue; }
    if (!line || line === header || /^\|(?: --- \|){7}$/.test(line)) continue;
    const cells = line.split("|").map(cell => cell.trim());
    if (cells.length !== 9 || cells[0] || cells[8]) {
      problems.push(`Malformed parity row: ${line}`);
      continue;
    }
    const [, feature, source, part, ids, scenario, state, note] = cells;
    const name = `${section} / ${feature}`;
    if (!section || !feature || names.has(name)) problems.push(`${name}: missing or duplicate feature`);
    names.add(name);
    if (!/^\[Google\]\(https:\/\/(?:knowledge\.workspace|workspace|support)\.google\.com\/[^\s)]+\)$/.test(source)) problems.push(`${name}: name the official Google source`);
    if (!part || !states.includes(state) || !note || note === "—") problems.push(`${name}: name the responsible part, state and evidence or gap`);
    const approval = /\[Owner decision\]\((?:https:\/\/github\.com\/dream-num\/open-workspace\/(?:issues|pull)\/\d+#(?:issuecomment-|discussion_r)\d+|\.\.\/decisions\/[\w-]+\.md)\)/;
    if (state === "out of scope" && (!approval.test(note) || !note.replace(approval, "").trim())) problems.push(`${name}: link the owner's decision and give the reason for exclusion`);
    if (!ids || !scenario || (state === "done" && (ids === "—" || scenario === "—"))) problems.push(`${name}: provide capabilities and a browser scenario for completion`);
    if (ids && ids !== "—") for (const id of ids.split(", ")) {
      if (!capabilities.has(id)) problems.push(`${name}: unknown capability ${id}`);
    }
    if (scenario && scenario !== "—" && !scenarios.has(scenario)) problems.push(`${name}: unknown or skipped browser scenario ${scenario}`);
  }
  if (names.size === 0) problems.push("Empty parity inventory");
  return problems;
}

async function browserScenarios() {
  const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "test", "--list", "--reporter=json", "\\.spec\\.ts$"], {
    cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
    // Include optional-service scenarios in discovery. The qualification jobs supply the actual services.
    env: { ...process.env, WORKSPACE_TEST_EXPECT_MEDIA: "ready", WORKSPACE_TEST_EXPECT_RECORDER: "ready",
      PLAYWRIGHT_JSON_OUTPUT_NAME: "", PLAYWRIGHT_JSON_OUTPUT_FILE: "" },
  });
  const report = JSON.parse(stdout);
  const scenarios = new Set();
  function collect(suites) {
    for (const suite of suites) {
      for (const spec of suite.specs ?? []) {
        if (spec.tests.some(test => test.expectedStatus === "passed")) scenarios.add(`${spec.file} :: ${spec.title}`);
      }
      collect(suite.suites ?? []);
    }
  }
  collect(report.suites);
  return scenarios;
}

export async function checkParity(definitions, loadCatalog) {
  const { features, selected } = installedFeatures(root);
  // A developer can leave optional apps out of their own install. Verify the release catalog without rewriting that choice.
  if (features.some(feature => !selected.has(feature.id))) {
    const { installed } = await import("../apps/api/src/modules.ts");
    const installedIds = new Set(installed.map(module => module.manifest.id));
    const fromApi = createRequire(join(root, "apps/api/package.json"));
    const { serverEntries } = moduleLists(root, new Set(features.map(feature => feature.id)));
    const extra = [];
    for (const entry of serverEntries) {
      const exports = await import(pathToFileURL(fromApi.resolve(entry.from)).href);
      for (const module of [exports[entry.export]].flat()) {
        if (!installedIds.has(module.manifest.id) && !module.manifest.testing) extra.push(module);
      }
    }
    if (extra.length) definitions = (await loadCatalog(extra)).capabilities;
  }
  const markdown = readFileSync(join(root, "docs/parity/business-plus.md"), "utf8");
  return parityProblems(markdown, new Set(definitions.map(definition => definition.id)), await browserScenarios());
}
