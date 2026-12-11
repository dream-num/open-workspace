import { builtinModules } from "node:module";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ModuleKind, ScriptTarget } from "tsrs/proto";
import { API } from "tsrs/sync";
import { readManifest, workspacePackages } from "../../scripts/workspace.mjs";
import { engines, platforms } from "../../scripts/engines.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const main = readManifest(root, ".");
const source = readManifest(root, "apps/server");
const output = join(here, "dist");
using compiler = new API({ cwd: root });
const temp = await mkdtemp(join(here, ".pack-"));
const internals = new Map();
// The QR encoder is loaded only by the installed enrollment command, outside the compiled API graph.
const dependencies = { uqr: main.dependencies.uqr };
const versions = new Map(Object.entries(main.dependencies));
const compiled = new Set();
const builtins = new Set(builtinModules);
const unix = path => path.split(sep).join("/");
const asJavaScript = path => path.replace(/\.ts$/, ".js");

for (const dir of workspacePackages(root)) {
  const part = readManifest(root, dir);
  for (const [name, version] of Object.entries(part.dependencies ?? {})) {
    if (!version.startsWith("workspace:")) versions.set(name, version);
  }
  for (const [key, target] of Object.entries(part.exports ?? {})) {
    if (typeof target !== "string") continue;
    internals.set(key === "." ? part.name : part.name + key.slice(1), resolve(root, dir, target));
  }
}

async function compile(path) {
  if (compiled.has(path)) return;
  compiled.add(path);
  const destination = join(temp, "runtime", asJavaScript(relative(root, path)));
  await mkdir(dirname(destination), { recursive: true });
  if (/\.json$/u.test(path)) {
    await cp(path, destination);
    return;
  }
  const compilerOptions = { target: ScriptTarget.ES2022, module: ModuleKind.ESNext };
  let code = compiler.transpileModuleFromFile(path, { compilerOptions }).outputText;
  using parsed = compiler.createSourceFile(destination, code);
  const sourceFile = parsed.sourceFile;
  // Follow emitted imports so type-only or client-only dependencies stay out of the server package.
  for (const imported of [...sourceFile.imports].reverse()) {
    const spec = imported.text;
    const target = spec.startsWith(".") ? resolve(dirname(path), spec) : internals.get(spec);
    if (!target) {
      if (builtins.has(spec) || spec.startsWith("node:")) continue;
      const name = spec.split("/").slice(0, spec.startsWith("@") ? 2 : 1).join("/");
      const version = versions.get(name);
      if (!version) throw new Error("Undeclared server import " + spec + " from " + relative(root, path));
      dependencies[name] = version;
      continue;
    }
    const next = unix(asJavaScript(relative(dirname(path), target)));
    const replacement = next.startsWith(".") ? next : "./" + next;
    code = code.slice(0, imported.getStart(sourceFile)) + JSON.stringify(replacement) + code.slice(imported.end);
    await compile(target);
  }
  await writeFile(destination, code);
}

try {
  for (const entry of ["apps/api/src/main.ts", "apps/api/src/first-administrator.ts", "apps/api/src/cluster-cli.ts", "apps/api/src/lan-https.ts", "apps/cli/src/main.ts", "apps/cli/src/installer.ts", "platform/server-core/src/tls/lan.ts"]) await compile(join(root, entry));
  // Exchange loads its native PDF binding at runtime when the PDF adapter is registered.
  if (dependencies["@univerjs-pro/exchange-node"]) {
    dependencies["@univerjs-pro/exchange-pdf-node-binding"] = versions.get("@univerjs-pro/exchange-pdf-node-binding");
  }
  // A consuming npm install ignores this repository's pnpm overrides. Bundle the unmodified, pinned
  // official factory code, and expose its normal SDK dependencies at the package root. Its optional covers
  // runtime lives exclusively in services/covers and is never used by the API.
  const factory = "@univer-cli/headless-univer";
  const renderer = "@univer-cli/univer-render-runtime";
  const bundledDependencies = [];
  const overrides = await readFile(join(root, "pnpm-workspace.yaml"), "utf8");
  // npm hoists the Markdown facade outside a bundled factory unless both SDK entry points travel together.
  for (const name of [factory, "@univer-cli/doc-markdown-facade"]) {
    if (!dependencies[name]) continue;
    const source = join(root, "node_modules", name);
    const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    if (manifest.version !== dependencies[name]) throw new Error("The installed SDK version does not match the workspace pin: " + name);
    const destination = join(temp, "node_modules", name);
    await cp(source, destination, { recursive: true, dereference: true, filter: file => file === source || !relative(source, file).split(sep).includes("node_modules") });
    if (name === factory) {
      if (!overrides.split("\n").some(line => line.trim() === JSON.stringify(factory + "@" + manifest.version + ">" + renderer) + ': "-"')) {
        throw new Error("The default installation must match the workspace's headless renderer policy.");
      }
      // Keep the original release metadata and record the workspace's single dependency removal in the staged graph.
      await cp(join(source, "package.json"), join(destination, "upstream-package.json"));
      delete manifest.dependencies[renderer];
      await writeFile(join(destination, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    }
    for (const [dependency, version] of Object.entries(manifest.dependencies ?? {})) {
      dependencies[dependency] ??= versions.get(dependency) ?? version;
    }
    bundledDependencies.push(name);
  }
  // The skills the server gives agents (X9) are kept beside each part's code: a package's own folder, or its module's
  // for a module's server side. Every one is copied, as the server reads them from where its code is.
  const skills = new Set();
  for (const dir of workspacePackages(root)) {
    for (const folder of [join(dir, "skills"), join(dirname(dir), "skills")]) if (existsSync(join(root, folder))) skills.add(unix(folder));
  }
  for (const asset of [...skills, "modules/automation/server/schema"]) {
    await cp(join(root, asset), join(temp, "runtime", asset), { recursive: true });
  }
  await writeFile(join(temp, "runtime/package.json"), JSON.stringify({ type: "module", version: main.version }) + "\n");
  await cp(join(here, "bin"), join(temp, "bin"), { recursive: true });
  await readFile(join(root, "dist/index.html"));
  await cp(join(root, "dist"), join(temp, "web"), { recursive: true, dereference: true });
  const optionalDependencies = {};
  for (const engine of engines()) {
    for (const platform of platforms) optionalDependencies[engine.npmPrefix + "-" + platform] = engine.version;
  }
  const manifest = {
    name: source.name, version: main.version, description: source.description, engines: main.engines, optionalDependencies,
    type: "module", bin: source.bin, license: main.license,
    bundledDependencies, dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b))),
  };
  await writeFile(join(temp, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  await rm(output, { recursive: true, force: true });
  await rename(temp, output);
  console.log("Server package prepared in " + relative(root, output));
} finally {
  await rm(temp, { recursive: true, force: true });
}
