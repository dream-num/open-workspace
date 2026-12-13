// Keep the browser, CLI, collaboration server, snapshot metadata and isolated cover service on one SDK release.
import { execSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const version = process.argv[2];
const exact = /^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc|insiders)(?:\.[0-9a-zA-Z-]+)+)?$/;
if (!exact.test(version)) throw new Error("Usage: pnpm update:univer <exact SDK version>");

const insider = version.includes("-insiders.");
const insiderRegistry = "https://insider-npm-registry.univer.work/";
const registry = insider ? insiderRegistry : "https://registry.npmjs.org/";
const scopes = ["@univerjs", "@univerjs-pro", "@univer-cli"];
const pdf = "@univerjs-pro/exchange-pdf-node-binding";
// The Rust binding is versioned separately. Use the version requested by this exact exchange package.
const response = await fetch(registry + "@univerjs-pro%2Fexchange-node", { signal: AbortSignal.timeout(30_000) });
if (!response.ok) throw new Error("Cannot read exchange-node metadata, HTTP " + response.status);
const peer = (await response.json()).versions[version]?.peerDependencies?.[pdf];
const binding = peer?.replace(/^[~^]/, "");
if (!exact.test(binding)) throw new Error("Check the PDF binding required by exchange-node " + version);

const before = new Map();
function read(file) {
  const source = readFileSync(file, "utf8");
  before.set(file, source);
  return source.replaceAll("\r\n", "\n");
}
const current = JSON.parse(read("package.json")).dependencies["@univerjs/core"];
const changes = new Map();
for (const directory of ["", "services/covers/"]) {
  const file = directory + "package.json";
  const manifest = JSON.parse(read(file));
  for (const dependencies of [manifest.dependencies, manifest.devDependencies]) {
    for (const name of Object.keys(dependencies ?? {})) {
      if (!scopes.some(scope => name.startsWith(scope + "/"))) continue;
      if (name !== pdf && dependencies[name] !== current) throw new Error("Unexpected SDK pin for " + name);
      dependencies[name] = name === pdf ? binding : version;
    }
  }
  changes.set(file, JSON.stringify(manifest, null, 2) + "\n");
  const workspace = directory + "pnpm-workspace.yaml";
  let config = read(workspace);
  if (!directory) {
    const override = "@univer-cli/headless-univer@" + current + ">@univer-cli/univer-render-runtime";
    if (!config.includes(JSON.stringify(override) + ': "-"')) throw new Error("Review the headless renderer override first.");
    config = config.replace(override, override.replace(current, version));
  }
  const entries = scopes.map(scope => '  "' + scope + '": "' + insiderRegistry + '"');
  const registries = "\nregistries:\n" + entries.join("\n") + "\n";
  if (config.endsWith(registries)) config = config.slice(0, -registries.length);
  if (/^registries:/m.test(config)) throw new Error("Review custom registry settings in " + workspace);
  if (insider) config += registries;
  changes.set(workspace, config);
  read(directory + "pnpm-lock.yaml");
}

for (const file of ["platform/core/src/files.ts", "apps/api/src/chat-targets.test.ts", "apps/api/src/office-locale.test.ts", "tests/editors.spec.ts"]) {
  const source = read(file);
  const pin = JSON.stringify(current);
  if (!source.includes(pin)) throw new Error("Check the SDK version in " + file);
  changes.set(file, source.replace(pin, JSON.stringify(version)));
}

try {
  for (const [file, source] of changes) writeFileSync(file, source);
  for (const cwd of [".", "services/covers"]) execSync("pnpm install --lockfile-only --no-frozen-lockfile", { cwd, stdio: "inherit" });
} catch (error) {
  // A downstream package may still be publishing. Leave both installs at the previous version.
  for (const [file, source] of before) writeFileSync(file, source);
  throw error;
}
console.log("Pinned Univer " + version + " and PDF binding " + binding + ". Run pnpm install --frozen-lockfile and pnpm check.");
