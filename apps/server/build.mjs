import { builtinModules } from "node:module";
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { readManifest, workspacePackages } from "../../scripts/workspace.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
const main = readManifest(root, ".");
const source = readManifest(root, "apps/server");
const output = join(here, "dist");
const temp = await mkdtemp(join(here, ".pack-"));
const internals = new Map();
const dependencies = {};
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
  const text = await readFile(path, "utf8");
  const options = { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext };
  let code = ts.transpileModule(text, { fileName: path, compilerOptions: options }).outputText;
  // Follow emitted imports so type-only or client-only dependencies stay out of the server package.
  for (const imported of ts.preProcessFile(code, true, true).importedFiles.reverse()) {
    const spec = imported.fileName;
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
    code = code.slice(0, imported.pos + 1) + replacement + code.slice(imported.end + 1);
    await compile(target);
  }
  await writeFile(destination, code);
}

try {
  for (const entry of ["apps/api/src/main.ts", "apps/cli/src/main.ts"]) await compile(join(root, entry));
  // Exchange loads its native PDF binding at runtime when the PDF adapter is registered.
  if (dependencies["@univerjs-pro/exchange-node"]) {
    dependencies["@univerjs-pro/exchange-pdf-node-binding"] = versions.get("@univerjs-pro/exchange-pdf-node-binding");
  }
  for (const asset of ["protocols/mcp/skills", "modules/automation/server/schema"]) {
    await cp(join(root, asset), join(temp, "runtime", asset), { recursive: true });
  }
  await writeFile(join(temp, "runtime/package.json"), JSON.stringify({ type: "module", version: main.version }) + "\n");
  await cp(join(here, "bin"), join(temp, "bin"), { recursive: true });
  for (const [built, name] of [["dist", "web"], ["dist-render", "render"]]) {
    await readFile(join(root, built, "index.html"));
    await cp(join(root, built), join(temp, name), { recursive: true, dereference: true });
  }
  const manifest = {
    name: source.name, version: main.version, description: source.description, engines: main.engines,
    type: "module", bin: source.bin, license: main.license,
    dependencies: Object.fromEntries(Object.entries(dependencies).sort(([a], [b]) => a.localeCompare(b))),
  };
  await writeFile(join(temp, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
  await rm(output, { recursive: true, force: true });
  await rename(temp, output);
  console.log("Server package prepared in " + relative(root, output));
} finally {
  await rm(temp, { recursive: true, force: true });
}
